// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  getAzureCloudEndpoints: vi.fn(),
  getClusterResourceGroupViaGraph: vi.fn(),
  getClustersViaGraph: vi.fn(),
  getLoginStatus: vi.fn(),
  getClusterSettings: vi.fn(),
  getNativeAccount: vi.fn(),
  getNativeSubscriptionTenant: vi.fn(),
  getSubscriptionLoginStatus: vi.fn(),
  getSubscriptionCredential: vi.fn(),
  getSubscriptions: vi.fn(),
  hasNativeSession: vi.fn(),
  runCommandAsync: vi.fn(),
}));

vi.mock('./az-cli-core', () => ({
  debugLog: vi.fn(),
  getErrorMessage: (error: unknown) => (error instanceof Error ? error.message : 'Unknown error'),
  isAzError: () => false,
  needsRelogin: () => false,
  runCommandAsync: mocks.runCommandAsync,
}));

vi.mock('./az-cloud', () => ({
  getAzureCloudEndpoints: mocks.getAzureCloudEndpoints,
}));

vi.mock('./az-token', async importOriginal => ({
  ...(await importOriginal<typeof import('./az-token')>()),
  getNativeSubscriptionTenant: mocks.getNativeSubscriptionTenant,
  getSubscriptionCredential: mocks.getSubscriptionCredential,
}));

vi.mock('./az-resource-graph', () => ({
  getClusterResourceGroupViaGraph: mocks.getClusterResourceGroupViaGraph,
  getClustersViaGraph: mocks.getClustersViaGraph,
}));

vi.mock('./az-auth', () => ({
  getLoginStatus: mocks.getLoginStatus,
  getSubscriptionLoginStatus: mocks.getSubscriptionLoginStatus,
}));
vi.mock('./az-subscriptions', () => ({ getSubscriptions: mocks.getSubscriptions }));
vi.mock('./native-auth', () => ({
  getNativeAccount: mocks.getNativeAccount,
  hasNativeSession: mocks.hasNativeSession,
}));
vi.mock('../shared/clusterSettings', () => ({ getClusterSettings: mocks.getClusterSettings }));

import {
  getClusterInfo,
  getClusterResourceIdAndGroup,
  getClusters,
  getConnectedClusters,
} from './az-clusters';
import { AzTokenError } from './az-token';

describe('managed cluster discovery', () => {
  const subscription = '00000000-0000-0000-0000-000000000001';
  const tenant = '00000000-0000-0000-0000-000000000002';
  const other = '00000000-0000-0000-0000-000000000003';
  const credential = { getToken: vi.fn() };
  const selected = { clusterName: 'target', subscriptionId: subscription, tenantId: tenant };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const resource = (name = 'target', group = 'group-1') => ({
    id: `/subscriptions/${subscription}/resourcegroups/${group}/providers/Microsoft.ContainerService/managedClusters/${name}`,
    name,
    location: 'westus',
    properties: {
      kubernetesVersion: '1.32.0',
      provisioningState: 'Succeeded',
      powerState: { code: 'Stopped' },
      aadProfile: { enableAzureRBAC: false, managed: true },
      agentPoolProfiles: [{ count: 2, vmSize: 'size-1' }, {}, { count: 3 }],
    },
  });
  const denied = () => json({ error: { code: 'AuthorizationFailed', message: 'No access' } }, 403);

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    credential.getToken.mockResolvedValue({
      token: 'synthetic',
      expiresOnTimestamp: Date.now() + 3600_000,
    });
    mocks.getSubscriptionCredential.mockReturnValue(credential);
    mocks.getAzureCloudEndpoints.mockResolvedValue({
      endpoint: 'https://management.usgovcloudapi.net',
      scope: 'https://management.core.usgovcloudapi.net//.default',
    });
    mocks.getClustersViaGraph.mockRejectedValue(new Error('graph unavailable'));
    mocks.getClusterResourceGroupViaGraph.mockResolvedValue(null);
    mocks.getClusterSettings.mockReturnValue({});
    mocks.getLoginStatus.mockResolvedValue({
      isLoggedIn: true,
      subscriptionId: subscription,
      tenantId: tenant,
    });
    mocks.getSubscriptions.mockResolvedValue([
      { id: subscription, tenant },
      { id: other, tenant },
    ]);
    mocks.runCommandAsync.mockResolvedValue({ stdout: '', stderr: '' });
    mocks.fetch.mockImplementation(async () => json({ value: [resource()] }));
    vi.stubGlobal('fetch', mocks.fetch);
  });
  afterEach(() => {
    // Account, cloud, token and subscription providers are injected; only the retained context path may spawn kubectl.
    expect(mocks.runCommandAsync.mock.calls.every(([cmd]) => cmd === 'kubectl')).toBe(true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test.each([{ rows: [] }, { rows: [{ name: 'graph-first' }] }])(
    'keeps successful Graph results: $rows',
    async ({ rows }) => {
      expect(Array.isArray(rows)).toBe(true);
      mocks.getClustersViaGraph.mockResolvedValue(rows);
      expect(await getClusters(subscription)).toEqual(rows);
      expect(mocks.fetch).not.toHaveBeenCalled();
    }
  );

  test('maps nested ARM fields and preserves duplicate names through both nextLink forms', async () => {
    mocks.fetch
      .mockResolvedValueOnce(json({ value: [resource()], nextLink: '?page=2' }))
      .mockResolvedValueOnce(
        json({
          value: [resource('target', 'group-2')],
          nextLink: 'https://management.usgovcloudapi.net/list?page=3',
        })
      )
      .mockResolvedValueOnce(json({ value: [{ name: 'bare' }] }));
    const rows = await getClusters(subscription);
    expect(rows).toEqual([
      expect.objectContaining({
        name: 'target',
        resourceGroup: 'group-1',
        subscription,
        location: 'westus',
        version: '1.32.0',
        status: 'Succeeded',
        powerState: 'Stopped',
        nodeCount: 5,
        aadProfile: { enableAzureRbac: false, managed: true },
      }),
      expect.objectContaining({ name: 'target', resourceGroup: 'group-2' }),
      expect.objectContaining({ name: 'bare', powerState: 'Unknown', nodeCount: 0 }),
    ]);
    expect(rows[0]).not.toHaveProperty('id');
    expect(rows[0]).not.toHaveProperty('vmSize');
    expect(String(mocks.fetch.mock.calls[0][0])).toBe(
      `https://management.usgovcloudapi.net/subscriptions/${subscription}/providers/Microsoft.ContainerService/managedClusters?api-version=2026-01-01`
    );
    expect(String(mocks.fetch.mock.calls[1][0])).toContain('page=2');
    expect(credential.getToken).toHaveBeenCalledWith(
      'https://management.core.usgovcloudapi.net//.default',
      expect.anything()
    );
  });

  test('ARM fallback and all-subscription listing carry the private API server flag', async () => {
    const privateCluster = {
      ...resource('private'),
      properties: {
        ...resource('private').properties,
        apiServerAccessProfile: { enablePrivateCluster: true },
        privateFQDN: 'private.privatelink.westus.azmk8s.io',
      },
    };
    const noFqdn = {
      ...resource('no-fqdn'),
      properties: { apiServerAccessProfile: { enablePrivateCluster: true } },
    };
    const publicCluster = {
      ...resource('public'),
      properties: { apiServerAccessProfile: { enablePrivateCluster: false } },
    };
    mocks.fetch.mockImplementation(async () =>
      json({ value: [privateCluster, noFqdn, publicCluster, resource('unknown')] })
    );
    const expected = [
      { isPrivate: true, privateFqdn: 'private.privatelink.westus.azmk8s.io' },
      { isPrivate: true, privateFqdn: undefined },
      { isPrivate: false, privateFqdn: undefined },
      { isPrivate: undefined, privateFqdn: undefined },
    ];
    const pick = (rows: any[]) =>
      rows.map(({ isPrivate, privateFqdn }) => ({ isPrivate, privateFqdn }));

    expect(pick(await getClusters(subscription))).toEqual(expected);
    expect(pick((await getClusters()).slice(0, 4))).toEqual(expected);
  });

  test('AAD filter excludes missing/null profiles but keeps false RBAC', async () => {
    mocks.fetch.mockResolvedValue(
      json({ value: [resource(), { properties: { aadProfile: null } }, { properties: null }] })
    );
    const rows = await getClusters(subscription, '[?aadProfile!=null]');
    expect(rows).toHaveLength(1);
    expect(rows[0].aadProfile.enableAzureRbac).toBe(false);
    expect(mocks.getClustersViaGraph).toHaveBeenCalledWith(subscription, true);
  });

  test('all subscriptions retain IDs and first-pool size, without applying the query', async () => {
    mocks.fetch.mockImplementation(async () =>
      json({ value: [resource(), { name: 'bare', properties: null }] })
    );
    const rows = await getClusters(undefined, '[?aadProfile!=null]');
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ id: resource().id, subscription, vmSize: 'size-1' });
    expect(rows[1]).toMatchObject({ vmSize: '', powerState: 'Unknown', nodeCount: 0 });
    expect(rows[2].subscription).toBe(other);
    expect(rows[0]).not.toHaveProperty('aadProfile');
    expect(mocks.getSubscriptionCredential.mock.calls).toEqual([[subscription], [other]]);
    expect(credential.getToken).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ tenantId: tenant })
    );
    expect(mocks.getClustersViaGraph).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    'keeps reachable subscriptions after page failure (later page: %s)',
    async laterPage => {
      if (laterPage)
        mocks.fetch.mockResolvedValueOnce(
          json({ value: [resource('discard')], nextLink: '?page=2' })
        );
      mocks.fetch.mockResolvedValueOnce(denied());
      expect(await getClusters()).toEqual([
        expect.objectContaining({ name: 'target', subscription: other }),
      ]);
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining(subscription),
        expect.stringContaining('AuthorizationFailed')
      );
    }
  );

  test('all-failed returns empty results with a warning per subscription', async () => {
    mocks.fetch.mockImplementation(async () => denied());
    expect(await getClusters()).toEqual([]);
    expect(console.warn).toHaveBeenCalledTimes(2);
  });

  test.each(['list', 'id'])('surfaces HTTP metadata instead of absence for %s', async operation => {
    mocks.fetch.mockImplementation(async () => denied());
    await expect(
      operation === 'list'
        ? getClusters(subscription)
        : getClusterResourceIdAndGroup('target', subscription)
    ).rejects.toMatchObject({ status: 403, code: 'AuthorizationFailed' });
  });

  test('does not turn a failed or untrusted continuation into a successful prefix', async () => {
    for (const nextLink of ['?page=2', 'https://untrusted.example/page']) {
      mocks.fetch
        .mockReset()
        .mockResolvedValueOnce(json({ value: [resource()], nextLink }))
        .mockResolvedValueOnce(denied());
      await expect(getClusters(subscription)).rejects.toThrow(
        nextLink.startsWith('?') ? 'AuthorizationFailed' : 'untrusted'
      );
    }
  });

  test.each(['info', 'id'])('finds the first exact match across pages for %s', async operation => {
    mocks.getSubscriptions.mockResolvedValue([{ id: subscription, tenant }]);
    mocks.fetch
      .mockResolvedValueOnce(json({ value: [resource('other')], nextLink: '?page=2' }))
      .mockResolvedValueOnce(json({ value: [resource()] }));
    expect(
      await (operation === 'info'
        ? getClusterInfo('target')
        : getClusterResourceIdAndGroup('target', subscription))
    ).toEqual(
      operation === 'info'
        ? { ...selected, resourceGroup: 'group-1' }
        : { resourceId: resource().id, resourceGroup: 'group-1' }
    );
  });

  test('disambiguates duplicate resource IDs by the kubeconfig server', async () => {
    mocks.fetch.mockResolvedValue(
      json({
        value: [
          {
            ...resource('target', 'group-a'),
            properties: {
              ...resource().properties,
              fqdn: 'a.example.invalid',
            },
          },
          {
            ...resource('target', 'group-b'),
            properties: {
              ...resource().properties,
              fqdn: 'b.example.invalid',
            },
          },
        ],
      })
    );
    mocks.runCommandAsync.mockResolvedValue({
      stdout: JSON.stringify({
        clusters: [
          {
            name: 'target',
            cluster: { server: 'https://b.example.invalid:443' },
          },
        ],
      }),
      stderr: '',
    });

    await expect(getClusterResourceIdAndGroup('target', subscription)).resolves.toEqual({
      resourceId: resource('target', 'group-b').id,
      resourceGroup: 'group-b',
    });
  });

  test('resolves a single ARM match in the provider-selected subscription', async () => {
    mocks.getSubscriptions.mockResolvedValue([{ id: subscription, tenant }]);
    expect(await getClusterInfo('target')).toEqual({ ...selected, resourceGroup: 'group-1' });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  test.each(['', 'group_target'])('uses context or first cluster: %s', async context => {
    mocks.getSubscriptions.mockResolvedValue([{ id: subscription, tenant }]);
    mocks.runCommandAsync.mockResolvedValue({ stdout: context, stderr: '' });
    expect(await getClusterInfo()).toEqual({ ...selected, resourceGroup: 'group-1' });
    expect(mocks.runCommandAsync).toHaveBeenCalledWith('kubectl', ['config', 'current-context']);
    expect(credential.getToken).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ tenantId: tenant })
    );
  });

  test.each(['InteractionRequired', 'AADSTS50076', 'No subscriptions found'])(
    'adapts the account provider error: %s',
    async error => {
      mocks.getLoginStatus.mockResolvedValue({ isLoggedIn: false, error });
      await expect(getClusterInfo('target')).rejects.toThrow(
        error.startsWith('No') ? 'No Azure subscriptions found' : 'requires re-authentication'
      );
      expect(mocks.fetch).not.toHaveBeenCalled();
    }
  );

  test('ordinary account failure fails closed, and invalid names never list', async () => {
    mocks.getLoginStatus.mockResolvedValueOnce({
      isLoggedIn: false,
      error: 'temporarily unavailable',
    });
    await expect(getClusterInfo('target')).rejects.toThrow('temporarily unavailable');
    expect(await getClusterInfo('invalid/name')).toEqual({
      subscriptionId: subscription,
      tenantId: tenant,
    });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test('successful absence differs from a failed named lookup', async () => {
    mocks.getSubscriptions.mockResolvedValue([{ id: subscription, tenant }]);
    mocks.fetch.mockImplementation(async () => json({ value: [{ name: 'target' }] }));
    expect(await getClusterResourceIdAndGroup('target', subscription)).toBeNull();
    expect(await getClusterResourceIdAndGroup('', subscription)).toBeNull();
    mocks.fetch.mockImplementation(async () => json({ value: [] }));
    expect(await getClusterResourceIdAndGroup('target', subscription)).toBeNull();
    expect(await getClusterInfo('target')).toEqual(selected);
    mocks.fetch.mockImplementation(async () => denied());
    await expect(getClusterInfo('target')).rejects.toThrow('AuthorizationFailed');
  });

  test('keeps the actionable re-login message for credential failures', async () => {
    credential.getToken.mockRejectedValue(new AzTokenError('expired', true));
    await expect(getClusterResourceIdAndGroup('target', subscription)).rejects.toThrow(
      'Authentication required. Please log in to Azure CLI: az login'
    );
  });

  test('rejects invalid subscriptions before cloud metadata or HTTP', async () => {
    mocks.getSubscriptionCredential.mockImplementation(() => {
      throw new AzTokenError('Invalid subscription ID format');
    });
    await expect(getClusters('invalid')).rejects.toThrow('Invalid subscription ID format');
    expect(mocks.getAzureCloudEndpoints).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe('getClusterInfo', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getNativeAccount.mockReturnValue({
      subscriptionId: '00000000-0000-0000-0000-000000000001',
      tenantId: '00000000-0000-0000-0000-000000000002',
    });
    mocks.getLoginStatus.mockImplementation(async () => ({
      isLoggedIn: true,
      ...mocks.getNativeAccount(),
    }));
    mocks.getClusterSettings.mockReturnValue({});
    mocks.getNativeSubscriptionTenant.mockReturnValue(undefined);
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getClusterResourceGroupViaGraph.mockResolvedValue('native-rg');
    mocks.getAzureCloudEndpoints.mockResolvedValue({
      endpoint: 'https://management.azure.com',
      scope: 'https://management.azure.com/.default',
    });
    mocks.getSubscriptionCredential.mockReturnValue({
      getToken: vi.fn(async () => ({ token: 'token', expiresOnTimestamp: Date.now() + 60_000 })),
    });
    mocks.getSubscriptions.mockResolvedValue([
      {
        id: '00000000-0000-0000-0000-000000000001',
        tenant: '00000000-0000-0000-0000-000000000002',
      },
    ]);
    mocks.runCommandAsync.mockResolvedValue({ stdout: '', stderr: '' });
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ value: [] }), { status: 200 }));
    vi.stubGlobal('fetch', mocks.fetch);
  });

  afterEach(() => vi.unstubAllGlobals());

  test('uses the native subscription as application context without reading CLI defaults', async () => {
    mocks.fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          value: [
            {
              id: '/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/native-rg/providers/Microsoft.ContainerService/managedClusters/native-cluster',
              name: 'native-cluster',
              properties: {},
            },
          ],
        }),
        { status: 200 }
      )
    );
    await expect(getClusterInfo('native-cluster')).resolves.toEqual({
      clusterName: 'native-cluster',
      resourceGroup: 'native-rg',
      subscriptionId: '00000000-0000-0000-0000-000000000001',
      tenantId: '00000000-0000-0000-0000-000000000002',
    });
    expect(mocks.runCommandAsync).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });

  test('discovers an unregistered cluster in another accessible subscription', async () => {
    const other = '00000000-0000-0000-0000-000000000003';
    mocks.getClusterResourceGroupViaGraph.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    mocks.getSubscriptions.mockResolvedValue([
      {
        id: '00000000-0000-0000-0000-000000000001',
        tenant: '00000000-0000-0000-0000-000000000002',
      },
      {
        id: other,
        tenant: '00000000-0000-0000-0000-000000000004',
      },
    ]);
    mocks.fetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ value: [] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            value: [
              {
                id: `/subscriptions/${other}/resourceGroups/other-rg/providers/Microsoft.ContainerService/managedClusters/target`,
                name: 'target',
                properties: {},
              },
            ],
          }),
          { status: 200 }
        )
      );

    await expect(getClusterInfo('target')).resolves.toEqual({
      clusterName: 'target',
      resourceGroup: 'other-rg',
      subscriptionId: other,
      tenantId: '00000000-0000-0000-0000-000000000004',
    });
  });

  test('rejects an unregistered cluster name found in multiple subscriptions', async () => {
    const otherA = '00000000-0000-0000-0000-000000000003';
    const otherB = '00000000-0000-0000-0000-000000000004';
    mocks.getClusterResourceGroupViaGraph.mockResolvedValue(null);
    mocks.getSubscriptions.mockResolvedValue([
      {
        id: '00000000-0000-0000-0000-000000000001',
        tenant: '00000000-0000-0000-0000-000000000002',
      },
      { id: otherA, tenant: '00000000-0000-0000-0000-000000000005' },
      { id: otherB, tenant: '00000000-0000-0000-0000-000000000006' },
    ]);
    mocks.fetch.mockImplementation(async url => {
      const value = [otherA, otherB].some(id => String(url).includes(id))
        ? [
            {
              id: `/subscriptions/example/resourceGroups/target-rg/providers/Microsoft.ContainerService/managedClusters/target`,
              name: 'target',
              properties: {},
            },
          ]
        : [];
      return new Response(JSON.stringify({ value }), { status: 200 });
    });

    await expect(getClusterInfo('target')).rejects.toThrow(
      'Could not read the kubeconfig server for cluster target'
    );
  });

  test('rejects duplicate managed cluster names when kubeconfig has no server', async () => {
    const subscription = '00000000-0000-0000-0000-000000000001';
    mocks.getClusterResourceGroupViaGraph.mockResolvedValue(null);
    mocks.fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          value: [
            {
              id: `/subscriptions/${subscription}/resourceGroups/group-a/providers/Microsoft.ContainerService/managedClusters/target`,
              name: 'target',
              properties: {},
            },
            {
              id: `/subscriptions/${subscription}/resourceGroups/group-b/providers/Microsoft.ContainerService/managedClusters/target`,
              name: 'target',
              properties: {},
            },
          ],
        }),
        { status: 200 }
      )
    );

    await expect(getClusterInfo('target')).rejects.toThrow(
      'Could not read the kubeconfig server for cluster target'
    );
  });

  test('disambiguates duplicate managed cluster names by kubeconfig server', async () => {
    const subscription = '00000000-0000-0000-0000-000000000001';
    mocks.fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          value: [
            {
              id: `/subscriptions/${subscription}/resourceGroups/group-a/providers/Microsoft.ContainerService/managedClusters/target`,
              name: 'target',
              properties: { fqdn: 'a.hcp.test.invalid' },
            },
            {
              id: `/subscriptions/${subscription}/resourceGroups/group-b/providers/Microsoft.ContainerService/managedClusters/target`,
              name: 'target',
              properties: { fqdn: 'b.hcp.test.invalid' },
            },
          ],
        }),
        { status: 200 }
      )
    );
    mocks.runCommandAsync.mockResolvedValue({
      stdout: JSON.stringify({
        contexts: [{ name: 'target', context: { cluster: 'renamed-context-cluster' } }],
        clusters: [
          {
            name: 'renamed-context-cluster',
            cluster: { server: 'https://b.hcp.test.invalid:443' },
          },
        ],
      }),
      stderr: '',
    });

    await expect(getClusterInfo('target')).resolves.toEqual({
      clusterName: 'target',
      resourceGroup: 'group-b',
      subscriptionId: subscription,
      tenantId: '00000000-0000-0000-0000-000000000002',
    });
  });

  test('uses a kubeconfig context cluster reference instead of a same-named cluster', async () => {
    const subscription = '00000000-0000-0000-0000-000000000001';
    mocks.fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          value: [
            {
              id: `/subscriptions/${subscription}/resourceGroups/group-a/providers/Microsoft.ContainerService/managedClusters/target`,
              name: 'target',
              properties: { fqdn: 'a.hcp.test.invalid' },
            },
            {
              id: `/subscriptions/${subscription}/resourceGroups/group-b/providers/Microsoft.ContainerService/managedClusters/target`,
              name: 'target',
              properties: { fqdn: 'b.hcp.test.invalid' },
            },
          ],
        }),
        { status: 200 }
      )
    );
    mocks.runCommandAsync.mockResolvedValue({
      stdout: JSON.stringify({
        contexts: [{ name: 'target', context: { cluster: 'referenced-cluster' } }],
        clusters: [
          {
            name: 'target',
            cluster: { server: 'https://a.hcp.test.invalid:443' },
          },
          {
            name: 'referenced-cluster',
            cluster: { server: 'https://b.hcp.test.invalid:443' },
          },
        ],
      }),
      stderr: '',
    });

    await expect(getClusterInfo('target')).resolves.toMatchObject({
      resourceGroup: 'group-b',
    });
  });

  test('fails closed when an accessible subscription has no tenant binding', async () => {
    mocks.getSubscriptions.mockResolvedValue([
      {
        id: '00000000-0000-0000-0000-000000000001',
        tenant: '00000000-0000-0000-0000-000000000002',
      },
      { id: '00000000-0000-0000-0000-000000000003' },
    ]);

    await expect(getClusterInfo('target')).rejects.toThrow(
      'No tenant is known for Azure subscription 00000000-0000-0000-0000-000000000003'
    );
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test('uses the persisted cluster registration and its bound tenant', async () => {
    mocks.getClusterSettings.mockReturnValue({
      azureRegistration: {
        subscriptionId: '00000000-0000-0000-0000-000000000003',
        resourceGroup: 'persisted-rg',
      },
    });
    mocks.getNativeSubscriptionTenant.mockReturnValue('00000000-0000-0000-0000-000000000004');

    await expect(getClusterInfo('persisted-cluster')).resolves.toEqual({
      clusterName: 'persisted-cluster',
      resourceGroup: 'persisted-rg',
      subscriptionId: '00000000-0000-0000-0000-000000000003',
      tenantId: '00000000-0000-0000-0000-000000000004',
    });
    expect(mocks.getClusterResourceGroupViaGraph).not.toHaveBeenCalled();
    expect(mocks.runCommandAsync).not.toHaveBeenCalled();
  });

  test('discovers the persisted subscription tenant when no binding exists', async () => {
    mocks.getClusterSettings.mockReturnValue({
      azureRegistration: {
        subscriptionId: '00000000-0000-0000-0000-000000000003',
        resourceGroup: 'persisted-rg',
      },
    });
    mocks.getSubscriptions.mockResolvedValue([
      {
        id: '00000000-0000-0000-0000-000000000003',
        tenant: '00000000-0000-0000-0000-000000000005',
      },
    ]);

    await expect(getClusterInfo('persisted-cluster')).resolves.toMatchObject({
      subscriptionId: '00000000-0000-0000-0000-000000000003',
      tenantId: '00000000-0000-0000-0000-000000000005',
    });
  });

  test('does not fall back to the active tenant when the registered tenant is unknown', async () => {
    mocks.getClusterSettings.mockReturnValue({
      azureRegistration: {
        subscriptionId: '00000000-0000-0000-0000-000000000003',
        resourceGroup: 'persisted-rg',
      },
    });
    mocks.getSubscriptions.mockResolvedValue([]);

    await expect(getClusterInfo('persisted-cluster')).rejects.toThrow(
      'No tenant is known for the registered Azure subscription'
    );
    expect(mocks.getClusterResourceGroupViaGraph).not.toHaveBeenCalled();
  });

  test('uses the persisted top-level Arc scope and a subscription-specific CLI tenant', async () => {
    mocks.getNativeAccount.mockReturnValue(undefined);
    mocks.hasNativeSession.mockReturnValue(false);
    mocks.getClusterSettings.mockReturnValue({
      clusterType: 'aksarc',
      subscriptionId: '00000000-0000-0000-0000-000000000003',
      resourceGroup: 'arc-rg',
      azureRegistration: {
        subscriptionId: '00000000-0000-0000-0000-000000000004',
        resourceGroup: 'stale-managed-rg',
      },
    });
    mocks.getSubscriptionLoginStatus.mockResolvedValue({
      isLoggedIn: true,
      subscriptionId: '00000000-0000-0000-0000-000000000003',
      tenantId: '00000000-0000-0000-0000-000000000006',
    });

    await expect(getClusterInfo('arc-cluster')).resolves.toEqual({
      clusterName: 'arc-cluster',
      resourceGroup: 'arc-rg',
      subscriptionId: '00000000-0000-0000-0000-000000000003',
      tenantId: '00000000-0000-0000-0000-000000000006',
    });
    expect(mocks.getSubscriptionLoginStatus).toHaveBeenCalledWith(
      '00000000-0000-0000-0000-000000000003'
    );
    expect(mocks.getSubscriptions).not.toHaveBeenCalled();
  });

  test('ignores Arc-only top-level coordinates for managed clusters', async () => {
    mocks.getClusterSettings.mockReturnValue({
      clusterType: 'aks',
      subscriptionId: '00000000-0000-0000-0000-000000000003',
      resourceGroup: 'stale-arc-rg',
    });
    mocks.fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          value: [
            {
              id: '/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/managed-rg/providers/Microsoft.ContainerService/managedClusters/managed-cluster',
              name: 'managed-cluster',
              properties: {},
            },
          ],
        }),
        { status: 200 }
      )
    );

    await expect(getClusterInfo('managed-cluster')).resolves.toEqual({
      clusterName: 'managed-cluster',
      resourceGroup: 'managed-rg',
      subscriptionId: '00000000-0000-0000-0000-000000000001',
      tenantId: '00000000-0000-0000-0000-000000000002',
    });
    expect(mocks.getSubscriptionLoginStatus).not.toHaveBeenCalled();
  });
});

describe('getConnectedClusters', () => {
  const subscriptionId = '00000000-0000-0000-0000-000000000001';
  const credential = {
    getToken: vi.fn(async () => ({ token: 'token', expiresOnTimestamp: Date.now() + 3600_000 })),
  };

  function json(status: number, body: unknown) {
    return new Response(JSON.stringify(body), { status });
  }

  function connectedCluster(
    name: string,
    resourceGroup: string,
    kind: string | null,
    properties: Record<string, unknown> = {}
  ) {
    return {
      id: `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Kubernetes/connectedClusters/${name}`,
      name,
      location: 'westus',
      kind,
      properties: {
        connectivityStatus: 'Connected',
        provisioningState: 'Succeeded',
        ...properties,
      },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.getSubscriptionCredential.mockReturnValue(credential);
    mocks.getAzureCloudEndpoints.mockResolvedValue({
      endpoint: 'https://management.azure.com',
      scope: 'https://management.core.windows.net//.default',
    });
    vi.stubGlobal('fetch', mocks.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('lists connected clusters through ARM with the subscription credential', async () => {
    mocks.fetch.mockResolvedValue(json(200, { value: [] }));

    await expect(getConnectedClusters(subscriptionId)).resolves.toEqual({ clusters: [] });

    expect(mocks.getSubscriptionCredential).toHaveBeenCalledWith(subscriptionId);
    expect(String(mocks.fetch.mock.calls[0][0])).toBe(
      `https://management.azure.com/subscriptions/${subscriptionId}/providers/Microsoft.Kubernetes/connectedClusters?api-version=2024-01-01`
    );
    expect(mocks.runCommandAsync).not.toHaveBeenCalled();
  });

  test('maps nested ARM properties and the resource group from the resource ID', async () => {
    mocks.fetch.mockResolvedValue(
      json(200, {
        value: [
          connectedCluster('hybrid-edge', 'Arc-RG', 'ProvisionedCluster', {
            kubernetesVersion: '1.31.2',
            aadProfile: { enableAzureRBAC: true },
          }),
        ],
      })
    );

    await expect(getConnectedClusters(subscriptionId)).resolves.toEqual({
      clusters: [
        {
          name: 'hybrid-edge',
          subscription: subscriptionId,
          resourceGroup: 'Arc-RG',
          location: 'westus',
          version: '1.31.2',
          status: 'Succeeded',
          powerState: 'Connected',
          connectivityStatus: 'Connected',
          nodeCount: 0,
          clusterType: 'aksarc',
          azureRbacEnabled: true,
        },
      ],
    });
  });

  test('reads the resource group from IDs with any casing', async () => {
    const cluster = connectedCluster('hybrid-edge', 'arc-rg', 'ProvisionedCluster');
    cluster.id = cluster.id.replace('/resourceGroups/', '/resourcegroups/');
    mocks.fetch.mockResolvedValue(json(200, { value: [cluster] }));

    const { clusters } = await getConnectedClusters(subscriptionId);

    expect(clusters[0].resourceGroup).toBe('arc-rg');
  });

  test('excludes generic Arc-connected clusters', async () => {
    mocks.fetch.mockResolvedValue(
      json(200, {
        value: [
          connectedCluster('hybrid-edge', 'arc-rg', 'ProvisionedCluster'),
          connectedCluster('generic-arc', 'generic-rg', null, { distribution: 'k3s' }),
          connectedCluster('aws-arc', 'aws-rg', 'AWS'),
        ],
      })
    );

    const { clusters } = await getConnectedClusters(subscriptionId);

    expect(clusters.map(cluster => cluster.name)).toEqual(['hybrid-edge']);
  });

  test('keeps offline clusters and falls back to the agent version and connectivity', async () => {
    mocks.fetch.mockResolvedValue(
      json(200, {
        value: [
          connectedCluster('offline', 'arc-rg', 'ProvisionedCluster', {
            agentVersion: '1.20.0',
            connectivityStatus: 'Offline',
            provisioningState: undefined,
          }),
        ],
      })
    );

    const { clusters } = await getConnectedClusters(subscriptionId);

    expect(clusters).toEqual([
      expect.objectContaining({
        name: 'offline',
        version: '1.20.0',
        status: 'Offline',
        powerState: 'Offline',
        connectivityStatus: 'Offline',
        azureRbacEnabled: false,
      }),
    ]);
  });

  test('uses Unknown when connectivity and provisioning state are missing', async () => {
    mocks.fetch.mockResolvedValue(
      json(200, {
        value: [{ id: 'not-an-arm-id', name: 'bare', kind: 'ProvisionedCluster' }],
      })
    );

    const { clusters } = await getConnectedClusters(subscriptionId);

    expect(clusters).toEqual([
      expect.objectContaining({
        resourceGroup: '',
        location: '',
        version: '',
        status: 'Unknown',
        powerState: 'Unknown',
        connectivityStatus: 'Unknown',
      }),
    ]);
  });

  test('follows nextLink pages', async () => {
    mocks.fetch
      .mockResolvedValueOnce(
        json(200, {
          value: [connectedCluster('page-1', 'rg-1', 'ProvisionedCluster')],
          nextLink: `https://management.azure.com/subscriptions/${subscriptionId}/providers/Microsoft.Kubernetes/connectedClusters?api-version=2024-01-01&$skiptoken=abc`,
        })
      )
      .mockResolvedValueOnce(
        json(200, { value: [connectedCluster('page-2', 'rg-2', 'ProvisionedCluster')] })
      );

    const { clusters, error } = await getConnectedClusters(subscriptionId);

    expect(error).toBeUndefined();
    expect(clusters.map(cluster => [cluster.name, cluster.resourceGroup])).toEqual([
      ['page-1', 'rg-1'],
      ['page-2', 'rg-2'],
    ]);
    expect(String(mocks.fetch.mock.calls[1][0])).toContain('skiptoken=abc');
  });

  test('returns the Azure error instead of throwing when listing fails', async () => {
    mocks.fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: 'AuthorizationFailed', message: 'No read access to connected clusters.' },
        }),
        { status: 403, headers: { 'x-ms-request-id': 'request-1' } }
      )
    );

    const result = await getConnectedClusters(subscriptionId);

    expect(result.clusters).toEqual([]);
    expect(result.error).toContain('AuthorizationFailed');
    expect(result.error).toContain('No read access to connected clusters.');
    expect(result.error).toContain('HTTP 403');
    expect(result.error).toContain('request-1');
  });

  test('returns an error for a page that fails after an earlier page succeeded', async () => {
    mocks.fetch
      .mockResolvedValueOnce(
        json(200, {
          value: [connectedCluster('page-1', 'rg-1', 'ProvisionedCluster')],
          nextLink: `https://management.azure.com/subscriptions/${subscriptionId}/providers/Microsoft.Kubernetes/connectedClusters?$skiptoken=abc`,
        })
      )
      .mockResolvedValueOnce(json(403, { error: { code: 'AuthorizationFailed', message: 'x' } }));

    const result = await getConnectedClusters(subscriptionId);

    expect(result.clusters).toEqual([]);
    expect(result.error).toContain('AuthorizationFailed');
  });

  test('uses the active Azure CLI cloud endpoint and token scope', async () => {
    mocks.getAzureCloudEndpoints.mockResolvedValue({
      endpoint: 'https://management.usgovcloudapi.net',
      scope: 'https://management.core.usgovcloudapi.net/.default',
    });
    mocks.fetch.mockResolvedValue(json(200, { value: [] }));

    await getConnectedClusters(subscriptionId);

    expect(String(mocks.fetch.mock.calls[0][0])).toMatch(
      /^https:\/\/management\.usgovcloudapi\.net\/subscriptions\//
    );
    expect(credential.getToken).toHaveBeenCalledWith(
      'https://management.core.usgovcloudapi.net/.default',
      expect.anything()
    );
  });

  test('returns an error when the Azure cloud cannot be read', async () => {
    mocks.getAzureCloudEndpoints.mockRejectedValue(new Error('cloud show failed'));

    await expect(getConnectedClusters(subscriptionId)).resolves.toEqual({
      clusters: [],
      error: 'cloud show failed',
    });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test('returns an error for an invalid subscription ID', async () => {
    mocks.getSubscriptionCredential.mockImplementation(() => {
      throw new Error('Invalid subscription ID format');
    });

    await expect(getConnectedClusters('not-a-guid')).resolves.toEqual({
      clusters: [],
      error: 'Invalid subscription ID format',
    });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
