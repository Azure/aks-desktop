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
}

/** Reads the private fact, ignoring Arc clusters, whose server is a local proxy. */
const selectPrivateFact = (settings: ClusterSettings): boolean | undefined =>
  settings.clusterType === 'aksarc' ? false : settings.privateApiServer;

/**
 * Cluster list status for private AKS clusters: a lock and "Private cluster".
 * Returns `null` for every other cluster so Headlamp shows its own status.
 *
 * Headlamp calls registered status callbacks as plain functions inside their own
 * component, so this must stay a plain function that calls its hooks first.
 */
export default function PrivateClusterStatus({
  cluster,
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
  return (
    <Box display="flex" alignItems="center" gap={1} width="fit-content">
      <Box component="span" display="inline-flex" aria-hidden data-testid="private-cluster-lock">
        <Icon icon="mdi:lock-outline" width={16} />
      </Box>
      <Typography variant="body2">{t('Private cluster')}</Typography>
    </Box>
  );
}
