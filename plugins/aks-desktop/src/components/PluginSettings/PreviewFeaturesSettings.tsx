// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { useTranslation } from '@kinvolk/headlamp-plugin/lib';
import { Box, FormControlLabel, Switch, Typography } from '@mui/material';
import React from 'react';
import { usePreviewFeatures } from '../../hooks/usePreviewFeatures';
import { type PreviewFeaturesConfig, previewFeaturesStore } from './previewFeaturesStore';

export default function PreviewFeaturesSettings() {
  const { t } = useTranslation();
  const config = usePreviewFeatures();

  function handleToggle(key: keyof PreviewFeaturesConfig, checked: boolean) {
    previewFeaturesStore.update({ [key]: checked });
  }

  return (
    <Box sx={{ maxWidth: 600 }}>
      <Typography variant="h6">{t('Preview Features')}</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        {t(
          'Enable or disable features that are still in development. Preview features may change or be removed in future releases.'
        )}
      </Typography>

      <FormControlLabel
        control={
          <Switch
            checked={config.upgradeInsights}
            onChange={(_e, checked) => handleToggle('upgradeInsights', checked)}
          />
        }
        label={
          <Box>
            <Typography variant="body1">{t('Upgrade Insights')}</Typography>
            <Typography variant="body2" color="text.secondary">
              {t('Review AKS upgrade readiness using your Azure account. Never starts upgrades.')}
            </Typography>
          </Box>
        }
        sx={{ alignItems: 'flex-start', ml: 0, mt: 1 }}
      />
      <FormControlLabel
        control={
          <Switch
            checked={config.githubPipelines}
            onChange={(_e, checked) => handleToggle('githubPipelines', checked)}
          />
        }
        label={
          <Box>
            <Typography variant="body1">{t('GitHub Pipelines')}</Typography>
            <Typography variant="body2" color="text.secondary">
              {t('Enable GitHub-based deployment pipelines for AKS projects.')}
            </Typography>
          </Box>
        }
        sx={{ alignItems: 'flex-start', ml: 0, mt: 1 }}
      />
      <FormControlLabel
        control={
          <Switch
            checked={config.bastionTunnel}
            onChange={(_e, checked) => handleToggle('bastionTunnel', checked)}
          />
        }
        label={
          <Box>
            <Typography variant="body1">{t('Bastion discovery')}</Typography>
            <Typography variant="body2" color="text.secondary">
              {t(
                'Find and remember Azure Bastions for private AKS clusters. Does not connect through Bastion.'
              )}
            </Typography>
          </Box>
        }
        sx={{ alignItems: 'flex-start', ml: 0, mt: 1 }}
      />
    </Box>
  );
}
