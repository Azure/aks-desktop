// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { ConfigStore } from '@kinvolk/headlamp-plugin/lib';

export interface PreviewFeaturesConfig {
  githubPipelines: boolean;
  upgradeInsights?: boolean;
  bastionTunnel?: boolean;
}

export const PREVIEW_FEATURES_DEFAULTS: PreviewFeaturesConfig = {
  githubPipelines: false,
  upgradeInsights: false,
  bastionTunnel: false,
};

export const previewFeaturesStore = new ConfigStore<PreviewFeaturesConfig>('aks-desktop');
