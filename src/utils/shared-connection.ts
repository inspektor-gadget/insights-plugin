import { initializeIG, instances, WebSocketAdapter } from '@inspektor-gadget/ig-desktop/frontend';
import { WasmTransportAdapter } from '../transport/wasm-adapter';

export interface IGTarget {
  readonly cluster: string;
  readonly namespace: string;
}

interface TransportAdapter {
  connect(): Promise<void>;
  send(message: string): void;
  onMessage(handler: (message: string) => void): void;
  onConnectionChange(handler: (connected: boolean) => void): void;
  disconnect(): void;
  checkHealth?(): Promise<boolean>;
}

interface Command {
  cmd: string;
  data?: Record<string, unknown>;
}

interface CommandReply {
  id?: string;
  deploymentId?: string;
  gadgetInstances?: unknown;
}

interface Pending {
  send(): void;
  resolve(data: unknown): void;
  reject(error: Error): void;
}

const IS_WASM = import.meta.env.VITE_TRANSPORT === 'wasm';
const connections = new Map<string, TargetConnection>();
let nextConnection = 0;

// IG Desktop indexes instances globally. Scope its display IDs to the connection,
// and keep the original wire ID for commands issued by its embedded components.
interface RunOwner {
  target: IGTarget;
  wireId: string;
}
const running = new Map<string, RunOwner>();
const displayed = new WeakMap<object, RunOwner>();
function ownerOf(id: unknown) {
  if (typeof id === 'string') return running.get(id) ?? displayed.get(instances[id]);
}
export function getInstanceTarget(instanceID: string): IGTarget | undefined {
  return ownerOf(instanceID)?.target;
}

function buildWsUrl(): string {
  if (!window.location.host || window.location.protocol === 'file:') {
    const port: unknown = Reflect.get(window, 'headlampBackendPort');
    return `ws://localhost:${port || 4466}/api/ig/ws`;
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/api/ig/ws`;
}

class TargetConnection {
  private prefix = `ig-${++nextConnection}-`;
  private nextRequest = 0;
  private adapter?: TransportAdapter;
  private connected = false;
  private pending = new Map<string, Pending>();
  private listeners = new Set<(connected: boolean) => void>();
  private runs = new Map<string, string>(); // wire ID → URL-safe display ID
  private starting = 0;
  private beforeAck = new Map<string, string[]>();
  private deployments = new Set<string>();
  private reconnect?: ReturnType<typeof setTimeout>;
  private attempt = 0;
  private ping?: ReturnType<typeof setInterval>;

  constructor(private key: string, private target: IGTarget, private wasm: boolean) {}

  subscribe(callback: (connected: boolean) => void) {
    this.listeners.add(callback);
    callback(this.connected);
    this.open();
    return () => {
      this.listeners.delete(callback);
      this.releaseIfIdle();
    };
  }

  private releaseIfIdle() {
    if (this.listeners.size || this.pending.size || this.runs.size || this.deployments.size) return;
    if (connections.get(this.key) !== this) return;
    connections.delete(this.key);
    if (this.adapter || this.reconnect) this.close();
  }

  private open() {
    if (this.adapter || this.reconnect) return;
    const adapter: TransportAdapter = this.wasm
      ? new WasmTransportAdapter(this.target)
      : new WebSocketAdapter(buildWsUrl());
    this.adapter = adapter;
    adapter.onMessage(message => {
      if (this.adapter === adapter) this.receive(message);
    });
    adapter.onConnectionChange(connected => {
      if (this.adapter !== adapter) return;
      if (!connected) {
        this.close();
        return;
      }
      this.connected = true;
      this.attempt = 0;
      adapter.send(JSON.stringify({ cmd: 'helo' }));
      this.ping = setInterval(() => {
        const probe = adapter.checkHealth
          ? adapter.checkHealth()
          : this.request({ cmd: 'helo' }, undefined, 5000);
        probe.catch(() => {
          if (this.adapter === adapter) this.close();
        });
      }, 30_000);
      this.pending.forEach(req => req.send());
      this.listeners.forEach(cb => cb(true));
    });
    adapter.connect().catch(error => {
      if (this.adapter === adapter) this.close(asError(error));
    });
  }

  close(error = new Error('Insights connection lost')) {
    this.connected = false;
    clearInterval(this.ping);
    clearTimeout(this.reconnect);
    this.reconnect = undefined;
    const adapter = this.adapter;
    this.adapter = undefined;
    adapter?.disconnect();
    for (const id of this.runs.values()) {
      running.delete(id);
      emitToUI?.(JSON.stringify({ type: 5, instanceID: id }));
    }
    this.runs.clear();
    this.deployments.clear();
    this.pending.forEach(req => req.reject(error));
    this.listeners.forEach(cb => cb(false));
    if (this.listeners.size) {
      this.reconnect = setTimeout(() => {
        this.reconnect = undefined;
        this.open();
      }, Math.min(1000 * 2 ** this.attempt++, 30_000));
    } else {
      this.releaseIfIdle();
    }
  }

  private receive(message: string) {
    const msg = JSON.parse(message);
    if (msg.type === 1) {
      const pending = this.pending.get(msg.reqID);
      if (msg.success) pending?.resolve(msg.data);
      else pending?.reject(asError(msg.error));
      return;
    }
    if (typeof msg.instanceID === 'string') {
      if (msg.environmentID && msg.environmentID !== this.target.cluster) return;
      const wireId = msg.instanceID;
      const id = this.runs.get(wireId);
      if (!id) {
        // The backend can send metadata before acknowledging a server-assigned
        // run ID. Publish it only if this target's request claims that ID.
        if (this.starting) {
          const buffered = this.beforeAck.get(wireId);
          if (buffered) buffered.push(message);
          else this.beforeAck.set(wireId, [message]);
        }
        return;
      }
      msg.instanceID = id;
      emitToUI?.(JSON.stringify(msg));
      if (msg.type === 2 && instances[id]) {
        displayed.set(instances[id], { target: this.target, wireId });
      }
      if (msg.type === 5) {
        running.delete(id);
        this.runs.delete(wireId);
        this.releaseIfIdle();
      }
    } else if (msg.type >= 200 && msg.type <= 202) {
      const data = typeof msg.data === 'string' ? JSON.parse(msg.data) : msg.data ?? msg;
      const wireId = data.deploymentId;
      if (!this.deployments.has(wireId)) return;
      emitToUI?.(JSON.stringify({ ...msg, data: { ...data, deploymentId: this.prefix + wireId } }));
      if (msg.type !== 200) {
        this.deployments.delete(wireId);
        this.releaseIfIdle();
      }
    } else if (msg.data?.id === this.target.cluster) {
      emitToUI?.(message);
    }
  }

  request(command: Command, signal?: AbortSignal, timeoutMs = 15_000): Promise<CommandReply> {
    const reqID = String(++this.nextRequest);
    const startsRun = command.cmd === 'runGadget' || command.cmd === 'attachInstance';
    if (startsRun) this.starting++;
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.pending.delete(reqID);
        if (startsRun && --this.starting === 0) this.beforeAck.clear();
        this.releaseIfIdle();
      };
      const fail = (error: Error) => {
        finish();
        reject(error);
      };
      const abort = () => fail(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      const timer = setTimeout(() => fail(new Error('Insights request timed out')), timeoutMs);
      const req: Pending = {
        send: () => {
          try {
            this.adapter!.send(JSON.stringify({ ...command, reqID }));
          } catch (error) {
            fail(asError(error));
          }
        },
        resolve: data => {
          if (!isCommandReply(data)) {
            return fail(new Error(`Invalid Insights response for ${command.cmd}`));
          }
          if (startsRun) {
            const wireId = data.id ?? command.data?.id;
            if (typeof wireId !== 'string') return fail(new Error('Missing Insights instance ID'));
            const id = this.prefix + reqID;
            data.id = id;
            this.runs.set(wireId, id);
            running.set(id, { target: this.target, wireId });
            this.beforeAck.get(wireId)?.forEach(message => this.receive(message));
            this.beforeAck.delete(wireId);
          } else if (command.cmd === 'deployIG' && typeof data.deploymentId === 'string') {
            this.deployments.add(data.deploymentId);
            data.deploymentId = this.prefix + data.deploymentId;
          }
          finish();
          resolve(data);
        },
        reject: fail,
      };
      this.pending.set(reqID, req);
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, { once: true });
      if (this.connected) req.send();
      else this.open();
    });
  }
}

function asError(error: unknown) {
  return error instanceof Error ? error : new Error(String(error));
}

function isCommandReply(value: unknown): value is CommandReply {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (!('id' in value) || typeof value.id === 'string') &&
    (!('deploymentId' in value) || typeof value.deploymentId === 'string')
  );
}

function keyFor({ cluster, namespace }: IGTarget, wasm: boolean) {
  return JSON.stringify([cluster, namespace, wasm]);
}

function connection(target: IGTarget, wasm = IS_WASM) {
  const key = keyFor(target, wasm);
  let entry = connections.get(key);
  if (!entry) {
    entry = new TargetConnection(key, { ...target }, wasm);
    connections.set(key, entry);
  }
  return entry;
}

// The vendor owns one ApiService and one event router. Install one logical
// adapter for its lifetime; a physical disconnect is never a global disconnect.
let emitToUI: ((message: string) => void) | undefined;
function initializeUI() {
  if (emitToUI) return;
  let status: (connected: boolean) => void;
  initializeIG({
    adapter: {
      connected: true,
      onMessage: (cb: (message: string) => void) => (emitToUI = cb),
      onConnectionChange: (cb: (connected: boolean) => void) => (status = cb),
      connect: async () => status(true),
      disconnect: () => status(false),
      send(message: string) {
        const { cmd, data, reqID } = JSON.parse(message);
        if (cmd === 'helo' && !reqID) return; // physical adapters handshake individually
        const owner = ownerOf(data?.id);
        const cluster = data?.kubeContext ?? data?.clusterName;
        // getChartValues is an instance-independent read from the legacy backend.
        const target =
          owner?.target ??
          (cluster || cmd === 'getChartValues'
            ? { cluster: cluster || '', namespace: data?.namespace || '' }
            : undefined);
        if (!target) throw new Error(`Cannot determine the Insights target for ${cmd}`);
        const response = (success: boolean, value: unknown) =>
          emitToUI?.(
            JSON.stringify({
              type: 1,
              reqID,
              success,
              ...(success ? { data: value } : { error: String(value) }),
            })
          );
        requestTarget(target, { cmd, data }).then(
          value => response(true, value),
          err => response(false, err)
        );
      },
    },
  });
}

export function subscribeConnectionStatus(
  target: IGTarget,
  callback: (connected: boolean) => void
) {
  initializeUI();
  return connection(target).subscribe(callback);
}

export function requestTarget(target: IGTarget, command: Command): Promise<CommandReply> {
  initializeUI();
  let data = command.data;
  if (command.cmd === 'stopInstance' || command.cmd === 'detachInstance') {
    const id = data?.id;
    const owner = ownerOf(id);
    if (
      typeof id !== 'string' ||
      !owner ||
      owner.target.cluster !== target.cluster ||
      owner.target.namespace !== target.namespace
    ) {
      return Promise.reject(new Error('Instance does not belong to this Insights target'));
    }
    // A buffered, completed run has nothing to stop. A fresh connection may
    // already be using the same backend ID; never send an old view's stop there.
    if (!running.has(id)) return Promise.resolve({});
    data = { ...data, id: owner.wireId };
  }
  if (!IS_WASM && target.cluster) {
    data = { ...data, clusterName: target.cluster, namespace: target.namespace };
  }
  return connection(target).request({ ...command, data });
}

export function resetConnection(target: IGTarget) {
  connections.get(keyFor(target, IS_WASM))?.close();
  if (!IS_WASM) connections.get(keyFor(target, true))?.close();
}

export async function listInstances(
  target: IGTarget,
  signal: AbortSignal
): Promise<Record<string, unknown>[]> {
  // The legacy backend doesn't guarantee agent-namespace selection for this
  // command. Always use the directly targeted pod connection for headless reads.
  const result = await connection(target, true).request({ cmd: 'listInstances' }, signal);
  const rows = result.gadgetInstances;
  if (
    !Array.isArray(rows) ||
    rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))
  ) {
    throw new Error('Invalid Insights instance list');
  }
  return rows;
}
