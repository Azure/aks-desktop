// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { useTranslation } from '@kinvolk/headlamp-plugin/lib';
import { MenuItem } from '@mui/material';
import React from 'react';
import { usePreviewFeatures } from '../../hooks/usePreviewFeatures';
import { type ClusterSettings, forgetBastion } from '../../utils/shared/clusterSettings';
import { useClusterSettingsValue } from '../../utils/shared/clusterSettingsStore';

interface ForgetBastionMenuItemProps {
  cluster?: { name?: string } | null;
  handleMenuClose: () => void;
}

const selectHasBastion = (settings: ClusterSettings) =>
  settings.clusterType !== 'aksarc' && Boolean(settings.bastion?.id);

/** Row action for saved managed-cluster choices, shown only when the preview is on. */
export default function ForgetBastionMenuItem({
  cluster,
  handleMenuClose,
}: ForgetBastionMenuItemProps) {
  const { t } = useTranslation();
  const { bastionTunnel } = usePreviewFeatures();
  const name = cluster?.name;
  const hasBastion = useClusterSettingsValue(bastionTunnel ? name ?? '' : '', selectHasBastion);
  if (!bastionTunnel || !name || !hasBastion) return null;
  return (
    <MenuItem
      onClick={() => {
        forgetBastion(name);
        handleMenuClose();
      }}
    >
      {t('Forget Bastion')}
    </MenuItem>
  );
}
