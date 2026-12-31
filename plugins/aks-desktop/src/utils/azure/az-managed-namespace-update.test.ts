// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  command: vi.fn(),
  token: vi.fn(),
  subscriptionCredential: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock('../shared/runCommandAsync', () => ({ runCommandAsync: mocks.command }));
vi.mock('./az-cli-path', () => ({ getAzCommand: () => 'az' }));
vi.mock('./az-token', async importOriginal => ({
  ...(await importOriginal<typeof import('./az-token')>()),
  azCliCredential: { getToken: mocks.token },
  getSubscriptionCredential: mocks.subscriptionCredential,
}));

import { resetPendingNamespaceWrites } from './az-managed-namespace-queue';
import type { ManagedNamespaceResource } from './az-managed-namespace-update';
import {
  getManagedNamespaceDetails,
  getManagedNamespaces,
  updateManagedNamespace,
} from './az-namespaces';

const scope = {
  subscriptionId: '11111111-2222-3333-4444-555555555555',
  resourceGroup: 'group',
  clusterName: 'cluster',
  namespaceName: 'namespace',
};
const resource = () => ({
  id: `/subscriptions/${scope.subscriptionId}/resourceGroups/group/providers/Microsoft.ContainerService/managedClusters/cluster/managedNamespaces/namespace`,
  name: 'namespace',
  type: 'Microsoft.ContainerService/managedClusters/managedNamespaces',
  location: 'eastus',
  eTag: '"version-1"',
  identity: { type: 'SystemAssigned' },
  systemData: { createdBy: 'owner' },
  tags: { team: 'platform' },
  properties: {
    labels: { existing: 'keep', replace: 'old' },
    annotations: { note: 'keep' },
    defaultResourceQuota: {
      cpuRequest: '100m',
      cpuLimit: '2',
      memoryRequest: '128Mi',
      memoryLimit: '2Gi',
    },
    defaultNetworkPolicy: { ingress: 'DenyAll', egress: 'AllowAll' },
    adoptionPolicy: 'Always',
    deletePolicy: 'Keep',
    provisioningState: 'Succeeded',
    portalFqdn: 'readonly',
  },
});
function json(status: number, body?: unknown, headers: Record<string, string> = {}) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
}
function request(index: number) {
  const [url, init] = mocks.fetch.mock.calls[index];
  return { url: String(url), ...(init as RequestInit) };
}
function body() {
  return JSON.parse(request(1).body as string);
}
function successfulPut(status = 200) {
  mocks.fetch
    .mockResolvedValueOnce(json(200, resource()))
    .mockResolvedValueOnce(json(status, resource()))
    .mockResolvedValueOnce(json(200, resource()));
}

beforeEach(() => {
  vi.useFakeTimers();
  resetPendingNamespaceWrites();
  window.dispatchEvent(new CustomEvent('azure-auth-update'));
  mocks.subscriptionCredential.mockReset().mockReturnValue({ getToken: mocks.token });
  mocks.command.mockReset().mockImplementation(async (_command, args) => ({
    stdout: JSON.stringify(
      args[0] === 'cloud'
        ? {
            name: 'AzureCloud',
            endpoints: {
              resourceManager: 'https://management.azure.com/',
              activeDirectoryResourceId: 'https://management.azure.com',
            },
          }
        : { id: scope.subscriptionId, tenantId: 'target-tenant' }
    ),
    stderr: '',
  }));
  mocks.fetch.mockReset();
  mocks.token.mockReset().mockResolvedValue({ token: 'test-token', expiresOnTimestamp: 9e12 });
  vi.stubGlobal('fetch', mocks.fetch);
});
afterEach(() => {
  // Resource operations must be REST, never Azure CLI resource commands.
  for (const [, args] of mocks.command.mock.calls) {
    if (args[0] === 'cloud') {
      expect(args).toEqual(['cloud', 'show', '--output', 'json']);
      continue;
    }
    expect(args).toEqual([
      'account',
      'show',
      '-o',
      'json',
      ...(args.length === 6 ? ['--subscription', expect.any(String)] : []),
    ]);
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('managed namespace REST update', () => {
  test('resolves an omitted collection subscription through the bound account', async () => {
    mocks.fetch.mockResolvedValueOnce(json(200, { value: [{ name: 'project' }] }));

    await expect(
      getManagedNamespaces({
        resourceGroup: scope.resourceGroup,
        clusterName: scope.clusterName,
      })
    ).resolves.toEqual(['project']);

    expect(request(0).url).toContain(`/subscriptions/${scope.subscriptionId}/`);
    expect(mocks.command).toHaveBeenCalledWith('az', ['account', 'show', '-o', 'json']);
  });

  test.each(['subscription', 'sub-other'])(
    'rejects invalid subscription selector %s before account lookup',
    async subscriptionId => {
      await expect(updateManagedNamespace({ ...scope, subscriptionId })).rejects.toThrow(
        'The subscription ID must be a GUID.'
      );
      expect(mocks.command).not.toHaveBeenCalled();
      expect(mocks.token).not.toHaveBeenCalled();
      expect(mocks.fetch).not.toHaveBeenCalled();
    }
  );

  test('returns full ARM details and encodes Unicode path segments', async () => {
    mocks.fetch.mockResolvedValueOnce(json(200, resource()));
    await expect(
      getManagedNamespaceDetails({ ...scope, resourceGroup: 'résumé ?#' })
    ).resolves.toEqual(resource());
    expect(request(0).url).toContain('/resourceGroups/r%C3%A9sum%C3%A9%20%3F%23/');
    expect(request(0).url).toContain('api-version=2026-01-01');
    expect(mocks.command).toHaveBeenCalledWith('az', [
      'account',
      'show',
      '-o',
      'json',
      '--subscription',
      scope.subscriptionId,
    ]);
    expect(mocks.token).toHaveBeenCalledWith(
      ['https://management.azure.com/.default'],
      expect.objectContaining({ tenantId: 'target-tenant' })
    );
  });

  test.each(['azure-asyncoperation', 'location'])(
    'uses the target subscription tenant for GET, PUT, %s polling and final GET',
    async header => {
      mocks.token.mockImplementation(async (_scope, options) => ({
        token: options?.tenantId === 'target-tenant' ? 'target-token' : 'default-tenant-token',
        expiresOnTimestamp: 9e12,
      }));
      mocks.fetch
        .mockResolvedValueOnce(json(200, resource()))
        .mockResolvedValueOnce(json(202, undefined, { [header]: '/operations/op' }))
        .mockResolvedValueOnce(json(200, { status: 'Succeeded' }))
        .mockResolvedValueOnce(json(200, resource()));

      const result = updateManagedNamespace(scope);
      await vi.runAllTimersAsync();
      await expect(result).resolves.toEqual(resource());
      expect(mocks.command).toHaveBeenCalledTimes(4);
      expect(mocks.subscriptionCredential).toHaveBeenCalledExactlyOnceWith(scope.subscriptionId);
      expect(mocks.token).toHaveBeenCalledTimes(1);
      for (let index = 0; index < 4; index++) {
        expect(request(index).headers).toMatchObject({ Authorization: 'Bearer target-token' });
      }
      expect(mocks.token).toHaveBeenCalledWith(
        ['https://management.azure.com/.default'],
        expect.objectContaining({ tenantId: 'target-tenant' })
      );
    }
  );

  test.each(['', '{malformed', '{"id":"subscription"}'])(
    'aborts before tokens or HTTP when target account resolution fails: %s',
    async stdout => {
      successfulPut();
      mocks.command.mockResolvedValue({ stdout, stderr: '' });
      await expect(updateManagedNamespace(scope)).rejects.toThrow(/Not logged in|parse account/);
      expect(mocks.token).not.toHaveBeenCalled();
      expect(mocks.fetch).not.toHaveBeenCalled();
    }
  );

  test('propagates a target subscription lookup error without using the default tenant', async () => {
    mocks.fetch.mockResolvedValueOnce(json(200, resource()));
    mocks.command.mockResolvedValue({
      stdout: '',
      stderr: 'ERROR: The subscription does not exist in this account.',
    });
    await expect(getManagedNamespaceDetails(scope)).rejects.toThrow(/subscription does not exist/);
    expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test.each(['preparation', 'write'])(
    'preserves an account lookup error during %s confirmation',
    async phase => {
      let accountReads = 0;
      mocks.command.mockImplementation(async (_command, args) => {
        if (args[0] === 'cloud') {
          return {
            stdout: JSON.stringify({
              name: 'AzureCloud',
              endpoints: {
                resourceManager: 'https://management.azure.com/',
                activeDirectoryResourceId: 'https://management.azure.com',
              },
            }),
            stderr: '',
          };
        }
        accountReads += 1;
        const failedRead = phase === 'preparation' ? 2 : 3;
        return accountReads === failedRead
          ? { stdout: '', stderr: 'ERROR: account lookup temporarily unavailable' }
          : {
              stdout: JSON.stringify({
                id: scope.subscriptionId,
                tenantId: 'target-tenant',
              }),
              stderr: '',
            };
      });
      mocks.fetch.mockResolvedValueOnce(json(200, resource()));
      await expect(updateManagedNamespace(scope)).rejects.toThrow(
        'account lookup temporarily unavailable'
      );
      expect(mocks.fetch).toHaveBeenCalledTimes(phase === 'preparation' ? 0 : 1);
    }
  );

  test('cancels a pending subscription lookup before requesting a token', async () => {
    const controller = new AbortController();
    mocks.command.mockImplementation(() => new Promise(() => {}));
    const result = updateManagedNamespace({ ...scope, signal: controller.signal }).catch(
      error => error
    );
    expect(mocks.command).toHaveBeenCalledTimes(1);
    controller.abort(new Error('account lookup canceled'));
    expect(await result).toMatchObject({ message: 'account lookup canceled' });
    expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test.each([200, 201])(
    'quota-only %i update preserves writable data and strips read-only data',
    async status => {
      successfulPut(status);
      await updateManagedNamespace({ ...scope, cpuRequest: 250 });
      const current = resource();
      expect(body()).toEqual({
        location: current.location,
        tags: current.tags,
        properties: {
          labels: current.properties.labels,
          annotations: current.properties.annotations,
          defaultResourceQuota: { ...current.properties.defaultResourceQuota, cpuRequest: '250m' },
          defaultNetworkPolicy: current.properties.defaultNetworkPolicy,
          adoptionPolicy: 'Always',
          deletePolicy: 'Keep',
        },
      });
      expect(request(1).method).toBe('PUT');
      expect(request(1).headers).toMatchObject({ 'If-Match': '"version-1"' });
      expect(request(2).method).toBe('GET');
      expect(mocks.fetch).toHaveBeenCalledTimes(3);
    }
  );

  test('merges labels without losing quotas, policy, tags or annotations', async () => {
    successfulPut();
    await updateManagedNamespace({ ...scope, labels: { replace: 'new', project: 'demo' } });
    expect(body().properties).toMatchObject({
      defaultResourceQuota: resource().properties.defaultResourceQuota,
      defaultNetworkPolicy: resource().properties.defaultNetworkPolicy,
      annotations: resource().properties.annotations,
      labels: { existing: 'keep', replace: 'new', project: 'demo' },
    });
  });

  test('converts numeric units including zero and leaves omitted fields unchanged', async () => {
    successfulPut();
    await updateManagedNamespace({
      ...scope,
      cpuRequest: 0,
      cpuLimit: 700,
      memoryRequest: 0,
      memoryLimit: 512,
      ingressPolicy: 'AllowSameNamespace',
    });
    expect(body().properties.defaultResourceQuota).toEqual({
      cpuRequest: '0m',
      cpuLimit: '700m',
      memoryRequest: '0Mi',
      memoryLimit: '512Mi',
    });
    expect(body().properties.defaultNetworkPolicy).toEqual({
      ingress: 'AllowSameNamespace',
      egress: 'AllowAll',
    });
  });

  test('serializes small quota values without exponent notation', async () => {
    successfulPut();
    await updateManagedNamespace({
      ...scope,
      memoryRequest: 0.0000005,
      cpuRequest: 0.00000025,
    });
    expect(body().properties.defaultResourceQuota).toMatchObject({
      memoryRequest: '0.0000005Mi',
      cpuRequest: '0.00000025m',
    });
  });

  test.each([403, 404, 409, 412, 500])('aborts on initial GET %i without PUT', async status => {
    mocks.fetch.mockImplementation(() =>
      Promise.resolve(json(status, { error: { code: 'ReadFailed', message: 'read denied' } }))
    );
    const result = updateManagedNamespace(scope).catch(error => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ status, code: 'ReadFailed' });
    expect(mocks.fetch.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
  });

  test.each([403, 404, 409, 412, 500])(
    'does not replay PUT %i and retains Azure IDs',
    async status => {
      mocks.fetch.mockResolvedValueOnce(json(200, resource())).mockResolvedValueOnce(
        json(
          status,
          { error: { code: 'UpdateFailed', message: 'conflict' } },
          {
            'x-ms-request-id': 'req',
            'x-ms-correlation-request-id': 'corr',
          }
        )
      );
      await expect(updateManagedNamespace(scope)).rejects.toMatchObject({
        status,
        code: 'UpdateFailed',
        requestId: 'req',
        correlationId: 'corr',
      });
      expect(mocks.fetch).toHaveBeenCalledTimes(2);
    }
  );

  test('re-reads and retries a PUT rejected while the parent AKS cluster is updating', async () => {
    const refreshed = resource();
    refreshed.eTag = '"version-2"';
    refreshed.tags = { team: 'updated-concurrently' };
    refreshed.properties.labels = { existing: 'keep', replace: 'updated-concurrently' };
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(
        json(400, {
          error: {
            code: 'BadRequest',
            message:
              'The managed cluster cluster is in Updating state, please wait for it to succeed.',
          },
        })
      )
      .mockResolvedValueOnce(json(200, refreshed, { etag: '"version-2"' }))
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(200, resource()));

    const result = updateManagedNamespace({ ...scope, cpuRequest: 250 });
    await vi.runAllTimersAsync();
    await result;

    expect(mocks.fetch).toHaveBeenCalledTimes(5);
    expect(request(1).headers).toMatchObject({ 'If-Match': '"version-1"' });
    expect(request(3).headers).toMatchObject({ 'If-Match': '"version-2"' });
    expect(JSON.parse(request(3).body as string)).toMatchObject({
      tags: { team: 'updated-concurrently' },
      properties: {
        labels: { existing: 'keep', replace: 'updated-concurrently' },
        defaultResourceQuota: { cpuRequest: '250m' },
      },
    });
  });

  test('does not retry a different PUT BadRequest', async () => {
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(
        json(400, { error: { code: 'BadRequest', message: 'Invalid namespace quota' } })
      );

    await expect(updateManagedNamespace(scope)).rejects.toMatchObject({
      status: 400,
      code: 'BadRequest',
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  test.each([
    undefined,
    {},
    { ...resource(), properties: undefined },
    { ...resource(), location: undefined },
    { ...resource(), properties: { labels: [] } },
    { ...resource(), properties: { defaultResourceQuota: null } },
    { ...resource(), properties: { defaultNetworkPolicy: { ingress: 7 } } },
    { ...resource(), tags: { bad: 7 } },
  ])('rejects malformed or partial initial resource %# without PUT', async value => {
    mocks.fetch.mockResolvedValueOnce(json(200, value));
    await expect(updateManagedNamespace(scope)).rejects.toThrow(/Malformed/);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  test('preserves legacy optional subscription via existing read-only account helper', async () => {
    const legacySubId = '11111111-1111-1111-1111-111111111111';
    const account = { id: legacySubId, tenantId: 'tenant' };
    mocks.command.mockImplementation(async (_command, args) => ({
      stdout: JSON.stringify(
        args[0] === 'cloud'
          ? {
              name: 'AzureCloud',
              endpoints: {
                resourceManager: 'https://management.azure.com/',
                activeDirectoryResourceId: 'https://management.azure.com',
              },
            }
          : account
      ),
      stderr: '',
    }));
    mocks.fetch.mockResolvedValueOnce(json(200, resource()));
    await getManagedNamespaceDetails({ ...scope, subscriptionId: undefined });
    expect(request(0).url).toContain(`/subscriptions/${legacySubId}/`);
    expect(mocks.command).toHaveBeenCalledTimes(3);
    expect(mocks.subscriptionCredential).toHaveBeenCalledWith(legacySubId);
    expect(mocks.token).toHaveBeenCalledWith(
      ['https://management.azure.com/.default'],
      expect.objectContaining({ tenantId: 'tenant' })
    );
  });

  test('aborts if the selected identity changes before the write begins', async () => {
    mocks.command
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          id: scope.subscriptionId,
          tenantId: 'target-tenant',
          user: { name: 'first@example.com' },
        }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          name: 'AzureCloud',
          endpoints: {
            resourceManager: 'https://management.azure.com/',
            activeDirectoryResourceId: 'https://management.azure.com',
          },
        }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          id: scope.subscriptionId,
          tenantId: 'target-tenant',
          user: { name: 'first@example.com' },
        }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          id: scope.subscriptionId,
          tenantId: 'target-tenant',
          user: { name: 'second@example.com' },
        }),
        stderr: '',
      });
    mocks.fetch.mockResolvedValueOnce(json(200, resource()));

    await expect(updateManagedNamespace(scope)).rejects.toThrow(
      'Azure account changed while the managed namespace operation was running'
    );
    expect(mocks.token).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  test('rechecks the identity before the REST write', async () => {
    let accountReads = 0;
    mocks.command.mockImplementation(async (_command, args) => {
      if (args[0] === 'cloud') {
        return {
          stdout: JSON.stringify({
            name: 'AzureCloud',
            endpoints: {
              resourceManager: 'https://management.azure.com/',
              activeDirectoryResourceId: 'https://management.azure.com',
            },
          }),
          stderr: '',
        };
      }
      accountReads += 1;
      return {
        stdout: JSON.stringify({
          id: scope.subscriptionId,
          tenantId: 'target-tenant',
          user: { name: `${accountReads >= 3 ? 'second' : 'first'}@example.com` },
        }),
        stderr: '',
      };
    });
    mocks.token.mockResolvedValue({
      token: 'target-token',
      expiresOnTimestamp: Date.now() + 3600_000,
    });
    mocks.fetch.mockResolvedValueOnce(json(200, resource()));
    const result = updateManagedNamespace(scope).catch(error => error);
    expect(await result).toMatchObject({
      message: expect.stringContaining('Azure account changed'),
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  test('bounds account and cloud context resolution for standalone details reads', async () => {
    mocks.command.mockReturnValue(new Promise(() => {}));
    const result = getManagedNamespaceDetails(scope).catch(error => error);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(result).resolves.toMatchObject({
      message: 'Azure request timed out after 60000 ms',
    });
    expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test('renews a token that cannot cover the update deadline', async () => {
    mocks.token
      .mockResolvedValueOnce({
        token: 'short-token',
        expiresOnTimestamp: Date.now() + 60_000,
      })
      .mockResolvedValueOnce({
        token: 'long-token',
        expiresOnTimestamp: Date.now() + 11 * 60_000,
      });
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(200, resource()));
    const result = updateManagedNamespace(scope);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual(resource());
    expect(mocks.token).toHaveBeenCalledTimes(2);
    expect(request(0).headers).toMatchObject({ Authorization: 'Bearer long-token' });
  });

  test('rejects an identity switch during token renewal', async () => {
    mocks.token
      .mockResolvedValueOnce({
        token: 'short-token',
        expiresOnTimestamp: Date.now() + 61_000,
      })
      .mockResolvedValueOnce({
        token: 'replacement-token',
        expiresOnTimestamp: Date.now() + 11 * 60_000,
      });
    let accountReads = 0;
    mocks.command.mockImplementation(async (_command, args) => {
      if (args[0] === 'cloud') {
        return {
          stdout: JSON.stringify({
            name: 'AzureCloud',
            endpoints: {
              resourceManager: 'https://management.azure.com/',
              activeDirectoryResourceId: 'https://management.azure.com',
            },
          }),
          stderr: '',
        };
      }
      accountReads += 1;
      return {
        stdout: JSON.stringify({
          id: scope.subscriptionId,
          tenantId: 'target-tenant',
          user: { name: `${accountReads >= 6 ? 'second' : 'first'}@example.com` },
        }),
        stderr: '',
      };
    });
    mocks.fetch.mockResolvedValueOnce(json(200, resource())).mockResolvedValueOnce(
      json(202, undefined, {
        'azure-asyncoperation': '/operations/op',
        'retry-after': '70',
      })
    );
    const result = updateManagedNamespace(scope).catch(error => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({
      message: 'Azure account changed while renewing the managed namespace token',
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  test.each([200, 201, 202])(
    'noWait submits PUT %i and returns accepted response without final GET',
    async status => {
      const accepted = { accepted: true };
      mocks.fetch
        .mockResolvedValueOnce(json(200, resource()))
        .mockResolvedValueOnce(
          json(status, accepted, { 'azure-asyncoperation': 'https://untrusted.example/op' })
        );
      await expect(updateManagedNamespace({ ...scope, noWait: true })).resolves.toEqual(accepted);
      expect(mocks.fetch).toHaveBeenCalledTimes(2);
    }
  );

  test('accepts empty noWait response', async () => {
    mocks.fetch.mockResolvedValueOnce(json(200, resource())).mockResolvedValueOnce(json(202));
    await expect(updateManagedNamespace({ ...scope, noWait: true })).resolves.toEqual({});
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  test.each(['Failed', 'Error', 'Canceled'])(
    'rejects noWait PUT state %s',
    async provisioningState => {
      const failed = resource();
      mocks.fetch.mockResolvedValueOnce(json(200, resource())).mockResolvedValueOnce(
        json(202, {
          ...failed,
          properties: { ...failed.properties, provisioningState },
        })
      );
      await expect(updateManagedNamespace({ ...scope, noWait: true })).rejects.toThrow(
        `Managed namespace operation ${provisioningState}`
      );
      expect(mocks.fetch).toHaveBeenCalledTimes(2);
    }
  );

  test.each([200, 201, 202])(
    'waits on Azure-AsyncOperation for PUT %i then performs final GET',
    async status => {
      mocks.fetch
        .mockResolvedValueOnce(json(200, resource()))
        .mockResolvedValueOnce(
          json(status, undefined, {
            'azure-asyncoperation': '/operations/op?api-version=custom',
            'retry-after': '2',
          })
        )
        .mockResolvedValueOnce(json(200, { status: 'Running' }, { 'retry-after': '3' }))
        .mockResolvedValueOnce(json(200, { status: 'Succeeded' }))
        .mockResolvedValueOnce(json(200, resource()));
      const result = updateManagedNamespace(scope);
      await vi.advanceTimersByTimeAsync(1999);
      expect(mocks.fetch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(request(2).url).toBe('https://management.azure.com/operations/op?api-version=custom');
      await vi.advanceTimersByTimeAsync(3000);
      await expect(result).resolves.toEqual(resource());
      expect(request(4).url).toBe(request(0).url);
      expect(mocks.fetch).toHaveBeenCalledTimes(5);
    }
  );

  test('honors HTTP-date Retry-After and polls Location resource', async () => {
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(
        json(202, undefined, {
          location: '/operations/location',
          'retry-after': new Date(Date.now() + 5000).toUTCString(),
        })
      )
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(200, resource()));
    const result = updateManagedNamespace(scope);
    await vi.advanceTimersByTimeAsync(4000);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toEqual(resource());
    expect(request(2).url).toContain('/operations/location');
  });

  test('polls a Location operation status response and follows same-origin continuation', async () => {
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(202, undefined, { location: '/operations/first' }))
      .mockResolvedValueOnce(json(202, { status: 'Running' }, { location: '/operations/second' }))
      .mockResolvedValueOnce(json(200, { status: 'Succeeded' }))
      .mockResolvedValueOnce(json(200, resource()));
    const result = updateManagedNamespace(scope);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual(resource());
    expect(request(3).url).toContain('/operations/second');
  });

  test('continues a Location poll with an empty HTTP 202 response', async () => {
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(202, undefined, { location: '/operations/op' }))
      .mockResolvedValueOnce(json(202))
      .mockResolvedValueOnce(json(200, { status: 'Succeeded' }))
      .mockResolvedValueOnce(json(200, resource()));
    const result = updateManagedNamespace(scope);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual(resource());
    expect(mocks.fetch).toHaveBeenCalledTimes(5);
  });

  test('continues a Location poll when HTTP 202 returns status Succeeded until HTTP 200', async () => {
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(202, undefined, { location: '/operations/op' }))
      .mockResolvedValueOnce(json(202, { status: 'Succeeded' }))
      .mockResolvedValueOnce(json(200, { status: 'Succeeded' }))
      .mockResolvedValueOnce(json(200, resource()));
    const result = updateManagedNamespace(scope);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual(resource());
    expect(mocks.fetch).toHaveBeenCalledTimes(5);
  });

  test.each([200, 204])(
    'completes a bodyless Location HTTP %i with a final successful namespace GET',
    async status => {
      mocks.fetch
        .mockResolvedValueOnce(json(200, resource()))
        .mockResolvedValueOnce(json(202, undefined, { location: '/operations/op' }))
        .mockResolvedValueOnce(json(status))
        .mockResolvedValueOnce(json(200, resource()));
      const result = updateManagedNamespace(scope).catch(error => error);
      await vi.runAllTimersAsync();
      expect(await result).toEqual(resource());
      expect(mocks.fetch).toHaveBeenCalledTimes(4);
      expect(request(2).url).toContain('/operations/op');
      expect(request(3).url).toBe(request(0).url);
      expect(request(3).method).toBe('GET');
    }
  );

  test.each([200, 204])(
    'does not treat bodyless Location HTTP %i as success when the final namespace failed',
    async status => {
      const failed = resource();
      failed.properties.provisioningState = 'Failed';
      mocks.fetch
        .mockResolvedValueOnce(json(200, resource()))
        .mockResolvedValueOnce(json(202, undefined, { location: '/operations/op' }))
        .mockResolvedValueOnce(json(status))
        .mockResolvedValueOnce(json(200, failed));
      const result = updateManagedNamespace(scope).catch(error => error);
      await vi.runAllTimersAsync();
      expect(await result).toMatchObject({
        message: expect.stringContaining('operation Failed'),
      });
      expect(mocks.fetch).toHaveBeenCalledTimes(4);
      expect(request(3).url).toBe(request(0).url);
    }
  );

  test('propagates a final GET failure after a bodyless Location completion', async () => {
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(202, undefined, { location: '/operations/op' }))
      .mockResolvedValueOnce(json(204))
      .mockResolvedValueOnce(json(404, { error: { code: 'Gone', message: 'gone' } }));
    const result = updateManagedNamespace(scope).catch(error => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ status: 404, code: 'Gone' });
    expect(mocks.fetch).toHaveBeenCalledTimes(4);
  });

  test.each([
    ['azure-asyncoperation', 200],
    ['azure-asyncoperation', 204],
    ['resource', 200],
    ['resource', 204],
  ] as const)('rejects a bodyless %s HTTP %i poll as malformed', async (kind, status) => {
    const updating = resource();
    updating.properties.provisioningState = 'Updating';
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(
        json(201, updating, kind === 'resource' ? {} : { [kind]: '/operations/op' })
      )
      .mockResolvedValueOnce(json(status));
    const result = updateManagedNamespace(scope).catch(error => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({
      message: expect.stringContaining('Malformed operation status'),
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
  });

  test('does not silently select a subscription if explicit scope is blank', async () => {
    await expect(updateManagedNamespace({ ...scope, subscriptionId: '' })).rejects.toThrow(
      'The subscription ID must be a GUID.'
    );
    expect(mocks.command).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test('reports missing current subscription instead of sending a resource request', async () => {
    mocks.command.mockResolvedValue({ stdout: '', stderr: '' });
    await expect(updateManagedNamespace({ ...scope, subscriptionId: undefined })).rejects.toThrow(
      /Not logged in/
    );
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test('a previously aborted signal prevents token and HTTP requests', async () => {
    const controller = new AbortController();
    controller.abort(new Error('already canceled'));
    await expect(updateManagedNamespace({ ...scope, signal: controller.signal })).rejects.toThrow(
      /already canceled/
    );
    expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test('polls the single resource when 201 provisioning is still Updating', async () => {
    const updating = resource();
    updating.properties.provisioningState = 'Updating';
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(201, updating))
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(200, resource()));
    const result = updateManagedNamespace(scope);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual(resource());
    expect(request(2).url).toBe(request(0).url);
  });

  test.each(['Failed', 'Error', 'Canceled', 'Cancelled', '', undefined, 7])(
    'rejects terminal or malformed operation status %s with Azure IDs',
    async status => {
      mocks.fetch
        .mockResolvedValueOnce(json(200, resource()))
        .mockResolvedValueOnce(json(202, undefined, { 'azure-asyncoperation': '/operations/op' }))
        .mockResolvedValueOnce(
          json(
            200,
            {
              status,
              error: { code: 'OperationFailure', message: 'service detail' },
            },
            { 'x-ms-request-id': 'op-req', 'x-ms-correlation-request-id': 'op-corr' }
          )
        );
      const result = updateManagedNamespace(scope).catch(error => error);
      await vi.runAllTimersAsync();
      expect(await result).toMatchObject({
        code: 'OperationFailure',
        requestId: 'op-req',
        correlationId: 'op-corr',
      });
      expect(await result).toMatchObject({ message: expect.stringContaining('service detail') });
      expect(mocks.fetch).toHaveBeenCalledTimes(3);
    }
  );

  test('keeps provider-specific status, HTTP 202 Location JSON bodies, and nonterminal final GETs pending until Succeeded', async () => {
    const updating = resource();
    updating.properties.provisioningState = 'Updating';
    const succeeded202 = resource();
    succeeded202.properties.provisioningState = 'Succeeded';

    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(202, undefined, { 'azure-asyncoperation': '/operations/op' }))
      .mockResolvedValueOnce(json(200, { status: 'Unknown' }))
      .mockResolvedValueOnce(json(200, { status: 'Succeeded' }))
      .mockResolvedValueOnce(json(200, updating))
      .mockResolvedValueOnce(json(200, resource()));
    const opResult = updateManagedNamespace(scope);
    await vi.runAllTimersAsync();
    await expect(opResult).resolves.toEqual(resource());
    expect(mocks.fetch).toHaveBeenCalledTimes(6);

    mocks.fetch.mockReset();
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(202, undefined, { location: '/operations/loc' }))
      .mockResolvedValueOnce(json(202, {}))
      .mockResolvedValueOnce(json(202, succeeded202))
      .mockResolvedValueOnce(json(200, { properties: { provisioningState: 'Succeeded' } }))
      .mockResolvedValueOnce(json(200, resource()));
    const locResult = updateManagedNamespace(scope);
    await vi.runAllTimersAsync();
    await expect(locResult).resolves.toEqual(resource());
    expect(mocks.fetch).toHaveBeenCalledTimes(6);
  });

  test.each([
    'https://untrusted.example/operations/op',
    '//untrusted.example/op',
    'http://management.azure.com/op',
    'https://management.azure.com:8443/op',
    'https://user:password@management.azure.com/op',
    'https://[',
  ])('rejects untrusted continuation %s before acquiring another token', async url => {
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(202, undefined, { 'azure-asyncoperation': url }));
    await expect(updateManagedNamespace(scope)).rejects.toThrow(/untrusted|Invalid operation URL/);
    expect(mocks.token).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  test('rejects redirected poll host after first operation response', async () => {
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(202, undefined, { 'azure-asyncoperation': '/operations/op' }))
      .mockResolvedValueOnce(
        json(200, { status: 'Running' }, { location: 'https://untrusted.example/op' })
      );
    const result = updateManagedNamespace(scope).catch(error => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ message: expect.stringMatching(/untrusted/) });
    expect(mocks.token).toHaveBeenCalledTimes(1);
  });

  test('cancels while waiting without further requests', async () => {
    const controller = new AbortController();
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(
        json(202, undefined, { 'azure-asyncoperation': '/operations/op', 'retry-after': '30' })
      );
    const result = updateManagedNamespace({ ...scope, signal: controller.signal }).catch(
      error => error
    );
    await vi.advanceTimersByTimeAsync(1);
    controller.abort(new Error('user canceled'));
    expect(await result).toMatchObject({ message: 'user canceled' });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  test('honors a 90-second transport retry during polling within the update deadline', async () => {
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(202, undefined, { 'azure-asyncoperation': '/operations/op' }))
      .mockResolvedValueOnce(json(429, { error: { code: 'Throttled' } }, { 'retry-after': '90' }))
      .mockResolvedValueOnce(json(200, { status: 'Succeeded' }))
      .mockResolvedValueOnce(json(200, resource()));
    const result = updateManagedNamespace(scope).catch(error => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(89_999);
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual(resource());
    expect(mocks.fetch).toHaveBeenCalledTimes(5);
    expect(request(2).url).toBe(request(3).url);
    expect(request(4).url).toBe(request(0).url);
  });

  test('rejects a transport retry when the selected account changes during Retry-After', async () => {
    let accountReads = 0;
    mocks.command.mockImplementation(async (_command, args) => {
      if (args[0] === 'cloud') {
        return {
          stdout: JSON.stringify({
            name: 'AzureCloud',
            endpoints: {
              resourceManager: 'https://management.azure.com/',
              activeDirectoryResourceId: 'https://management.azure.com',
            },
          }),
          stderr: '',
        };
      }
      accountReads += 1;
      return {
        stdout: JSON.stringify({
          id: scope.subscriptionId,
          tenantId: accountReads >= 4 ? 'other-tenant' : 'target-tenant',
        }),
        stderr: '',
      };
    });
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(202, undefined, { 'azure-asyncoperation': '/operations/op' }))
      .mockResolvedValueOnce(json(429, { error: { code: 'Throttled' } }, { 'retry-after': '90' }));

    const result = updateManagedNamespace(scope).catch(error => error);
    await vi.advanceTimersByTimeAsync(91_000);

    expect(await result).toMatchObject({
      message: 'Azure account changed while the managed namespace operation was running',
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
  });

  test('revalidates account identity after the bounded verification freshness interval', async () => {
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(
        json(202, undefined, { location: '/operations/op', 'retry-after': '31' })
      )
      .mockResolvedValueOnce(json(200, undefined))
      .mockResolvedValueOnce(json(200, resource()));
    const result = updateManagedNamespace(scope);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual(resource());
    expect(mocks.command).toHaveBeenCalledTimes(5);
  });

  test('bounds a transport retry by the outer deadline rather than a fresh per-poll budget', async () => {
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(
        json(202, undefined, {
          'azure-asyncoperation': '/operations/op',
          'retry-after': '590',
        })
      )
      .mockResolvedValueOnce(json(429, undefined, { 'retry-after': '90' }));
    const result = updateManagedNamespace(scope).catch(error => error);
    await vi.advanceTimersByTimeAsync(590_000);
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toMatchObject({
      message: 'Managed namespace update timed out after 10 minutes',
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('cancels a transport retry delay without another request', async () => {
    const controller = new AbortController();
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(202, undefined, { 'azure-asyncoperation': '/operations/op' }))
      .mockResolvedValueOnce(json(429, undefined, { 'retry-after': '90' }));
    const result = updateManagedNamespace({ ...scope, signal: controller.signal }).catch(
      error => error
    );
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort(new Error('retry canceled'));
    expect(await result).toMatchObject({ message: 'retry canceled' });
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('bounds the entire update including very long Retry-After', async () => {
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(
        json(202, undefined, { 'azure-asyncoperation': '/operations/op', 'retry-after': '99999' })
      );
    const result = updateManagedNamespace(scope).catch(error => error);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(await result).toMatchObject({ message: expect.stringMatching(/timed out/) });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  test.each(['Failed', 'Error', 'Canceled', undefined])(
    'rejects terminal or malformed final single-resource GET state %s',
    async finalState => {
      const final = resource();
      final.properties.provisioningState = finalState as string;
      mocks.fetch
        .mockResolvedValueOnce(json(200, resource()))
        .mockResolvedValueOnce(json(200, resource()))
        .mockResolvedValueOnce(json(200, final));
      await expect(updateManagedNamespace(scope)).rejects.toThrow(/operation|Final|Malformed/);
      expect(mocks.fetch).toHaveBeenCalledTimes(3);
    }
  );

  test.each(['Updating', 'Unknown'])(
    'continues polling final single-resource GET when state is %s until Succeeded',
    async pendingState => {
      const pending = resource();
      pending.properties.provisioningState = pendingState;
      mocks.fetch
        .mockResolvedValueOnce(json(200, resource()))
        .mockResolvedValueOnce(json(200, resource()))
        .mockResolvedValueOnce(json(200, pending))
        .mockResolvedValueOnce(json(200, resource()));
      const result = updateManagedNamespace(scope);
      await vi.runAllTimersAsync();
      await expect(result).resolves.toEqual(resource());
      expect(mocks.fetch).toHaveBeenCalledTimes(4);
    }
  );

  test('propagates final GET failure instead of reporting successful update', async () => {
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(404, { error: { code: 'Gone', message: 'gone' } }));
    await expect(updateManagedNamespace(scope)).rejects.toMatchObject({
      status: 404,
      code: 'Gone',
    });
  });

  test.each([undefined, '"header-version"'])(
    'uses header ETag when present and omits If-Match without any ETag',
    async etag => {
      const current = resource();
      delete (current as Partial<typeof current>).eTag;
      mocks.fetch
        .mockResolvedValueOnce(json(200, current, etag ? { etag } : {}))
        .mockResolvedValueOnce(json(200, resource()));
      await updateManagedNamespace({ ...scope, noWait: true });
      expect((request(1).headers as Record<string, string>)['If-Match']).toBe(etag);
    }
  );

  test.each([
    [{ namespaceName: '..' }, 'The namespace name must be a Kubernetes DNS label.'],
    [{ namespaceName: '.' }, 'The namespace name must be a Kubernetes DNS label.'],
    [{ namespaceName: 'Bad_NS' }, 'The namespace name must be a Kubernetes DNS label.'],
    [{ namespaceName: 'ns/sub' }, 'The namespace name must be a Kubernetes DNS label.'],
    [
      { clusterName: '..' },
      'Invalid clusterName: expected a nonempty name without slashes, other than "." or "..".',
    ],
    [
      { clusterName: 'cluster/bad' },
      'Invalid clusterName: expected a nonempty name without slashes, other than "." or "..".',
    ],
    [
      { clusterName: 'cluster\\bad' },
      'Invalid clusterName: expected a nonempty name without slashes, other than "." or "..".',
    ],
    [
      { resourceGroup: '..' },
      'Invalid resourceGroup: expected a nonempty name without slashes, other than "." or "..".',
    ],
    [
      { resourceGroup: 'rg/bad' },
      'Invalid resourceGroup: expected a nonempty name without slashes, other than "." or "..".',
    ],
    [{ subscriptionId: '..' }, 'The subscription ID must be a GUID.'],
  ])('rejects invalid scope %o before any CLI or HTTP call', async (override, message) => {
    await expect(updateManagedNamespace({ ...scope, ...override })).rejects.toThrow(message);
    expect(mocks.command).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test.each([
    [
      { resourceGroup: '' },
      'Invalid resourceGroup: expected a nonempty name without slashes, other than "." or "..".',
    ],
    [
      { clusterName: '' },
      'Invalid clusterName: expected a nonempty name without slashes, other than "." or "..".',
    ],
    [{ namespaceName: '' }, 'The namespace name must be a Kubernetes DNS label.'],
  ])('reports the missing scope field %o', async (override, message) => {
    await expect(updateManagedNamespace({ ...scope, ...override })).rejects.toThrow(message);
    expect(mocks.command).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test.each([
    [{ cpuRequest: -1 }, 'Invalid namespace quota: cpuRequest'],
    [{ cpuLimit: Number.NaN }, 'Invalid namespace quota: cpuLimit'],
    [{ memoryRequest: Number.POSITIVE_INFINITY }, 'Invalid namespace quota: memoryRequest'],
    [{ memoryLimit: -5 }, 'Invalid namespace quota: memoryLimit'],
    [{ labels: { bad: 123 as unknown as string } }, 'Namespace labels must be a string map'],
    [
      { labels: ['not-a-map'] as unknown as Record<string, string> },
      'Namespace labels must be a string map',
    ],
    [
      { ingressPolicy: 'InvalidPolicy' as unknown as 'AllowAll' },
      'Invalid namespace network policy: ingressPolicy',
    ],
    [
      { egressPolicy: 'InvalidPolicy' as unknown as 'AllowAll' },
      'Invalid namespace network policy: egressPolicy',
    ],
  ])(
    'rejects invalid update option %o before any CLI, token, or HTTP call',
    async (override, message) => {
      await expect(updateManagedNamespace({ ...scope, ...override })).rejects.toThrow(message);
      expect(mocks.command).not.toHaveBeenCalled();
      expect(mocks.token).not.toHaveBeenCalled();
      expect(mocks.fetch).not.toHaveBeenCalled();
    }
  );

  test('discards a token acquired across an observed A -> B -> A invalidation during preparation', async () => {
    let invalidationGeneration = 0;
    const clearCache = vi.fn();
    mocks.token
      .mockImplementationOnce(async () => {
        // Simulate an observed A -> B -> A invalidation while getToken was in flight
        invalidationGeneration += 1;
        return { token: 'account-b-token', expiresOnTimestamp: Date.now() + 11 * 60_000 };
      })
      .mockResolvedValueOnce({
        token: 'account-a-fresh',
        expiresOnTimestamp: Date.now() + 11 * 60_000,
      });
    mocks.subscriptionCredential.mockReturnValue({
      get invalidationGeneration() {
        return invalidationGeneration;
      },
      clearCache,
      getToken: mocks.token,
    });
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(200, resource()));

    await updateManagedNamespace({ ...scope, noWait: true });
    expect(mocks.token).toHaveBeenCalledTimes(2);
    expect(clearCache).toHaveBeenCalledWith('https://management.azure.com/.default');
    expect(request(0).headers).toMatchObject({ Authorization: 'Bearer account-a-fresh' });
    expect(request(1).headers).toMatchObject({ Authorization: 'Bearer account-a-fresh' });
  });

  test('discards a renewed token invalidated by an observed A -> B -> A switch', async () => {
    let invalidationGeneration = 0;
    const clearCache = vi.fn();
    mocks.token
      .mockResolvedValueOnce({
        token: 'initial-short-token',
        expiresOnTimestamp: Date.now() + 61_000,
      })
      .mockImplementationOnce(async () => {
        invalidationGeneration += 1;
        return { token: 'renewed-b-token', expiresOnTimestamp: Date.now() + 11 * 60_000 };
      })
      .mockResolvedValueOnce({
        token: 'renewed-a-token',
        expiresOnTimestamp: Date.now() + 11 * 60_000,
      });
    mocks.subscriptionCredential.mockReturnValue({
      get invalidationGeneration() {
        return invalidationGeneration;
      },
      clearCache,
      getToken: mocks.token,
    });
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(
        json(202, undefined, { 'azure-asyncoperation': '/operations/op', 'retry-after': '5' })
      )
      .mockResolvedValueOnce(json(200, { status: 'Succeeded' }))
      .mockResolvedValueOnce(json(200, resource()));

    const result = updateManagedNamespace(scope);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual(resource());
    expect(request(2).headers).toMatchObject({ Authorization: 'Bearer renewed-a-token' });
    expect(request(3).headers).toMatchObject({ Authorization: 'Bearer renewed-a-token' });
  });

  test('immediately reverifies and aborts within the 30s freshness window when credential generation changes during Retry-After', async () => {
    let invalidationGeneration = 0;
    let activeUser = 'user-a@example.com';
    mocks.command.mockImplementation(async (_command, args) => {
      if (args[0] === 'cloud') {
        return {
          stdout: JSON.stringify({
            name: 'AzureCloud',
            endpoints: {
              resourceManager: 'https://management.azure.com/',
              activeDirectoryResourceId: 'https://management.azure.com',
            },
          }),
          stderr: '',
        };
      }
      return {
        stdout: JSON.stringify({
          id: scope.subscriptionId,
          tenantId: 'target-tenant',
          user: { name: activeUser },
        }),
        stderr: '',
      };
    });
    mocks.subscriptionCredential.mockReturnValue({
      get invalidationGeneration() {
        return invalidationGeneration;
      },
      clearCache: vi.fn(),
      getToken: mocks.token,
    });
    mocks.fetch.mockResolvedValueOnce(json(200, resource())).mockImplementationOnce(async () => {
      // Account switches during a 5s Retry-After (< 30s freshness timer)
      activeUser = 'user-b@example.com';
      invalidationGeneration += 1;
      return json(202, undefined, { 'azure-asyncoperation': '/operations/op', 'retry-after': '5' });
    });

    const result = updateManagedNamespace(scope).catch(error => error);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({
      message: 'Azure account changed while the managed namespace operation was running',
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  test('renews the cached token immediately after an invalidation when the same account remains active', async () => {
    let invalidationGeneration = 0;
    mocks.token
      .mockResolvedValueOnce({
        token: 'initial-token',
        expiresOnTimestamp: Date.now() + 11 * 60_000,
      })
      .mockResolvedValueOnce({
        token: 'post-invalidation-token',
        expiresOnTimestamp: Date.now() + 11 * 60_000,
      });
    mocks.subscriptionCredential.mockReturnValue({
      get invalidationGeneration() {
        return invalidationGeneration;
      },
      clearCache: vi.fn(),
      getToken: mocks.token,
    });
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockImplementationOnce(async () => {
        invalidationGeneration += 1;
        return json(202, undefined, {
          'azure-asyncoperation': '/operations/op',
          'retry-after': '5',
        });
      })
      .mockResolvedValueOnce(json(200, { status: 'Succeeded' }))
      .mockResolvedValueOnce(json(200, resource()));

    const result = updateManagedNamespace(scope);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual(resource());
    expect(request(0).headers).toMatchObject({ Authorization: 'Bearer initial-token' });
    expect(request(2).headers).toMatchObject({ Authorization: 'Bearer post-invalidation-token' });
    expect(request(3).headers).toMatchObject({ Authorization: 'Bearer post-invalidation-token' });
  });

  test('fails if credential invalidations persist across all preparation retries', async () => {
    let invalidationGeneration = 0;
    mocks.token.mockImplementation(async () => {
      invalidationGeneration += 1;
      return { token: 'stale-token', expiresOnTimestamp: Date.now() + 11 * 60_000 };
    });
    mocks.subscriptionCredential.mockReturnValue({
      get invalidationGeneration() {
        return invalidationGeneration;
      },
      clearCache: vi.fn(),
      getToken: mocks.token,
    });

    await expect(updateManagedNamespace(scope)).rejects.toThrow(
      'Azure account changed while preparing the managed namespace request'
    );
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test('supports injected credential and cloud overrides for reads and updates without CLI calls', async () => {
    const injectedToken = vi.fn().mockResolvedValue({
      token: 'injected-token',
      expiresOnTimestamp: Date.now() + 3600_000,
    });
    const credential = { getToken: injectedToken };
    const endpoint = 'https://management.usgovcloudapi.net';
    const customScope = 'https://management.usgovcloudapi.net/.default';
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(json(200, resource()))
      .mockResolvedValueOnce(
        json(202, undefined, { 'azure-asyncoperation': '/operations/op', 'retry-after': '1' })
      )
      .mockResolvedValueOnce(json(200, { status: 'Succeeded' }))
      .mockResolvedValueOnce(json(200, resource()));

    await expect(
      getManagedNamespaceDetails({
        ...scope,
        credential,
        endpoint,
        scope: customScope,
        tenantId: 'injected-tenant',
      })
    ).resolves.toEqual(resource());

    const update = updateManagedNamespace({
      ...scope,
      cpuRequest: 250,
      credential,
      endpoint,
      scope: customScope,
      tenantId: 'injected-tenant',
    });
    await vi.runAllTimersAsync();
    await expect(update).resolves.toEqual(resource());

    expect(mocks.command).not.toHaveBeenCalled();
    expect(mocks.subscriptionCredential).not.toHaveBeenCalled();
    expect(request(0).url).toMatch(/^https:\/\/management\.usgovcloudapi\.net\/subscriptions\//);
    expect(request(0).headers).toMatchObject({ Authorization: 'Bearer injected-token' });
    expect(request(3).url).toBe(
      'https://management.usgovcloudapi.net/operations/op?api-version=2026-01-01'
    );
    expect(injectedToken).toHaveBeenCalledWith(
      customScope,
      expect.objectContaining({ tenantId: 'injected-tenant' })
    );
  });

  test('rejects missing subscriptionId or Arc clusterType on injected-credential calls without CLI or HTTP', async () => {
    const credential = { getToken: vi.fn() };
    await expect(
      getManagedNamespaceDetails({ ...scope, subscriptionId: undefined, credential })
    ).rejects.toThrow('The subscription ID must be a GUID.');
    await expect(
      updateManagedNamespace({ ...scope, clusterType: 'aksarc', credential })
    ).rejects.toThrow('Managed namespace requests do not support Arc clusters');
    expect(mocks.command).not.toHaveBeenCalled();
    expect(credential.getToken).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test('verifies against the resolved subscription when subscriptionId is omitted so switching only the CLI default does not abort polling', async () => {
    const resolvedSub = '11111111-1111-1111-1111-111111111111';
    const otherDefaultSub = '22222222-2222-2222-2222-222222222222';
    let defaultSub = resolvedSub;
    mocks.command.mockImplementation(async (_command, args) => {
      if (args[0] === 'cloud') {
        return {
          stdout: JSON.stringify({
            name: 'AzureCloud',
            endpoints: {
              resourceManager: 'https://management.azure.com/',
              activeDirectoryResourceId: 'https://management.azure.com',
            },
          }),
          stderr: '',
        };
      }
      const subFlagIndex = args.indexOf('--subscription');
      const requestedSub = subFlagIndex >= 0 ? args[subFlagIndex + 1] : defaultSub;
      return {
        stdout: JSON.stringify({
          id: requestedSub,
          tenantId: 'target-tenant',
          user: { name: 'operator@example.com' },
        }),
        stderr: '',
      };
    });
    mocks.fetch
      .mockResolvedValueOnce(json(200, resource()))
      .mockImplementationOnce(async () => {
        // User switches CLI default subscription after PUT is accepted
        defaultSub = otherDefaultSub;
        return json(202, undefined, {
          'azure-asyncoperation': '/operations/op',
          'retry-after': '40',
        });
      })
      .mockResolvedValueOnce(json(200, { status: 'Succeeded' }))
      .mockResolvedValueOnce(json(200, resource()));

    const result = updateManagedNamespace({ ...scope, subscriptionId: undefined });
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual(resource());
    expect(mocks.fetch).toHaveBeenCalledTimes(4);
    expect(request(0).url).toContain(`/subscriptions/${resolvedSub}/`);
    // Initial read used default account; all subsequent verifications targeted resolvedSub
    const accountCalls = mocks.command.mock.calls.filter(([, args]) => args[0] === 'account');
    expect(accountCalls[0][1]).not.toContain('--subscription');
    for (const [, args] of accountCalls.slice(1)) {
      expect(args).toContain('--subscription');
      expect(args).toContain(resolvedSub);
    }
  });

  test('preserves the parent cluster Updating error when the internal deadline stops retry waits', async () => {
    const updatingResponse = () =>
      json(400, {
        error: {
          code: 'BadRequest',
          message:
            'The managed cluster cluster is in Updating state, please wait for it to succeed.',
        },
      });
    mocks.fetch.mockImplementation(async (_url, init) =>
      init?.method === 'PUT' ? updatingResponse() : json(200, resource())
    );

    const result = updateManagedNamespace({ ...scope, timeoutMs: 2_500 }).catch(error => error);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({
      code: 'BadRequest',
      message: expect.stringContaining('is in Updating state'),
    });
  });

  test('preserves the timeout error when a retried PUT hits the deadline after an Updating rejection', async () => {
    let putCalls = 0;
    mocks.fetch.mockImplementation(async (_url, init) => {
      if (init?.method !== 'PUT') return json(200, resource());
      putCalls += 1;
      if (putCalls === 1) {
        return json(400, {
          error: {
            code: 'BadRequest',
            message:
              'The managed cluster cluster is in Updating state, please wait for it to succeed.',
          },
        });
      }
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    });

    const result = updateManagedNamespace({ ...scope, timeoutMs: 2_500 }).catch(error => error);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({
      message: 'Managed namespace update timed out after 2500 ms',
    });
    expect(putCalls).toBe(2);
  });

  test('propagates caller cancellation during a parent cluster Updating retry wait', async () => {
    const controller = new AbortController();
    mocks.fetch.mockResolvedValueOnce(json(200, resource())).mockResolvedValueOnce(
      json(400, {
        error: {
          code: 'BadRequest',
          message:
            'The managed cluster cluster is in Updating state, please wait for it to succeed.',
        },
      })
    );

    const result = updateManagedNamespace({ ...scope, signal: controller.signal }).catch(
      error => error
    );
    await vi.advanceTimersByTimeAsync(100);
    controller.abort(new Error('caller cancelled'));
    await expect(result).resolves.toMatchObject({ message: 'caller cancelled' });
  });

  test('serializes concurrent updates for the same namespace so both changes are preserved', async () => {
    let serverState = resource();
    let releaseFirstPoll!: (value: Response) => void;
    let pollCalls = 0;
    mocks.fetch.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/operations/op-1')) {
        pollCalls += 1;
        return new Promise(resolve => {
          releaseFirstPoll = resolve;
        });
      }
      if (init?.method === 'PUT') {
        const payload = JSON.parse(String(init.body));
        serverState = {
          ...serverState,
          properties: {
            ...serverState.properties,
            ...payload.properties,
            provisioningState: 'Succeeded',
          },
        };
        if (pollCalls === 0) {
          return json(202, undefined, {
            'azure-asyncoperation': '/operations/op-1',
            'retry-after': '1',
          });
        }
        return json(200, serverState);
      }
      return json(200, serverState);
    });

    const first = updateManagedNamespace({ ...scope, cpuRequest: 250 });
    const second = updateManagedNamespace({ ...scope, labels: { added: 'second' } });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(pollCalls).toBe(1);
    // Second update must not have issued any PUT while the active one is still polling
    expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);

    releaseFirstPoll(json(200, { status: 'Succeeded' }));
    await vi.runAllTimersAsync();
    await Promise.all([first, second]);
    expect(serverState.properties.defaultResourceQuota).toMatchObject({ cpuRequest: '250m' });
    expect(serverState.properties.labels).toMatchObject({ existing: 'keep', added: 'second' });
  });

  test('waits for a pending noWait update to complete before starting a subsequent update on the same namespace', async () => {
    let serverState = resource();
    let opStatus = 'InProgress';
    let putCount = 0;
    mocks.fetch.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/operations/nowait-op')) {
        const current = opStatus;
        opStatus = 'Succeeded';
        if (current === 'Succeeded') {
          serverState = {
            ...serverState,
            properties: {
              ...serverState.properties,
              defaultResourceQuota: {
                ...serverState.properties.defaultResourceQuota,
                cpuRequest: '300m',
              },
              provisioningState: 'Succeeded',
            },
          };
        }
        return json(200, { status: current }, { 'retry-after': '1' });
      }
      if (init?.method === 'PUT') {
        putCount += 1;
        const payload = JSON.parse(String(init.body));
        if (putCount === 1) {
          return json(
            202,
            { properties: { provisioningState: 'Updating' } },
            { 'azure-asyncoperation': '/operations/nowait-op', 'retry-after': '1' }
          );
        }
        serverState = {
          ...serverState,
          properties: {
            ...serverState.properties,
            ...payload.properties,
            provisioningState: 'Succeeded',
          },
        };
        return json(200, serverState);
      }
      return json(200, serverState);
    });

    await updateManagedNamespace({ ...scope, cpuRequest: 300, noWait: true });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);

    const second = updateManagedNamespace({ ...scope, egressPolicy: 'DenyAll' });
    await vi.runAllTimersAsync();
    const final = (await second) as ReturnType<typeof resource>;
    expect(final.properties.defaultResourceQuota).toMatchObject({ cpuRequest: '300m' });
    expect(final.properties.defaultNetworkPolicy).toMatchObject({ egress: 'DenyAll' });
  });

  test('canceling a queued waiter does not block the active update or subsequent waiters', async () => {
    let releaseFirstGet!: (value: Response) => void;
    let getCount = 0;
    mocks.fetch.mockImplementation(async (_input, init) => {
      if (init?.method === 'PUT') return json(200, resource());
      getCount += 1;
      if (getCount === 1) {
        return new Promise(resolve => {
          releaseFirstGet = resolve;
        });
      }
      return json(200, resource());
    });

    const controller = new AbortController();
    const first = updateManagedNamespace({ ...scope, cpuRequest: 200 });
    await vi.waitFor(() => expect(getCount).toBe(1));

    const canceled = updateManagedNamespace({
      ...scope,
      cpuRequest: 300,
      signal: controller.signal,
    }).catch(error => error);
    const third = updateManagedNamespace({ ...scope, cpuRequest: 400 });

    controller.abort(new Error('waiter canceled'));
    await expect(canceled).resolves.toMatchObject({ message: 'waiter canceled' });

    releaseFirstGet(json(200, resource()));
    await vi.runAllTimersAsync();
    await expect(first).resolves.toEqual(resource());
    await expect(third).resolves.toEqual(resource());
    const putBodies = mocks.fetch.mock.calls
      .filter(([, init]) => init?.method === 'PUT')
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(putBodies).toHaveLength(2);
    expect(putBodies.map(b => b.properties.defaultResourceQuota.cpuRequest)).toEqual([
      '200m',
      '400m',
    ]);
  });

  test('keeps serialization active after the last queued waiter cancels while an earlier update is still running', async () => {
    let releaseFirstGet!: (value: Response) => void;
    let getCount = 0;
    mocks.fetch.mockImplementation(async (_input, init) => {
      if (init?.method === 'PUT') return json(200, resource());
      getCount += 1;
      if (getCount === 1) {
        return new Promise(resolve => {
          releaseFirstGet = resolve;
        });
      }
      return json(200, resource());
    });

    const controller = new AbortController();
    const first = updateManagedNamespace({ ...scope, cpuRequest: 200 });
    await vi.waitFor(() => expect(getCount).toBe(1));

    // Only waiter cancels while first is still active
    const canceled = updateManagedNamespace({
      ...scope,
      cpuRequest: 300,
      signal: controller.signal,
    }).catch(error => error);
    controller.abort(new Error('last waiter canceled'));
    await expect(canceled).resolves.toMatchObject({ message: 'last waiter canceled' });

    // A new update arriving AFTER the canceled waiter rejects must still wait for first
    const next = updateManagedNamespace({ ...scope, cpuRequest: 500 });
    await Promise.resolve();
    await Promise.resolve();
    expect(getCount).toBe(1);

    releaseFirstGet(json(200, resource()));
    await vi.runAllTimersAsync();
    await expect(first).resolves.toEqual(resource());
    await expect(next).resolves.toEqual(resource());
    const putBodies = mocks.fetch.mock.calls
      .filter(([, init]) => init?.method === 'PUT')
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(putBodies.map(b => b.properties.defaultResourceQuota.cpuRequest)).toEqual([
      '200m',
      '500m',
    ]);
  });

  test('retains pending resource tracking across account changes and polls resource state under the new account', async () => {
    let serverState = resource();
    let resourceGetsAfterAuthChange = 0;
    let putCount = 0;
    mocks.fetch.mockImplementation(async (_input, init) => {
      if (init?.method === 'PUT') {
        putCount += 1;
        const payload = JSON.parse(String(init.body));
        if (putCount === 1) {
          serverState = {
            ...serverState,
            properties: { ...serverState.properties, provisioningState: 'Updating' },
          };
          return json(
            202,
            { properties: { provisioningState: 'Updating' } },
            { 'azure-asyncoperation': '/operations/old-account-op', 'retry-after': '1' }
          );
        }
        serverState = {
          ...serverState,
          properties: {
            ...serverState.properties,
            ...payload.properties,
            provisioningState: 'Succeeded',
          },
        };
        return json(200, serverState);
      }
      if (putCount === 1) {
        resourceGetsAfterAuthChange += 1;
        if (resourceGetsAfterAuthChange >= 2) {
          serverState = {
            ...serverState,
            properties: {
              ...serverState.properties,
              defaultResourceQuota: {
                ...serverState.properties.defaultResourceQuota,
                cpuRequest: '350m',
              },
              provisioningState: 'Succeeded',
            },
          };
        }
      }
      return json(200, serverState);
    });

    await updateManagedNamespace({ ...scope, cpuRequest: 350, noWait: true });
    // Auth changes before the next update; pending write must downgrade to resource polling
    window.dispatchEvent(new CustomEvent('azure-account-change'));

    const second = updateManagedNamespace({ ...scope, egressPolicy: 'DenyAll' });
    await vi.runAllTimersAsync();
    const final = (await second) as ReturnType<typeof resource>;
    expect(resourceGetsAfterAuthChange).toBeGreaterThanOrEqual(2);
    // Must not have polled the old account's operation URL
    expect(
      mocks.fetch.mock.calls.some(([u]) => String(u).includes('/operations/old-account-op'))
    ).toBe(false);
    expect(final.properties.defaultResourceQuota).toMatchObject({ cpuRequest: '350m' });
    expect(final.properties.defaultNetworkPolicy).toMatchObject({ egress: 'DenyAll' });
  });

  test('verifies terminal resource state when a pending noWait record has expired', async () => {
    let serverState = resource();
    let postExpiryGets = 0;
    let putCount = 0;
    mocks.fetch.mockImplementation(async (_input, init) => {
      if (init?.method === 'PUT') {
        putCount += 1;
        const payload = JSON.parse(String(init.body));
        if (putCount === 1) {
          serverState = {
            ...serverState,
            properties: { ...serverState.properties, provisioningState: 'Updating' },
          };
          return json(
            202,
            { properties: { provisioningState: 'Updating' } },
            { 'azure-asyncoperation': '/operations/expired-op', 'retry-after': '1' }
          );
        }
        serverState = {
          ...serverState,
          properties: {
            ...serverState.properties,
            ...payload.properties,
            provisioningState: 'Succeeded',
          },
        };
        return json(200, serverState);
      }
      if (putCount === 1) {
        postExpiryGets += 1;
        if (postExpiryGets >= 2) {
          serverState = {
            ...serverState,
            properties: {
              ...serverState.properties,
              defaultResourceQuota: {
                ...serverState.properties.defaultResourceQuota,
                cpuRequest: '450m',
              },
              provisioningState: 'Succeeded',
            },
          };
        }
      }
      return json(200, serverState);
    });

    await updateManagedNamespace({ ...scope, cpuRequest: 450, noWait: true });
    // Advance clock past the 10-minute expiry window while ARM is still Updating
    await vi.advanceTimersByTimeAsync(11 * 60_000);

    const second = updateManagedNamespace({ ...scope, ingressPolicy: 'AllowAll' });
    await vi.runAllTimersAsync();
    const final = (await second) as ReturnType<typeof resource>;
    expect(postExpiryGets).toBeGreaterThanOrEqual(2);
    expect(mocks.fetch.mock.calls.some(([u]) => String(u).includes('/operations/expired-op'))).toBe(
      false
    );
    expect(final.properties.defaultResourceQuota).toMatchObject({ cpuRequest: '450m' });
    expect(final.properties.defaultNetworkPolicy).toMatchObject({ ingress: 'AllowAll' });
  });

  test('records a resource-poll fallback when an accepted 202 PUT has an untrusted continuation URL', async () => {
    let serverState = resource();
    let getsAfterRejectedContinuation = 0;
    let putCount = 0;
    mocks.fetch.mockImplementation(async (_input, init) => {
      if (init?.method === 'PUT') {
        putCount += 1;
        const payload = JSON.parse(String(init.body));
        if (putCount === 1) {
          serverState = {
            ...serverState,
            properties: { ...serverState.properties, provisioningState: 'Updating' },
          };
          return json(202, undefined, {
            'azure-asyncoperation': 'https://untrusted.example/operations/op',
            'retry-after': '1',
          });
        }
        serverState = {
          ...serverState,
          properties: {
            ...serverState.properties,
            ...payload.properties,
            provisioningState: 'Succeeded',
          },
        };
        return json(200, serverState);
      }
      if (putCount === 1) {
        getsAfterRejectedContinuation += 1;
        if (getsAfterRejectedContinuation >= 2) {
          serverState = {
            ...serverState,
            properties: {
              ...serverState.properties,
              defaultResourceQuota: {
                ...serverState.properties.defaultResourceQuota,
                cpuRequest: '550m',
              },
              provisioningState: 'Succeeded',
            },
          };
        }
      }
      return json(200, serverState);
    });

    await expect(updateManagedNamespace({ ...scope, cpuRequest: 550 })).rejects.toThrow(
      'untrusted'
    );

    const second = updateManagedNamespace({ ...scope, egressPolicy: 'DenyAll' });
    await vi.runAllTimersAsync();
    const final = (await second) as ReturnType<typeof resource>;
    expect(getsAfterRejectedContinuation).toBeGreaterThanOrEqual(2);
    expect(final.properties.defaultResourceQuota).toMatchObject({ cpuRequest: '550m' });
    expect(final.properties.defaultNetworkPolicy).toMatchObject({ egress: 'DenyAll' });
  });

  test.each(['connection', 'abort', 'http408'] as const)(
    'records a resource-poll fallback on uncertain PUT %s failure so the next update waits for ARM',
    async failureKind => {
      let serverState = resource();
      let getsAfterUncertainPut = 0;
      let putCount = 0;
      const controller = new AbortController();
      mocks.fetch.mockImplementation(async (_input, init) => {
        if (init?.method === 'PUT') {
          putCount += 1;
          const payload = JSON.parse(String(init.body));
          if (putCount === 1) {
            // ARM accepted the PUT server-side, but response is lost due to network failure, 408, or abort
            serverState = {
              ...serverState,
              properties: { ...serverState.properties, provisioningState: 'Updating' },
            };
            if (failureKind === 'connection') {
              throw new TypeError('Failed to fetch');
            }
            if (failureKind === 'http408') {
              return json(408, { error: { code: 'RequestTimeout', message: 'gateway timeout' } });
            }
            return new Promise((_resolve, reject) => {
              init.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
                once: true,
              });
            });
          }
          serverState = {
            ...serverState,
            properties: {
              ...serverState.properties,
              ...payload.properties,
              provisioningState: 'Succeeded',
            },
          };
          return json(200, serverState);
        }
        if (putCount === 1) {
          getsAfterUncertainPut += 1;
          if (getsAfterUncertainPut >= 2) {
            serverState = {
              ...serverState,
              properties: {
                ...serverState.properties,
                defaultResourceQuota: {
                  ...serverState.properties.defaultResourceQuota,
                  cpuRequest: '650m',
                },
                provisioningState: 'Succeeded',
              },
            };
          }
        }
        return json(200, serverState);
      });

      const first = updateManagedNamespace({
        ...scope,
        cpuRequest: 650,
        ...(failureKind === 'abort' ? { signal: controller.signal } : {}),
      }).catch(error => error);
      if (failureKind === 'abort') {
        await vi.waitFor(() => expect(putCount).toBe(1));
        controller.abort(new Error('put aborted'));
        await expect(first).resolves.toMatchObject({ message: 'put aborted' });
      } else {
        await expect(first).resolves.toBeInstanceOf(Error);
      }

      const second = updateManagedNamespace({ ...scope, ingressPolicy: 'AllowAll' });
      await vi.runAllTimersAsync();
      const final = (await second) as ReturnType<typeof resource>;
      expect(getsAfterUncertainPut).toBeGreaterThanOrEqual(2);
      expect(final.properties.defaultResourceQuota).toMatchObject({ cpuRequest: '650m' });
      expect(final.properties.defaultNetworkPolicy).toMatchObject({ ingress: 'AllowAll' });
    }
  );

  test('tracks an accepted 202 PUT even when its provisioningState is malformed', async () => {
    let serverState = resource();
    let getsAfterMalformed202 = 0;
    let putCount = 0;
    mocks.fetch.mockImplementation(async (_input, init) => {
      if (init?.method === 'PUT') {
        putCount += 1;
        const payload = JSON.parse(String(init.body));
        if (putCount === 1) {
          serverState = {
            ...serverState,
            properties: { ...serverState.properties, provisioningState: 'Updating' },
          };
          return json(202, { properties: { provisioningState: '' } }, { 'retry-after': '1' });
        }
        serverState = {
          ...serverState,
          properties: {
            ...serverState.properties,
            ...payload.properties,
            provisioningState: 'Succeeded',
          },
        };
        return json(200, serverState);
      }
      if (putCount === 1) {
        getsAfterMalformed202 += 1;
        if (getsAfterMalformed202 >= 2) {
          serverState = {
            ...serverState,
            properties: {
              ...serverState.properties,
              defaultResourceQuota: {
                ...serverState.properties.defaultResourceQuota,
                cpuRequest: '750m',
              },
              provisioningState: 'Succeeded',
            },
          };
        }
      }
      return json(200, serverState);
    });

    await expect(updateManagedNamespace({ ...scope, cpuRequest: 750 })).rejects.toThrow(
      'Malformed operation status'
    );

    const second = updateManagedNamespace({ ...scope, egressPolicy: 'DenyAll' });
    await vi.runAllTimersAsync();
    const final = (await second) as ReturnType<typeof resource>;
    expect(getsAfterMalformed202).toBeGreaterThanOrEqual(2);
    expect(final.properties.defaultResourceQuota).toMatchObject({ cpuRequest: '750m' });
    expect(final.properties.defaultNetworkPolicy).toMatchObject({ egress: 'DenyAll' });
  });

  test('preserves resource-only tracking when an account change fires during an in-flight poll', async () => {
    let serverState = resource();
    let putCount = 0;
    let pollCalls = 0;
    let resourceGetsAfterSwitch = 0;
    let releasePoll!: (value: Response) => void;
    const controller = new AbortController();
    mocks.fetch.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/operations/in-flight-op')) {
        pollCalls += 1;
        return new Promise(resolve => {
          releasePoll = resolve;
        });
      }
      if (init?.method === 'PUT') {
        putCount += 1;
        const payload = JSON.parse(String(init.body));
        if (putCount === 1) {
          serverState = {
            ...serverState,
            properties: { ...serverState.properties, provisioningState: 'Updating' },
          };
          return json(202, undefined, {
            'azure-asyncoperation': '/operations/in-flight-op',
            'retry-after': '1',
          });
        }
        serverState = {
          ...serverState,
          properties: {
            ...serverState.properties,
            ...payload.properties,
            provisioningState: 'Succeeded',
          },
        };
        return json(200, serverState);
      }
      if (putCount === 1) {
        resourceGetsAfterSwitch += 1;
        if (resourceGetsAfterSwitch >= 2) {
          serverState = {
            ...serverState,
            properties: {
              ...serverState.properties,
              defaultResourceQuota: {
                ...serverState.properties.defaultResourceQuota,
                cpuRequest: '850m',
              },
              provisioningState: 'Succeeded',
            },
          };
        }
      }
      return json(200, serverState);
    });

    const first = updateManagedNamespace({
      ...scope,
      cpuRequest: 850,
      signal: controller.signal,
    }).catch(error => error);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pollCalls).toBe(1);

    // Account changes while poll is in flight; poll then returns InProgress with another operation URL
    // before the first update is aborted. The downgrade must remain resource-only.
    window.dispatchEvent(new CustomEvent('azure-account-change'));
    releasePoll(
      json(
        200,
        { status: 'InProgress' },
        { 'azure-asyncoperation': '/operations/in-flight-op-2', 'retry-after': '10' }
      )
    );
    await vi.advanceTimersByTimeAsync(100);
    controller.abort(new Error('first aborted after switch'));
    await expect(first).resolves.toMatchObject({ message: 'first aborted after switch' });

    const second = updateManagedNamespace({ ...scope, egressPolicy: 'DenyAll' });
    await vi.runAllTimersAsync();
    const final = (await second) as ReturnType<typeof resource>;
    expect(resourceGetsAfterSwitch).toBeGreaterThanOrEqual(2);
    expect(
      mocks.fetch.mock.calls.some(([u]) => String(u).includes('/operations/in-flight-op-2'))
    ).toBe(false);
    expect(final.properties.defaultResourceQuota).toMatchObject({ cpuRequest: '850m' });
    expect(final.properties.defaultNetworkPolicy).toMatchObject({ egress: 'DenyAll' });
  });

  test('downgrades pending write to resource polling when an account change fires while the PUT is in flight', async () => {
    let serverState = resource();
    let putCount = 0;
    let resourceGetsAfterPut = 0;
    mocks.fetch.mockImplementation(async (_input, init) => {
      if (init?.method === 'PUT') {
        putCount += 1;
        const payload = JSON.parse(String(init.body));
        if (putCount === 1) {
          // Account changes while PUT is in flight before recordPending runs
          window.dispatchEvent(new CustomEvent('azure-account-change'));
          serverState = {
            ...serverState,
            properties: { ...serverState.properties, provisioningState: 'Updating' },
          };
          return json(
            202,
            { properties: { provisioningState: 'Updating' } },
            { 'azure-asyncoperation': '/operations/stale-put-op', 'retry-after': '1' }
          );
        }
        serverState = {
          ...serverState,
          properties: {
            ...serverState.properties,
            ...payload.properties,
            provisioningState: 'Succeeded',
          },
        };
        return json(200, serverState);
      }
      if (putCount === 1) {
        resourceGetsAfterPut += 1;
        if (resourceGetsAfterPut >= 2) {
          serverState = {
            ...serverState,
            properties: {
              ...serverState.properties,
              defaultResourceQuota: {
                ...serverState.properties.defaultResourceQuota,
                cpuRequest: '950m',
              },
              provisioningState: 'Succeeded',
            },
          };
        }
      }
      return json(200, serverState);
    });

    await updateManagedNamespace({ ...scope, cpuRequest: 950, noWait: true });
    const second = updateManagedNamespace({ ...scope, ingressPolicy: 'AllowAll' });
    await vi.runAllTimersAsync();
    const final = (await second) as ReturnType<typeof resource>;
    expect(resourceGetsAfterPut).toBeGreaterThanOrEqual(2);
    expect(
      mocks.fetch.mock.calls.some(([u]) => String(u).includes('/operations/stale-put-op'))
    ).toBe(false);
    expect(final.properties.defaultResourceQuota).toMatchObject({ cpuRequest: '950m' });
    expect(final.properties.defaultNetworkPolicy).toMatchObject({ ingress: 'AllowAll' });
  });

  test('serializes equivalent Unicode resource-group spellings regardless of percent-encoded case', async () => {
    let serverState = resource();
    let opStatus = 'InProgress';
    let putCount = 0;
    mocks.fetch.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/operations/unicode-op')) {
        const current = opStatus;
        opStatus = 'Succeeded';
        if (current === 'Succeeded') {
          serverState = {
            ...serverState,
            properties: {
              ...serverState.properties,
              defaultResourceQuota: {
                ...serverState.properties.defaultResourceQuota,
                cpuRequest: '325m',
              },
              provisioningState: 'Succeeded',
            },
          };
        }
        return json(200, { status: current }, { 'retry-after': '1' });
      }
      if (init?.method === 'PUT') {
        putCount += 1;
        const payload = JSON.parse(String(init.body));
        if (putCount === 1) {
          return json(
            202,
            { properties: { provisioningState: 'Updating' } },
            { 'azure-asyncoperation': '/operations/unicode-op', 'retry-after': '1' }
          );
        }
        serverState = {
          ...serverState,
          properties: {
            ...serverState.properties,
            ...payload.properties,
            provisioningState: 'Succeeded',
          },
        };
        return json(200, serverState);
      }
      return json(200, serverState);
    });

    await updateManagedNamespace({
      ...scope,
      resourceGroup: 'RÉSUMÉ',
      cpuRequest: 325,
      noWait: true,
    });
    const second = updateManagedNamespace({
      ...scope,
      resourceGroup: 'résumé',
      egressPolicy: 'DenyAll',
    });
    await vi.runAllTimersAsync();
    const final = (await second) as ReturnType<typeof resource>;
    expect(final.properties.defaultResourceQuota).toMatchObject({ cpuRequest: '325m' });
    expect(final.properties.defaultNetworkPolicy).toMatchObject({ egress: 'DenyAll' });
  });

  test('terminates queued pending-write polling when a 202 location body reports failed provisioningState', async () => {
    let serverState = resource();
    let putCount = 0;
    let locationPolls = 0;
    mocks.fetch.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/operations/loc-mixed-202')) {
        locationPolls += 1;
        return json(
          202,
          { status: 'InProgress', properties: { provisioningState: 'Failed' } },
          { 'retry-after': '1' }
        );
      }
      if (init?.method === 'PUT') {
        putCount += 1;
        const payload = JSON.parse(String(init.body));
        if (putCount === 1) {
          return json(
            202,
            { properties: { provisioningState: 'Updating' } },
            { location: '/operations/loc-mixed-202', 'retry-after': '1' }
          );
        }
        serverState = {
          ...serverState,
          properties: {
            ...serverState.properties,
            ...payload.properties,
            provisioningState: 'Succeeded',
          },
        };
        return json(200, serverState);
      }
      return json(200, serverState);
    });

    const firstPromise = updateManagedNamespace({ ...scope, cpuRequest: 375, noWait: true });
    expectTypeOf(firstPromise).toEqualTypeOf<Promise<unknown>>();
    await firstPromise;

    const secondPromise = updateManagedNamespace({ ...scope, egressPolicy: 'DenyAll' });
    expectTypeOf(secondPromise).toEqualTypeOf<Promise<ManagedNamespaceResource>>();
    expectTypeOf(() => updateManagedNamespace({ ...scope, noWait: false })).returns.toEqualTypeOf<
      Promise<ManagedNamespaceResource>
    >();
    expectTypeOf((noWait: boolean) =>
      updateManagedNamespace({ ...scope, noWait })
    ).returns.toEqualTypeOf<Promise<unknown>>();
    await vi.runAllTimersAsync();
    const final = await secondPromise;
    expect(locationPolls).toBe(1);
    expect(final.properties.defaultNetworkPolicy).toMatchObject({ egress: 'DenyAll' });
  });
});
