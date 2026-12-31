// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  azListAll: vi.fn(),
  azRequest: vi.fn(),
  azRequestRaw: vi.fn(),
  clearAzureCloudCache: vi.fn(),
  clearAzureTokenCaches: vi.fn(),
  getAzureCloudEndpoints: vi.fn(),
  getAzureAccountGeneration: vi.fn(),
  getNativeSubscriptionTenant: vi.fn(),
  getSubscriptionCredential: vi.fn(),
  setNativeSubscriptionTenants: vi.fn(),
  hasNativeSession: vi.fn(),
  isAzureExplicitlySignedOut: vi.fn(),
  runCommandAsync: vi.fn(),
}));
vi.mock('./az-cli-core', () => ({
  runCommandAsync: mocks.runCommandAsync,
  debugLog: vi.fn(),
  getErrorMessage: (e: unknown) => (e instanceof Error ? e.message : 'Unknown error'),
  isValidGuid: (s: string) => /^[0-9a-f-]{36}$/.test(s),
}));

vi.mock('./az-cloud', () => ({
  clearAzureCloudCache: mocks.clearAzureCloudCache,
  getAzureCloudEndpoints: mocks.getAzureCloudEndpoints,
}));
vi.mock('./az-http', async importOriginal => ({
  ...(await importOriginal<typeof import('./az-http')>()),
  azListAll: mocks.azListAll,
  azRequest: mocks.azRequest,
  azRequestRaw: mocks.azRequestRaw,
}));
vi.mock('./az-token', () => ({
  clearAzureTokenCaches: mocks.clearAzureTokenCaches,
  getAzureAccountGeneration: mocks.getAzureAccountGeneration,
  getNativeSubscriptionTenant: mocks.getNativeSubscriptionTenant,
  getSubscriptionCredential: mocks.getSubscriptionCredential,
  setNativeSubscriptionTenants: mocks.setNativeSubscriptionTenants,
  withAbort: vi.fn(),
}));
vi.mock('./native-auth', () => ({
  hasNativeSession: mocks.hasNativeSession,
  isAzureExplicitlySignedOut: mocks.isAzureExplicitlySignedOut,
}));

import { AzureRequestError } from './az-http';
import {
  createResourceGroup,
  getResourceGroupLocation,
  getSubscriptions,
  resourceGroupExists,
} from './az-subscriptions';

const TENANT_A = '11111111-1111-1111-1111-111111111111';
const TENANT_B = '22222222-2222-2222-2222-222222222222';

const SUB_ID = '12345678-1234-1234-1234-123456789abc';
const RG = 'my-rg';
const RG_PATH = `/subscriptions/${SUB_ID}/resourceGroups/${RG}`;
const CLOUD = {
  name: 'AzureUSGovernment',
  endpoint: 'https://management.usgovcloudapi.net',
  scope: 'https://management.core.usgovcloudapi.net//.default',
};
const CLOUD_OPTIONS = { endpoint: CLOUD.endpoint, scope: CLOUD.scope };
const SUB_CREDENTIAL = { getToken: vi.fn() };
/** Every resource group request targets the active cloud with the subscription's credential. */
const RG_REQUEST = {
  ...CLOUD_OPTIONS,
  url: RG_PATH,
  apiVersion: '2021-04-01',
  credential: SUB_CREDENTIAL,
};

/** Builds a subscription in the shape `GET /subscriptions` returns. */
const armSub = (id: string, tenantId: string, state = 'Enabled') => ({
  id: `/subscriptions/${id}`,
  subscriptionId: id,
  displayName: `Sub ${id}`,
  tenantId,
  state,
});

/** Routes `/tenants` and per-tenant `/subscriptions` requests. An Error value rejects. */
function mockArm(tenants: any[] | Error, subsByTenant: Record<string, any[] | Error> = {}) {
  mocks.azListAll.mockImplementation(async (options: { url: string; tenantId?: string }) => {
    const result =
      options.url === '/tenants'
        ? tenants
        : options.url === '/subscriptions'
        ? subsByTenant[options.tenantId!] ?? []
        : new Error(`Unexpected request: ${options.url}`);
    if (result instanceof Error) throw result;
    return result;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAzureCloudEndpoints.mockResolvedValue(CLOUD);
  mocks.getSubscriptionCredential.mockReturnValue(SUB_CREDENTIAL);
  mocks.hasNativeSession.mockReturnValue(false);
  mocks.isAzureExplicitlySignedOut.mockReturnValue(false);
  mocks.getAzureAccountGeneration.mockReturnValue(7);
  mocks.getNativeSubscriptionTenant.mockReturnValue(undefined);
  mocks.setNativeSubscriptionTenants.mockReturnValue(true);
  mocks.runCommandAsync.mockResolvedValue({ stdout: '[]', stderr: '' });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('getSubscriptions', () => {
  it('does not refresh the CLI profile after explicit sign-out', async () => {
    mocks.isAzureExplicitlySignedOut.mockReturnValue(true);
    await expect(getSubscriptions(true)).rejects.toThrow('Azure login is required');
    expect(mocks.runCommandAsync).not.toHaveBeenCalled();
    expect(mocks.azListAll).not.toHaveBeenCalled();
  });

  it("lists subscriptions per tenant in the active cloud with that tenant's token", async () => {
    mockArm(
      [
        { tenantId: TENANT_A, displayName: 'Contoso' },
        { tenantId: TENANT_B, displayName: 'Fabrikam' },
      ],
      {
        [TENANT_A]: [armSub('sub-a', TENANT_A)],
        [TENANT_B]: [armSub('sub-b', TENANT_B, 'Disabled')],
      }
    );

    await expect(getSubscriptions()).resolves.toEqual([
      {
        id: 'sub-a',
        name: 'Sub sub-a',
        tenant: TENANT_A,
        tenants: [TENANT_A],
        tenantName: 'Contoso',
        status: 'Enabled',
        environmentName: CLOUD.name,
      },
      {
        id: 'sub-b',
        name: 'Sub sub-b',
        tenant: TENANT_B,
        tenants: [TENANT_B],
        tenantName: 'Fabrikam',
        status: 'Disabled',
        environmentName: CLOUD.name,
      },
    ]);
    expect(mocks.getAzureCloudEndpoints).toHaveBeenCalledWith();
    expect(mocks.azListAll).toHaveBeenCalledWith({
      ...CLOUD_OPTIONS,
      url: '/tenants',
      apiVersion: '2022-12-01',
    });
    expect(mocks.azListAll).toHaveBeenCalledWith({
      ...CLOUD_OPTIONS,
      url: '/subscriptions',
      apiVersion: '2022-12-01',
      tenantId: TENANT_B,
    });
  });

  it('rejects CLI discovery results after native sign-in starts', async () => {
    mocks.hasNativeSession.mockReturnValueOnce(false).mockReturnValue(true);
    let releaseSubscriptions!: (subscriptions: any[]) => void;
    mocks.azListAll.mockResolvedValueOnce([{ tenantId: TENANT_A }]).mockReturnValueOnce(
      new Promise(resolve => {
        releaseSubscriptions = resolve;
      })
    );

    const discovery = getSubscriptions();
    await vi.waitFor(() => expect(mocks.azListAll).toHaveBeenCalledTimes(2));
    releaseSubscriptions([armSub('cli-sub', TENANT_A)]);

    await expect(discovery).rejects.toThrow('account changed');
  });

  it('fails without ARM requests when the active cloud cannot be read', async () => {
    mocks.getAzureCloudEndpoints.mockRejectedValue(new Error('Azure cloud name is missing'));
    await expect(getSubscriptions()).rejects.toThrow('Azure cloud name is missing');
    expect(mocks.azListAll).not.toHaveBeenCalled();
  });

  it('deduplicates subscriptions returned by more than one tenant', async () => {
    mockArm([{ tenantId: TENANT_A }, { tenantId: TENANT_B }], {
      [TENANT_A]: [armSub('shared', TENANT_A)],
      [TENANT_B]: [armSub('shared', TENANT_A)],
    });

    expect(await getSubscriptions()).toEqual([
      expect.objectContaining({ id: 'shared', tenant: TENANT_A, tenants: [TENANT_A, TENANT_B] }),
    ]);
  });

  it('reports the tenant a subscription was listed through, not its home tenant', async () => {
    mockArm([{ tenantId: TENANT_A, displayName: 'Contoso' }], {
      [TENANT_A]: [armSub('delegated', TENANT_B)],
    });

    expect(await getSubscriptions()).toEqual([
      expect.objectContaining({ id: 'delegated', tenant: TENANT_A, tenantName: 'Contoso' }),
    ]);
  });

  it("uses the CLI profile's tenant for a subscription listed through several tenants", async () => {
    mockArm(
      [
        { tenantId: TENANT_A, displayName: 'Contoso' },
        { tenantId: TENANT_B, displayName: 'Fabrikam' },
      ],
      { [TENANT_A]: [armSub('shared', TENANT_A)], [TENANT_B]: [armSub('shared', TENANT_A)] }
    );
    mocks.runCommandAsync.mockResolvedValue({
      stdout: JSON.stringify([{ id: 'shared', tenantId: TENANT_B }]),
      stderr: '',
    });

    expect(await getSubscriptions()).toEqual([
      expect.objectContaining({ id: 'shared', tenant: TENANT_B, tenantName: 'Fabrikam' }),
    ]);
  });

  it('falls back to the tenant domain, then undefined, for tenant names', async () => {
    mockArm(
      [{ tenantId: TENANT_A, defaultDomain: 'contoso.onmicrosoft.com' }, { tenantId: TENANT_B }],
      { [TENANT_A]: [armSub('a', TENANT_A)], [TENANT_B]: [armSub('b', TENANT_B)] }
    );

    const subs = await getSubscriptions();
    expect(subs.map(s => s.tenantName)).toEqual(['contoso.onmicrosoft.com', undefined]);
  });

  it('skips tenants that fail (e.g. MFA required) and returns the rest', async () => {
    mockArm([{ tenantId: TENANT_A }, { tenantId: TENANT_B }], {
      [TENANT_A]: [armSub('a', TENANT_A)],
      [TENANT_B]: new Error('AADSTS50076: MFA required'),
    });

    expect((await getSubscriptions()).map(s => s.id)).toEqual(['a']);
    expect(console.warn).toHaveBeenCalledWith(
      `Skipping subscriptions for tenant ${TENANT_B}:`,
      'AADSTS50076: MFA required'
    );
  });

  it('rejects partial discovery in strict mode when no enabled subscription was found', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    mockArm([{ tenantId: TENANT_A }, { tenantId: TENANT_B }], {
      [TENANT_A]: [armSub(SUB_ID, TENANT_A, 'Disabled')],
      [TENANT_B]: new Error('MFA required'),
    });
    await expect(getSubscriptions(false, { strict: true })).rejects.toThrow('MFA required');
    expect(mocks.setNativeSubscriptionTenants).not.toHaveBeenCalled();
  });

  it('rejects any tenant failure when fail-closed discovery is requested', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    mockArm([{ tenantId: TENANT_A }, { tenantId: TENANT_B }], {
      [TENANT_A]: [armSub(SUB_ID, TENANT_A)],
      [TENANT_B]: new Error('MFA required'),
    });

    await expect(getSubscriptions(false, { failOnTenantError: true })).rejects.toThrow(
      'MFA required'
    );
    expect(mocks.setNativeSubscriptionTenants).not.toHaveBeenCalled();
  });

  it('allows strict discovery when an enabled subscription was found despite a tenant failure', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeSubscriptionTenant.mockReturnValue(TENANT_A);
    mockArm([{ tenantId: TENANT_A }, { tenantId: TENANT_B }], {
      [TENANT_A]: [armSub(SUB_ID, TENANT_A)],
      [TENANT_B]: new Error('MFA required'),
    });
    await expect(getSubscriptions(false, { strict: true })).resolves.toEqual([
      expect.objectContaining({ id: SUB_ID, status: 'Enabled' }),
    ]);
    expect(mocks.setNativeSubscriptionTenants).toHaveBeenCalledOnce();
  });

  it('throws when every tenant fails', async () => {
    mockArm([{ tenantId: TENANT_A }], { [TENANT_A]: new Error('login required') });
    await expect(getSubscriptions()).rejects.toThrow('login required');
  });

  it('throws when tenants cannot be listed', async () => {
    mockArm(new Error("Please run 'az login'"));
    await expect(getSubscriptions()).rejects.toThrow("Please run 'az login'");
  });

  it('returns an empty list when the account has no tenants', async () => {
    mockArm([]);
    await expect(getSubscriptions()).resolves.toEqual([]);
  });

  it('refreshes the CLI profile only when it is missing a discovered subscription', async () => {
    const profile = (...ids: string[]) => ({
      stdout: JSON.stringify(ids.map(id => ({ id }))),
      stderr: '',
    });
    mockArm([{ tenantId: TENANT_A }], { [TENANT_A]: [armSub('sub-a', TENANT_A)] });

    mocks.runCommandAsync.mockResolvedValue(profile('SUB-A'));
    await getSubscriptions();
    expect(mocks.runCommandAsync).toHaveBeenCalledTimes(1);
    expect(mocks.runCommandAsync).toHaveBeenCalledWith('az', [
      'account',
      'list',
      '--all',
      '--output',
      'json',
    ]);

    mocks.runCommandAsync.mockReset().mockResolvedValue(profile());
    await getSubscriptions();
    expect(mocks.runCommandAsync).toHaveBeenCalledTimes(2);
    expect(mocks.runCommandAsync).toHaveBeenLastCalledWith('az', [
      'account',
      'list',
      '--all',
      '--refresh',
      '--output',
      'json',
    ]);
    expect(mocks.clearAzureTokenCaches).not.toHaveBeenCalled();
  });

  it.each(['account generation', 'authentication mode', 'sign-out'] as const)(
    'rejects a %s change while the CLI profile is pending',
    async change => {
      mockArm([{ tenantId: TENANT_A }], { [TENANT_A]: [armSub('sub-a', TENANT_A)] });
      let completeProfile!: (value: { stdout: string; stderr: string }) => void;
      mocks.runCommandAsync.mockReturnValue(
        new Promise(resolve => {
          completeProfile = resolve;
        })
      );

      const discovery = getSubscriptions();
      await vi.waitFor(() => expect(mocks.runCommandAsync).toHaveBeenCalledOnce());
      if (change === 'account generation') mocks.getAzureAccountGeneration.mockReturnValue(8);
      else if (change === 'authentication mode') mocks.hasNativeSession.mockReturnValue(true);
      else mocks.isAzureExplicitlySignedOut.mockReturnValue(true);
      completeProfile({
        stdout: JSON.stringify([{ id: 'sub-a', tenantId: TENANT_A }]),
        stderr: '',
      });

      await expect(discovery).rejects.toThrow(
        change === 'sign-out' ? 'login is required' : 'account changed'
      );
    }
  );

  it('drops cached tokens and cloud metadata and refreshes the CLI profile only on refresh', async () => {
    mockArm([]);
    mocks.runCommandAsync.mockResolvedValue({ stdout: '[]', stderr: '' });
    await getSubscriptions();
    expect(mocks.clearAzureTokenCaches).not.toHaveBeenCalled();
    expect(mocks.clearAzureCloudCache).not.toHaveBeenCalled();
    expect(mocks.runCommandAsync).not.toHaveBeenCalled();
    await getSubscriptions(true);
    expect(mocks.clearAzureTokenCaches).toHaveBeenCalledTimes(1);
    expect(mocks.clearAzureCloudCache).toHaveBeenCalledTimes(1);
    expect(mocks.runCommandAsync).toHaveBeenCalledWith('az', [
      'account',
      'list',
      '--all',
      '--refresh',
      '--output',
      'json',
    ]);
  });

  it('never reads or refreshes the CLI profile for a native session', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeSubscriptionTenant.mockReturnValue(TENANT_A);
    mockArm([{ tenantId: TENANT_A }], {
      [TENANT_A]: [armSub('native-sub', TENANT_A)],
    });

    await expect(getSubscriptions(true)).resolves.toEqual([
      expect.objectContaining({ id: 'native-sub', tenant: TENANT_A }),
    ]);
    expect(mocks.clearAzureTokenCaches).toHaveBeenCalledOnce();
    expect(mocks.clearAzureCloudCache).toHaveBeenCalledOnce();
    expect(mocks.runCommandAsync).not.toHaveBeenCalled();
    expect(mocks.setNativeSubscriptionTenants).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'native-sub', tenant: TENANT_A })],
      7,
      []
    );
  });

  it('updates native bindings with the queried tenants for successful discoveries only', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    mockArm([{ tenantId: TENANT_A }, { tenantId: TENANT_B }], {
      [TENANT_A]: [armSub(SUB_ID, TENANT_B)],
      [TENANT_B]: new Error('MFA required'),
    });

    await getSubscriptions();
    expect(mocks.setNativeSubscriptionTenants).toHaveBeenCalledWith(
      [expect.objectContaining({ id: SUB_ID, tenant: TENANT_A })],
      7,
      [TENANT_B]
    );
  });

  it('returns the effective preserved tenant after partial native discovery', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeSubscriptionTenant.mockReturnValue(TENANT_B);
    mockArm(
      [
        { tenantId: TENANT_A, displayName: 'Contoso' },
        { tenantId: TENANT_B, displayName: 'Fabrikam' },
      ],
      {
        [TENANT_A]: [armSub(SUB_ID, TENANT_A)],
        [TENANT_B]: new Error('MFA required'),
      }
    );

    await expect(getSubscriptions()).resolves.toEqual([
      expect.objectContaining({
        id: SUB_ID,
        tenant: TENANT_B,
        tenantName: undefined,
      }),
    ]);
    expect(mocks.setNativeSubscriptionTenants).toHaveBeenCalledWith(
      [expect.objectContaining({ id: SUB_ID, tenant: TENANT_A })],
      7,
      [TENANT_B]
    );
  });

  it('does not publish bindings when discovery fails or its account changes', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    mockArm([{ tenantId: TENANT_A }], { [TENANT_A]: new Error('failed') });
    await expect(getSubscriptions()).rejects.toThrow('failed');
    expect(mocks.setNativeSubscriptionTenants).not.toHaveBeenCalled();
    mockArm([{ tenantId: TENANT_A }], { [TENANT_A]: [armSub(SUB_ID, TENANT_A)] });
    mocks.setNativeSubscriptionTenants.mockReturnValue(false);
    await expect(getSubscriptions()).rejects.toThrow('account changed');
  });

  it('returns the newer published snapshot to an older overlapping discovery', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    let release!: (value: any[]) => void;
    mocks.azListAll
      .mockReturnValueOnce(new Promise(resolve => (release = resolve)))
      .mockResolvedValueOnce([]);
    const older = getSubscriptions();
    await vi.waitFor(() => expect(mocks.azListAll).toHaveBeenCalledTimes(1));
    await expect(getSubscriptions()).resolves.toEqual([]);
    release([]);
    await expect(older).resolves.toEqual([]);
    expect(mocks.setNativeSubscriptionTenants).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['failOnTenantError', { failOnTenantError: true }, 'Enabled'],
    ['strict', { strict: true }, 'Disabled'],
  ] as const)(
    'does not return a superseded partial snapshot to a %s caller',
    async (_name, policy, status) => {
      mocks.hasNativeSession.mockReturnValue(true);
      mocks.getNativeSubscriptionTenant.mockReturnValue(TENANT_A);
      let releaseOlder!: (value: any[]) => void;
      const tenantError = new Error('newer tenant failed');
      mocks.azListAll
        .mockReturnValueOnce(new Promise(resolve => (releaseOlder = resolve)))
        .mockResolvedValueOnce([{ tenantId: TENANT_A }, { tenantId: TENANT_B }])
        .mockResolvedValueOnce([armSub(SUB_ID, TENANT_A, status)])
        .mockRejectedValueOnce(tenantError)
        .mockResolvedValueOnce([armSub(SUB_ID, TENANT_A)]);
      const older = getSubscriptions(false, policy);
      await vi.waitFor(() => expect(mocks.azListAll).toHaveBeenCalledTimes(1));

      await expect(getSubscriptions()).resolves.toEqual([
        expect.objectContaining({ id: SUB_ID, status }),
      ]);
      releaseOlder([{ tenantId: TENANT_A }]);

      await expect(older).rejects.toBe(tenantError);
      expect(mocks.setNativeSubscriptionTenants).toHaveBeenCalledTimes(1);
    }
  );

  it('does not return stale entries from an older overlapping discovery', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeSubscriptionTenant.mockReturnValue(TENANT_B);
    let releaseOlder!: (value: any[]) => void;
    mocks.azListAll
      .mockReturnValueOnce(new Promise(resolve => (releaseOlder = resolve)))
      .mockResolvedValueOnce([{ tenantId: TENANT_B }])
      .mockResolvedValueOnce([armSub(SUB_ID, TENANT_B)])
      .mockResolvedValueOnce([armSub('stale-sub', TENANT_A)]);
    const older = getSubscriptions();
    await vi.waitFor(() => expect(mocks.azListAll).toHaveBeenCalledTimes(1));

    const newer = await getSubscriptions();
    releaseOlder([{ tenantId: TENANT_A }]);

    const olderResult = await older;
    expect(olderResult).toEqual(newer);
    expect(olderResult.map(subscription => subscription.id)).not.toContain('stale-sub');
  });

  it('resolves a superseded snapshot against tenants reconciled after publication', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeSubscriptionTenant.mockReturnValue(TENANT_A);
    let releaseOlder!: (value: any[]) => void;
    mocks.azListAll
      .mockReturnValueOnce(new Promise(resolve => (releaseOlder = resolve)))
      .mockResolvedValueOnce([
        { tenantId: TENANT_A, displayName: 'Contoso' },
        { tenantId: TENANT_B, displayName: 'Fabrikam' },
      ])
      .mockResolvedValueOnce([armSub(SUB_ID, TENANT_A)])
      .mockResolvedValueOnce([armSub(SUB_ID, TENANT_B)])
      .mockResolvedValueOnce([]);
    const older = getSubscriptions();
    await vi.waitFor(() => expect(mocks.azListAll).toHaveBeenCalledTimes(1));
    await expect(getSubscriptions()).resolves.toEqual([
      expect.objectContaining({ id: SUB_ID, tenant: TENANT_A, tenantName: 'Contoso' }),
    ]);

    mocks.getNativeSubscriptionTenant.mockReturnValue(TENANT_B);
    releaseOlder([{ tenantId: TENANT_A }]);

    await expect(older).resolves.toEqual([
      expect.objectContaining({ id: SUB_ID, tenant: TENANT_B, tenantName: 'Fabrikam' }),
    ]);
  });

  it('publishes an older successful discovery while a newer one is still pending', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeSubscriptionTenant.mockReturnValue(TENANT_A);
    let releaseOlder!: (value: any[]) => void;
    let failNewer!: (error: Error) => void;
    mocks.azListAll
      .mockReturnValueOnce(new Promise(resolve => (releaseOlder = resolve)))
      .mockReturnValueOnce(new Promise((_resolve, reject) => (failNewer = reject)))
      .mockResolvedValue([armSub(SUB_ID, TENANT_A)]);
    const older = getSubscriptions();
    await vi.waitFor(() => expect(mocks.azListAll).toHaveBeenCalledTimes(1));
    const newer = getSubscriptions();
    await vi.waitFor(() => expect(mocks.azListAll).toHaveBeenCalledTimes(2));
    releaseOlder([{ tenantId: TENANT_A }]);
    await expect(older).resolves.toEqual([
      expect.objectContaining({ id: SUB_ID, tenant: TENANT_A }),
    ]);
    expect(mocks.setNativeSubscriptionTenants).toHaveBeenCalledWith(
      [expect.objectContaining({ id: SUB_ID, tenant: TENANT_A })],
      7,
      []
    );
    failNewer(new Error('discovery failed'));
    await expect(newer).rejects.toThrow('discovery failed');
    expect(mocks.setNativeSubscriptionTenants).toHaveBeenCalledTimes(1);
  });

  it('rejects a superseded discovery if the native account changes', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    let release!: (value: any[]) => void;
    mocks.azListAll
      .mockReturnValueOnce(new Promise(resolve => (release = resolve)))
      .mockResolvedValueOnce([]);
    const older = getSubscriptions();
    await vi.waitFor(() => expect(mocks.azListAll).toHaveBeenCalledTimes(1));
    await getSubscriptions();
    mocks.getAzureAccountGeneration.mockReturnValue(8);
    release([]);
    await expect(older).rejects.toThrow('account changed');
    expect(mocks.setNativeSubscriptionTenants).toHaveBeenCalledTimes(1);
  });
});

describe('getResourceGroupLocation', () => {
  it('reads the location from GET {group}', async () => {
    mocks.azRequest.mockResolvedValue({ id: RG_PATH, name: RG, location: 'eastus' });

    await expect(
      getResourceGroupLocation({ resourceGroupName: RG, subscriptionId: SUB_ID })
    ).resolves.toBe('eastus');
    expect(mocks.azRequest).toHaveBeenCalledWith(RG_REQUEST);
    expect(mocks.getSubscriptionCredential).toHaveBeenCalledWith(SUB_ID);
  });

  it('throws when the response has no location', async () => {
    mocks.azRequest.mockResolvedValue({ name: RG });
    await expect(
      getResourceGroupLocation({ resourceGroupName: RG, subscriptionId: SUB_ID })
    ).rejects.toThrow(`Resource group '${RG}' returned no location`);
  });

  it('wraps request failures', async () => {
    mocks.azRequest.mockRejectedValue(
      new AzureRequestError('ResourceGroupNotFound: missing (HTTP 404)', { status: 404 })
    );
    await expect(
      getResourceGroupLocation({ resourceGroupName: RG, subscriptionId: SUB_ID })
    ).rejects.toThrow('Failed to get resource group location: ResourceGroupNotFound');
  });

  it.each([
    [{ resourceGroupName: RG, subscriptionId: 'not-a-guid' }, 'Invalid subscription ID format'],
    [{ resourceGroupName: '!!!', subscriptionId: SUB_ID }, 'Invalid resource group name'],
  ])('rejects invalid input without a request: %o', async (options, message) => {
    await expect(getResourceGroupLocation(options)).rejects.toThrow(message);
    expect(mocks.azRequest).not.toHaveBeenCalled();
  });
});

describe('resourceGroupExists', () => {
  it('treats a successful HEAD {group} (204) as present', async () => {
    mocks.azRequestRaw.mockResolvedValue({ status: 204, headers: new Headers(), data: undefined });

    await expect(
      resourceGroupExists({ resourceGroupName: RG, subscriptionId: SUB_ID })
    ).resolves.toEqual({ exists: true });
    expect(mocks.azRequestRaw).toHaveBeenCalledWith({ ...RG_REQUEST, method: 'HEAD' });
  });

  it('treats 404 as absent', async () => {
    mocks.azRequestRaw.mockRejectedValue(new AzureRequestError('Not Found', { status: 404 }));
    await expect(
      resourceGroupExists({ resourceGroupName: RG, subscriptionId: SUB_ID })
    ).resolves.toEqual({ exists: false });
  });

  it.each([
    ['403', new AzureRequestError('AuthorizationFailed (HTTP 403)', { status: 403 })],
    ['network failure', new AzureRequestError('Azure request failed before a response')],
    ['token failure', new Error('Please run az login')],
  ])('reports %s as an error, not as absent', async (_label, failure) => {
    mocks.azRequestRaw.mockRejectedValue(failure);

    const result = await resourceGroupExists({ resourceGroupName: RG, subscriptionId: SUB_ID });
    expect(result.exists).toBe(false);
    expect(result.error).toBe(`Failed to check resource group existence: ${failure.message}`);
  });

  it.each([
    [{ resourceGroupName: RG, subscriptionId: 'bad-id' }, 'Invalid subscription ID'],
    [{ resourceGroupName: '!!!', subscriptionId: SUB_ID }, 'Invalid resource group name'],
  ])('rejects invalid input without a request: %o', async (options, message) => {
    const result = await resourceGroupExists(options);
    expect(result).toEqual({ exists: false, error: expect.stringContaining(message) });
    expect(mocks.azRequestRaw).not.toHaveBeenCalled();
  });
});

describe('createResourceGroup', () => {
  it('PUTs {group} with the location and default createdBy tag', async () => {
    mocks.azRequest.mockResolvedValue({ name: RG, location: 'eastus' });

    await expect(
      createResourceGroup({ resourceGroupName: RG, location: 'eastus', subscriptionId: SUB_ID })
    ).resolves.toEqual({ success: true });
    expect(mocks.azRequest).toHaveBeenCalledWith({
      ...RG_REQUEST,
      method: 'PUT',
      body: { location: 'eastus', tags: { createdBy: 'AKS Desktop' } },
    });
  });

  it('splits tags only at the first "=" and keeps tags without a value', async () => {
    mocks.azRequest.mockResolvedValue({});

    await createResourceGroup({
      resourceGroupName: RG,
      location: 'westus',
      subscriptionId: SUB_ID,
      tags: ['purpose=a=b', 'createdBy=AKS Desktop', 'flag'],
    });
    expect(mocks.azRequest.mock.calls[0][0].body.tags).toEqual({
      purpose: 'a=b',
      createdBy: 'AKS Desktop',
      flag: '',
    });
  });

  it('succeeds when a concurrent caller already created the group', async () => {
    // ARM PUT is create-or-update: an existing group returns 200 instead of 201.
    mocks.azRequest.mockResolvedValue({ name: RG, location: 'eastus' });
    const create = () =>
      createResourceGroup({ resourceGroupName: RG, location: 'eastus', subscriptionId: SUB_ID });

    await expect(Promise.all([create(), create()])).resolves.toEqual([
      { success: true },
      { success: true },
    ]);
  });

  it('returns request failures as errors', async () => {
    mocks.azRequest.mockRejectedValue(
      new AzureRequestError('AuthorizationFailed: denied (HTTP 403)', { status: 403 })
    );

    await expect(
      createResourceGroup({ resourceGroupName: RG, location: 'eastus', subscriptionId: SUB_ID })
    ).resolves.toEqual({
      success: false,
      error: 'Failed to create resource group: AuthorizationFailed: denied (HTTP 403)',
    });
  });

  it.each([
    [{ resourceGroupName: RG, subscriptionId: 'bad-id' }, 'Invalid subscription ID'],
    [{ resourceGroupName: '!!!', subscriptionId: SUB_ID }, 'Invalid resource group name'],
  ])('rejects invalid input without a request: %o', async (options, message) => {
    const result = await createResourceGroup({ ...options, location: 'eastus' });
    expect(result).toEqual({ success: false, error: expect.stringContaining(message) });
    expect(mocks.azRequest).not.toHaveBeenCalled();
  });
});

describe('Azure CLI usage', () => {
  // The active-cloud lookup is mocked; az-cloud.test.ts covers its local `az cloud show` call.
  // getSubscriptions intentionally syncs the CLI profile and is covered by its own tests.
  it('never runs az commands directly for resource groups', async () => {
    mocks.azRequest.mockResolvedValue({ location: 'eastus' });
    mocks.azRequestRaw.mockResolvedValue({ status: 204, headers: new Headers() });
    const rg = { resourceGroupName: RG, subscriptionId: SUB_ID };

    await getResourceGroupLocation(rg);
    await resourceGroupExists(rg);
    await createResourceGroup({ ...rg, location: 'eastus' });

    expect(mocks.runCommandAsync).not.toHaveBeenCalled();
  });

  describe('resource group names', () => {
    it.each(['team.prod', 'team(prod)', 'équipe-一', '-rg'])(
      'accepts and encodes %s for lookup, location, and creation',
      async resourceGroupName => {
        mocks.azRequestRaw.mockResolvedValue({ status: 204 });
        mocks.azRequest.mockResolvedValue({ location: 'eastus' });
        const options = { resourceGroupName, subscriptionId: SUB_ID };
        const url = `/subscriptions/${SUB_ID}/resourceGroups/${encodeURIComponent(
          resourceGroupName
        )}`;

        await expect(resourceGroupExists(options)).resolves.toEqual({ exists: true });
        await expect(getResourceGroupLocation(options)).resolves.toBe('eastus');
        await expect(createResourceGroup({ ...options, location: 'eastus' })).resolves.toEqual({
          success: true,
        });
        expect(mocks.azRequestRaw).toHaveBeenCalledWith(
          expect.objectContaining({ url, method: 'HEAD' })
        );
        expect(mocks.azRequest).toHaveBeenCalledWith(expect.objectContaining({ url }));
        expect(mocks.azRequest).toHaveBeenCalledWith(
          expect.objectContaining({ url, method: 'PUT' })
        );
      }
    );

    it.each(['team.', 'a/b', 'a'.repeat(91)])(
      'rejects %s before requests',
      async resourceGroupName => {
        const options = { resourceGroupName, subscriptionId: SUB_ID };
        await expect(resourceGroupExists(options)).resolves.toEqual({
          exists: false,
          error: expect.stringContaining('Invalid resource group name'),
        });
        await expect(getResourceGroupLocation(options)).rejects.toThrow(
          'Invalid resource group name'
        );
        await expect(createResourceGroup({ ...options, location: 'eastus' })).resolves.toEqual({
          success: false,
          error: expect.stringContaining('Invalid resource group name'),
        });
        expect(mocks.azRequest).not.toHaveBeenCalled();
        expect(mocks.azRequestRaw).not.toHaveBeenCalled();
      }
    );
  });
});
