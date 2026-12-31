// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { Icon } from '@iconify/react';
import { useTranslation } from '@kinvolk/headlamp-plugin/lib';
import { Box, Button, Typography } from '@mui/material';
import React from 'react';
import { usePreviewFeatures } from '../../hooks/usePreviewFeatures';
import { isPrivateApiServerHost } from '../../utils/azure/aksPrivateAccess';
import { isUpstreamUnreachable } from '../../utils/kubernetes/apiServerReachability';
import type { ClusterSettings } from '../../utils/shared/clusterSettings';
import { useClusterSettingsValue } from '../../utils/shared/clusterSettingsStore';
import BastionPickerDialog from './BastionPickerDialog';

/** The cluster fields this status reads from Headlamp's cluster list. */
interface PrivateClusterStatusProps {
  cluster?: { name?: string; server?: string } | null;
  error?: unknown;
  defaultStatus?: React.ReactNode;
}

/** Reads the private fact, ignoring Arc clusters, whose server is a local proxy. */
const selectPrivateFact = (settings: ClusterSettings): boolean | undefined =>
  settings.clusterType === 'aksarc' ? false : settings.privateApiServer;
const selectSubscription = (settings: ClusterSettings) =>
  settings.azureRegistration?.subscriptionId;
const selectResourceGroup = (settings: ClusterSettings) =>
  settings.azureRegistration?.resourceGroup;
const selectBastionName = (settings: ClusterSettings) => settings.bastion?.name;

function BastionStatusActions({ clusterName }: { clusterName: string }) {
  const subscriptionId = useClusterSettingsValue(clusterName, selectSubscription);
  const resourceGroup = useClusterSettingsValue(clusterName, selectResourceGroup);
  if (!subscriptionId || !resourceGroup) return null;
  return (
    <ScopedBastionActions
      key={JSON.stringify([subscriptionId, resourceGroup])}
      clusterName={clusterName}
      subscriptionId={subscriptionId}
      resourceGroup={resourceGroup}
    />
  );
}

/** Owns the open state so switching Azure resources also closes the picker. */
function ScopedBastionActions({
  clusterName,
  subscriptionId,
  resourceGroup,
}: {
  clusterName: string;
  subscriptionId: string;
  resourceGroup: string;
}) {
  const { t } = useTranslation();
  const bastionName = useClusterSettingsValue(clusterName, selectBastionName);
  const [open, setOpen] = React.useState(false);
  const close = React.useCallback(() => setOpen(false), []);
  return (
    <>
      {bastionName && (
        <Typography variant="body2">{t('via {{bastion}}', { bastion: bastionName })}</Typography>
      )}
      <Button size="small" onClick={() => setOpen(true)}>
        {t('Find Bastions')}
      </Button>
      {open && (
        <BastionPickerDialog
          clusterName={clusterName}
          subscriptionId={subscriptionId}
          resourceGroup={resourceGroup}
          onClose={close}
        />
      )}
    </>
  );
}

/**
 * Adds a lock to Headlamp's status for private AKS clusters. Replaces the
 * fallback status only when the cluster proxy reports a dial failure.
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
  const { bastionTunnel } = usePreviewFeatures();
  const fact = useClusterSettingsValue(cluster?.name ?? '', selectPrivateFact);

  if (!cluster?.name) {
    return null;
  }
  const isPrivate = fact ?? isPrivateApiServerHost(cluster.server);
  if (!isPrivate) {
    return null;
  }
  const privateLabel = t('Private cluster');
  const status = isUpstreamUnreachable(error) ? null : defaultStatus;
  const hasDefaultStatus = status !== null && status !== undefined;

  return (
    <Box display="flex" alignItems="center" gap={1} width="fit-content">
      <Box
        component="span"
        display="inline-flex"
        role={hasDefaultStatus ? 'img' : undefined}
        aria-label={hasDefaultStatus ? privateLabel : undefined}
        aria-hidden={hasDefaultStatus ? undefined : true}
        data-testid="private-cluster-lock"
      >
        <Icon icon="mdi:lock-outline" width={16} />
      </Box>
      {status ?? <Typography variant="body2">{privateLabel}</Typography>}
      {bastionTunnel && <BastionStatusActions key={cluster.name} clusterName={cluster.name} />}
    </Box>
  );
}
