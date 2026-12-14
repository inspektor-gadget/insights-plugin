// @vitest-environment jsdom
import { apiService, instances } from '@inspektor-gadget/ig-desktop/frontend';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  IGConnection,
  RunGadgetCallbacks,
  WrapWebSocketCallbacks,
} from '../transport/wasm-types';
import {
  getInstanceTarget,
  type IGTarget,
  listInstances,
  requestTarget,
  resetConnection,
  subscribeConnectionStatus,
} from './shared-connection';

vi.hoisted(() => vi.stubEnv('VITE_TRANSPORT', 'wasm'));

vi.mock('../transport/wasm-loader', () => ({ loadWasm: async () => {} }));
vi.mock('../deploy/ig-deploy', () => ({}));
vi.mock('./plugin-config', () => ({}));

class Pod extends EventTarget {
  cancel = vi.fn();
  listGadgetInstances = vi.fn<IGConnection['listGadgetInstances']>();
  events?: RunGadgetCallbacks;
  stop = vi.fn(() => this.events!.onDone());
  runGadget(_: unknown, events: RunGadgetCallbacks) {
    this.events = events;
    queueMicrotask(() => {
      events.onReady();
      events.onGadgetInfo({ imageName: 'test-image' });
    });
    return { stop: this.stop };
  }
}
const pods = new Map<string, Pod>();
const key = (cluster: string, namespace: string) => `${cluster}/${namespace}`;
vi.mock('../transport/pod-discovery', () => ({
  findGadgetPods: async () => [{ name: 'pod', nodeName: 'node' }],
  createPortForward(_: string, cluster: string, namespace: string) {
    const pod = new Pod();
    pods.set(key(cluster, namespace), pod);
    return { socket: pod, cancel: pod.cancel };
  },
}));

function podFor({ cluster, namespace }: IGTarget) {
  return pods.get(key(cluster, namespace))!;
}
beforeEach(() => {
  vi.stubGlobal('wrapWebSocket', (pod: Pod, callbacks: WrapWebSocketCallbacks) => {
    queueMicrotask(callbacks.onReady);
    return pod;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  pods.clear();
  for (const id of Object.keys(instances)) delete instances[id];
});
afterAll(() => vi.unstubAllEnvs());

const a = { cluster: 'cluster-a', namespace: 'agents' };
const signal = new AbortController().signal;

describe.each([
  { cluster: 'cluster-b', namespace: 'agents' },
  { cluster: 'cluster-a', namespace: 'other-agents' },
])('concurrent target $cluster/$namespace', b => {
  it('keeps A streaming and its request pending when B drops; a later view stops only A', async () => {
    const statusA = vi.fn();
    const leaveRunner = subscribeConnectionStatus(a, statusA);
    const statusB = vi.fn();
    const leaveB = subscribeConnectionStatus(b, statusB);
    try {
      const command = { cmd: 'runGadget', data: { id: 'same-wire-id', image: 'test-image' } };
      const [{ id: idA }, { id: idB }] = await Promise.all([
        requestTarget(a, command),
        requestTarget(b, command),
      ]);
      if (typeof idA !== 'string' || typeof idB !== 'string')
        throw new Error('Missing display IDs');
      expect(idA).not.toBe(idB);
      expect(getInstanceTarget(idA)).toEqual(a);
      expect(getInstanceTarget(idB)).toEqual(b);

      const readA = listInstances(a, signal);
      const readB = listInstances(b, signal);
      const podA = podFor(a);
      const podB = podFor(b);
      podB.events!.onData('rows', { value: 'B' });
      podB.dispatchEvent(new Event('close'));
      await expect(readB).rejects.toThrow('connection lost');
      expect(statusB).toHaveBeenLastCalledWith(false);
      expect(statusA).toHaveBeenLastCalledWith(true);
      podA.events!.onData('rows', { value: 'A' });
      podA.listGadgetInstances.mock.calls[0][0]([{ id: 'persisted-in-A' }]);
      await expect(readA).resolves.toEqual([{ id: 'persisted-in-A' }]);
      await vi.waitFor(() => expect(instances[idB].eventCount).toBe(1));
      expect(instances[idB].running).toBe(false);
      expect(instances[idB].events.toArray()[0].value).toBe('B');

      leaveRunner(); // no mounted page or request, but the live run still owns A
      podA.events!.onData('rows', { value: 'between pages' });
      await vi.waitFor(() => expect(instances[idA].eventCount).toBe(2));
      expect(instances[idA].events.toArray()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ value: 'A' }),
          expect.objectContaining({ value: 'between pages' }),
        ])
      );
      expect(podA.cancel).not.toHaveBeenCalled();
      await apiService.request({ cmd: 'stopInstance', data: { id: idA } });
      expect(podA.stop).toHaveBeenCalledOnce();
      expect(instances[idA].running).toBe(false);
      expect(podA.cancel).toHaveBeenCalledOnce(); // finally idle
      expect(getInstanceTarget(idA)).toEqual(a); // buffered view is still addressable
    } finally {
      leaveRunner();
      leaveB();
      resetConnection(a);
      resetConnection(b);
    }
  });
});

it('aborting one headless read does not cancel another reader of the same target', async () => {
  const cancelled = new AbortController();
  const aborted = listInstances(a, cancelled.signal);
  const kept = listInstances(a, signal);
  try {
    await vi.waitFor(() => expect(podFor(a)?.listGadgetInstances).toHaveBeenCalledTimes(2));
    const pod = podFor(a);
    cancelled.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    expect(pod.cancel).not.toHaveBeenCalled();
    // Go's protojson omits the repeated field when a pod has zero instances.
    Reflect.apply(pod.listGadgetInstances.mock.calls[1][0], undefined, [undefined]);
    await expect(kept).resolves.toEqual([]);
    expect(pod.cancel).toHaveBeenCalledOnce();
  } finally {
    resetConnection(a);
  }
});

it('reconnects a target that fails its health probe without disturbing a healthy sibling', async () => {
  vi.useFakeTimers();
  const b = { ...a, namespace: 'other-agents' };
  const healthy = vi.fn();
  const stalled = vi.fn();
  const leaveA = subscribeConnectionStatus(a, healthy);
  const leaveB = subscribeConnectionStatus(b, stalled);
  try {
    await vi.waitFor(() => expect(stalled).toHaveBeenLastCalledWith(true));
    await vi.advanceTimersByTimeAsync(29_000);
    const originalA = podFor(a);
    const originalB = podFor(b);
    const pending = listInstances(a, signal);
    await vi.advanceTimersByTimeAsync(1000);
    originalA.listGadgetInstances.mock.calls[1][0]([]); // heartbeat, not the pending read
    await vi.advanceTimersByTimeAsync(5000);
    expect(stalled).toHaveBeenLastCalledWith(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(stalled).toHaveBeenLastCalledWith(true);
    expect(podFor(b)).not.toBe(originalB);
    resetConnection(b);
    expect(podFor(a)).toBe(originalA);
    expect(healthy.mock.calls).toEqual([[false], [true]]);
    originalA.listGadgetInstances.mock.calls[0][0]([{ id: 'A' }]);
    await expect(pending).resolves.toEqual([{ id: 'A' }]);
  } finally {
    leaveA();
    leaveB();
    resetConnection(a);
    resetConnection(b);
  }
});
