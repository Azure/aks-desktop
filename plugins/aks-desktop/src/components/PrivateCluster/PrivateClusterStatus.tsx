// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { Icon } from '@iconify/react';
import { useTranslation } from '@kinvolk/headlamp-plugin/lib';
import { Box, Typography } from '@mui/material';
import React from 'react';
import { isPrivateApiServerHost } from '../../utils/azure/aksPrivateAccess';
import type { ClusterSettings } from '../../utils/shared/clusterSettings';
import { useClusterSettingsValue } from '../../utils/shared/clusterSettingsStore';

/** The cluster fields this status reads from Headlamp's cluster list. */
interface PrivateClusterStatusProps {
  cluster?: { name?: string; server?: string } | null;
  error?: unknown;
  defaultStatus?: React.ReactNode;
}

/** Reads the private fact, ignoring Arc clusters, whose server is a local proxy. */
const selectPrivateFact = (settings: ClusterSettings): boolean | undefined =>
  settings.clusterType === 'aksarc' ? false : settings.privateApiServer;

/**
 * Cluster list status for private AKS clusters. Adds a lock to Headlamp's own
 * status, except for an unreachable row, which gets the clearer private label.
 * Returns `null` for every other cluster so Headlamp shows its own status.
 *
 * Headlamp calls registered status callbacks as plain functions inside their own
 * component, so this must stay a plain function that calls its hooks first.
 */
export default function PrivateClusterStatus({
  cluster,
  error,
  defaultStatus,
}: PrivateClusterStatusProps): React.ReactElement | null {
  const { t } = useTranslation();
  const fact = useClusterSettingsValue(cluster?.name ?? '', selectPrivateFact);

  if (!cluster?.name) {
    return null;
  }
  const isPrivate = fact ?? isPrivateApiServerHost(cluster.server);
  if (!isPrivate) {
    return null;
  }
  const privateLabel = t('Private cluster');
  const status = isUnavailable(error) ? null : defaultStatus;

  return (
    <Box display="flex" alignItems="center" gap={1} width="fit-content">
      <Box
        component="span"
        display="inline-flex"
        role={status == null ? undefined : 'img'}
        aria-label={status == null ? undefined : privateLabel}
        aria-hidden={status == null ? true : undefined}
        data-testid="private-cluster-lock"
      >
        <Icon icon="mdi:lock-outline" width={16} />
      </Box>
      {status ?? <Typography variant="body2">{privateLabel}</Typography>}
    </Box>
  );
}

/** Whether Headlamp reports the proxy/network failure used by the pre-open flow. */
function isUnavailable(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const status = (error as { status?: unknown }).status;
  return status === 408 || status === 502 || status === 504;
}
