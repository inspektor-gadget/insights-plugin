/**
 * Discovers Inspektor Gadget pods and creates K8s port-forward WebSocket connections.
 *
 * The gadget namespace is configured per cluster via the plugin Settings
 * (see `src/utils/plugin-config.ts`). Callers pass it explicitly so this
 * module stays free of cross-module config lookups.
 */
import { request as apiRequest, stream } from '@kinvolk/headlamp-plugin/lib/ApiProxy';
import type { PortForwardSocket } from './wasm-types';

const GADGET_LABEL_KEY = 'k8s-app';
const GADGET_LABEL_VALUE = 'gadget';
const GADGET_PORT = 8080;

export interface PortForwardHandle {
  socket: PortForwardSocket;
  cancel(): void;
}

/** A discovered Inspektor Gadget pod: the DaemonSet instance running on `nodeName`. */
export interface GadgetPod {
  name: string;
  nodeName: string;
}

/**
 * List all running Inspektor Gadget pods in `namespace`.
 *
 * IG is deployed as a DaemonSet (one pod per node), and each pod's gadget
 * service only runs gadgets against its own node — there is no server-side
 * fan-out/aggregation across nodes. Callers that want cluster-wide data
 * must connect to every pod returned here and merge the resulting streams
 * themselves (see MultiIGConnection).
 */
export async function findGadgetPods(
  clusterName: string,
  namespace: string,
  signal: AbortSignal
): Promise<GadgetPod[]> {
  // Use explicit cluster path instead of useCluster=true, which relies on the
  // current route having a cluster context. Project details tabs don't have
  // a cluster in the route, so useCluster would omit the /clusters/ prefix.
  const path = `/clusters/${encodeURIComponent(clusterName)}/api/v1/namespaces/${encodeURIComponent(
    namespace
  )}/pods?labelSelector=${GADGET_LABEL_KEY}%3D${GADGET_LABEL_VALUE}`;

  const response = await apiRequest(
    path,
    { signal },
    true, // autoLogoutOnAuthError
    false // useCluster — we handle the cluster prefix ourselves
  );

  const pods = response?.items || [];
  const runningPods: GadgetPod[] = pods
    .filter((pod: any) => pod.status?.phase === 'Running')
    .map((pod: any) => ({
      name: pod.metadata.name,
      nodeName: pod.spec?.nodeName || pod.metadata.name,
    }));

  if (runningPods.length === 0) {
    throw new Error(
      `No running Insights Agent pod found in namespace "${namespace}". ` +
        'Ensure IG is deployed on your cluster, or set the correct namespace in the plugin settings.'
    );
  }

  return runningPods;
}

/** Use the running host's stream so only Headlamp handles backend credentials. */
export function createPortForward(
  podName: string,
  cluster: string,
  namespace: string
): PortForwardHandle {
  const path = `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(
    podName
  )}/portforward?ports=${GADGET_PORT}`;
  let closed = false;
  // The host creates its socket asynchronously. Subscribe to binary frames from the start.
  const socket = new (class extends EventTarget {
    get readyState(): number {
      return closed ? WebSocket.CLOSED : host.getSocket()?.readyState ?? WebSocket.CONNECTING;
    }
    send(data: ArrayBuffer) {
      const ws = host.getSocket();
      if (!ws) throw new Error('Port-forward socket is not ready');
      ws.send(data);
    }
  })();
  const host = stream<ArrayBuffer>(
    path,
    data => {
      // cancel() can precede publication of the host socket; close it on its first frame.
      if (closed) host.cancel();
      else socket.dispatchEvent(new MessageEvent('message', { data }));
    },
    {
      cluster,
      isJson: false,
      additionalProtocols: [
        'v4.channel.k8s.io',
        'v3.channel.k8s.io',
        'v2.channel.k8s.io',
        'channel.k8s.io',
      ],
      reconnectOnFailure: false,
      failCb: notifyClose,
    }
  );
  function notifyClose() {
    if (closed) return;
    closed = true;
    socket.dispatchEvent(new Event('close'));
  }
  return {
    socket,
    cancel() {
      host.cancel();
      notifyClose();
    },
  };
}
