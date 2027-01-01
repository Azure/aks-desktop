// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getClusterSettings: vi.fn(),
  getClusters: vi.fn(),
  getConnectedClusters: vi.fn(),
  getSubscriptions: vi.fn(),
  setClusterSettings: vi.fn(),
  withVerifiedCliCapabilityAccess: vi.fn(),
}));

vi.mock('./az-clusters', () => ({
  getClusters: mocks.getClusters,
  getConnectedClusters: mocks.getConnectedClusters,
}));
vi.mock('./az-subscriptions', () => ({ getSubscriptions: mocks.getSubscriptions }));
vi.mock('./az-cli-core', () => ({
  withVerifiedCliCapabilityAccess: mocks.withVerifiedCliCapabilityAccess,
}));
vi.mock('../shared/clusterSettings', () => ({
  getClusterSettings: mocks.getClusterSettings,
  setClusterSettings: mocks.setClusterSettings,
}));

import {
  getAKSClusters,
  getSubscriptions,
  reconcileRegisteredClusterNames,
  registerAKSCluster,
} from './aks';

const desktopRegisterAKSCluster = vi.fn();
const registerClusterCapability = vi.fn(
  (
    provider: string,
    options: {
      subscriptionId: string;
      resourceGroup: string;
      clusterName: string;
      isAzureRBACEnabled: boolean;
      managedNamespace?: string;
      clusterType?: 'aks' | 'aksarc';
    }
  ) => {
    if (provider !== 'azure') {
      return Promise.resolve({ success: false, message: 'unsupported provider' });
    }
    return desktopRegisterAKSCluster(
      options.subscriptionId,
      options.resourceGroup,
      options.clusterName,
      options.isAzureRBACEnabled,
      options.managedNamespace,
      options.clusterType
    );
  }
);
const successResult = { success: true, message: 'registered' };

describe('Azure AKS utilities', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getClusterSettings.mockReturnValue({ allowedNamespaces: ['existing'] });
    mocks.getConnectedClusters.mockResolvedValue({ clusters: [] });
    mocks.withVerifiedCliCapabilityAccess.mockImplementation(
      async (_subscriptionId: string, operation: () => Promise<unknown>) => ({
        verified: true,
        value: await operation(),
      })
    );
    vi.stubGlobal('registerCluster', registerClusterCapability);
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    reconcileRegisteredClusterNames(desktopRegisterAKSCluster.mock.calls.map(call => call[2]));
    reconcileRegisteredClusterNames([]);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('maps subscriptions and supplies legacy fallbacks', async () => {
    mocks.getSubscriptions.mockResolvedValue([
      {
        id: 'sub-1',
        name: 'Primary',
        status: 'Enabled',
        tenant: 'tenant-1',
        tenantName: 'Primary tenant',
      },
      { id: 'sub-2', name: 'Guest', tenant: 'tenant-2' },
    ]);

    await expect(getSubscriptions()).resolves.toEqual({
      success: true,
      message: 'Subscriptions retrieved successfully',
      subscriptions: [
        {
          id: 'sub-1',
          name: 'Primary',
          state: 'Enabled',
          tenantId: 'tenant-1',
          tenantName: 'Primary tenant',
          isDefault: false,
        },
        {
          id: 'sub-2',
          name: 'Guest',
          state: 'Unknown',
          tenantId: 'tenant-2',
          tenantName: 'tenant-2',
          isDefault: false,
        },
      ],
    });
    expect(mocks.getSubscriptions).toHaveBeenCalledWith(false);
  });

  test('requests refreshed Azure subscriptions when required', async () => {
    mocks.getSubscriptions.mockResolvedValue([]);

    await expect(getSubscriptions(true)).resolves.toMatchObject({ success: true });

    expect(mocks.getSubscriptions).toHaveBeenCalledWith(true);
  });

  test.each([
    [new Error('subscription failure'), 'subscription failure'],
    ['subscription failure', 'Unknown error'],
  ])('reports subscription errors without throwing', async (error, message) => {
    mocks.getSubscriptions.mockRejectedValue(error);

    await expect(getSubscriptions()).resolves.toEqual({ success: false, message });
  });

  test('maps clusters and detects Azure RBAC configuration', async () => {
    mocks.getClusters.mockResolvedValue([
      {
        name: 'cluster-1',
        resourceGroup: 'rg-1',
        location: 'eastus',
        version: '1.32.0',
        status: 'Succeeded',
        aadProfile: { enableAzureRbac: true },
      },
      {
        name: 'cluster-2',
        resourceGroup: 'rg-2',
        location: 'westus',
        version: '1.31.0',
        status: 'Updating',
        aadProfile: { enableAzureRbac: false },
      },
      {
        name: 'cluster-3',
        resourceGroup: 'rg-3',
        location: 'centralus',
        version: '1.30.0',
        status: 'Succeeded',
        aadProfile: null,
      },
      {
        name: 'cluster-4',
        resourceGroup: 'rg-4',
        location: 'northcentralus',
        version: '1.29.0',
        status: 'Succeeded',
      },
    ]);

    await expect(getAKSClusters('sub-1')).resolves.toEqual({
      success: true,
      message: 'AKS clusters retrieved successfully',
      clusters: [
        {
          name: 'cluster-1',
          resourceGroup: 'rg-1',
          location: 'eastus',
          kubernetesVersion: '1.32.0',
          provisioningState: 'Succeeded',
          fqdn: '',
          isAzureRBACEnabled: true,
          clusterType: 'aks',
          connectivityStatus: undefined,
        },
        {
          name: 'cluster-2',
          resourceGroup: 'rg-2',
          location: 'westus',
          kubernetesVersion: '1.31.0',
          provisioningState: 'Updating',
          fqdn: '',
          isAzureRBACEnabled: false,
          clusterType: 'aks',
          connectivityStatus: undefined,
        },
        {
          name: 'cluster-3',
          resourceGroup: 'rg-3',
          location: 'centralus',
          kubernetesVersion: '1.30.0',
          provisioningState: 'Succeeded',
          fqdn: '',
          isAzureRBACEnabled: false,
          clusterType: 'aks',
          connectivityStatus: undefined,
        },
        {
          name: 'cluster-4',
          resourceGroup: 'rg-4',
          location: 'northcentralus',
          kubernetesVersion: '1.29.0',
          provisioningState: 'Succeeded',
          fqdn: '',
          isAzureRBACEnabled: false,
          clusterType: 'aks',
          connectivityStatus: undefined,
        },
      ],
    });
  });

  test('merges managed and AKS Hybrid & Edge clusters', async () => {
    mocks.getClusters.mockResolvedValue([
      {
        name: 'managed',
        resourceGroup: 'managed-rg',
        location: 'eastus',
        version: '1.32',
        status: 'Succeeded',
      },
    ]);
    mocks.getConnectedClusters.mockResolvedValue({
      clusters: [
        {
          name: 'hybrid-edge',
          resourceGroup: 'arc-rg',
          location: 'westus',
          version: '1.31',
          status: 'Connected',
          clusterType: 'aksarc',
          connectivityStatus: 'Connected',
        },
      ],
    });

    const result = await getAKSClusters('sub-1');

    expect(result.clusters).toEqual([
      expect.objectContaining({ name: 'managed', clusterType: 'aks' }),
      expect.objectContaining({
        name: 'hybrid-edge',
        clusterType: 'aksarc',
        connectivityStatus: 'Connected',
      }),
    ]);
  });

  test('keeps managed clusters when Hybrid & Edge discovery fails', async () => {
    mocks.getClusters.mockResolvedValue([
      { name: 'managed', resourceGroup: 'rg', location: 'eastus', status: 'Succeeded' },
    ]);
    mocks.getConnectedClusters.mockRejectedValue(new Error('connectedk8s failed'));

    const result = await getAKSClusters('sub-1');

    expect(result).toMatchObject({
      success: true,
      clusters: [{ name: 'managed', clusterType: 'aks' }],
      arcDiscoveryUnavailable: 'connectedk8s failed',
    });
  });

  test.each([
    [new Error('cluster failure'), 'cluster failure'],
    ['cluster failure', 'Unknown error'],
  ])('reports cluster errors without throwing', async (error, message) => {
    mocks.getClusters.mockRejectedValue(error);

    await expect(getAKSClusters('sub-1')).resolves.toEqual({ success: false, message });
  });

  test('passes the AKS cluster type to the desktop API', async () => {
    desktopRegisterAKSCluster.mockResolvedValue(successResult);

    await registerAKSCluster('sub-1', 'rg-1', 'cluster-1', 'namespace-1');

    expect(registerClusterCapability).toHaveBeenCalledWith('azure', {
      subscriptionId: 'sub-1',
      resourceGroup: 'rg-1',
      clusterName: 'cluster-1',
      isAzureRBACEnabled: false,
      managedNamespace: 'namespace-1',
      clusterType: 'aks',
    });

    expect(mocks.setClusterSettings).toHaveBeenCalledWith('cluster-1', {
      allowedNamespaces: ['existing'],
      azureRegistration: {
        subscriptionId: 'sub-1',
        resourceGroup: 'rg-1',
      },
    });
  });

  test('carries the private API server flag through the cluster list', async () => {
    mocks.getClusters.mockResolvedValue([
      { name: 'private', resourceGroup: 'rg', isPrivate: true, privateFqdn: 'p.privatelink.x' },
      { name: 'public', resourceGroup: 'rg', isPrivate: false },
      { name: 'unknown', resourceGroup: 'rg' },
    ]);

    const result = await getAKSClusters('sub-1');

    expect(result.clusters?.map(cluster => cluster.isPrivate)).toEqual([true, false, undefined]);
    expect(result.clusters?.map(cluster => cluster.privateFqdn)).toEqual([
      'p.privatelink.x',
      undefined,
      undefined,
    ]);
  });

  test.each([
    ['private', true, {}, true],
    ['public clears a stale fact', false, { privateApiServer: true }, false],
    [
      'unknown keeps the fact for the same scope, regardless of case',
      undefined,
      {
        azureRegistration: { subscriptionId: 'SUB-1', resourceGroup: 'RG-1' },
        privateApiServer: true,
      },
      true,
    ],
    [
      'unknown clears a public fact from another resource group',
      undefined,
      {
        azureRegistration: { subscriptionId: 'sub-1', resourceGroup: 'rg-2' },
        privateApiServer: false,
      },
      undefined,
    ],
    [
      'unknown does not carry over an unscoped fact',
      undefined,
      { privateApiServer: true },
      undefined,
    ],
    ['unknown stores nothing', undefined, {}, undefined],
  ])(
    'persists the private API server fact on registration: %s',
    async (_label, isPrivate, existing, stored) => {
      desktopRegisterAKSCluster.mockResolvedValue(successResult);
      mocks.getClusterSettings.mockReturnValue({ allowedNamespaces: ['keep'], ...existing });

      await registerAKSCluster('sub-1', 'rg-1', 'private-1', undefined, false, isPrivate);

      const saved = mocks.setClusterSettings.mock.calls.at(-1)?.[1];
      expect(saved).toMatchObject({
        allowedNamespaces: ['keep'],
        azureRegistration: { subscriptionId: 'sub-1', resourceGroup: 'rg-1' },
      });
      expect(saved.privateApiServer).toBe(stored);
    }
  );

  test('persists the private API server fact when re-registering an active cluster', async () => {
    desktopRegisterAKSCluster.mockResolvedValue(successResult);
    mocks.getClusterSettings.mockReturnValue({
      azureRegistration: { subscriptionId: 'sub-1', resourceGroup: 'rg-1' },
    });

    await expect(
      registerAKSCluster('sub-1', 'rg-1', 'private-2', undefined, true, true)
    ).resolves.toMatchObject({ success: true });

    expect(desktopRegisterAKSCluster).not.toHaveBeenCalled();
    expect(mocks.setClusterSettings).toHaveBeenCalledWith('private-2', {
      azureRegistration: { subscriptionId: 'sub-1', resourceGroup: 'rg-1' },
      privateApiServer: true,
    });
  });

  test('does not invoke native registration when the CLI identity cannot be verified', async () => {
    mocks.withVerifiedCliCapabilityAccess.mockResolvedValue({ verified: false });

    await expect(registerAKSCluster('sub-1', 'rg-1', 'cluster-1')).resolves.toEqual({
      success: false,
      message:
        'Azure CLI must be signed in with the same account, tenant, cloud, and subscription before registering a cluster.',
    });
    expect(registerClusterCapability).not.toHaveBeenCalled();
  });

  test('drops stale Arc metadata when persisting a managed registration', async () => {
    desktopRegisterAKSCluster.mockResolvedValue(successResult);
    mocks.getClusterSettings.mockReturnValue({
      clusterType: 'aksarc',
      subscriptionId: 'arc-sub',
      resourceGroup: 'arc-rg',
      allowedNamespaces: ['keep'],
    });

    await registerAKSCluster('sub-1', 'rg-1', 'cluster-1');

    expect(mocks.setClusterSettings).toHaveBeenCalledWith('cluster-1', {
      allowedNamespaces: ['keep'],
      azureRegistration: { subscriptionId: 'sub-1', resourceGroup: 'rg-1' },
    });
  });

  test('reports scope persistence failure and retries without native registration', async () => {
    desktopRegisterAKSCluster.mockResolvedValue(successResult);
    mocks.setClusterSettings
      .mockImplementationOnce(() => {
        throw new Error('localStorage full');
      })
      .mockImplementationOnce(() => {});

    await expect(registerAKSCluster('sub-1', 'rg-1', 'metadata-retry')).resolves.toEqual({
      success: false,
      message:
        "Cluster 'metadata-retry' was registered, but its Azure scope could not be saved. Retry to save the registration metadata.",
    });
    await expect(
      registerAKSCluster('sub-1', 'rg-1', 'metadata-retry', undefined, true)
    ).resolves.toEqual({
      success: true,
      message: "Cluster 'metadata-retry' is already registered from this Azure scope.",
    });

    expect(desktopRegisterAKSCluster).toHaveBeenCalledTimes(1);
    expect(mocks.setClusterSettings).toHaveBeenCalledTimes(2);
  });

  test('reports when the desktop registration API is unavailable', async () => {
    vi.stubGlobal('registerCluster', undefined);

    await expect(registerAKSCluster('sub-1', 'rg-1', 'cluster-1')).resolves.toEqual({
      success: false,
      message: 'Desktop API not available. This feature is only available in desktop mode.',
    });
  });

  test('rejects an active same-name cluster from another Azure scope', async () => {
    mocks.getClusterSettings.mockReturnValue({
      azureRegistration: { subscriptionId: 'old-sub', resourceGroup: 'old-rg' },
    });

    await expect(
      registerAKSCluster('new-sub', 'new-rg', 'shared-name', undefined, true)
    ).resolves.toEqual({
      success: false,
      message:
        "Cluster 'shared-name' is already registered with a different cluster kind or Azure scope.",
    });
    expect(desktopRegisterAKSCluster).not.toHaveBeenCalled();
  });

  test('rejects an active same-name Arc cluster', async () => {
    mocks.getClusterSettings.mockReturnValue({
      clusterType: 'aksarc',
      subscriptionId: 'sub-1',
      resourceGroup: 'rg-1',
    });

    await expect(
      registerAKSCluster('sub-1', 'rg-1', 'shared-name', undefined, true)
    ).resolves.toEqual({
      success: false,
      message:
        "Cluster 'shared-name' is already registered with a different cluster kind or Azure scope.",
    });
    expect(desktopRegisterAKSCluster).not.toHaveBeenCalled();
  });

  test('rejects a same-name Arc replacement after a completed managed reservation', async () => {
    desktopRegisterAKSCluster.mockResolvedValue(successResult);
    mocks.getClusterSettings.mockReturnValue({
      azureRegistration: { subscriptionId: 'sub-1', resourceGroup: 'rg-1' },
    });

    await expect(registerAKSCluster('sub-1', 'rg-1', 'shared-name')).resolves.toEqual(
      successResult
    );

    mocks.setClusterSettings.mockClear();
    mocks.getClusterSettings.mockReturnValue({
      clusterType: 'aksarc',
      subscriptionId: 'sub-1',
      resourceGroup: 'rg-1',
    });

    await expect(
      registerAKSCluster('sub-1', 'rg-1', 'shared-name', undefined, true)
    ).resolves.toEqual({
      success: false,
      message:
        "Cluster 'shared-name' is already registered with a different cluster kind or Azure scope.",
    });
    expect(mocks.setClusterSettings).not.toHaveBeenCalled();
    expect(desktopRegisterAKSCluster).toHaveBeenCalledTimes(1);
  });

  test.each([
    { azureRegistration: { resourceGroup: 'rg-1' } },
    { azureRegistration: { subscriptionId: 'sub-1' } },
    { azureRegistration: { subscriptionId: { id: 'sub-1' }, resourceGroup: 'rg-1' } },
    { azureRegistration: { subscriptionId: 'sub-1', resourceGroup: 42 } },
  ])('adopts an active same-name cluster with unknown scope metadata: %s', async settings => {
    mocks.getClusterSettings.mockReturnValue(settings);

    await expect(
      registerAKSCluster('sub-1', 'rg-1', 'shared-name', undefined, true)
    ).resolves.toEqual({
      success: true,
      message: "Cluster 'shared-name' is already registered from this Azure scope.",
    });
    expect(desktopRegisterAKSCluster).not.toHaveBeenCalled();
    expect(mocks.setClusterSettings).toHaveBeenCalledWith(
      'shared-name',
      expect.objectContaining({
        azureRegistration: { subscriptionId: 'sub-1', resourceGroup: 'rg-1' },
      })
    );
  });

  test('allows stale scope metadata when the cluster name is not active', async () => {
    mocks.getClusterSettings.mockReturnValue({
      azureRegistration: { subscriptionId: 'old-sub', resourceGroup: 'old-rg' },
    });
    desktopRegisterAKSCluster.mockResolvedValue(successResult);

    await expect(
      registerAKSCluster('new-sub', 'new-rg', 'shared-name', undefined, false)
    ).resolves.toEqual(successResult);
    expect(desktopRegisterAKSCluster).toHaveBeenCalledTimes(1);
  });

  test('prevents concurrent registrations from losing a kubeconfig update', async () => {
    let registeredClusters: string[] = [];
    let markFirstStarted!: () => void;
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>(resolve => {
      markFirstStarted = resolve;
    });
    const firstMayFinish = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    desktopRegisterAKSCluster.mockImplementation(
      async (_subscriptionId: string, _resourceGroup: string, clusterName: string) => {
        const existingClusters = [...registeredClusters];
        if (clusterName === 'cluster-1') {
          markFirstStarted();
          await firstMayFinish;
        }
        registeredClusters = [...existingClusters, clusterName];
        return successResult;
      }
    );

    const first = registerAKSCluster('sub-1', 'rg-1', 'cluster-1');
    await firstStarted;
    const second = registerAKSCluster('sub-2', 'rg-2', 'cluster-2');

    expect(registeredClusters).toEqual([]);
    releaseFirst();

    await Promise.all([first, second]);
    expect(registeredClusters).toEqual(['cluster-1', 'cluster-2']);
  });

  test('rejects conflicting scopes while a first-time same-name registration is queued', async () => {
    let resolveFirst!: (value: { success: boolean; message: string }) => void;
    desktopRegisterAKSCluster.mockReturnValueOnce(
      new Promise(resolve => {
        resolveFirst = resolve;
      })
    );

    const first = registerAKSCluster('first-sub', 'first-rg', 'shared-queued-name');
    const second = registerAKSCluster('second-sub', 'second-rg', 'shared-queued-name');

    await expect(second).resolves.toEqual({
      success: false,
      message:
        "Cluster 'shared-queued-name' is already registered with a different cluster kind or Azure scope.",
    });
    expect(desktopRegisterAKSCluster).toHaveBeenCalledTimes(1);

    resolveFirst({ success: true, message: 'registered' });
    await expect(first).resolves.toEqual({ success: true, message: 'registered' });
  });

  test('retains a completed reservation until live state confirms removal', async () => {
    desktopRegisterAKSCluster.mockResolvedValue(successResult);

    await expect(
      registerAKSCluster('first-sub', 'first-rg', 'removed-cluster-name')
    ).resolves.toEqual(successResult);

    await expect(
      registerAKSCluster('second-sub', 'second-rg', 'removed-cluster-name', undefined, false)
    ).resolves.toEqual({
      success: false,
      message:
        "Cluster 'removed-cluster-name' is already registered with a different cluster kind or Azure scope.",
    });

    reconcileRegisteredClusterNames(['removed-cluster-name']);
    reconcileRegisteredClusterNames([]);
    mocks.getClusterSettings.mockReturnValue({
      azureRegistration: { subscriptionId: 'first-sub', resourceGroup: 'first-rg' },
      privateApiServer: true,
      allowedNamespaces: ['keep'],
    });

    await expect(
      registerAKSCluster('second-sub', 'second-rg', 'removed-cluster-name')
    ).resolves.toEqual(successResult);

    expect(mocks.setClusterSettings).toHaveBeenLastCalledWith('removed-cluster-name', {
      azureRegistration: { subscriptionId: 'second-sub', resourceGroup: 'second-rg' },
      allowedNamespaces: ['keep'],
    });
    expect(desktopRegisterAKSCluster).toHaveBeenNthCalledWith(
      2,
      'second-sub',
      'second-rg',
      'removed-cluster-name',
      false,
      undefined,
      'aks'
    );
  });

  test('continues the queue after a desktop registration rejects', async () => {
    desktopRegisterAKSCluster
      .mockRejectedValueOnce(new Error('registration failed'))
      .mockResolvedValueOnce(successResult);

    const first = registerAKSCluster('sub-1', 'rg-1', 'cluster-1');
    const second = registerAKSCluster('sub-2', 'rg-2', 'cluster-2');

    await expect(first).resolves.toEqual({
      success: false,
      message: 'registration failed',
    });
    await expect(second).resolves.toEqual(successResult);
    expect(desktopRegisterAKSCluster).toHaveBeenCalledTimes(2);
  });

  test('normalizes non-Error desktop failures', async () => {
    desktopRegisterAKSCluster.mockRejectedValue('registration failed');

    await expect(registerAKSCluster('sub-1', 'rg-1', 'cluster-1')).resolves.toEqual({
      success: false,
      message: 'Unknown error',
    });
  });

  test('retains malformed registration outcomes when live state observes the cluster', async () => {
    desktopRegisterAKSCluster.mockResolvedValue(undefined);

    await expect(registerAKSCluster('sub-1', 'rg-1', 'cluster-1')).resolves.toEqual({
      success: false,
      message: 'Cluster registration returned an invalid response.',
    });
    await expect(registerAKSCluster('sub-2', 'rg-2', 'cluster-1')).resolves.toEqual({
      success: false,
      message:
        "Cluster 'cluster-1' is already registered with a different cluster kind or Azure scope.",
    });
    await expect(registerAKSCluster('sub-1', 'rg-1', 'cluster-1')).resolves.toEqual({
      success: false,
      message:
        "Cluster 'cluster-1' registration has an unknown outcome. Wait for cluster configuration to refresh before retrying.",
    });

    reconcileRegisteredClusterNames(['cluster-1']);

    await expect(registerAKSCluster('sub-1', 'rg-1', 'cluster-1')).resolves.toEqual({
      success: false,
      message:
        "Cluster 'cluster-1' registration has an unknown outcome. Wait for cluster configuration to refresh before retrying.",
    });
    expect(desktopRegisterAKSCluster).toHaveBeenCalledTimes(1);
    expect(mocks.setClusterSettings).not.toHaveBeenCalled();
  });

  test('releases a malformed registration outcome after live state confirms absence', async () => {
    desktopRegisterAKSCluster.mockResolvedValueOnce(undefined).mockResolvedValueOnce(successResult);

    await expect(registerAKSCluster('sub-1', 'rg-1', 'absent-cluster')).resolves.toEqual({
      success: false,
      message: 'Cluster registration returned an invalid response.',
    });

    reconcileRegisteredClusterNames([]);

    await expect(registerAKSCluster('sub-2', 'rg-2', 'absent-cluster')).resolves.toEqual(
      successResult
    );
    expect(desktopRegisterAKSCluster).toHaveBeenCalledTimes(2);
  });

  test('reports the Azure error when Arc discovery fails', async () => {
    mocks.getClusters.mockResolvedValue([
      { name: 'managed', resourceGroup: 'rg', location: 'eastus', status: 'Succeeded' },
    ]);
    mocks.getConnectedClusters.mockResolvedValue({
      clusters: [],
      error: 'AuthorizationFailed: denied (HTTP 403, request ID request-1)',
    });

    const result = await getAKSClusters('sub-a');

    expect(result).toMatchObject({
      success: true,
      clusters: [{ name: 'managed', clusterType: 'aks' }],
      arcDiscoveryUnavailable: 'AuthorizationFailed: denied (HTTP 403, request ID request-1)',
    });
  });

  test('says nothing when Arc discovery succeeds', async () => {
    mocks.getClusters.mockResolvedValue([]);
    mocks.getConnectedClusters.mockResolvedValue({ clusters: [] });

    const result = await getAKSClusters('sub-a');

    expect(result.success).toBe(true);
    expect(result.arcDiscoveryUnavailable).toBeUndefined();
  });
});
