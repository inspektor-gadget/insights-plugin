import { environments } from '@inspektor-gadget/ig-desktop/frontend';
import { useTheme } from '@mui/material/styles';
import { useEffect, useMemo, useState } from 'react';
import { useGadgetNamespace } from '../utils/plugin-config';
import { type IGTarget, subscribeConnectionStatus } from '../utils/shared-connection';
import { bridgeTheme } from '../utils/theme-bridge';

export function useIGTarget(cluster: string): IGTarget {
  const namespace = useGadgetNamespace(cluster);
  return useMemo(() => ({ cluster, namespace }), [cluster, namespace]);
}

export function useIGSetup(target: IGTarget): { connected: boolean; isDark: boolean } {
  const muiTheme = useTheme();
  const [connectedTarget, setConnectedTarget] = useState<IGTarget>();
  const clusterName = target.cluster;

  // Ensure the shared connection exists and subscribe to its status
  useEffect(() => {
    if (!target.cluster) return;
    return subscribeConnectionStatus(target, connected =>
      setConnectedTarget(connected ? target : undefined)
    );
  }, [target]);

  // Seed the cluster as an IG environment
  useEffect(() => {
    if (!clusterName) return;
    environments[clusterName] = {
      id: clusterName,
      name: clusterName,
      runtime: 'k8s',
      params: {},
    };
  }, [clusterName]);

  // Bridge MUI theme to IG CSS variables
  useEffect(() => {
    bridgeTheme(muiTheme);
  }, [muiTheme]);

  const isDark = muiTheme.palette?.mode === 'dark';

  return { connected: connectedTarget === target, isDark };
}
