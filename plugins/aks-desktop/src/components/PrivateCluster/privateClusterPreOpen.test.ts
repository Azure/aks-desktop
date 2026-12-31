// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mockProbe = vi.hoisted(() => vi.fn());
const mockClusterRequest = vi.hoisted(() => vi.fn());
const mockGetManagedClusterDetails = vi.hoisted(() => vi.fn());
const mockGetPluginTranslation = vi.hoisted(() => vi.fn());

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  ApiProxy: { clusterRequest: mockClusterRequest },
  getPluginTranslation: mockGetPluginTranslation,
}));
vi.mock('../../utils/kubernetes/apiServerReachability', () => ({
  probeApiServer: mockProbe,
}));
vi.mock('../../utils/azure/az-managed-clusters', () => ({
  getManagedClusterDetails: mockGetManagedClusterDetails,
}));

import { clearPrivateAccessCache } from '../../utils/azure/aksPrivateAccess';
import { getClusterSettings, setClusterSettings } from '../../utils/shared/clusterSettings';
import { privateClusterPreOpenHook } from './privateClusterPreOpen';

const PUBLIC_SERVER = 'https://aks-1-dns-abc123.hcp.eastus.azmk8s.io:443';
const PRIVATE_SERVER = 'https://aks-1-dns-abc123.4f1c.privatelink.eastus.azmk8s.io:443';
const SCOPE = { subscriptionId: 'sub-1', resourceGroup: 'rg-1' };
const MESSAGE =
  "“aks-1” has a private API server, so AKS desktop can't reach it from this network. " +
  'Connect from a network that can reach it.';
const LOCALIZED_MESSAGE =
  '„aks-1“ hat einen privaten API-Server, daher kann AKS Desktop ihn aus diesem Netzwerk nicht erreichen.';

/** Opens `aks-1` (or `cluster`) through the hook with the given kubeconfig server. */
const open = (server: string, cluster = 'aks-1') =>
  privateClusterPreOpenHook({ cluster, clusterConf: { server } });

beforeEach(() => {
  vi.clearAllMocks();
  clearPrivateAccessCache();
  mockProbe.mockResolvedValue('unreachable');
  mockGetPluginTranslation.mockResolvedValue((key: string, options?: Record<string, unknown>) =>
    key.replace('{{cluster}}', String(options?.cluster ?? ''))
  );
});

afterEach(() => {
  localStorage.clear();
});

describe('privateClusterPreOpenHook with the reachability probe', () => {
  beforeEach(async () => {
    const { probeApiServer } = await vi.importActual<
      typeof import('../../utils/kubernetes/apiServerReachability')
    >('../../utils/kubernetes/apiServerReachability');
    mockProbe.mockImplementation(probeApiServer);
  });

  test('shows the private message for an immediate dial failure and allows retry after recovery', async () => {
    setClusterSettings('aks-1', { privateApiServer: true });
    mockClusterRequest
      .mockRejectedValueOnce(
        Object.assign(new Error(), { status: 502, code: 'upstream_unreachable' })
      )
      .mockResolvedValueOnce({ gitVersion: 'v1.32.0' });

    await expect(open(PUBLIC_SERVER)).rejects.toThrow(MESSAGE);
    await expect(open(PUBLIC_SERVER)).resolves.toBeUndefined();
    expect(mockClusterRequest).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['uncoded 502', Object.assign(new Error(), { status: 502 })],
    ['401', Object.assign(new Error('Unauthorized'), { status: 401 })],
    ['403', Object.assign(new Error('Forbidden'), { status: 403 })],
    ['TLS', Object.assign(new Error('TLS handshake failed'), { status: 502 })],
    ['credentials', Object.assign(new Error('Credential plugin failed'), { status: 502 })],
    ['unknown code', Object.assign(new Error(), { status: 502, code: 'other_failure' })],
    ['unknown error', new TypeError('Failed to fetch')],
  ])('leaves a %s failure to Headlamp', async (_label, error) => {
    setClusterSettings('aks-1', { privateApiServer: true });
    mockClusterRequest.mockRejectedValueOnce(error);

    await expect(open(PUBLIC_SERVER)).resolves.toBeUndefined();
    expect(mockGetPluginTranslation).not.toHaveBeenCalled();
  });
});

describe('privateClusterPreOpenHook', () => {
  test('shows the plugin-translated message for a known private cluster', async () => {
    setClusterSettings('aks-1', { privateApiServer: true, azureRegistration: SCOPE });
    mockGetPluginTranslation.mockResolvedValue(() => LOCALIZED_MESSAGE);

    await expect(open(PUBLIC_SERVER)).rejects.toThrow(LOCALIZED_MESSAGE);
    expect(mockGetPluginTranslation).toHaveBeenCalledWith('aks-desktop');
    expect(mockProbe).toHaveBeenCalledWith('aks-1', undefined);
    expect(mockGetManagedClusterDetails).not.toHaveBeenCalled();
  });

  test('shows the private message for an unreachable privatelink cluster added by hand', async () => {
    await expect(open(PRIVATE_SERVER)).rejects.toThrow(MESSAGE);
  });

  test('confirms an unknown registered cluster through ARM and stores the fact', async () => {
    setClusterSettings('aks-1', { azureRegistration: SCOPE });
    mockGetManagedClusterDetails.mockResolvedValue({
      properties: { apiServerAccessProfile: { enablePrivateCluster: true } },
    });

    await expect(open(PUBLIC_SERVER)).rejects.toThrow(MESSAGE);
    expect(getClusterSettings('aks-1')).toEqual({
      azureRegistration: SCOPE,
      privateApiServer: true,
    });
  });

  test('stores a public ARM answer and leaves the error to Headlamp', async () => {
    setClusterSettings('aks-1', { azureRegistration: SCOPE });
    mockGetManagedClusterDetails.mockResolvedValue({
      properties: { apiServerAccessProfile: { enablePrivateCluster: false } },
    });

    await expect(open(PUBLIC_SERVER)).resolves.toBeUndefined();
    expect(getClusterSettings('aks-1').privateApiServer).toBe(false);
  });

  test('stores nothing when ARM does not say', async () => {
    setClusterSettings('aks-1', { azureRegistration: SCOPE });
    mockGetManagedClusterDetails.mockResolvedValue({
      properties: { apiServerAccessProfile: null },
    });

    await expect(open(PUBLIC_SERVER)).resolves.toBeUndefined();
    expect(getClusterSettings('aks-1').privateApiServer).toBeUndefined();
  });

  test('a fact stored while ARM was answering wins over the late ARM answer', async () => {
    setClusterSettings('aks-1', { azureRegistration: SCOPE });
    mockGetManagedClusterDetails.mockImplementation(async () => {
      // Re-registration finished while the ARM read was in flight.
      setClusterSettings('aks-1', { azureRegistration: SCOPE, privateApiServer: false });
      return { properties: { apiServerAccessProfile: { enablePrivateCluster: true } } };
    });

    await expect(open(PUBLIC_SERVER)).resolves.toBeUndefined();
    expect(getClusterSettings('aks-1').privateApiServer).toBe(false);
  });

  test('a late ARM answer is not stored after the cluster moved to another scope', async () => {
    setClusterSettings('aks-1', { azureRegistration: SCOPE });
    const otherScope = { subscriptionId: 'sub-2', resourceGroup: 'rg-2' };
    mockGetManagedClusterDetails.mockImplementation(async () => {
      setClusterSettings('aks-1', { azureRegistration: otherScope });
      return { properties: { apiServerAccessProfile: { enablePrivateCluster: true } } };
    });

    await expect(open(PUBLIC_SERVER)).resolves.toBeUndefined();
    expect(getClusterSettings('aks-1')).toEqual({ azureRegistration: otherScope });
  });

  test('keeps Headlamp errors for auth and other API failures', async () => {
    setClusterSettings('aks-1', { privateApiServer: true });
    mockProbe.mockResolvedValue('error');

    await expect(open(PRIVATE_SERVER)).resolves.toBeUndefined();
  });

  test('opens a reachable private cluster without an Azure read', async () => {
    setClusterSettings('aks-1', { azureRegistration: SCOPE });
    mockProbe.mockResolvedValue('reachable');

    await expect(open(PRIVATE_SERVER)).resolves.toBeUndefined();
    expect(mockGetManagedClusterDetails).not.toHaveBeenCalled();
    expect(getClusterSettings('aks-1').privateApiServer).toBeUndefined();
  });

  test.each([
    ['confirmed public', 'aks-1', PRIVATE_SERVER, { privateApiServer: false }],
    ['unregistered public', 'kind-1', PUBLIC_SERVER, undefined],
    ['AKS Hybrid & Edge', 'arc-1', PRIVATE_SERVER, { clusterType: 'aksarc' as const, ...SCOPE }],
  ])('leaves a %s cluster untouched', async (_label, cluster, server, settings) => {
    if (settings) {
      setClusterSettings(cluster, settings);
    }

    await expect(open(server, cluster)).resolves.toBeUndefined();
    expect(mockProbe).not.toHaveBeenCalled();
    expect(mockGetManagedClusterDetails).not.toHaveBeenCalled();
  });

  test('does nothing without a cluster', async () => {
    await expect(
      privateClusterPreOpenHook({ cluster: '', clusterConf: {} })
    ).resolves.toBeUndefined();
    expect(mockProbe).not.toHaveBeenCalled();
  });

  test('passes cancellation to the reachability check', async () => {
    setClusterSettings('aks-1', { privateApiServer: true });
    const signal = new AbortController().signal;

    await expect(
      privateClusterPreOpenHook({
        cluster: 'aks-1',
        clusterConf: { server: PRIVATE_SERVER },
        signal,
      })
    ).rejects.toThrow(MESSAGE);
    expect(mockProbe).toHaveBeenCalledWith('aks-1', signal);
  });
});
