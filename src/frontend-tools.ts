import { instances } from '@inspektor-gadget/ig-desktop/frontend';
import { GADGET_RUNNER_ROUTE, GADGET_VIEW_ROUTE } from './utils/headlamp-routes';
import { getGadgetNamespace } from './utils/plugin-config';
import { getInstanceTarget, type IGTarget, listInstances } from './utils/shared-connection';

interface ToolContext {
  clusters: readonly string[];
  selectedClusters?: readonly string[];
  signal: AbortSignal;
}

export interface FrontendTool {
  name: string;
  description: string;
  readOnlyHint?: boolean;
  inputSchema: Record<string, unknown>;
  execute(args: Record<string, unknown>, context: ToolContext): unknown;
}

const MAX_ITEMS = 20;
const MAX_CLUSTER_LENGTH = 512;
const inputSchema = {
  type: 'object',
  properties: {
    cluster: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_CLUSTER_LENGTH,
      description: 'Exact configured Headlamp cluster name.',
    },
  },
  additionalProperties: false,
};

function targetFor(args: Record<string, unknown>, { clusters }: ToolContext): IGTarget {
  const { cluster } = args;
  if (
    Object.keys(args).length !== 1 ||
    typeof cluster !== 'string' ||
    !cluster ||
    cluster.length > MAX_CLUSTER_LENGTH ||
    !clusters.includes(cluster)
  ) {
    throw new Error(
      'Specify one configured cluster. Insights settings supply its agent namespace.'
    );
  }
  const namespace = getGadgetNamespace(cluster);
  if (namespace.length > 63 || !/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/.test(namespace)) {
    throw new Error('Invalid agent namespace. Check the Insights settings for this cluster.');
  }
  return { cluster, namespace };
}

const tools: readonly FrontendTool[] = [
  {
    name: 'ig_get_context',
    readOnlyHint: true,
    description:
      'Discover configured and selected Headlamp clusters and Insights capabilities. Specify a cluster to inspect its agent namespace and up to 20 local result views. Does not connect, capture or navigate.',
    inputSchema,
    execute(args, context) {
      context.signal.throwIfAborted();
      const summary = {
        configuredClusters: context.clusters
          .slice(0, MAX_ITEMS)
          .filter(c => c.length <= MAX_CLUSTER_LENGTH),
        configuredClusterCount: context.clusters.length,
        selectedClusters: context.selectedClusters
          ?.slice(0, MAX_ITEMS)
          .filter(c => c.length <= MAX_CLUSTER_LENGTH && context.clusters.includes(c)),
        capabilities: {
          listInstances:
            typeof WebAssembly !== 'undefined' &&
            typeof WebSocket !== 'undefined' &&
            typeof DecompressionStream !== 'undefined',
          capture: false,
          readTelemetry: false,
        },
      };
      if (!Object.keys(args).length) return summary;
      const target = targetFor(args, context);
      const localViews = [];
      for (const instanceID in instances) {
        const owner = getInstanceTarget(instanceID);
        if (
          owner?.cluster === target.cluster &&
          owner.namespace === target.namespace &&
          instanceID.length <= 256
        ) {
          localViews.push({
            route: GADGET_VIEW_ROUTE,
            cluster: target.cluster,
            params: { instanceID },
          });
          if (localViews.length === MAX_ITEMS) break;
        }
      }
      return {
        ...summary,
        target,
        targetSelected: context.selectedClusters?.includes(target.cluster),
        runner: { route: GADGET_RUNNER_ROUTE, cluster: target.cluster },
        localViews,
      };
    },
  },
  {
    name: 'ig_list_instances',
    readOnlyHint: true,
    description:
      'List up to 20 persistent gadget instance IDs, images and statuses on the specified Insights target. Does not attach, open a view or return captured data.',
    inputSchema: { ...inputSchema, required: ['cluster'] },
    async execute(args, context) {
      context.signal.throwIfAborted();
      const target = targetFor(args, context);
      let rows: Record<string, unknown>[];
      try {
        rows = await listInstances(target, context.signal);
      } catch {
        context.signal.throwIfAborted();
        // Transport errors may contain proxy response bodies. Never forward them to chat.
        throw new Error(
          'Could not list gadget instances. Check agent availability and cluster access.'
        );
      }
      context.signal.throwIfAborted();
      return {
        target,
        total: rows.length,
        instances: rows.slice(0, MAX_ITEMS).map(row => {
          const { id } = row;
          // On Kubernetes the instance ID is a ConfigMap name, not necessarily a hex ID.
          if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,252}$/.test(id)) {
            throw new Error('The Insights Agent returned an invalid gadget instance ID.');
          }
          const image = (row.gadgetConfig as { imageName?: unknown } | undefined)?.imageName;
          const status = (row.state as { status?: unknown } | undefined)?.status;
          return {
            id,
            image:
              typeof image === 'string' &&
              image.length <= 255 &&
              !image.includes('//') &&
              /^[a-zA-Z0-9][a-zA-Z0-9/:._-]*(?:@sha256:[a-f0-9]{64})?$/.test(image)
                ? image
                : undefined,
            status: status === 'StatusRunning' || status === 'StatusError' ? status : 'unknown',
          };
        }),
      };
    },
  },
];

/** Each Headlamp plugin has its own bundle; discovery happens synchronously on the shared window. */
export function registerInsightsTools(): () => void {
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  window.addEventListener(
    'headlamp.ai-tools.v1.collect',
    event => {
      const collect = (event as CustomEvent).detail;
      if (typeof collect === 'function') collect('insights', tools);
    },
    options
  );
  window.addEventListener(
    'headlamp.ai-navigation.v1.collect',
    event => {
      const collect = (event as CustomEvent).detail;
      if (typeof collect !== 'function') return;
      collect(GADGET_RUNNER_ROUTE, 'Insights gadget runner', [], { viewOnly: true });
      collect(GADGET_VIEW_ROUTE, 'Results for an existing local gadget view', ['instanceID'], {
        viewOnly: true,
      });
    },
    options
  );
  window.dispatchEvent(new Event('headlamp.ai-tools.v1.changed'));
  return () => {
    if (listeners.signal.aborted) return;
    listeners.abort();
    window.dispatchEvent(new Event('headlamp.ai-tools.v1.changed'));
  };
}
