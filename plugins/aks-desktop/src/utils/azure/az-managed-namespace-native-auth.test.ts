// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  command: vi.fn(),
  getNativeAccount: vi.fn(),
  getNativeAuthGeneration: vi.fn(),
  getNativeLoginError: vi.fn(),
  hasNativeSession: vi.fn(),
  isAzureExplicitlySignedOut: vi.fn(),
  nativeGetToken: vi.fn(),
  nativeRequest: vi.fn(),
  synchronizeNativeLogin: vi.fn(),
  updateNativeAccountTenant: vi.fn(),
}));

vi.mock('../shared/runCommandAsync', () => ({ runCommandAsync: mocks.command }));
vi.mock('./native-auth', () => ({
  getNativeAccount: mocks.getNativeAccount,
  getNativeAuthGeneration: mocks.getNativeAuthGeneration,
  getNativeLoginError: mocks.getNativeLoginError,
  hasNativeSession: mocks.hasNativeSession,
  isAzureExplicitlySignedOut: mocks.isAzureExplicitlySignedOut,
  nativeCredential: {
    getToken: mocks.nativeGetToken,
    requestAzure: mocks.nativeRequest,
  },
  synchronizeNativeLogin: mocks.synchronizeNativeLogin,
  updateNativeAccountTenant: mocks.updateNativeAccountTenant,
}));

import { resolveBoundNamespaceAuth } from './az-managed-namespace-auth';
import { getManagedNamespaceDetails } from './az-namespaces';
import {
  type AzCliCredential,
  getAzureAccountGeneration,
  setNativeSubscriptionTenants,
} from './az-token';

const subscriptionId = '11111111-2222-3333-4444-555555555555';
const tenantId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const scope = 'https://management.core.windows.net//.default';

beforeEach(() => {
  mocks.command.mockReset();
  mocks.getNativeAccount.mockReset().mockReturnValue({
    username: 'native@example.com',
    tenantId,
    subscriptionId,
    environmentName: 'AzureCloud',
  });
  mocks.getNativeAuthGeneration.mockReset().mockReturnValue(0);
  mocks.getNativeLoginError.mockReset();
  mocks.hasNativeSession.mockReset().mockReturnValue(true);
  mocks.isAzureExplicitlySignedOut.mockReset().mockReturnValue(false);
  mocks.nativeGetToken
    .mockReset()
    .mockRejectedValue(new Error('Native access tokens must not enter the renderer'));
  mocks.nativeRequest.mockReset().mockResolvedValue({
    status: 200,
    headers: {},
    bodyText: JSON.stringify({
      id: `/subscriptions/${subscriptionId}/managedNamespaces/project`,
      name: 'project',
      type: 'Microsoft.ContainerService/managedClusters/managedNamespaces',
      location: 'eastus2',
      properties: { provisioningState: 'Succeeded' },
    }),
  });
  mocks.synchronizeNativeLogin.mockReset().mockResolvedValue(undefined);
  mocks.updateNativeAccountTenant.mockReset().mockReturnValue(true);
});

afterEach(() => {
  vi.useRealTimers();
});

test('brokers a scoped managed namespace read without Azure CLI or a renderer token', async () => {
  expect(
    setNativeSubscriptionTenants(
      [{ id: subscriptionId, tenant: tenantId }],
      getAzureAccountGeneration()
    )
  ).toBe(true);

  await expect(
    getManagedNamespaceDetails({
      subscriptionId,
      tenantId,
      resourceGroup: 'managed',
      clusterName: 'cluster',
      namespaceName: 'project',
      endpoint: 'https://management.azure.com',
      scope,
    })
  ).resolves.toMatchObject({
    name: 'project',
    properties: { provisioningState: 'Succeeded' },
  });

  expect(mocks.command).not.toHaveBeenCalled();
  expect(mocks.nativeGetToken).not.toHaveBeenCalled();
  expect(mocks.nativeRequest).toHaveBeenCalledOnce();
  expect(mocks.nativeRequest).toHaveBeenCalledWith(
    expect.objectContaining({
      method: 'GET',
      scope,
      tenantId,
      url: expect.stringContaining(`/subscriptions/${subscriptionId}/`),
    }),
    expect.any(AbortSignal)
  );
});

test('does not expose native tokens or start a write after the bound caller cancels', async () => {
  const controller = new AbortController();
  setNativeSubscriptionTenants(
    [{ id: subscriptionId, tenant: tenantId }],
    getAzureAccountGeneration()
  );
  const auth = await resolveBoundNamespaceAuth({
    subscriptionId,
    endpoint: 'https://management.azure.com',
    scope,
    tenantId,
    signal: controller.signal,
    validateResolvedSubscription: () => undefined,
  });
  await expect(auth.credential.getToken(scope)).rejects.toThrow('only in the broker');
  const credential = auth.credential as Partial<AzCliCredential>;
  controller.abort(new Error('project cancelled'));
  await expect(
    credential.requestInMainProcess!({
      url: 'https://management.azure.com/managedNamespaces/project',
      method: 'PUT',
      scope,
    })
  ).rejects.toThrow('project cancelled');
  expect(mocks.nativeGetToken).not.toHaveBeenCalled();
  expect(mocks.nativeRequest).not.toHaveBeenCalled();
});

test('rejects a retry after the managed namespace subscription tenant changes', async () => {
  vi.useFakeTimers();
  expect(
    setNativeSubscriptionTenants(
      [{ id: subscriptionId, tenant: tenantId }],
      getAzureAccountGeneration()
    )
  ).toBe(true);
  mocks.nativeRequest
    .mockResolvedValueOnce({
      status: 503,
      headers: { 'retry-after': '0' },
      bodyText: '',
    })
    .mockResolvedValue({
      status: 200,
      headers: {},
      bodyText: JSON.stringify({
        id: `/subscriptions/${subscriptionId}/managedNamespaces/project`,
        name: 'project',
        properties: { provisioningState: 'Succeeded' },
      }),
    });

  const request = getManagedNamespaceDetails({
    subscriptionId,
    tenantId,
    resourceGroup: 'managed',
    clusterName: 'cluster',
    namespaceName: 'project',
    endpoint: 'https://management.azure.com',
    scope,
  });
  await vi.waitFor(() => expect(mocks.nativeRequest).toHaveBeenCalledOnce());
  expect(
    setNativeSubscriptionTenants(
      [{ id: subscriptionId, tenant: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff' }],
      getAzureAccountGeneration()
    )
  ).toBe(true);
  const settled = request.then(
    () => new Error('request unexpectedly succeeded'),
    (error: unknown) => error
  );
  await vi.advanceTimersByTimeAsync(1_000);

  const error = await settled;
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toMatch(
    /Azure account changed during request|does not belong to the requested tenant/
  );
  expect(mocks.nativeRequest).toHaveBeenCalledOnce();
});

test('forwards live account and subscription tenant generations to the broker guard', async () => {
  expect(
    setNativeSubscriptionTenants(
      [{ id: subscriptionId, tenant: tenantId }],
      getAzureAccountGeneration()
    )
  ).toBe(true);
  const auth = await resolveBoundNamespaceAuth({
    subscriptionId,
    endpoint: 'https://management.azure.com',
    scope,
    tenantId,
    validateResolvedSubscription: () => undefined,
  });
  const credential = auth.credential as Partial<AzCliCredential>;
  const tenantGeneration = credential.subscriptionTenantGeneration;

  expect(credential.accountGeneration).toBeDefined();
  expect(tenantGeneration).toBeDefined();
  expect(
    setNativeSubscriptionTenants(
      [{ id: subscriptionId, tenant: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff' }],
      getAzureAccountGeneration()
    )
  ).toBe(true);
  expect(credential.subscriptionTenantGeneration).toBe((tenantGeneration ?? 0) + 1);
});
