// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const command = vi.hoisted(() => vi.fn());
vi.mock('../shared/runCommandAsync', () => ({ runCommandAsync: command }));

import { checkNamespaceExists } from './az-namespace-access';
import { checkNamespaceStatus, createManagedNamespace } from './az-namespaces';
import { getSubscriptionCredential } from './az-token';

const subscriptionId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
const tenantId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const options = {
  subscriptionId,
  tenantId,
  resourceGroup: 'rg',
  clusterName: 'aks',
  namespaceName: 'project',
  cpuRequest: 250,
  cpuLimit: 1500,
  memoryRequest: 128,
  memoryLimit: 1536,
};
const fetchMock = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const missing = (code = 'ResourceNotFound') => json({ error: { code } }, 404);

beforeEach(() => {
  window.dispatchEvent(new CustomEvent('azure-auth-update'));
  getSubscriptionCredential(subscriptionId).clearCache();
  command.mockReset().mockImplementation((_command: string, args: string[]) => ({
    stdout: JSON.stringify(
      args[0] === 'cloud'
        ? {
            name: 'AzureCloud',
            endpoints: {
              resourceManager: 'https://management.azure.com',
              activeDirectoryResourceId: 'https://management.azure.com',
            },
          }
        : {
            accessToken: 'test-token',
            expires_on: Math.floor(Date.now() / 1000) + 3600,
            tenant: tenantId,
          }
    ),
    stderr: '',
  }));
  fetchMock.mockReset().mockImplementation(async (url, init) => {
    if (!String(url).includes('/managedNamespaces/')) {
      return json({ location: 'eastus2', properties: {} });
    }
    return init?.method === 'PUT'
      ? json({ properties: { provisioningState: 'Succeeded' } })
      : missing();
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test.each([
  {
    cloudName: 'AzureUSGovernment',
    endpoint: 'https://management.usgovcloudapi.net',
    audience: 'https://management.core.usgovcloudapi.net/',
  },
  {
    cloudName: 'AzureChinaCloud',
    endpoint: 'https://management.chinacloudapi.cn',
    audience: 'https://management.core.chinacloudapi.cn/',
  },
  {
    cloudName: 'CustomCloud',
    endpoint: 'https://arm.example.test',
    audience: 'https://identity.example.test/resources/arm',
  },
])('uses the named cloud, subscription and audience for $cloudName', async cloud => {
  command.mockResolvedValueOnce({
    stdout: JSON.stringify({
      name: cloud.cloudName,
      endpoints: {
        resourceManager: cloud.endpoint,
        activeDirectoryResourceId: cloud.audience,
      },
    }),
    stderr: '',
  });
  expect(await createManagedNamespace({ ...options, cloudName: cloud.cloudName })).toMatchObject({
    success: true,
  });
  expect(command.mock.calls).toEqual([
    ['az', ['cloud', 'show', '--name', cloud.cloudName, '--output', 'json']],
    [
      'az',
      [
        'account',
        'get-access-token',
        '--scope',
        `${cloud.audience}/.default`,
        '-o',
        'json',
        '--subscription',
        subscriptionId,
      ],
    ],
  ]);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  for (const [url] of fetchMock.mock.calls) {
    expect(String(url).startsWith(`${cloud.endpoint}/subscriptions/${subscriptionId}/`)).toBe(true);
  }
});

test.each(['00000000-0000-0000-0000-000000000002', 'tenant.example.test'])(
  'rejects a wrong or invalid tenant %s before HTTP',
  async selectedTenant => {
    expect(await createManagedNamespace({ ...options, tenantId: selectedTenant })).toMatchObject({
      success: false,
      error: expect.stringMatching(/tenant/i),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  }
);

test.each([
  { endpoint: 'https://override.example.test' },
  { scope: 'https://tokens.example.test/.default' },
  { endpoint: 'https://override.example.test', scope: 'https://tokens.example.test/.default' },
])('preserves explicit request options %j', async overrides => {
  expect(await createManagedNamespace({ ...options, ...overrides })).toMatchObject({
    success: true,
  });
  expect(command).toHaveBeenCalledWith('az', [
    'account',
    'get-access-token',
    '--scope',
    overrides.scope ?? 'https://management.azure.com/.default',
    '-o',
    'json',
    '--subscription',
    subscriptionId,
  ]);
  expect(command.mock.calls.filter(([, args]) => args[0] === 'cloud')).toHaveLength(
    overrides.endpoint && overrides.scope ? 0 : 1
  );
  for (const [url] of fetchMock.mock.calls) {
    expect(String(url).startsWith(`${overrides.endpoint ?? 'https://management.azure.com'}/`)).toBe(
      true
    );
  }
});

test('reports cloud lookup failure without falling back to public ARM', async () => {
  command.mockResolvedValue({ stdout: '', stderr: 'ERROR: cloud configuration unavailable' });
  expect(await createManagedNamespace({ ...options, cloudName: 'CustomCloud' })).toMatchObject({
    success: false,
    error: expect.stringContaining('cloud configuration unavailable'),
  });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(command).toHaveBeenCalledTimes(1);
});

test('does not start cloud discovery when already cancelled', async () => {
  const controller = new AbortController();
  controller.abort(new Error('Wizard closed'));
  expect(await createManagedNamespace({ ...options, signal: controller.signal })).toMatchObject({
    success: false,
    error: expect.stringContaining('Wizard closed'),
  });
  expect(command).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each(['cancel', 'timeout'])('stops stalled cloud discovery on %s', async mode => {
  vi.useFakeTimers();
  command.mockReturnValue(new Promise(() => {}));
  const controller = new AbortController();
  const result = createManagedNamespace({ ...options, signal: controller.signal, timeoutMs: 100 });
  await vi.advanceTimersByTimeAsync(0);
  if (mode === 'cancel') controller.abort(new Error('Wizard closed'));
  else await vi.advanceTimersByTimeAsync(100);
  expect(await result).toMatchObject({
    success: false,
    error: expect.stringContaining(mode === 'cancel' ? 'Wizard closed' : 'timed out'),
  });
  expect(command).toHaveBeenCalledTimes(1);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test.each(['ResourceNotFound', 'NotFound', 'NamespaceNotFound'])(
  'reports an available name only for a recognized namespace 404: %s',
  async code => {
    fetchMock.mockResolvedValue(missing(code));
    expect(await checkNamespaceExists('aks', 'rg', 'project', subscriptionId)).toEqual({
      exists: false,
      stdout: '',
      stderr: '',
    });
  }
);

test.each([
  ['ParentResourceNotFound', 404],
  ['ResourceGroupNotFound', 404],
  ['UnknownError', 404],
  ['AuthorizationFailed', 403],
  ['ResourceNotFound', 403],
] as const)('reports lookup %s as an error, not an available name', async (code, status) => {
  fetchMock.mockResolvedValue(json({ error: { code } }, status));
  expect(await checkNamespaceExists('aks', 'rg', 'project', subscriptionId)).toMatchObject({
    exists: false,
    error: expect.stringContaining(code),
  });
});

test.each(['Succeeded', 'Creating', undefined])(
  'reports an existing namespace with state %s',
  async provisioningState => {
    fetchMock.mockResolvedValue(json({ properties: { provisioningState } }));
    expect(await checkNamespaceExists('aks', 'rg', 'project', subscriptionId)).toEqual({
      exists: true,
      stdout: '',
      stderr: '',
    });
  }
);

test.each([undefined, null, [], 'invalid'])(
  'rejects malformed namespace properties %j',
  async properties => {
    fetchMock.mockResolvedValue(json({ properties }));
    expect(await checkNamespaceExists('aks', 'rg', 'project', subscriptionId)).toMatchObject({
      exists: false,
      error: expect.stringContaining('properties'),
    });
  }
);

test('rejects Arc status requests before authentication or HTTP', async () => {
  await expect(checkNamespaceStatus({ ...options, clusterType: 'aksarc' })).rejects.toThrow('Arc');
  expect(command).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});
