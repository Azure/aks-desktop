// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { beforeEach, expect, test, vi } from 'vitest';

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

import { getManagedNamespaceDetails } from './az-namespaces';
import { getAzureAccountGeneration, setNativeSubscriptionTenants } from './az-token';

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
