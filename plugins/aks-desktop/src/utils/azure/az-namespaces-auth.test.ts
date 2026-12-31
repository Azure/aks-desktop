// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listAll: vi.fn(),
  resolveAuth: vi.fn(),
}));

vi.mock('./az-http', async importOriginal => ({
  ...(await importOriginal<typeof import('./az-http')>()),
  azListAll: mocks.listAll,
}));

vi.mock('./az-managed-namespace-auth', async importOriginal => ({
  ...(await importOriginal<typeof import('./az-managed-namespace-auth')>()),
  resolveBoundNamespaceAuth: mocks.resolveAuth,
}));

import { getManagedNamespaces } from './az-namespaces';

const subscriptionId = '11111111-2222-3333-4444-555555555555';
const credential = {
  getToken: async () => ({ token: 'token', expiresOnTimestamp: Date.now() + 60_000 }),
};
const scope = {
  subscriptionId,
  resourceGroup: 'managed',
  clusterName: 'cluster',
  clusterType: 'aks' as const,
};

beforeEach(() => {
  mocks.listAll.mockReset().mockResolvedValue([]);
  mocks.resolveAuth.mockReset().mockResolvedValue({
    subscriptionId,
    verificationSubscriptionId: subscriptionId,
    endpoint: 'https://management.azure.com',
    scope: 'https://management.azure.com/.default',
    tenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    credential,
    verifyAccount: vi.fn(),
  });
});

test('resolves bound auth before listing an explicit subscription', async () => {
  await getManagedNamespaces(scope);

  expect(mocks.resolveAuth).toHaveBeenCalledWith(
    expect.objectContaining({
      subscriptionId,
      validateResolvedSubscription: expect.any(Function),
    })
  );
});

test('never selects the current account for an injected credential without a subscription', async () => {
  await expect(
    getManagedNamespaces({ ...scope, subscriptionId: undefined, credential })
  ).rejects.toThrow('The subscription ID must be a GUID.');
  expect(mocks.resolveAuth).not.toHaveBeenCalled();
  expect(mocks.listAll).not.toHaveBeenCalled();
});

test('preserves injected credential behavior for explicit subscriptions', async () => {
  await getManagedNamespaces({
    ...scope,
    credential,
    endpoint: 'https://management.example.test',
    scope: 'https://management.example.test/.default',
  });

  expect(mocks.resolveAuth).not.toHaveBeenCalled();
});
