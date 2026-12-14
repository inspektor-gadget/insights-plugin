import { afterEach, describe, expect, it, vi } from 'vitest';
import { type FrontendTool, registerInsightsTools } from './frontend-tools';
import { getInstanceTarget, listInstances } from './utils/shared-connection';

vi.mock('@inspektor-gadget/ig-desktop/frontend', () => ({
  instances: { localA: {}, localB: {}, otherNamespace: {} },
}));
vi.mock('./utils/plugin-config', () => ({ getGadgetNamespace: () => 'ig-system' }));
vi.mock('./utils/shared-connection', () => ({
  getInstanceTarget: vi.fn(),
  listInstances: vi.fn(),
}));

function collectTools() {
  const tools = new Map<string, FrontendTool>();
  window.dispatchEvent(
    new CustomEvent('headlamp.ai-tools.v1.collect', {
      detail: (owner: string, entries: readonly FrontendTool[]) => {
        entries.forEach(entry => tools.set(`${owner}.${entry.name}`, entry));
      },
    })
  );
  return tools;
}

function collectRoutes() {
  const routes: Record<string, readonly string[]> = {};
  window.dispatchEvent(
    new CustomEvent('headlamp.ai-navigation.v1.collect', {
      detail: (name: string, _description: string, params: readonly string[]) => {
        routes[name] = params;
      },
    })
  );
  return routes;
}

const context = {
  clusters: ['a', 'b'],
  selectedClusters: ['a'],
  signal: new AbortController().signal,
};
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  vi.resetAllMocks();
});

describe('Insights frontend tools', () => {
  it('lets an assistant loaded first discover additions and disposal synchronously', () => {
    const snapshots: string[][] = [];
    const changed = () =>
      snapshots.push([...collectTools().keys(), ...Object.keys(collectRoutes())]);
    window.addEventListener('headlamp.ai-tools.v1.changed', changed);
    try {
      dispose = registerInsightsTools();
      dispose();
      expect(snapshots).toEqual([
        ['insights.ig_get_context', 'insights.ig_list_instances', 'ig-runner', 'ig-gadget-view'],
        [],
      ]);
    } finally {
      window.removeEventListener('headlamp.ai-tools.v1.changed', changed);
    }
  });

  it('requires no assistant at startup and supplies stable handlers when one loads later', () => {
    dispose = registerInsightsTools();
    const tool = collectTools().get('insights.ig_list_instances');
    expect(tool).toBeDefined();
    expect(collectTools().get('insights.ig_list_instances')).toBe(tool);
    expect(collectRoutes()).toEqual({ 'ig-runner': [], 'ig-gadget-view': ['instanceID'] });
    expect(listInstances).not.toHaveBeenCalled();
  });

  it('reports the approved target separately from the UI selection and links only its local views', async () => {
    vi.mocked(getInstanceTarget).mockImplementation(id => ({
      cluster: id === 'localA' ? 'a' : 'b',
      namespace: id === 'otherNamespace' ? 'old-agent' : 'ig-system',
    }));
    dispose = registerInsightsTools();
    const tool = collectTools().get('insights.ig_get_context')!;
    const result = await tool.execute({ cluster: 'b' }, context);
    expect(result).toMatchObject({
      target: { cluster: 'b', namespace: 'ig-system' },
      targetSelected: false,
      configuredClusters: ['a', 'b'],
      selectedClusters: ['a'],
      runner: { route: 'ig-runner', cluster: 'b' },
      localViews: [{ route: 'ig-gadget-view', cluster: 'b', params: { instanceID: 'localB' } }],
    });
    expect(listInstances).not.toHaveBeenCalled();
  });

  it('discovers clusters without choosing a target or querying an agent', async () => {
    dispose = registerInsightsTools();
    const tool = collectTools().get('insights.ig_get_context')!;
    const result = await tool.execute({}, context);
    expect(result).toMatchObject({
      configuredClusters: ['a', 'b'],
      selectedClusters: ['a'],
      capabilities: { capture: false, readTelemetry: false },
    });
    expect(result).not.toHaveProperty('target');
    expect(listInstances).not.toHaveBeenCalled();
  });

  it('requires an explicit target for listing and rejects out-of-scope targets and namespace overrides', async () => {
    dispose = registerInsightsTools();
    const tools = collectTools();
    await expect(tools.get('insights.ig_list_instances')!.execute({}, context)).rejects.toThrow();
    for (const tool of tools.values()) {
      for (const args of [{ cluster: 'elsewhere' }, { cluster: 'a', namespace: 'other' }]) {
        await expect(async () => tool.execute(args, context)).rejects.toThrow();
      }
    }
    expect(listInstances).not.toHaveBeenCalled();
  });

  it('lists only bounded metadata, never credentials, messages, telemetry, or phantom view links', async () => {
    const raw = {
      id: 'ig-trace-abc123',
      gadgetConfig: { imageName: 'registry.example/trace:v1', paramValues: { token: 'secret' } },
      state: { status: 'StatusError', message: 'secret' },
      tags: ['secret'],
      events: [{ payload: 'secret' }],
    };
    vi.mocked(listInstances).mockResolvedValue(Array(100).fill(raw));
    dispose = registerInsightsTools();
    const tool = collectTools().get('insights.ig_list_instances')!;
    const result = await tool.execute({ cluster: 'b' }, context);
    expect(listInstances).toHaveBeenCalledWith(
      { cluster: 'b', namespace: 'ig-system' },
      context.signal
    );
    expect(result).toEqual({
      target: { cluster: 'b', namespace: 'ig-system' },
      total: 100,
      instances: Array(20).fill({
        id: 'ig-trace-abc123',
        image: 'registry.example/trace:v1',
        status: 'StatusError',
      }),
    });
    vi.mocked(listInstances).mockResolvedValueOnce([
      {
        id: 'ig-trace',
        gadgetConfig: { imageName: 'https://user:secret@registry.example/image' },
        state: { status: 'untrusted status with secret details' },
      },
    ]);
    expect(await tool.execute({ cluster: 'b' }, context)).toMatchObject({
      instances: [{ id: 'ig-trace', image: undefined, status: 'unknown' }],
    });
  });

  it('does not disclose transport error bodies or a response delivered after cancellation', async () => {
    dispose = registerInsightsTools();
    const tool = collectTools().get('insights.ig_list_instances')!;
    vi.mocked(listInstances).mockRejectedValueOnce(new Error('secret response body'));
    await expect(tool.execute({ cluster: 'a' }, context)).rejects.toThrow(
      /^Could not list gadget instances\. Check agent availability and cluster access\.$/
    );
    const controller = new AbortController();
    vi.mocked(listInstances).mockImplementationOnce(async () => {
      controller.abort();
      return [];
    });
    await expect(
      tool.execute({ cluster: 'a' }, { ...context, signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
