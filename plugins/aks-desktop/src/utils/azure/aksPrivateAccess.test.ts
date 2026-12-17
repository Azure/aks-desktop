// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mockGetManagedClusterDetails = vi.hoisted(() => vi.fn());

vi.mock('./az-managed-clusters', () => ({
  getManagedClusterDetails: mockGetManagedClusterDetails,
}));

import { setClusterSettings } from '../shared/clusterSettings';
import {
  clearPrivateAccessCache,
  isPrivateApiServerHost,
  resolvePrivateAccess,
} from './aksPrivateAccess';

const PUBLIC_SERVER = 'https://aks-1-dns-abc123.hcp.eastus.azmk8s.io:443';
const PRIVATE_SERVER = 'https://aks-1-dns-abc123.4f1c.privatelink.eastus.azmk8s.io:443';
const SCOPE = { subscriptionId: 'sub-1', resourceGroup: 'rg-1' };

/** Builds the ARM detail shape for a cluster with the given private setting. */
const armCluster = (enablePrivateCluster?: boolean | null) => ({
  properties: { apiServerAccessProfile: { enablePrivateCluster } },
});

beforeEach(() => {
  mockGetManagedClusterDetails.mockReset();
  clearPrivateAccessCache();
});

afterEach(() => {
  localStorage.clear();
});

describe('isPrivateApiServerHost', () => {
  test.each([
    [PUBLIC_SERVER, false],
    ['https://10.0.0.4:443', false],
    ['https://privatelinkish.example.com', false],
    ['https://api.privatelink.example.com', false],
    ['https://aks-1.privatelink.usgovvirginia.cx.aks.containerservice.azure.us', true],
    ['https://aks-1.privatelink.chinaeast2.cx.prod.service.azk8s.cn', true],
    ['https://aks-1.privatelink.eastus.azmk8s.io.:443', true],
    [PRIVATE_SERVER, true],
    ['https://aks-1.sub.privatelink.westeurope.azmk8s.io', true],
    ['https://AKS-1.PrivateLink.eastus.azmk8s.io', true],
  ])('%s → %s', (server, expected) => {
    expect(isPrivateApiServerHost(server)).toBe(expected);
  });

  test.each([undefined, '', 'not a url', 42])('false for unusable server %s', server => {
    expect(isPrivateApiServerHost(server)).toBe(false);
  });
});

describe('resolvePrivateAccess', () => {
  test('a stored fact wins without an Azure read', async () => {
    setClusterSettings('aks-1', { privateApiServer: false, azureRegistration: SCOPE });
    await expect(
      resolvePrivateAccess({ clusterName: 'aks-1', server: PRIVATE_SERVER })
    ).resolves.toEqual({ isPrivate: false, source: 'settings' });

    setClusterSettings('aks-1', { privateApiServer: true });
    await expect(
      resolvePrivateAccess({ clusterName: 'aks-1', server: PUBLIC_SERVER })
    ).resolves.toEqual({ isPrivate: true, source: 'settings' });
    expect(mockGetManagedClusterDetails).not.toHaveBeenCalled();
  });

  test('a privatelink host is private without an Azure read', async () => {
    setClusterSettings('aks-1', { azureRegistration: SCOPE });
    await expect(
      resolvePrivateAccess({ clusterName: 'aks-1', server: PRIVATE_SERVER })
    ).resolves.toEqual({ isPrivate: true, source: 'hostname' });
    expect(mockGetManagedClusterDetails).not.toHaveBeenCalled();
  });

  test('ARM says private even when the kubeconfig uses a public FQDN', async () => {
    setClusterSettings('aks-1', { azureRegistration: SCOPE });
    mockGetManagedClusterDetails.mockResolvedValue(armCluster(true));
    const signal = new AbortController().signal;

    await expect(
      resolvePrivateAccess({ clusterName: 'aks-1', server: PUBLIC_SERVER, signal })
    ).resolves.toMatchObject({ isPrivate: true, source: 'arm', scope: expect.any(Object) });
    expect(mockGetManagedClusterDetails).toHaveBeenCalledWith(
      expect.objectContaining({
        subscriptionId: 'sub-1',
        resourceGroup: 'rg-1',
        clusterName: 'aks-1',
        signal,
      })
    );
  });

  test('ARM enablePrivateCluster false is public', async () => {
    setClusterSettings('aks-1', { azureRegistration: SCOPE });
    mockGetManagedClusterDetails.mockResolvedValue(armCluster(false));

    await expect(
      resolvePrivateAccess({ clusterName: 'aks-1', server: PUBLIC_SERVER })
    ).resolves.toMatchObject({ isPrivate: false, source: 'arm', scope: expect.any(Object) });
  });

  test.each([null, undefined])(
    'ARM enablePrivateCluster %s stays unknown and is not cached',
    async value => {
      setClusterSettings('aks-1', { azureRegistration: SCOPE });
      mockGetManagedClusterDetails.mockResolvedValue(armCluster(value));

      await expect(
        resolvePrivateAccess({ clusterName: 'aks-1', server: PUBLIC_SERVER })
      ).resolves.toEqual({ isPrivate: undefined, source: 'unknown' });
      await resolvePrivateAccess({ clusterName: 'aks-1', server: PUBLIC_SERVER });
      expect(mockGetManagedClusterDetails).toHaveBeenCalledTimes(2);
    }
  );

  test('does not reuse a cached answer after the cluster is registered from another scope', async () => {
    setClusterSettings('aks-1', { azureRegistration: SCOPE });
    mockGetManagedClusterDetails.mockResolvedValueOnce(armCluster(true));
    await resolvePrivateAccess({ clusterName: 'aks-1', server: PUBLIC_SERVER });

    setClusterSettings('aks-1', {
      azureRegistration: { subscriptionId: 'sub-2', resourceGroup: 'rg-2' },
    });
    mockGetManagedClusterDetails.mockResolvedValueOnce(armCluster(false));
    await expect(
      resolvePrivateAccess({ clusterName: 'aks-1', server: PUBLIC_SERVER })
    ).resolves.toMatchObject({ isPrivate: false, source: 'arm', scope: expect.any(Object) });
    expect(mockGetManagedClusterDetails).toHaveBeenCalledTimes(2);
  });

  test('caches the ARM answer for the session', async () => {
    setClusterSettings('aks-1', { azureRegistration: SCOPE });
    mockGetManagedClusterDetails.mockResolvedValue(armCluster(true));

    await resolvePrivateAccess({ clusterName: 'aks-1', server: PUBLIC_SERVER });
    await expect(
      resolvePrivateAccess({ clusterName: 'AKS-1', server: PUBLIC_SERVER })
    ).resolves.toMatchObject({ isPrivate: true, source: 'arm', scope: expect.any(Object) });
    expect(mockGetManagedClusterDetails).toHaveBeenCalledTimes(1);
  });

  test('unknown without an Azure scope, for Arc clusters, and when ARM fails', async () => {
    await expect(
      resolvePrivateAccess({ clusterName: 'kind-1', server: PUBLIC_SERVER })
    ).resolves.toEqual({ isPrivate: undefined, source: 'unknown' });

    setClusterSettings('arc-1', { clusterType: 'aksarc', azureRegistration: SCOPE });
    await expect(
      resolvePrivateAccess({ clusterName: 'arc-1', server: PRIVATE_SERVER })
    ).resolves.toEqual({ isPrivate: undefined, source: 'unknown' });
    expect(mockGetManagedClusterDetails).not.toHaveBeenCalled();

    setClusterSettings('aks-1', { azureRegistration: SCOPE });
    mockGetManagedClusterDetails.mockRejectedValue(new Error('Forbidden'));
    await expect(
      resolvePrivateAccess({ clusterName: 'aks-1', server: PUBLIC_SERVER })
    ).resolves.toEqual({ isPrivate: undefined, source: 'unknown' });
  });

  test('an aborted read rejects instead of answering unknown', async () => {
    setClusterSettings('aks-1', { azureRegistration: SCOPE });
    const controller = new AbortController();
    controller.abort();
    mockGetManagedClusterDetails.mockRejectedValue(new DOMException('aborted', 'AbortError'));

    await expect(
      resolvePrivateAccess({
        clusterName: 'aks-1',
        server: PUBLIC_SERVER,
        signal: controller.signal,
      })
    ).rejects.toThrow();
  });
});
