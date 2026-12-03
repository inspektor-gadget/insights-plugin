import { Icon } from '@iconify/react';
import type {
  GadgetInfo,
  GadgetInstanceData,
  GadgetParam,
} from '@inspektor-gadget/ig-desktop/frontend';
import { instances } from '@inspektor-gadget/ig-desktop/frontend';
import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { useTranslation } from '@kinvolk/headlamp-plugin/lib';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  Paper,
  TextField,
  Typography,
} from '@mui/material';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useHistory } from 'react-router-dom';
import { useIGTarget } from '../hooks/useIGSetup';
import { getInstanceTarget, type IGTarget, requestTarget } from '../utils/shared-connection';
import DeploymentBanner from './DeploymentBanner';
import IGPluginProvider from './IGPluginProvider';

/** Parameter form for a gadget's configurable params */
function ParamForm({
  params,
  values,
  onChange,
}: {
  params: GadgetParam[];
  values: Record<string, string>;
  onChange: (key: string, value: string) => void;
}) {
  const { t } = useTranslation();
  // Filter to user-facing params (skip internal/hidden ones)
  const userParams = params.filter(p => {
    const tags = p.tags || [];
    return !tags.includes('hidden');
  });

  if (userParams.length === 0) {
    return (
      <Typography variant="body2" color="textSecondary">
        {t('This gadget has no configurable parameters.')}
      </Typography>
    );
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      {userParams.map(param => (
        <TextField
          key={param.key}
          label={param.title || param.key}
          helperText={param.description}
          value={values[param.key] || param.defaultValue || ''}
          onChange={e => onChange(param.key, e.target.value)}
          size="small"
          fullWidth
          placeholder={param.defaultValue || ''}
        />
      ))}
    </Box>
  );
}

/** Include old namespaces so a settings change can't strand a running gadget. */
function RunningInstances({ clusterName }: { clusterName: string }) {
  const { t } = useTranslation();
  const history = useHistory();
  const instanceList = Object.entries(instances as Record<string, GadgetInstanceData>).filter(
    ([id]) => getInstanceTarget(id)?.cluster === clusterName
  );

  if (instanceList.length === 0) return null;

  return (
    <Box sx={{ mt: 3 }}>
      <Typography variant="subtitle2" gutterBottom>
        {t('Running Instances')}
      </Typography>
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
        {instanceList.map(([id, inst]) => {
          const displayName = inst.name || inst.gadgetInfo?.imageName || id;
          const state = inst.running ? t('Running') : t('Stopped');
          const activate = () => history.push(`/c/${encodeURIComponent(clusterName)}/ig/instance/${id}`);
          return (
            <Paper
              key={id}
              variant="outlined"
              role="button"
              tabIndex={0}
              aria-label={`${displayName} — ${state}`}
              onClick={activate}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  activate();
                }
              }}
              sx={{
                p: 1.5,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                cursor: 'pointer',
                '&:hover': { bgcolor: 'action.hover' },
                '&:focus-visible': {
                  outline: 'none',
                  boxShadow: theme => `0 0 0 2px ${theme.palette.primary.main}`,
                },
              }}
            >
              <Box>
                <Typography variant="body2" fontWeight={500}>
                  {displayName}
                </Typography>
                <Typography variant="caption" color="textSecondary">
                  {getInstanceTarget(id)?.namespace} &middot; {state} &middot;{' '}
                  {t('{{count}} events', { count: inst.eventCount ?? 0 })}
                </Typography>
              </Box>
              <Chip size="small" color={inst.running ? 'success' : 'default'} label={state} />
            </Paper>
          );
        })}
      </Box>
    </Box>
  );
}

export default function GadgetRunnerPage() {
  const target = useIGTarget(K8s.useCluster() || '');
  return <Runner key={JSON.stringify(target)} target={target} />;
}

function Runner({ target }: { target: IGTarget }) {
  const { t } = useTranslation();
  const history = useHistory();

  const [image, setImage] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [gadgetInfo, setGadgetInfo] = useState<GadgetInfo | null>(null);
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [running, setRunning] = useState(false);

  const clusterName = target.cluster;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const fetchGadgetInfo = useCallback(async () => {
    if (!image.trim()) return;
    setLoading(true);
    setError(null);
    setGadgetInfo(null);
    setParamValues({});

    try {
      const res = await requestTarget(target, {
        cmd: 'getGadgetInfo',
        data: { url: image.trim() },
      });
      setGadgetInfo(res);
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setLoading(false);
    }
  }, [image, target]);

  const runGadget = useCallback(async () => {
    if (!gadgetInfo) return;
    setRunning(true);
    setError(null);

    try {
      const instanceId = `ig-${crypto.getRandomValues(new Uint32Array(2)).join('-')}`;
      // Build params: only include non-empty values that differ from defaults
      const params: Record<string, string> = {};
      for (const [key, value] of Object.entries(paramValues)) {
        if (value.trim()) {
          params[key] = value.trim();
        }
      }

      const res = await requestTarget(target, {
        cmd: 'runGadget',
        data: { image: image.trim(), params, id: instanceId },
      });

      if (mounted.current) history.push(`/c/${encodeURIComponent(clusterName)}/ig/instance/${res.id}`);
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setRunning(false);
    }
  }, [gadgetInfo, image, target, clusterName, paramValues, history]);

  const handleParamChange = useCallback((key: string, value: string) => {
    setParamValues(prev => ({ ...prev, [key]: value }));
  }, []);

  const gadgetParams = gadgetInfo?.params || [];

  return (
    <>
      <Box sx={{ maxWidth: 800, mx: 'auto', px: 2, pt: 2 }}>
        <DeploymentBanner target={target} />
      </Box>
      <IGPluginProvider target={target}>
        <Box sx={{ maxWidth: 800, mx: 'auto', p: 2 }}>
          <Typography variant="h5" gutterBottom>
            {t('Run Gadget')}
          </Typography>
          <Typography variant="body2" color="textSecondary" sx={{ mb: 3 }}>
            {t('Enter a gadget image URL to inspect your cluster with Insights Agent.')}
          </Typography>

          {/* Image input */}
          <Box sx={{ display: 'flex', gap: 1, mb: 2 }}>
            <TextField
              label={t('Gadget Image')}
              placeholder="ghcr.io/inspektor-gadget/gadget/trace_exec:latest"
              value={image}
              onChange={e => setImage(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') fetchGadgetInfo();
              }}
              fullWidth
              size="small"
            />
            <Button
              variant="contained"
              onClick={fetchGadgetInfo}
              disabled={!image.trim() || loading}
              sx={{ whiteSpace: 'nowrap' }}
            >
              {loading ? <CircularProgress size={20} /> : t('Load Info')}
            </Button>
          </Box>

          {error && (
            <Alert severity="error" sx={{ mb: 2 }}>
              {error}
            </Alert>
          )}

          {/* Gadget info + params */}
          {gadgetInfo && (
            <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 2 }}>
                <Icon icon="mdi:bug-outline" width={20} aria-hidden="true" />
                <Typography variant="subtitle1" fontWeight={600}>
                  {gadgetInfo.imageName || image}
                </Typography>
              </Box>

              {/* Datasources info */}
              {(gadgetInfo.datasources || gadgetInfo.dataSources) && (
                <Box sx={{ mb: 2 }}>
                  <Typography variant="caption" color="textSecondary">
                    {t('Datasources:')}{' '}
                    {(gadgetInfo.datasources || gadgetInfo.dataSources || [])
                      .map(ds => ds.name)
                      .join(', ')}
                  </Typography>
                </Box>
              )}

              <Divider sx={{ my: 1.5 }} />

              {/* Parameters */}
              <Typography variant="subtitle2" gutterBottom>
                {t('Parameters')}
              </Typography>
              <ParamForm params={gadgetParams} values={paramValues} onChange={handleParamChange} />

              <Box sx={{ mt: 3, display: 'flex', justifyContent: 'flex-end' }}>
                <Button
                  variant="contained"
                  color="primary"
                  onClick={runGadget}
                  disabled={running}
                  startIcon={
                    running ? (
                      <CircularProgress size={16} />
                    ) : (
                      <Icon icon="mdi:play" aria-hidden="true" />
                    )
                  }
                >
                  {running ? t('Starting...') : t('Run Gadget')}
                </Button>
              </Box>
            </Paper>
          )}
        </Box>
      </IGPluginProvider>
      <Box sx={{ maxWidth: 800, mx: 'auto', px: 2 }}>
        <RunningInstances clusterName={clusterName} />
      </Box>
    </>
  );
}
