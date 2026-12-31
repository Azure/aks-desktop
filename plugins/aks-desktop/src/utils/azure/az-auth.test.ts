// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { LOGIN_POLL_INTERVAL_MS, LOGIN_TIMEOUT_MS } from '../constants/timing';
import { createAzureAuthLiveStorage } from '../test/azureAuthLiveTestUtils';

const mocks = vi.hoisted(() => ({
  isAzCliLoggedIn: vi.fn(),
  getNativeAccount: vi.fn(),
  getNativeAuthGeneration: vi.fn(),
  getNativeLoginError: vi.fn(),
  getNativeSubscriptionTenant: vi.fn(),
  hasNativeSession: vi.fn(),
  initiateNativeLogin: vi.fn(),
  isAzureExplicitlySignedOut: vi.fn(),
  invalidateSubscriptionCredentials: vi.fn(),
  needsRelogin: vi.fn(),
  runCommandAsync: vi.fn(),
  synchronizeNativeLogin: vi.fn(),
}));

vi.mock('./az-cli-core', () => ({
  debugLog: vi.fn(),
  getErrorMessage: (error: unknown) => (error instanceof Error ? error.message : 'Unknown error'),
  isAzCliLoggedIn: mocks.isAzCliLoggedIn,
  isAzError: (stderr: string) => stderr.includes('ERROR: '),
  isCliNotFoundError: (output: string) =>
    output.includes('command not found') || output.includes('Azure CLI (az) command not found'),
  isValidGuid: (value: string) => /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value),
  needsRelogin: mocks.needsRelogin,
  registerNativeSubscriptionTenantLookup: vi.fn(),
  runCommandAsync: mocks.runCommandAsync,
}));

vi.mock('./az-cli-path', () => ({
  getAzCommand: () => 'az',
  getInstallationInstructions: () => 'Install Azure CLI.',
}));

vi.mock('./az-token', async importOriginal => {
  const actual = await importOriginal<typeof import('./az-token')>();
  return {
    ...actual,
    getNativeSubscriptionTenant: mocks.getNativeSubscriptionTenant,
    invalidateAzureSubscriptionCredentials: mocks.invalidateSubscriptionCredentials,
  };
});

vi.mock('./native-auth', () => ({
  getNativeAccount: mocks.getNativeAccount,
  getNativeAuthGeneration: mocks.getNativeAuthGeneration,
  getNativeLoginError: mocks.getNativeLoginError,
  updateNativeAccountTenant: vi.fn(() => true),
  hasNativeSession: mocks.hasNativeSession,
  initiateNativeLogin: mocks.initiateNativeLogin,
  isAzureExplicitlySignedOut: mocks.isAzureExplicitlySignedOut,
  synchronizeNativeLogin: mocks.synchronizeNativeLogin,
}));

import {
  getCliLoginStatus,
  getLoginStatus,
  getNativeLoginStatus,
  getSubscriptionLoginStatus,
  initiateCliLogin,
  initiateLogin,
  login,
  monitorLoginStatus,
} from './az-auth';
import { ARM_SCOPE, getSubscriptionCredential } from './az-token';

beforeEach(() => {
  vi.stubGlobal('localStorage', createAzureAuthLiveStorage());
  mocks.getNativeAccount.mockReturnValue(undefined);
  mocks.getNativeAuthGeneration.mockReturnValue(0);
  mocks.getNativeLoginError.mockReturnValue(undefined);
  mocks.getNativeSubscriptionTenant.mockReturnValue(undefined);
  mocks.hasNativeSession.mockReturnValue(false);
  mocks.isAzureExplicitlySignedOut.mockReturnValue(false);
  mocks.synchronizeNativeLogin.mockResolvedValue(undefined);
  mocks.initiateNativeLogin.mockResolvedValue({
    message: 'Enter code ABCD-EFGH',
    userCode: 'ABCD-EFGH',
    verificationUri: 'https://microsoft.com/devicelogin',
  });
});

describe('getLoginStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.needsRelogin.mockReturnValue(false);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('uses the native tenant binding for a requested subscription without Azure CLI', async () => {
    const selectedSubscription = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const selectedTenant = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeAccount.mockReturnValue({
      username: 'native@example.com',
      tenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      subscriptionId: '11111111-2222-3333-4444-555555555555',
      environmentName: 'AzureCloud',
    });
    mocks.getNativeSubscriptionTenant.mockReturnValue(selectedTenant);

    await expect(getLoginStatus(selectedSubscription)).resolves.toEqual({
      isLoggedIn: true,
      username: 'native@example.com',
      tenantId: selectedTenant,
      subscriptionId: selectedSubscription,
      environmentName: 'AzureCloud',
    });
    expect(mocks.getNativeSubscriptionTenant).toHaveBeenCalledWith(selectedSubscription);
    expect(mocks.runCommandAsync).not.toHaveBeenCalled();
  });

  test('returns the selected native account for an omitted subscription', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeAccount.mockReturnValue({
      username: 'native@example.com',
      tenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      subscriptionId: '11111111-2222-3333-4444-555555555555',
      environmentName: 'AzureCloud',
    });

    await expect(getLoginStatus()).resolves.toMatchObject({
      isLoggedIn: true,
      subscriptionId: '11111111-2222-3333-4444-555555555555',
    });
    expect(mocks.getNativeSubscriptionTenant).not.toHaveBeenCalled();
  });

  test('fails a native scoped read when discovery has no tenant binding', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeAccount.mockReturnValue({
      username: 'native@example.com',
      tenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      subscriptionId: '11111111-2222-3333-4444-555555555555',
      environmentName: 'AzureCloud',
    });

    await expect(getLoginStatus('cccccccc-cccc-cccc-cccc-cccccccccccc')).resolves.toMatchObject({
      isLoggedIn: false,
      error: expect.stringContaining('No tenant is known'),
    });
  });

  test('prefers a native account that appears while a CLI read is in flight', async () => {
    let release!: (value: { stdout: string; stderr: string }) => void;
    mocks.runCommandAsync.mockReturnValue(new Promise(resolve => (release = resolve)));
    const pending = getLoginStatus();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeAccount.mockReturnValue({
      username: 'native@example.com',
      tenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      subscriptionId: '11111111-2222-3333-4444-555555555555',
      environmentName: 'AzureCloud',
    });
    release({ stdout: '', stderr: 'Not logged in' });

    await expect(pending).resolves.toMatchObject({
      isLoggedIn: true,
      username: 'native@example.com',
    });
  });

  test('returns a native pending error that appears while a CLI read completes', async () => {
    let release!: (value: { stdout: string; stderr: string }) => void;
    mocks.runCommandAsync.mockReturnValue(new Promise(resolve => (release = resolve)));
    const pending = getLoginStatus();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeLoginError.mockReturnValue('Native login failed');
    release({ stdout: '', stderr: 'Not logged in' });

    await expect(pending).resolves.toMatchObject({
      isLoggedIn: false,
      error: 'Native login failed',
    });
  });

  test.each([
    ['native session', true, false],
    ['explicit sign-out', false, true],
  ])('rejects a scoped CLI observation during %s', async (_label, native, signedOut) => {
    mocks.hasNativeSession.mockReturnValue(native);
    mocks.isAzureExplicitlySignedOut.mockReturnValue(signedOut);

    await expect(
      getSubscriptionLoginStatus('cccccccc-cccc-cccc-cccc-cccccccccccc')
    ).resolves.toMatchObject({ isLoggedIn: false });
    expect(mocks.runCommandAsync).not.toHaveBeenCalled();
  });

  test('returns Azure account details for valid output', async () => {
    mocks.runCommandAsync.mockResolvedValue({
      stdout: JSON.stringify({
        id: 'subscription-id',
        tenantId: 'tenant-id',
        user: { name: 'user@example.com' },
      }),
      stderr: '',
    });

    await expect(getLoginStatus()).resolves.toEqual({
      isLoggedIn: true,
      subscriptionId: 'subscription-id',
      tenantId: 'tenant-id',
      username: 'user@example.com',
    });
    expect(mocks.runCommandAsync).toHaveBeenCalledWith('az', ['account', 'show', '-o', 'json']);
  });

  test.each(['cloudName', 'environmentName'])(
    'retains the selected account cloud from %s',
    async field => {
      mocks.runCommandAsync.mockResolvedValue({
        stdout: JSON.stringify({
          id: 'other-subscription',
          tenantId: 'other-tenant',
          [field]: 'AzureUSGovernment',
        }),
        stderr: '',
      });
      await expect(getLoginStatus('other-subscription')).resolves.toMatchObject({
        environmentName: 'AzureUSGovernment',
      });
    }
  );

  test('reads the selected subscription account without changing the default account', async () => {
    mocks.runCommandAsync.mockResolvedValue({
      stdout: JSON.stringify({ id: 'other-subscription', tenantId: 'other-tenant' }),
      stderr: '',
    });

    await expect(getLoginStatus('other-subscription')).resolves.toMatchObject({
      isLoggedIn: true,
      subscriptionId: 'other-subscription',
      tenantId: 'other-tenant',
    });
    expect(mocks.runCommandAsync).toHaveBeenCalledExactlyOnceWith('az', [
      'account',
      'show',
      '-o',
      'json',
      '--subscription',
      'other-subscription',
    ]);
  });

  test('accepts a verified active CLI identity for a scoped guest tenant', async () => {
    const subscriptionId = 'cccccccc-dddd-eeee-ffff-000000000001';
    const guestTenant = 'dddddddd-eeee-ffff-0000-111111111111';
    localStorage.setItem(
      'aks-desktop:azure-cli-identity',
      JSON.stringify({
        username: 'same@example.com',
        tenantId: 'home-tenant',
        environmentName: 'AzureCloud',
      })
    );
    mocks.runCommandAsync.mockImplementation(async (_command, args) => ({
      stdout: JSON.stringify({
        id: subscriptionId,
        tenantId: args.includes('--subscription') ? guestTenant : 'home-tenant',
        cloudName: 'AzureCloud',
        user: { name: 'same@example.com' },
      }),
      stderr: '',
    }));

    await expect(getLoginStatus(subscriptionId)).resolves.toMatchObject({
      isLoggedIn: true,
      tenantId: guestTenant,
      username: 'same@example.com',
    });
  });

  test('rejects a persisted active CLI identity when its tenant changes', async () => {
    localStorage.setItem(
      'aks-desktop:azure-cli-identity',
      JSON.stringify({
        username: 'same@example.com',
        tenantId: 'home-tenant',
        environmentName: 'AzureCloud',
      })
    );
    mocks.runCommandAsync.mockResolvedValue({
      stdout: JSON.stringify({
        id: 'default-subscription',
        tenantId: 'guest-tenant',
        cloudName: 'AzureCloud',
        user: { name: 'same@example.com' },
      }),
      stderr: '',
    });

    await expect(getLoginStatus()).resolves.toMatchObject({
      isLoggedIn: false,
      error: expect.stringContaining('differs'),
    });
  });

  test('selected subscription reads do not replace the observed default account', async () => {
    const changed = vi.fn();
    window.addEventListener('azure-account-change', changed);
    const current = {
      stdout: JSON.stringify({
        id: 'default-subscription',
        tenantId: 'default-tenant',
        user: { name: 'default@example.com' },
      }),
      stderr: '',
    };
    try {
      mocks.runCommandAsync.mockResolvedValue(current);
      await getLoginStatus();
      changed.mockClear();
      mocks.runCommandAsync.mockResolvedValueOnce({
        stdout: JSON.stringify({ id: 'other-subscription', tenantId: 'other-tenant' }),
        stderr: '',
      });
      await getLoginStatus('other-subscription');
      await getLoginStatus();
      expect(changed).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('azure-account-change', changed);
    }
  });

  test('does not trust account output when the command reports a fatal error', async () => {
    mocks.runCommandAsync.mockResolvedValue({
      stdout: JSON.stringify({
        id: 'stale-subscription-id',
        tenantId: 'stale-tenant-id',
        user: { name: 'stale-user@example.com' },
      }),
      stderr: 'ERROR: The refresh token has expired.',
    });

    await expect(getLoginStatus()).resolves.toEqual({
      error: 'ERROR: The refresh token has expired.',
      isLoggedIn: false,
      needsRelogin: false,
    });
  });

  test.each(['cloudName', 'environmentName'])('retains the account cloud from %s', async field => {
    mocks.runCommandAsync.mockResolvedValue({
      stdout: JSON.stringify({
        id: 'subscription-id',
        tenantId: 'tenant-id',
        [field]: 'AzureUSGovernment',
      }),
      stderr: '',
    });
    expect(await getLoginStatus()).toMatchObject({ environmentName: 'AzureUSGovernment' });
  });

  test('invalidates external identity changes without recursively emitting login events', async () => {
    const changed = vi.fn();
    const loginEvent = vi.fn();
    window.addEventListener('azure-account-change', changed);
    window.addEventListener('azure-auth-update', loginEvent);
    let account = {
      id: 'subscription-a',
      tenantId: 'tenant-a',
      cloudName: 'AzureCloud',
      user: { name: 'first@example.com' },
    };
    mocks.runCommandAsync.mockImplementation(async () => ({
      stdout: JSON.stringify(account),
      stderr: '',
    }));
    try {
      await getLoginStatus();
      changed.mockClear();
      await getLoginStatus();
      expect(changed).not.toHaveBeenCalled();
      for (const update of [
        { user: { name: 'second@example.com' } },
        { tenantId: 'tenant-b' },
        { id: 'subscription-b' },
        { cloudName: 'AzureChinaCloud' },
      ]) {
        account = { ...account, ...update };
        await getLoginStatus();
      }
      expect(changed).toHaveBeenCalledTimes(3);
      mocks.runCommandAsync.mockResolvedValue({ stdout: '', stderr: '' });
      await getLoginStatus();
      expect(changed).toHaveBeenCalledTimes(4);
      await getLoginStatus();
      expect(changed).toHaveBeenCalledTimes(4);
      expect(loginEvent).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('azure-account-change', changed);
      window.removeEventListener('azure-auth-update', loginEvent);
    }
  });

  test('reports missing Azure CLI output', async () => {
    mocks.runCommandAsync.mockResolvedValue({
      stdout: '',
      stderr: 'az: command not found',
    });

    await expect(getLoginStatus()).resolves.toEqual({
      error: 'Azure CLI could not be started.\n\nInstall Azure CLI.',
      isLoggedIn: false,
    });
  });

  test('reports a native authentication failure without invoking Azure CLI', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeLoginError.mockReturnValue('Device authorization was declined');

    await expect(getLoginStatus()).resolves.toEqual({
      error: 'Device authorization was declined',
      isLoggedIn: false,
      needsRelogin: false,
    });

    expect(mocks.runCommandAsync).not.toHaveBeenCalled();
  });

  test('does not silently reuse the CLI account after explicit sign-out', async () => {
    mocks.isAzureExplicitlySignedOut.mockReturnValue(true);
    await expect(getLoginStatus()).resolves.toEqual({
      isLoggedIn: false,
      error: 'Not logged in',
    });
    expect(mocks.runCommandAsync).not.toHaveBeenCalled();
  });

  test('does not publish an in-flight CLI account read after sign-out', async () => {
    let resolve!: (value: { stdout: string; stderr: string }) => void;
    mocks.runCommandAsync.mockReturnValue(new Promise(r => (resolve = r)));
    const pending = getLoginStatus();
    mocks.isAzureExplicitlySignedOut.mockReturnValue(true);
    resolve({ stdout: '{"id":"cli","tenantId":"tenant"}', stderr: '' });
    await expect(pending).resolves.toEqual({ isLoggedIn: false, error: 'Not logged in' });
  });

  test('reads a requested CLI subscription without changing the active account', async () => {
    mocks.runCommandAsync.mockResolvedValue({
      stdout: JSON.stringify({
        id: '00000000-0000-0000-0000-000000000003',
        tenantId: '00000000-0000-0000-0000-000000000006',
        user: { name: 'user@example.com' },
      }),
      stderr: '',
    });

    await expect(
      getSubscriptionLoginStatus('00000000-0000-0000-0000-000000000003')
    ).resolves.toEqual({
      isLoggedIn: true,
      subscriptionId: '00000000-0000-0000-0000-000000000003',
      tenantId: '00000000-0000-0000-0000-000000000006',
      username: 'user@example.com',
    });
    expect(mocks.runCommandAsync).toHaveBeenCalledWith('az', [
      'account',
      'show',
      '-o',
      'json',
      '--subscription',
      '00000000-0000-0000-0000-000000000003',
    ]);
  });

  test('returns the newest observation for overlapping reads of the same subscription', async () => {
    let releaseOlder!: (value: { stdout: string; stderr: string }) => void;
    const subscription = '00000000-0000-0000-0000-000000000003';
    mocks.runCommandAsync
      .mockReturnValueOnce(new Promise(resolve => (releaseOlder = resolve)))
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          id: subscription,
          tenantId: 'new-tenant',
          user: { name: 'new-user@example.test' },
        }),
        stderr: '',
      });
    const older = getSubscriptionLoginStatus(subscription);
    const newer = await getSubscriptionLoginStatus(subscription);
    releaseOlder({
      stdout: JSON.stringify({
        id: subscription,
        tenantId: 'old-tenant',
        user: { name: 'old-user@example.test' },
      }),
      stderr: '',
    });
    await expect(older).resolves.toEqual(newer);
  });

  test('notifies tenant-bound consumers only when an established CLI tenant changes', async () => {
    const subscription = '00000000-0000-0000-0000-000000000099';
    const changed = vi.fn();
    window.addEventListener('azure-subscription-tenant-change', changed);
    const account = {
      id: subscription,
      tenantId: 'tenant-a',
      user: { name: 'user@example.test' },
    };
    mocks.runCommandAsync.mockImplementation(async () => ({
      stdout: JSON.stringify(account),
      stderr: '',
    }));
    try {
      await getSubscriptionLoginStatus(subscription);
      await getSubscriptionLoginStatus(subscription.toUpperCase());
      expect(changed).not.toHaveBeenCalled();
      account.tenantId = 'tenant-b';
      await getSubscriptionLoginStatus(subscription);
      expect(changed).toHaveBeenCalledOnce();
      expect(changed.mock.calls[0][0].detail).toEqual({ subscriptionIds: [subscription] });
      await getSubscriptionLoginStatus(subscription);
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener('azure-subscription-tenant-change', changed);
    }
  });

  test('does not emit account changes for an initial scoped observation', async () => {
    const subscription = '00000000-0000-0000-0000-000000000097';
    const changed = vi.fn();
    window.addEventListener('azure-account-change', changed);
    mocks.runCommandAsync.mockResolvedValue({
      stdout: JSON.stringify({
        id: subscription,
        tenantId: 'tenant-a',
        user: { name: 'user@example.test' },
      }),
      stderr: '',
    });
    try {
      await getSubscriptionLoginStatus(subscription);
      await getSubscriptionLoginStatus(subscription);
      expect(changed).not.toHaveBeenCalled();
      expect(mocks.invalidateSubscriptionCredentials).toHaveBeenCalledOnce();
      expect(mocks.invalidateSubscriptionCredentials).toHaveBeenCalledWith([subscription]);
    } finally {
      window.removeEventListener('azure-account-change', changed);
    }
  });

  test('preserves the last successful subscription tenant across a failed account read', async () => {
    const subscription = '00000000-0000-0000-0000-000000000098';
    const changed = vi.fn();
    window.addEventListener('azure-subscription-tenant-change', changed);
    mocks.runCommandAsync
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          id: subscription,
          tenantId: 'tenant-a',
          user: { name: 'user@example.test' },
        }),
        stderr: '',
      })
      .mockResolvedValueOnce({ stdout: '', stderr: 'ERROR: Please run az login' })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          id: subscription,
          tenantId: 'tenant-b',
          user: { name: 'user@example.test' },
        }),
        stderr: '',
      });
    try {
      await getSubscriptionLoginStatus(subscription);
      await getSubscriptionLoginStatus(subscription);
      expect(changed).not.toHaveBeenCalled();
      await getSubscriptionLoginStatus(subscription);
      expect(changed).toHaveBeenCalledOnce();
      expect(changed.mock.calls[0][0].detail).toEqual({ subscriptionIds: [subscription] });
    } finally {
      window.removeEventListener('azure-subscription-tenant-change', changed);
    }
  });

  test.each([
    {
      stdout: JSON.stringify({
        id: 'new-subscription',
        tenantId: 'new-tenant',
        cloudName: 'AzureUSGovernment',
        user: { name: 'new-user@example.com' },
      }),
      stderr: '',
    },
    { stdout: '', stderr: 'ERROR: Please run az login' },
  ])('does not publish an older account read after a newer observation: %j', async latest => {
    let release!: (value: { stdout: string; stderr: string }) => void;
    mocks.runCommandAsync
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            release = resolve;
          })
      )
      .mockResolvedValue(latest);
    const changed = vi.fn();
    window.addEventListener('azure-account-change', changed);
    try {
      const older = getLoginStatus();
      const newer = await getLoginStatus();
      changed.mockClear();
      release({
        stdout: JSON.stringify({
          id: 'old-subscription',
          tenantId: 'old-tenant',
          cloudName: 'AzureCloud',
          user: { name: 'old-user@example.com' },
        }),
        stderr: '',
      });
      await expect(older).resolves.toEqual(newer);
      expect(changed).not.toHaveBeenCalled();
      await expect(getLoginStatus()).resolves.toEqual(newer);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('azure-account-change', changed);
    }
  });

  test('an older account read waits for the newer observation before publishing', async () => {
    const releases: ((value: { stdout: string; stderr: string }) => void)[] = [];
    mocks.runCommandAsync.mockImplementation(
      () =>
        new Promise(resolve => {
          releases.push(resolve);
        })
    );
    const changed = vi.fn();
    const settled = vi.fn();
    window.addEventListener('azure-account-change', changed);
    try {
      const older = getLoginStatus().then(settled);
      const newer = getLoginStatus();
      releases[0]({
        stdout: JSON.stringify({ id: 'pending-old-subscription', tenantId: 'pending-old-tenant' }),
        stderr: '',
      });
      await vi.waitFor(() => {
        expect(mocks.runCommandAsync).toHaveBeenCalledTimes(2);
      });
      expect(settled).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      releases[1]({
        stdout: JSON.stringify({ id: 'pending-new-subscription', tenantId: 'pending-new-tenant' }),
        stderr: '',
      });
      const status = await newer;
      await older;
      expect(settled).toHaveBeenCalledWith(status);
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('azure-account-change', changed);
    }
  });

  test('reports when Azure CLI requires login again', async () => {
    mocks.needsRelogin.mockReturnValue(true);
    mocks.runCommandAsync.mockResolvedValue({ stdout: '', stderr: 'Please run az login' });

    await expect(getLoginStatus()).resolves.toEqual({
      error: 'Please run az login',
      isLoggedIn: false,
      needsRelogin: true,
    });
    expect(console.warn).toHaveBeenCalled();
  });

  test('uses a default message when account output is empty', async () => {
    mocks.runCommandAsync.mockResolvedValue({ stdout: '', stderr: '' });

    await expect(getLoginStatus()).resolves.toEqual({
      error: 'Not logged in',
      isLoggedIn: false,
      needsRelogin: false,
    });
  });

  test('treats whitespace-only account output as logged out', async () => {
    mocks.runCommandAsync.mockResolvedValue({ stdout: ' \n', stderr: ' \n' });

    await expect(getLoginStatus()).resolves.toEqual({
      error: 'Not logged in',
      isLoggedIn: false,
      needsRelogin: false,
    });
  });

  test.each(['{}', '[]', '"unexpected"', '{"id":"sub","tenantId":"tenant","user":{"name":42}}'])(
    'rejects an invalid account shape: %s',
    async stdout => {
      mocks.runCommandAsync.mockResolvedValue({ stdout, stderr: '' });

      await expect(getLoginStatus()).resolves.toEqual({
        error: 'Failed to parse account information',
        isLoggedIn: false,
      });
    }
  );

  test('invalidates only the selected subscription on scoped identity changes and stays in sync with default account switches', async () => {
    const accountChanged = vi.fn();
    const subChanged = vi.fn((e: Event) => (e as CustomEvent<{ subscriptionId: string }>).detail);
    window.addEventListener('azure-account-change', accountChanged);
    window.addEventListener('azure-subscription-account-change', subChanged);
    try {
      mocks.runCommandAsync
        .mockResolvedValueOnce({
          stdout: JSON.stringify({
            id: 'default-sub',
            tenantId: 'tenant-a',
            cloudName: 'AzureCloud',
            user: { name: 'user-a@example.com' },
          }),
          stderr: '',
        })
        .mockResolvedValueOnce({
          stdout: JSON.stringify({
            id: 'sub-other',
            tenantId: 'tenant-a',
            cloudName: 'AzureCloud',
            user: { name: 'user-a@example.com' },
          }),
          stderr: '',
        })
        .mockResolvedValueOnce({
          stdout: JSON.stringify({
            id: 'sub-other',
            tenantId: 'tenant-a',
            cloudName: 'AzureCloud',
            user: { name: 'user-b@example.com' },
          }),
          stderr: '',
        })
        .mockResolvedValueOnce({
          stdout: JSON.stringify({
            id: 'default-sub',
            tenantId: 'tenant-a',
            cloudName: 'AzureCloud',
            user: { name: 'user-b@example.com' },
          }),
          stderr: '',
        })
        .mockResolvedValueOnce({
          stdout: JSON.stringify({
            id: 'sub-other',
            tenantId: 'tenant-a',
            cloudName: 'AzureCloud',
            user: { name: 'user-a@example.com' },
          }),
          stderr: '',
        });

      await getLoginStatus();
      accountChanged.mockClear();
      subChanged.mockClear();

      // First scoped read invalidates only sub-other without emitting global azure-account-change
      await getLoginStatus('sub-other');
      expect(accountChanged).not.toHaveBeenCalled();
      expect(subChanged).toHaveBeenCalledTimes(1);
      expect(subChanged.mock.results[0].value).toEqual({ subscriptionId: 'sub-other' });

      // Scoped identity change A -> B invalidates sub-other
      await getLoginStatus('sub-other');
      expect(accountChanged).toHaveBeenCalledTimes(1);
      expect(accountChanged.mock.calls[0][0].detail).toEqual({
        subscriptionIds: ['sub-other'],
      });
      expect(subChanged).toHaveBeenCalledTimes(2);

      // Default account change resets scoped baseline so switching back to A via scoped lookup invalidates again
      await getLoginStatus();
      expect(accountChanged).toHaveBeenCalledTimes(2);

      await getLoginStatus('sub-other');
      expect(subChanged).toHaveBeenCalledTimes(4);
    } finally {
      window.removeEventListener('azure-account-change', accountChanged);
      window.removeEventListener('azure-subscription-account-change', subChanged);
    }
  });

  test('notifies default-account consumers when a scoped read detects a new identity for the observed default subscription', async () => {
    const accountChanged = vi.fn();
    const subChanged = vi.fn();
    window.addEventListener('azure-account-change', accountChanged);
    window.addEventListener('azure-subscription-account-change', subChanged);
    try {
      const account = (user: string) => ({
        stdout: JSON.stringify({
          id: 'observed-default-sub',
          tenantId: 'tenant-a',
          cloudName: 'AzureCloud',
          user: { name: user },
        }),
        stderr: '',
      });
      mocks.runCommandAsync
        .mockResolvedValueOnce(account('user-a@example.com'))
        .mockResolvedValueOnce(account('user-b@example.com'))
        .mockResolvedValueOnce(account('user-b@example.com'));

      await getLoginStatus();
      accountChanged.mockClear();
      subChanged.mockClear();

      // Scoped read detects identity change for the observed default subscription
      await getLoginStatus('observed-default-sub');
      expect(subChanged).toHaveBeenCalledTimes(1);
      expect(accountChanged).toHaveBeenCalledTimes(1);

      // Subsequent default read with the same new identity does not re-emit
      await getLoginStatus();
      expect(accountChanged).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('azure-account-change', accountChanged);
      window.removeEventListener('azure-subscription-account-change', subChanged);
    }
  });

  test('emits filtered account and tenant events for a scoped tenant change', async () => {
    const accountChanged = vi.fn();
    const tenantChanged = vi.fn();
    window.addEventListener('azure-account-change', accountChanged);
    window.addEventListener('azure-subscription-tenant-change', tenantChanged);
    const account = (tenantId: string) => ({
      stdout: JSON.stringify({
        id: 'scoped-tenant-sub',
        tenantId,
        cloudName: 'AzureCloud',
        user: { name: 'scoped@example.com' },
      }),
      stderr: '',
    });
    mocks.runCommandAsync
      .mockResolvedValueOnce(account('tenant-a'))
      .mockResolvedValueOnce(account('tenant-b'));
    try {
      await getLoginStatus('scoped-tenant-sub');
      await getLoginStatus('scoped-tenant-sub');

      expect(accountChanged).toHaveBeenCalledOnce();
      expect(accountChanged.mock.calls[0][0].detail).toEqual({
        subscriptionIds: ['scoped-tenant-sub'],
      });
      expect(tenantChanged).toHaveBeenCalledOnce();
      expect(tenantChanged.mock.calls[0][0].detail).toEqual({
        subscriptionIds: ['scoped-tenant-sub'],
      });
    } finally {
      window.removeEventListener('azure-account-change', accountChanged);
      window.removeEventListener('azure-subscription-tenant-change', tenantChanged);
    }
  });

  test('does not emit account changes for a transient scoped lookup failure', async () => {
    const accountChanged = vi.fn();
    const subChanged = vi.fn();
    window.addEventListener('azure-account-change', accountChanged);
    window.addEventListener('azure-subscription-account-change', subChanged);
    try {
      const defaultAccount = {
        stdout: JSON.stringify({
          id: 'transient-scoped-default-sub',
          tenantId: 'tenant-a',
          cloudName: 'AzureCloud',
          user: { name: 'user-a@example.com' },
        }),
        stderr: '',
      };
      mocks.runCommandAsync
        .mockResolvedValueOnce(defaultAccount)
        .mockResolvedValueOnce({ stdout: '', stderr: 'ERROR: transient CLI failure' })
        .mockResolvedValueOnce(defaultAccount);

      await getLoginStatus();
      accountChanged.mockClear();
      subChanged.mockClear();

      const failed = await getLoginStatus('transient-scoped-default-sub');
      expect(failed.isLoggedIn).toBe(false);
      expect(subChanged).not.toHaveBeenCalled();
      expect(accountChanged).not.toHaveBeenCalled();

      // Default identity remains intact, so a matching default read does not emit a change
      await getLoginStatus();
      expect(accountChanged).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('azure-account-change', accountChanged);
      window.removeEventListener('azure-subscription-account-change', subChanged);
    }
  });

  test('invalidates a pre-populated token cache on the first scoped observation without global event', async () => {
    const accountChanged = vi.fn();
    const subChanged = vi.fn();
    window.addEventListener('azure-account-change', accountChanged);
    window.addEventListener('azure-subscription-account-change', subChanged);
    mocks.runCommandAsync.mockResolvedValue({
      stdout: JSON.stringify({
        id: 'first-scoped-sub',
        tenantId: 'tenant-a',
        cloudName: 'AzureCloud',
        user: { name: 'scoped@example.com' },
      }),
      stderr: '',
    });
    try {
      await getLoginStatus('first-scoped-sub');
      expect(accountChanged).not.toHaveBeenCalled();
      expect(subChanged).toHaveBeenCalledTimes(1);

      await getLoginStatus('first-scoped-sub');
      expect(subChanged).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('azure-account-change', accountChanged);
      window.removeEventListener('azure-subscription-account-change', subChanged);
    }
  });

  test('overlapping scoped reads follow the newest observation across a sign-in change', async () => {
    let releaseOlder!: (value: { stdout: string; stderr: string }) => void;
    mocks.runCommandAsync
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseOlder = resolve;
          })
      )
      .mockResolvedValue({
        stdout: JSON.stringify({
          id: 'overlapping-scoped-sub',
          tenantId: 'new-tenant',
          cloudName: 'AzureUSGovernment',
          user: { name: 'new-user@example.com' },
        }),
        stderr: '',
      });
    const changed = vi.fn();
    window.addEventListener('azure-subscription-account-change', changed);
    try {
      const older = getLoginStatus('overlapping-scoped-sub');
      const newer = await getLoginStatus('overlapping-scoped-sub');
      expect(changed).toHaveBeenCalledTimes(1);
      changed.mockClear();

      releaseOlder({
        stdout: JSON.stringify({
          id: 'overlapping-scoped-sub',
          tenantId: 'old-tenant',
          cloudName: 'AzureCloud',
          user: { name: 'old-user@example.com' },
        }),
        stderr: '',
      });
      await expect(older).resolves.toEqual(newer);
      expect(changed).not.toHaveBeenCalled();

      await expect(getLoginStatus('overlapping-scoped-sub')).resolves.toEqual(newer);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('azure-subscription-account-change', changed);
    }
  });

  test('retries a default read when a scoped observation publishes a newer identity', async () => {
    let releaseDefault!: (value: { stdout: string; stderr: string }) => void;
    const account = (user: string) =>
      JSON.stringify({
        id: 'race-subscription',
        tenantId: 'tenant',
        cloudName: 'AzureCloud',
        user: { name: user },
      });
    mocks.runCommandAsync
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseDefault = resolve;
          })
      )
      .mockResolvedValue({
        stdout: account('new@example.com'),
        stderr: '',
      });
    const defaultRead = getLoginStatus();
    await getLoginStatus('race-subscription');
    releaseDefault({ stdout: account('old@example.com'), stderr: '' });
    await expect(defaultRead).resolves.toMatchObject({ username: 'new@example.com' });
    expect(mocks.runCommandAsync).toHaveBeenCalledTimes(3);
  });

  test('retries a stale default read after scoped observations return to its initial identity', async () => {
    let releaseDefault!: (value: { stdout: string; stderr: string }) => void;
    const account = (user: string) =>
      JSON.stringify({
        id: 'a-b-a-race-subscription',
        tenantId: 'tenant',
        cloudName: 'AzureCloud',
        user: { name: user },
      });
    mocks.runCommandAsync
      .mockResolvedValueOnce({ stdout: account('a@example.com'), stderr: '' })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseDefault = resolve;
          })
      )
      .mockResolvedValueOnce({ stdout: account('b@example.com'), stderr: '' })
      .mockResolvedValueOnce({ stdout: account('a@example.com'), stderr: '' })
      .mockResolvedValueOnce({ stdout: account('fresh-a@example.com'), stderr: '' });

    await getLoginStatus();
    const staleDefault = getLoginStatus();
    await getLoginStatus('a-b-a-race-subscription');
    await getLoginStatus('a-b-a-race-subscription');
    releaseDefault({ stdout: account('b@example.com'), stderr: '' });

    await expect(staleDefault).resolves.toMatchObject({ username: 'fresh-a@example.com' });
    expect(mocks.runCommandAsync).toHaveBeenCalledTimes(5);
  });

  test('retries a scoped read when a followed completed observation becomes stale', async () => {
    let releaseOlder!: (value: { stdout: string; stderr: string }) => void;
    const account = (subscriptionId: string, user: string) =>
      JSON.stringify({
        id: subscriptionId,
        tenantId: 'tenant',
        user: { name: user },
      });
    mocks.runCommandAsync
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseOlder = resolve;
          })
      )
      .mockResolvedValueOnce({
        stdout: account('race-subscription', 'newer@example.com'),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: account('default-subscription', 'default@example.com'),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: account('race-subscription', 'fresh@example.com'),
        stderr: '',
      });

    const older = getLoginStatus('race-subscription');
    await expect(getLoginStatus('race-subscription')).resolves.toMatchObject({
      username: 'newer@example.com',
    });
    await getLoginStatus();
    releaseOlder({
      stdout: account('race-subscription', 'stale@example.com'),
      stderr: '',
    });

    await expect(older).resolves.toMatchObject({ username: 'fresh@example.com' });
    expect(mocks.runCommandAsync).toHaveBeenCalledTimes(4);
  });

  test('retries a default read when a followed completed observation becomes stale', async () => {
    let releaseOlder!: (value: { stdout: string; stderr: string }) => void;
    const account = (subscriptionId: string, user: string) =>
      JSON.stringify({
        id: subscriptionId,
        tenantId: 'tenant',
        user: { name: user },
      });
    mocks.runCommandAsync
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseOlder = resolve;
          })
      )
      .mockResolvedValueOnce({
        stdout: account('race-subscription', 'newer@example.com'),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: account('race-subscription', 'scoped@example.com'),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: account('race-subscription', 'fresh@example.com'),
        stderr: '',
      });

    const older = getLoginStatus();
    await expect(getLoginStatus()).resolves.toMatchObject({
      username: 'newer@example.com',
    });
    await getLoginStatus('race-subscription');
    releaseOlder({
      stdout: account('race-subscription', 'stale@example.com'),
      stderr: '',
    });

    await expect(older).resolves.toMatchObject({ username: 'fresh@example.com' });
    expect(mocks.runCommandAsync).toHaveBeenCalledTimes(4);
  });

  test('retires a canceled newer scoped observation so an older lookup does not hang', async () => {
    let releaseOlder!: (value: { stdout: string; stderr: string }) => void;
    const hanging = new Promise<{ stdout: string; stderr: string }>(() => {});
    mocks.runCommandAsync
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseOlder = resolve;
          })
      )
      .mockReturnValueOnce(hanging)
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          id: 'cancel-scoped-sub',
          tenantId: 'tenant-fresh',
          cloudName: 'AzureCloud',
          user: { name: 'fresh@example.com' },
        }),
        stderr: '',
      });

    const controller = new AbortController();
    const older = getLoginStatus('cancel-scoped-sub');
    const newer = getLoginStatus('cancel-scoped-sub', controller.signal);

    controller.abort(new Error('Cancelled'));
    await expect(newer).rejects.toThrow('Cancelled');

    releaseOlder({
      stdout: JSON.stringify({
        id: 'cancel-scoped-sub',
        tenantId: 'tenant-a',
        cloudName: 'AzureCloud',
        user: { name: 'user@example.com' },
      }),
      stderr: '',
    });
    await expect(older).resolves.toMatchObject({
      isLoggedIn: true,
      subscriptionId: 'cancel-scoped-sub',
      username: 'fresh@example.com',
    });
  });

  test.each([true, false])(
    'retries when a newer %s observation stalls after the older lookup succeeds',
    async scoped => {
      vi.useFakeTimers();
      let releaseOlder!: (value: { stdout: string; stderr: string }) => void;
      const hanging = new Promise<{ stdout: string; stderr: string }>(() => {});
      const selector = scoped ? 'stall-scoped-subscription' : undefined;
      mocks.runCommandAsync
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              releaseOlder = resolve;
            })
        )
        .mockReturnValueOnce(hanging)
        .mockResolvedValueOnce({
          stdout: JSON.stringify({
            id: selector ?? 'stall-default-subscription',
            tenantId: 'tenant-fresh',
            cloudName: 'AzureCloud',
            user: { name: 'fresh@example.com' },
          }),
          stderr: '',
        });

      const older = getLoginStatus(selector);
      const controller = new AbortController();
      const newer = getLoginStatus(selector, controller.signal);
      releaseOlder({
        stdout: JSON.stringify({
          id: selector ?? 'stall-default-subscription',
          tenantId: 'tenant-old',
          cloudName: 'AzureCloud',
          user: { name: 'old@example.com' },
        }),
        stderr: '',
      });
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(30_000);

      await expect(older).resolves.toMatchObject({
        username: 'fresh@example.com',
      });
      expect(mocks.runCommandAsync).toHaveBeenCalledTimes(3);
      controller.abort(new Error('stalled caller canceled'));
      await expect(newer).rejects.toThrow('stalled caller canceled');
      vi.useRealTimers();
    }
  );

  test('invalidates cached tokens across uppercase GUID selectors, default-to-scoped switches, and interleaved default changes', async () => {
    const lowerId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const upperId = lowerId.toUpperCase();
    const tokenJson = (tok: string) =>
      JSON.stringify({
        accessToken: tok,
        expires_on: Math.floor(Date.now() / 1000) + 3600,
      });
    const accountJson = (user: string) =>
      JSON.stringify({
        id: lowerId,
        tenantId: 'tenant-a',
        cloudName: 'AzureCloud',
        user: { name: user },
      });

    // 1. Uppercase selector resolving to lowercase subscription ID invalidates the credential
    mocks.runCommandAsync
      .mockResolvedValueOnce({ stdout: accountJson('user-a@example.com'), stderr: '' })
      .mockResolvedValueOnce({ stdout: tokenJson('tok-a1'), stderr: '' })
      .mockResolvedValueOnce({ stdout: accountJson('user-b@example.com'), stderr: '' })
      .mockResolvedValueOnce({ stdout: tokenJson('tok-b1'), stderr: '' });

    await getLoginStatus(upperId);
    expect(getSubscriptionCredential(upperId)).toBe(getSubscriptionCredential(lowerId));
    expect((await getSubscriptionCredential(upperId).getToken(ARM_SCOPE)).token).toBe('tok-a1');
    await getLoginStatus(upperId);
    expect((await getSubscriptionCredential(lowerId).getToken(ARM_SCOPE)).token).toBe('tok-b1');

    // 2. Omitted-scope read as A -> scoped read as B -> omitted-scope read as A invalidates B's token
    mocks.runCommandAsync
      .mockResolvedValueOnce({ stdout: accountJson('user-a@example.com'), stderr: '' })
      .mockResolvedValueOnce({ stdout: accountJson('user-b@example.com'), stderr: '' })
      .mockResolvedValueOnce({ stdout: tokenJson('tok-b2'), stderr: '' })
      .mockResolvedValueOnce({ stdout: accountJson('user-a@example.com'), stderr: '' })
      .mockResolvedValueOnce({ stdout: tokenJson('tok-a2'), stderr: '' });

    await getLoginStatus();
    await getLoginStatus(lowerId);
    expect((await getSubscriptionCredential(lowerId).getToken(ARM_SCOPE)).token).toBe('tok-b2');
    await getLoginStatus();
    expect((await getSubscriptionCredential(lowerId).getToken(ARM_SCOPE)).token).toBe('tok-a2');

    // 3. In-flight scoped lookup started as A finishing after default change to B does not restore baseline A
    let releaseScopedA!: (value: { stdout: string; stderr: string }) => void;
    mocks.runCommandAsync
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseScopedA = resolve;
          })
      )
      .mockResolvedValueOnce({ stdout: accountJson('user-b@example.com'), stderr: '' })
      .mockResolvedValueOnce({ stdout: accountJson('user-b@example.com'), stderr: '' })
      .mockResolvedValueOnce({ stdout: tokenJson('tok-b3'), stderr: '' })
      .mockResolvedValueOnce({ stdout: accountJson('user-a@example.com'), stderr: '' })
      .mockResolvedValueOnce({ stdout: tokenJson('tok-a3'), stderr: '' });

    const inflightA = getLoginStatus(lowerId);
    await getLoginStatus();
    releaseScopedA({ stdout: accountJson('user-a@example.com'), stderr: '' });
    await inflightA;

    expect((await getSubscriptionCredential(lowerId).getToken(ARM_SCOPE)).token).toBe('tok-b3');
    await getLoginStatus(lowerId);
    expect((await getSubscriptionCredential(lowerId).getToken(ARM_SCOPE)).token).toBe('tok-a3');

    // 4. Unchanged default-account observations preserve the identity-bound token
    mocks.runCommandAsync
      .mockResolvedValueOnce({ stdout: accountJson('user-a@example.com'), stderr: '' })
      .mockResolvedValueOnce({ stdout: accountJson('user-a@example.com'), stderr: '' });

    await getLoginStatus();
    expect((await getSubscriptionCredential(lowerId).getToken(ARM_SCOPE)).token).toBe('tok-a3');
    await getLoginStatus();
    expect((await getSubscriptionCredential(lowerId).getToken(ARM_SCOPE)).token).toBe('tok-a3');
  });

  test('retries with active caller signal when a followed scoped or default observation is canceled after older read finishes', async () => {
    // Scoped: older finishes first -> sees newer pending -> newer cancels -> older retries cleanly
    let releaseOlderScoped!: (value: { stdout: string; stderr: string }) => void;
    const hangingScoped = new Promise<{ stdout: string; stderr: string }>(() => {});
    mocks.runCommandAsync
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseOlderScoped = resolve;
          })
      )
      .mockReturnValueOnce(hangingScoped)
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          id: 'retry-scoped-sub',
          tenantId: 'tenant-a',
          cloudName: 'AzureCloud',
          user: { name: 'retried-scoped@example.com' },
        }),
        stderr: '',
      });

    const scopedController = new AbortController();
    const olderScoped = getLoginStatus('retry-scoped-sub');
    const newerScoped = getLoginStatus('retry-scoped-sub', scopedController.signal);

    releaseOlderScoped({
      stdout: JSON.stringify({
        id: 'retry-scoped-sub',
        tenantId: 'tenant-a',
        cloudName: 'AzureCloud',
        user: { name: 'stale-scoped@example.com' },
      }),
      stderr: '',
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    scopedController.abort(new Error('Newer scoped canceled'));

    await expect(newerScoped).rejects.toThrow('Newer scoped canceled');
    await expect(olderScoped).resolves.toMatchObject({
      isLoggedIn: true,
      username: 'retried-scoped@example.com',
    });

    // Default: older finishes first -> sees newer pending -> newer cancels -> older retries cleanly
    let releaseOlderDefault!: (value: { stdout: string; stderr: string }) => void;
    const hangingDefault = new Promise<{ stdout: string; stderr: string }>(() => {});
    mocks.runCommandAsync
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseOlderDefault = resolve;
          })
      )
      .mockReturnValueOnce(hangingDefault)
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          id: 'retry-default-sub',
          tenantId: 'tenant-a',
          cloudName: 'AzureCloud',
          user: { name: 'retried-default@example.com' },
        }),
        stderr: '',
      });

    const defaultController = new AbortController();
    const olderDefault = getLoginStatus();
    const newerDefault = getLoginStatus(undefined, defaultController.signal);

    releaseOlderDefault({
      stdout: JSON.stringify({
        id: 'retry-default-sub',
        tenantId: 'tenant-a',
        cloudName: 'AzureCloud',
        user: { name: 'stale-default@example.com' },
      }),
      stderr: '',
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    defaultController.abort(new Error('Newer default canceled'));

    await expect(newerDefault).rejects.toThrow('Newer default canceled');
    await expect(olderDefault).resolves.toMatchObject({
      isLoggedIn: true,
      username: 'retried-default@example.com',
    });
  });

  test('does not publish an older observation after a completed and then canceled newer read', async () => {
    for (const scoped of [true, false]) {
      const releases: ((value: { stdout: string; stderr: string }) => void)[] = [];
      mocks.runCommandAsync.mockImplementation(
        () =>
          new Promise(resolve => {
            releases.push(resolve);
          })
      );
      const controller = new AbortController();
      const selector = scoped ? `three-read-${scoped}` : undefined;
      const older = getLoginStatus(selector);
      const completed = getLoginStatus(selector);
      releases[1]({
        stdout: JSON.stringify({
          id: `fresh-${scoped}`,
          tenantId: 'tenant-fresh',
          user: { name: 'fresh@example.com' },
        }),
        stderr: '',
      });
      await completed;
      const canceled = getLoginStatus(selector, controller.signal);
      controller.abort(new Error('canceled newest'));
      await expect(canceled).rejects.toThrow('canceled newest');
      releases[0]({
        stdout: JSON.stringify({
          id: `stale-${scoped}`,
          tenantId: 'tenant-stale',
          user: { name: 'stale@example.com' },
        }),
        stderr: '',
      });
      await vi.waitFor(() => expect(releases).toHaveLength(4));
      releases[3]({
        stdout: JSON.stringify({
          id: `fresh-${scoped}`,
          tenantId: 'tenant-fresh',
          user: { name: 'fresh@example.com' },
        }),
        stderr: '',
      });
      await expect(older).resolves.toMatchObject({ username: 'fresh@example.com' });
      mocks.runCommandAsync.mockReset();
    }
  });

  test('advances the default generation for an unchanged accepted observation without invalidating caches', async () => {
    const sameAccount = {
      id: 'generation-sub',
      tenantId: 'generation-tenant',
      user: { name: 'same@example.com' },
    };
    mocks.runCommandAsync.mockResolvedValueOnce({
      stdout: JSON.stringify(sameAccount),
      stderr: '',
    });
    await getLoginStatus();

    const subChanged = vi.fn();
    const accountChanged = vi.fn();
    window.addEventListener('azure-subscription-account-change', subChanged);
    window.addEventListener('azure-account-change', accountChanged);
    try {
      const releases: ((value: { stdout: string; stderr: string }) => void)[] = [];
      mocks.runCommandAsync.mockImplementation(
        () =>
          new Promise(resolve => {
            releases.push(resolve);
          })
      );
      const scoped = getLoginStatus('generation-sub');
      const sameDefault = getLoginStatus();
      releases[1]({ stdout: JSON.stringify(sameAccount), stderr: '' });
      await sameDefault;
      releases[0]({ stdout: JSON.stringify(sameAccount), stderr: '' });
      await vi.waitFor(() => expect(releases).toHaveLength(3));
      releases[2]({ stdout: JSON.stringify(sameAccount), stderr: '' });
      await expect(scoped).resolves.toMatchObject({
        isLoggedIn: true,
        subscriptionId: 'generation-sub',
        tenantId: 'generation-tenant',
        username: 'same@example.com',
      });
      expect(subChanged).not.toHaveBeenCalled();
      expect(accountChanged).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('azure-subscription-account-change', subChanged);
      window.removeEventListener('azure-account-change', accountChanged);
    }
  });

  test('retries a stale failed default lookup after a newer scoped read confirms the default subscription', async () => {
    const account = {
      id: 'stale-fail-default-sub',
      tenantId: 'tenant-a',
      cloudName: 'AzureCloud',
      user: { name: 'confirmed@example.com' },
    };
    mocks.runCommandAsync.mockResolvedValueOnce({ stdout: JSON.stringify(account), stderr: '' });
    await getLoginStatus();

    const accountChanged = vi.fn();
    window.addEventListener('azure-account-change', accountChanged);
    try {
      // Direct failed default read finishing after a newer scoped confirmation
      let releaseFailedDefault!: (value: { stdout: string; stderr: string }) => void;
      mocks.runCommandAsync
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              releaseFailedDefault = resolve;
            })
        )
        .mockResolvedValueOnce({ stdout: JSON.stringify(account), stderr: '' })
        .mockResolvedValueOnce({ stdout: JSON.stringify(account), stderr: '' });

      const failedDefault = getLoginStatus();
      await getLoginStatus('stale-fail-default-sub');
      releaseFailedDefault({ stdout: '', stderr: 'ERROR: transient lookup failure' });

      await expect(failedDefault).resolves.toMatchObject({
        isLoggedIn: true,
        subscriptionId: 'stale-fail-default-sub',
        username: 'confirmed@example.com',
      });
      expect(accountChanged).not.toHaveBeenCalled();

      // Followed failed default read when a newer scoped read completes before adoption
      let releaseOlderDefault!: (value: { stdout: string; stderr: string }) => void;
      let releaseNewerFailed!: (value: { stdout: string; stderr: string }) => void;
      mocks.runCommandAsync
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              releaseOlderDefault = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              releaseNewerFailed = resolve;
            })
        )
        .mockResolvedValueOnce({ stdout: JSON.stringify(account), stderr: '' })
        .mockResolvedValueOnce({ stdout: JSON.stringify(account), stderr: '' });

      const olderDefault = getLoginStatus();
      const newerDefault = getLoginStatus();
      releaseNewerFailed({ stdout: '', stderr: 'ERROR: transient lookup failure' });
      await expect(newerDefault).resolves.toMatchObject({ isLoggedIn: false });
      await getLoginStatus('stale-fail-default-sub');
      releaseOlderDefault({ stdout: JSON.stringify(account), stderr: '' });

      await expect(olderDefault).resolves.toMatchObject({
        isLoggedIn: true,
        subscriptionId: 'stale-fail-default-sub',
        username: 'confirmed@example.com',
      });
    } finally {
      window.removeEventListener('azure-account-change', accountChanged);
    }
  });

  test.each([
    ['default', undefined],
    ['scoped', 'superseded-follow-sub'],
  ] as const)(
    'does not return a superseded followed %s observation when a newer observation completes first',
    async (_label, selector) => {
      const releases: ((value: { stdout: string; stderr: string }) => void)[] = [];
      mocks.runCommandAsync.mockImplementation(
        () =>
          new Promise(resolve => {
            releases.push(resolve);
          })
      );
      const subId = selector ?? 'superseded-follow-default-sub';
      const oldAccount = {
        stdout: JSON.stringify({
          id: subId,
          tenantId: 'tenant-old',
          user: { name: 'old-account@example.com' },
        }),
        stderr: '',
      };
      const newAccount = {
        stdout: JSON.stringify({
          id: subId,
          tenantId: 'tenant-new',
          user: { name: 'new-account@example.com' },
        }),
        stderr: '',
      };

      // A starts, then B starts (slot = B). Let A finish reading and attach followObservation(B).
      const obsA = getLoginStatus(selector);
      const obsB = getLoginStatus(selector);
      releases[0](oldAccount);
      await new Promise(resolve => setTimeout(resolve, 0));

      // When B settles with old-account, start C (slot = C) on the same turn before A's
      // followObservation(B) continuation runs, and complete C with new-account.
      let obsC!: ReturnType<typeof getLoginStatus>;
      const cStarted = obsB.then(() => {
        obsC = getLoginStatus(selector);
        releases[2](newAccount);
      });
      releases[1](oldAccount);
      await cStarted;
      await expect(obsB).resolves.toMatchObject({ username: 'old-account@example.com' });

      // A must detect that B was superseded in the slot and retry rather than returning old-account.
      await vi.waitFor(() => expect(releases).toHaveLength(4));
      releases[3](newAccount);

      await expect(obsC).resolves.toMatchObject({ username: 'new-account@example.com' });
      await expect(obsA).resolves.toMatchObject({ username: 'new-account@example.com' });
    }
  );

  test('reports malformed account output', async () => {
    mocks.runCommandAsync.mockResolvedValue({ stdout: '{invalid', stderr: '' });

    await expect(getLoginStatus()).resolves.toEqual({
      error: 'Failed to parse account information',
      isLoggedIn: false,
    });
  });

  test('reports command exceptions without exposing non-error values', async () => {
    mocks.runCommandAsync
      .mockRejectedValueOnce(new Error('bridge failed'))
      .mockRejectedValueOnce('private rejection');

    await expect(getLoginStatus()).resolves.toEqual({
      error: 'bridge failed',
      isLoggedIn: false,
    });
    await expect(getLoginStatus()).resolves.toEqual({
      error: 'Unknown error',
      isLoggedIn: false,
    });
  });
});

describe('initiateLogin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.needsRelogin.mockReturnValue(false);
    mocks.runCommandAsync.mockResolvedValue({
      stdout: '{"name":"AzureCloud"}',
      stderr: '',
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('starts native authentication in the selected CLI cloud', async () => {
    mocks.runCommandAsync.mockResolvedValue({
      stdout: '{"name":"AzureUSGovernment"}',
      stderr: '',
    });
    await expect(initiateLogin()).resolves.toEqual({
      success: true,
      message: 'Enter code ABCD-EFGH',
      userCode: 'ABCD-EFGH',
    });
    expect(mocks.initiateNativeLogin).toHaveBeenCalledWith(undefined, 'AzureUSGovernment');
    expect(mocks.runCommandAsync).toHaveBeenCalledWith('az', ['cloud', 'show', '--output', 'json']);
  });

  test('uses public cloud when CLI is unavailable', async () => {
    mocks.runCommandAsync.mockResolvedValue({ stdout: '', stderr: 'az: command not found' });
    expect(await initiateLogin()).toMatchObject({ success: true });
    expect(mocks.initiateNativeLogin).toHaveBeenCalledWith(undefined, 'AzureCloud');
  });

  test('uses an explicitly selected native cloud without querying the CLI', async () => {
    expect(await initiateLogin(undefined, 'AzureChinaCloud')).toMatchObject({ success: true });
    expect(mocks.runCommandAsync).not.toHaveBeenCalled();
    expect(mocks.initiateNativeLogin).toHaveBeenCalledWith(undefined, 'AzureChinaCloud');
  });

  test('does not silently select public cloud when CLI cloud cannot be read', async () => {
    mocks.runCommandAsync.mockResolvedValue({ stdout: '', stderr: 'ERROR: invalid configuration' });
    expect(await initiateLogin()).toMatchObject({ success: false });
    expect(mocks.initiateNativeLogin).not.toHaveBeenCalled();
  });

  test('does not start native login after cancellation during cloud discovery', async () => {
    const controller = new AbortController();
    mocks.runCommandAsync.mockReturnValue(new Promise(() => {}));
    const attempt = initiateLogin(controller.signal);
    controller.abort();
    expect(await attempt).toMatchObject({ success: false });
    expect(mocks.runCommandAsync).toHaveBeenCalledWith(
      'az',
      ['cloud', 'show', '--output', 'json'],
      controller.signal
    );
    expect(mocks.initiateNativeLogin).not.toHaveBeenCalled();
  });

  describe('complementary CLI login', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    test('runs browser login in the selected cloud and verifies the CLI account', async () => {
      mocks.getNativeAccount.mockReturnValue({
        tenantId: 'tenant',
        subscriptionId: 'native',
        username: 'USER@example.com',
        environmentName: 'AzureUSGovernment',
      });
      mocks.runCommandAsync
        .mockResolvedValueOnce({ stdout: '[{"id":"cli"}]', stderr: '' })
        .mockResolvedValueOnce({
          stdout:
            '{"id":"active","tenantId":"tenant","cloudName":"AzureUSGovernment","user":{"name":"user@example.com"}}',
          stderr: '',
        })
        .mockResolvedValueOnce({
          stdout:
            '{"id":"native","tenantId":"tenant","cloudName":"AzureUSGovernment","user":{"name":"user@example.com"}}',
          stderr: '',
        });
      expect(await initiateCliLogin()).toEqual({
        success: true,
        message: 'Azure CLI sign-in successful.',
        account: {
          username: 'user@example.com',
          tenantId: 'tenant',
          environmentName: 'AzureUSGovernment',
        },
      });
      expect(mocks.runCommandAsync).toHaveBeenNthCalledWith(
        1,
        'az',
        ['login', '--output', 'json'],
        expect.any(AbortSignal)
      );
      expect(mocks.runCommandAsync).toHaveBeenNthCalledWith(2, 'az', [
        'account',
        'show',
        '-o',
        'json',
      ]);
      expect(mocks.runCommandAsync).toHaveBeenNthCalledWith(3, 'az', [
        'account',
        'show',
        '-o',
        'json',
        '--subscription',
        'native',
      ]);
    });

    test.each([
      { stdout: '', stderr: 'ERROR: authentication failed' },
      { stdout: '', stderr: 'az: command not found' },
      { stdout: '[]', stderr: '' },
      { stdout: '', stderr: '' },
    ])('reports CLI login failures: %j', async output => {
      mocks.runCommandAsync.mockResolvedValue(output);
      expect((await initiateCliLogin()).success).toBe(false);
      expect(mocks.runCommandAsync).toHaveBeenCalledOnce();
    });

    test('does not report success when the CLI account lookup fails', async () => {
      mocks.runCommandAsync
        .mockResolvedValueOnce({ stdout: '[{"id":"cli"}]', stderr: '' })
        .mockResolvedValueOnce({ stdout: '', stderr: 'ERROR: Please run az login' });
      expect(await initiateCliLogin()).toMatchObject({ success: false });
    });

    test.each([
      { username: 'other@example.com', tenantId: 'tenant', cloudName: 'AzureCloud' },
      { username: 'user@example.com', tenantId: 'other', cloudName: 'AzureCloud' },
      { username: 'user@example.com', tenantId: 'tenant', cloudName: 'AzureChinaCloud' },
      { username: undefined, tenantId: 'tenant', cloudName: 'AzureCloud' },
    ])('rejects a mismatched or unverifiable CLI identity: %j', async account => {
      mocks.getNativeAccount.mockReturnValue({
        tenantId: 'tenant',
        subscriptionId: 'native',
        username: 'user@example.com',
        environmentName: 'AzureCloud',
      });
      mocks.runCommandAsync
        .mockResolvedValueOnce({ stdout: '[{"id":"cli"}]', stderr: '' })
        .mockResolvedValueOnce({
          stdout:
            '{"id":"active","tenantId":"tenant","cloudName":"AzureCloud","user":{"name":"user@example.com"}}',
          stderr: '',
        })
        .mockResolvedValueOnce({
          stdout: JSON.stringify({
            id: 'native',
            tenantId: account.tenantId,
            cloudName: account.cloudName,
            user: { name: account.username },
          }),
          stderr: '',
        });
      expect(await initiateCliLogin()).toMatchObject({ success: false });
    });

    test('rejects a different active unscoped CLI account', async () => {
      mocks.getNativeAccount.mockReturnValue({
        tenantId: 'tenant',
        subscriptionId: 'native',
        username: 'user@example.com',
        environmentName: 'AzureCloud',
      });
      mocks.runCommandAsync
        .mockResolvedValueOnce({ stdout: '[{"id":"cli"}]', stderr: '' })
        .mockResolvedValueOnce({
          stdout:
            '{"id":"active","tenantId":"tenant","cloudName":"AzureCloud","user":{"name":"other@example.com"}}',
          stderr: '',
        })
        .mockResolvedValueOnce({
          stdout:
            '{"id":"native","tenantId":"tenant","cloudName":"AzureCloud","user":{"name":"user@example.com"}}',
          stderr: '',
        });

      expect(await initiateCliLogin()).toMatchObject({ success: false });
    });

    test('supersedes a cancelled in-flight login so retry starts a new browser login', async () => {
      let resolveFirst!: (value: { stdout: string; stderr: string }) => void;
      mocks.runCommandAsync
        .mockReturnValueOnce(new Promise(resolve => (resolveFirst = resolve)))
        .mockResolvedValueOnce({ stdout: '[{"id":"second"}]', stderr: '' })
        .mockResolvedValueOnce({
          stdout:
            '{"id":"active","tenantId":"tenant","cloudName":"AzureCloud","user":{"name":"user@example.com"}}',
          stderr: '',
        });
      const controller = new AbortController();
      const first = initiateCliLogin(controller.signal);
      controller.abort(new Error('abandoned'));

      const second = initiateCliLogin(new AbortController().signal);
      resolveFirst({ stdout: '', stderr: 'ERROR: stale login' });
      await vi.waitFor(() => expect(mocks.runCommandAsync).toHaveBeenCalledTimes(3));
      expect(await second).toMatchObject({ success: true });
      expect(await first).toMatchObject({ success: false });
    });

    test('rejects an already-cancelled login without superseding the active login', async () => {
      let resolve!: (value: { stdout: string; stderr: string }) => void;
      mocks.runCommandAsync.mockReturnValueOnce(new Promise(r => (resolve = r)));
      const activeController = new AbortController();
      const active = initiateCliLogin(activeController.signal);

      const cancelled = new AbortController();
      cancelled.abort(new Error('already cancelled'));
      await expect(initiateCliLogin(cancelled.signal)).rejects.toThrow('already cancelled');
      expect(initiateCliLogin(activeController.signal)).toBe(active);
      expect(mocks.runCommandAsync).toHaveBeenCalledOnce();

      resolve({ stdout: '', stderr: 'ERROR: cancelled' });
      await expect(active).resolves.toMatchObject({ success: false });
    });

    test('shares an in-flight CLI login across callers', async () => {
      let resolve!: (value: { stdout: string; stderr: string }) => void;
      mocks.runCommandAsync.mockReturnValueOnce(new Promise(r => (resolve = r)));
      const first = initiateCliLogin();
      const second = initiateCliLogin();
      expect(mocks.runCommandAsync).toHaveBeenCalledOnce();
      resolve({ stdout: '', stderr: 'ERROR: cancelled' });
      expect(await first).toEqual(await second);
    });

    test('keeps native status distinct from a CLI account', async () => {
      mocks.getNativeAccount.mockReturnValue(undefined);
      mocks.getNativeLoginError.mockReturnValue(undefined);
      mocks.runCommandAsync.mockResolvedValue({
        stdout: '{"id":"cli","tenantId":"tenant"}',
        stderr: '',
      });
      expect((await getNativeLoginStatus()).isLoggedIn).toBe(false);
      expect((await getCliLoginStatus()).isLoggedIn).toBe(true);
    });
  });

  test('reports thrown login errors', async () => {
    mocks.initiateNativeLogin.mockRejectedValue(new Error('identity service failed'));

    await expect(initiateLogin()).resolves.toEqual({
      success: false,
      message: 'Failed to initiate login: identity service failed',
    });
  });
});

describe('monitorLoginStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.needsRelogin.mockReturnValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('reports a completed login', async () => {
    mocks.runCommandAsync.mockResolvedValue({
      stdout: '{"id":"subscription-id","tenantId":"tenant-id"}',
      stderr: '',
    });
    const onStatusChange = vi.fn();

    const stop = monitorLoginStatus(onStatusChange);

    await vi.waitFor(() =>
      expect(onStatusChange).toHaveBeenCalledWith({
        isLoggedIn: true,
        message: 'Login successful!',
      })
    );
    stop();
  });

  test('reports progress and eventually times out', async () => {
    vi.useFakeTimers();
    mocks.runCommandAsync.mockResolvedValue({ stdout: '', stderr: 'Not logged in' });
    const onStatusChange = vi.fn();

    monitorLoginStatus(onStatusChange, 1);
    await vi.runAllTimersAsync();

    expect(onStatusChange).toHaveBeenCalledWith({
      isLoggedIn: false,
      message: 'Login timeout. Please try again.',
    });
    expect(mocks.runCommandAsync).toHaveBeenCalledTimes(60);
  });

  test('stops before scheduling another poll', async () => {
    vi.useFakeTimers();
    let resolveStatus!: (value: { stdout: string; stderr: string }) => void;
    const statusResult = new Promise<{ stdout: string; stderr: string }>(resolve => {
      resolveStatus = resolve;
    });
    mocks.runCommandAsync.mockReturnValue(statusResult);
    const onStatusChange = vi.fn();

    const stop = monitorLoginStatus(onStatusChange, 1);
    stop();
    resolveStatus({ stdout: '', stderr: 'Not logged in' });
    await statusResult;
    await vi.runAllTimersAsync();

    expect(onStatusChange).not.toHaveBeenCalled();
    expect(mocks.runCommandAsync).toHaveBeenCalledTimes(1);
  });

  test('stops immediately when account status reports a command failure', async () => {
    vi.useFakeTimers();
    mocks.runCommandAsync.mockResolvedValue({
      stdout: '',
      stderr: 'Command execution error: bridge disconnected',
    });
    const onStatusChange = vi.fn();

    monitorLoginStatus(onStatusChange, 1);
    await vi.runAllTimersAsync();

    expect(onStatusChange).toHaveBeenCalledOnce();
    expect(onStatusChange).toHaveBeenCalledWith({
      isLoggedIn: false,
      message: 'Command execution error: bridge disconnected',
    });
    expect(mocks.runCommandAsync).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('cancels a scheduled status check when monitoring stops', async () => {
    vi.useFakeTimers();
    mocks.runCommandAsync.mockResolvedValue({ stdout: '', stderr: 'Not logged in' });
    const onStatusChange = vi.fn();

    const stop = monitorLoginStatus(onStatusChange, 1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(onStatusChange).toHaveBeenCalledOnce();

    stop();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(mocks.runCommandAsync).toHaveBeenCalledOnce();
    expect(onStatusChange).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('login', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mocks.needsRelogin.mockReturnValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('returns immediately for an existing session', async () => {
    mocks.getNativeAccount.mockReturnValue({
      tenantId: 'tenant-id',
      subscriptionId: 'subscription-id',
      environmentName: 'AzureCloud',
    });

    await expect(login()).resolves.toBe(true);
    expect(mocks.initiateNativeLogin).not.toHaveBeenCalled();
  });

  test('does not treat an existing CLI account as a native login', async () => {
    mocks.getNativeAccount.mockReturnValue(undefined);
    mocks.runCommandAsync.mockResolvedValue({
      stdout: '{"name":"AzureCloud"}',
      stderr: '',
    });
    mocks.initiateNativeLogin.mockRejectedValue(new Error('login failed'));

    await expect(login()).resolves.toBe(false);
    expect(mocks.initiateNativeLogin).toHaveBeenCalledOnce();
    expect(mocks.runCommandAsync).toHaveBeenCalledWith(
      'az',
      ['cloud', 'show', '--output', 'json'],
      expect.any(AbortSignal)
    );
  });

  test('returns false when login initiation fails', async () => {
    mocks.runCommandAsync.mockResolvedValue({ stdout: '{"name":"AzureCloud"}', stderr: '' });
    mocks.initiateNativeLogin.mockRejectedValue(new Error('login failed'));

    await expect(login()).resolves.toBe(false);
  });

  test('polls until native authentication reports a session', async () => {
    mocks.runCommandAsync.mockResolvedValue({ stdout: '{"name":"AzureCloud"}', stderr: '' });
    const onLoginPrompt = vi.fn();
    mocks.getNativeAccount
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce(undefined)
      .mockReturnValue({
        tenantId: 'tenant-id',
        subscriptionId: 'subscription-id',
        environmentName: 'AzureCloud',
      });
    mocks.hasNativeSession.mockReturnValueOnce(false).mockReturnValue(true);

    const result = login(LOGIN_TIMEOUT_MS, onLoginPrompt);
    await vi.advanceTimersByTimeAsync(LOGIN_POLL_INTERVAL_MS);

    await expect(result).resolves.toBe(true);
    expect(onLoginPrompt).toHaveBeenCalledWith({
      success: true,
      message: 'Enter code ABCD-EFGH',
      userCode: 'ABCD-EFGH',
    });
  });

  test('does not poll an undisplayable device-code login without a prompt handler', async () => {
    mocks.runCommandAsync.mockResolvedValue({ stdout: '{"name":"AzureCloud"}', stderr: '' });

    await expect(login()).resolves.toBe(false);
    expect(mocks.initiateNativeLogin).toHaveBeenCalledOnce();
  });

  test('cancels a login when the prompt handler fails', async () => {
    mocks.runCommandAsync.mockResolvedValue({ stdout: '{"name":"AzureCloud"}', stderr: '' });

    await expect(
      login(LOGIN_TIMEOUT_MS, () => {
        throw new Error('prompt unavailable');
      })
    ).resolves.toBe(false);
  });

  test('times out when the native status check remains pending during polling', async () => {
    mocks.runCommandAsync.mockResolvedValue({ stdout: '{"name":"AzureCloud"}', stderr: '' });
    mocks.hasNativeSession.mockReturnValueOnce(false).mockReturnValue(true);
    mocks.synchronizeNativeLogin.mockReturnValue(new Promise(() => {}));

    const result = login(10, vi.fn());
    await vi.advanceTimersByTimeAsync(10);

    await expect(result).resolves.toBe(false);
  });

  test('returns false after the login timeout', async () => {
    mocks.runCommandAsync.mockResolvedValue({ stdout: '{"name":"AzureCloud"}', stderr: '' });
    mocks.hasNativeSession.mockReturnValueOnce(false).mockReturnValue(true);

    const result = login(1, vi.fn());
    await vi.advanceTimersByTimeAsync(1);

    await expect(result).resolves.toBe(false);
  });
});
