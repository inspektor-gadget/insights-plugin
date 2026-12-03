import { useTranslation } from '@kinvolk/headlamp-plugin/lib';
import { Box, CircularProgress, Typography } from '@mui/material';
import React from 'react';
import { useIGLanguageSync } from '../hooks/useIGLanguageSync';
import { useIGSetup } from '../hooks/useIGSetup';
import { useIGToastBridge } from '../hooks/useIGToastBridge';
import type { IGTarget } from '../utils/shared-connection';

interface IGPluginProviderProps {
  target: IGTarget;
  requireConnection?: boolean;
  children: React.ReactNode;
}

/** New commands need a connection; a run view can already have buffered output. */
export default function IGPluginProvider({
  target,
  requireConnection = true,
  children,
}: IGPluginProviderProps) {
  const { connected, isDark } = useIGSetup(target);
  const { t } = useTranslation();

  // Mirror Headlamp's language into the embedded IG Desktop UI so its strings
  // localize alongside the host. IG Desktop keeps its own i18next instance and
  // bundled catalogs — only the active language is synced from the host.
  useIGLanguageSync();

  // Forward toasts emitted by the embedded IG Desktop UI into Headlamp's
  // snackbar (IG Desktop's in-app ToastContainer is not mounted in
  // library mode).
  useIGToastBridge();

  if (!connected && requireConnection) {
    return (
      <Box
        sx={{ display: 'flex', alignItems: 'center', gap: 1, p: 3 }}
        role="status"
        aria-live="polite"
      >
        <CircularProgress size={20} />
        <Typography variant="body2" color="textSecondary">
          {t('Connecting to Insights Agent...')}
        </Typography>
      </Box>
    );
  }

  return (
    <div className={isDark ? 'dark' : undefined} style={{ display: 'contents' }}>
      {children}
    </div>
  );
}
