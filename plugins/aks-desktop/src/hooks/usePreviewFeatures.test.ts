// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@kinvolk/headlamp-plugin/lib', () => {
  let storedConfig: Record<string, unknown> = {};
  return {
    ConfigStore: class {
      useConfig() {
        return () => storedConfig;
      }
      _setForTest(config: Record<string, unknown>) {
        storedConfig = config;
      }
    },
  };
});

import { previewFeaturesStore } from '../components/PluginSettings/previewFeaturesStore';
import { usePreviewFeatures } from './usePreviewFeatures';

const mockStore = previewFeaturesStore as unknown as {
  _setForTest: (config: Record<string, unknown>) => void;
};

describe('usePreviewFeatures', () => {
  beforeEach(() => {
    mockStore._setForTest({});
  });

  it('returns defaults when store is empty', () => {
    const { result } = renderHook(() => usePreviewFeatures());

    expect(result.current).toEqual({
      githubPipelines: false,
      upgradeInsights: false,
      bastionTunnel: false,
    });
  });

  it('returns stored values when present', () => {
    mockStore._setForTest({ githubPipelines: true });

    const { result } = renderHook(() => usePreviewFeatures());

    expect(result.current).toEqual({
      githubPipelines: true,
      upgradeInsights: false,
      bastionTunnel: false,
    });
  });

  it('enables Upgrade Insights independently of GitHub Pipelines', () => {
    mockStore._setForTest({ upgradeInsights: true });
    const { result } = renderHook(() => usePreviewFeatures());
    expect(result.current).toEqual({
      githubPipelines: false,
      upgradeInsights: true,
      bastionTunnel: false,
    });
  });

  it('enables Bastion discovery without enabling other preview features', () => {
    mockStore._setForTest({ bastionTunnel: true });
    const { result } = renderHook(() => usePreviewFeatures());
    expect(result.current).toEqual({
      githubPipelines: false,
      upgradeInsights: false,
      bastionTunnel: true,
    });
  });
});
