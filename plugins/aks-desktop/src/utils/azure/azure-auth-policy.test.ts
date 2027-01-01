// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  command: vi.fn(),
  subscriptions: vi.fn(),
}));

vi.mock('../shared/runCommandAsync', () => ({ runCommandAsync: mocks.command }));
vi.mock('../shared/openExternalUrl', () => ({ openExternalUrl: vi.fn() }));
vi.mock('./az-subscriptions', () => ({ getSubscriptions: mocks.subscriptions }));

const CLI_ACCOUNT = {
  id: '11111111-2222-3333-4444-555555555555',
  tenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  user: { name: 'cli@example.com' },
  cloudName: 'AzureCloud',
};
const KEY = 'aks-desktop:azure-auth-policy';
let cliAccount = CLI_ACCOUNT;

class MemoryStorage implements Storage {
  private readonly entries = new Map<string, string>();

  get length(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  getItem(key: string): string | null {
    return this.entries.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.entries.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.entries.delete(key);
  }

  setItem(key: string, value: string): void {
    this.entries.set(key, String(value));
  }
}

async function reload() {
  vi.resetModules();
  vi.stubGlobal('pluginAzureOAuth', {
    startAzureLogin: vi.fn().mockResolvedValue({
      success: true,
      pending: true,
      prompt: {
        userCode: 'code',
        verificationUri: 'https://microsoft.com/devicelogin',
        message: 'Enter code',
      },
    }),
    getAzureLoginStatus: vi.fn().mockResolvedValue({
      success: true,
      pending: false,
      account: {
        username: 'native@example.com',
        tenantId: CLI_ACCOUNT.tenantId,
      },
    }),
    requestAzure: vi.fn().mockResolvedValue({
      success: true,
      response: { status: 200, headers: {}, bodyText: '{}' },
    }),
    cancelAzureLogin: vi.fn().mockResolvedValue({ success: true }),
    logoutAzure: vi.fn().mockResolvedValue({ success: true }),
  });
  return {
    native: await import('./native-auth'),
    auth: await import('./az-auth'),
    token: await import('./az-token'),
    cli: await import('./az-cli-core'),
    policy: await import('./azure-auth-policy'),
  };
}

describe('Azure authentication policy across renderer reloads', () => {
  beforeEach(() => {
    vi.stubGlobal('Storage', MemoryStorage);
    vi.stubGlobal('localStorage', new MemoryStorage());
    vi.resetModules();
    cliAccount = CLI_ACCOUNT;
    mocks.command.mockReset().mockImplementation(async (_command, args: string[]) => {
      if (args[0] === 'account' && args[1] === 'show') {
        return { stdout: JSON.stringify(cliAccount), stderr: '' };
      }
      if (args[0] === 'login') {
        return { stdout: JSON.stringify([CLI_ACCOUNT]), stderr: '' };
      }
      if (args[0] === 'cloud' && args[1] === 'show') {
        return { stdout: JSON.stringify({ name: 'AzureCloud' }), stderr: '' };
      }
      if (args[0] === 'account' && args[1] === 'get-access-token') {
        return {
          stdout: JSON.stringify({ accessToken: 'cli-token', expires_on: 4000000000 }),
          stderr: '',
        };
      }
      return { stdout: '{}', stderr: '' };
    });
    mocks.subscriptions.mockReset().mockResolvedValue([
      {
        id: CLI_ACCOUNT.id,
        tenant: CLI_ACCOUNT.tenantId,
        status: 'Enabled',
      },
    ]);
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('preserves fresh-install CLI compatibility and explicit CLI choice after logout', async () => {
    let app = await reload();
    expect(await app.auth.getLoginStatus()).toMatchObject({
      isLoggedIn: true,
      username: 'cli@example.com',
    });
    await app.native.logoutNative();
    app = await reload();
    expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: false });
    expect((await app.auth.initiateCliLogin()).success).toBe(true);
    await app.native.allowAzureCliFallback();
    app.cli.allowCliOperations();
    app = await reload();
    expect(await app.auth.getLoginStatus()).toMatchObject({
      isLoggedIn: true,
      username: 'cli@example.com',
    });
  });

  test('persists a verified CLI identity and rejects a different account after reload', async () => {
    let app = await reload();
    await app.native.logoutNative();
    const login = await app.auth.initiateCliLogin();
    expect(login.success).toBe(true);
    expect(await app.native.allowAzureCliFallback(undefined, undefined, login.account)).toBe(true);
    app = await reload();
    expect(await app.auth.getLoginStatus()).toMatchObject({
      isLoggedIn: true,
      username: 'cli@example.com',
    });

    cliAccount = { ...CLI_ACCOUNT, user: { name: 'other@example.com' } };
    app = await reload();
    mocks.command.mockClear();
    expect(await app.auth.getLoginStatus()).toMatchObject({
      isLoggedIn: false,
      error: expect.stringContaining('differs'),
    });
    expect((await app.cli.runCommandAsync('az', ['group', 'list'])).stderr).toContain(
      'identity could not be verified'
    );
    expect(mocks.command.mock.calls.some(([, args]) => args[0] === 'group')).toBe(false);
  });

  test('observes another renderer replacing the persisted CLI identity', async () => {
    const app = await reload();
    await app.native.logoutNative();
    const login = await app.auth.initiateCliLogin();
    await app.native.allowAzureCliFallback(undefined, undefined, login.account);
    expect(app.policy.getAzureCliFallbackIdentity()).toEqual(login.account);

    const replacement = {
      username: 'replacement@example.com',
      tenantId: 'tenant-b',
      environmentName: 'AzureChinaCloud',
    };
    localStorage.setItem('aks-desktop:azure-cli-identity', JSON.stringify(replacement));
    const changed = vi.fn();
    window.addEventListener('azure-account-change', changed);

    expect(app.policy.getAzureCliFallbackIdentity()).toEqual(replacement);
    expect(changed).toHaveBeenCalledOnce();
    window.removeEventListener('azure-account-change', changed);
  });

  test('allows a verified user to read a guest subscription in another tenant', async () => {
    let app = await reload();
    await app.native.logoutNative();
    const login = await app.auth.initiateCliLogin();
    await app.native.allowAzureCliFallback(undefined, undefined, login.account);
    app = await reload();
    const guestTenant = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    mocks.command.mockImplementation(async (_command, args: string[]) => {
      if (args[0] === 'account' && args[1] === 'show') {
        return {
          stdout: JSON.stringify({
            ...CLI_ACCOUNT,
            tenantId: args.includes('--subscription') ? guestTenant : CLI_ACCOUNT.tenantId,
          }),
          stderr: '',
        };
      }
      return { stdout: '{}', stderr: '' };
    });

    await expect(app.auth.getLoginStatus(CLI_ACCOUNT.id)).resolves.toMatchObject({
      isLoggedIn: true,
      username: CLI_ACCOUNT.user.name,
      tenantId: guestTenant,
    });
  });

  test.each(['other@example.com', CLI_ACCOUNT.user.name])(
    'checks the selected CLI subscription account before acquiring an ARM token for %s',
    async username => {
      const app = await reload();
      const login = await app.auth.initiateCliLogin();
      expect(login.account).toBeDefined();
      await app.native.allowAzureCliFallback(undefined, undefined, login.account);
      const guestTenant = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
      const acquire = vi.fn(() => ({
        stdout: JSON.stringify({
          accessToken: 'offline',
          expires_on: 4000000000,
          tenant: guestTenant,
        }),
        stderr: '',
      }));
      mocks.command.mockImplementation(async (_command, args: string[]) => {
        if (args[1] === 'get-access-token') return acquire();
        return {
          stdout: JSON.stringify(
            args.includes('--subscription')
              ? { ...CLI_ACCOUNT, user: { name: username }, tenantId: guestTenant }
              : CLI_ACCOUNT
          ),
          stderr: '',
        };
      });
      const result = app.token
        .getSubscriptionCredential(CLI_ACCOUNT.id)
        .getToken(app.token.ARM_SCOPE, {
          tenantId: guestTenant,
        });
      if (username === CLI_ACCOUNT.user.name) {
        await expect(result).resolves.toMatchObject({ token: 'offline' });
        expect(acquire).toHaveBeenCalledOnce();
      } else {
        await expect(result).rejects.toThrow('identity could not be verified');
        expect(acquire).not.toHaveBeenCalled();
      }
    }
  );

  test('sign-out blocks account discovery, CLI operations and tokens after reload', async () => {
    let app = await reload();
    await app.native.logoutNative();
    app = await reload();
    mocks.command.mockClear();
    expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: false });
    await expect(app.token.getAzToken()).rejects.toThrow('Azure login is required');
    expect((await app.cli.runCommandAsync('az', ['group', 'list'])).stderr).toContain(
      'identity could not be verified'
    );
    expect(mocks.command).not.toHaveBeenCalled();
  });

  test('native login and skipped CLI cannot switch to an unrelated CLI account on reload', async () => {
    let app = await reload();
    await app.native.initiateNativeLogin();
    await app.native.synchronizeNativeLogin();
    expect(app.native.getNativeAccount()).toBeDefined();
    cliAccount = { ...CLI_ACCOUNT, user: { name: 'native@example.com' } };
    app.cli.allowCliOperations();
    expect((await app.cli.runCommandAsync('az', ['group', 'list'])).stderr).toBe('');
    app.cli.blockCliOperations();
    cliAccount = CLI_ACCOUNT;
    expect(localStorage.getItem(KEY)).toBe('cli-blocked');
    expect(JSON.stringify(localStorage)).not.toContain('secret');
    app = await reload();
    mocks.command.mockClear();
    expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: false });
    await expect(app.token.getAzToken()).rejects.toThrow('Azure login is required');
    expect((await app.cli.runCommandAsync('az', ['group', 'list'])).stderr).toContain(
      'identity could not be verified'
    );
    expect(mocks.command).not.toHaveBeenCalled();
  });

  test('cancelled native sign-in still requires an explicit login after reload', async () => {
    let app = await reload();
    const controller = new AbortController();
    await app.native.initiateNativeLogin(controller.signal);
    controller.abort();
    app = await reload();
    mocks.command.mockClear();
    expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: false });
    expect(mocks.command).not.toHaveBeenCalled();
  });

  test('unavailable or invalid policy storage fails closed until an explicit CLI choice', async () => {
    localStorage.setItem(KEY, 'unknown');
    let app = await reload();
    expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: false });
    localStorage.clear();
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('unavailable');
    });
    app = await reload();
    expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: false });
    await app.native.allowAzureCliFallback();
    expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: true });
    read.mockRestore();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('unavailable');
    });
    app = await reload();
    expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: false });
  });

  test.each([
    '{',
    'null',
    '{}',
    '{"username":"reader","tenantId":" ","environmentName":"AzureCloud"}',
  ])('does not use a malformed persisted CLI identity: %s', async serialized => {
    localStorage.setItem(KEY, 'cli-allowed');
    localStorage.setItem('aks-desktop:azure-cli-identity', serialized);
    const app = await reload();
    expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: false });
    expect(mocks.command).not.toHaveBeenCalled();
  });

  test('a concurrent renderer block is not overwritten by the storage probe', async () => {
    const app = await reload();
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key.startsWith('aks-desktop:azure-auth-policy-probe:')) {
        setItem.call(localStorage, KEY, 'cli-blocked');
      }
      setItem.call(localStorage, key, value);
    });
    expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: false });
    expect(localStorage.getItem(KEY)).toBe('cli-blocked');
    expect(mocks.command).not.toHaveBeenCalled();
  });

  test('a CLI login cannot overwrite a block written after it started', async () => {
    const first = await import('./azure-auth-policy');
    const snapshot = first.captureImplicitAzureCliPolicy();
    vi.resetModules();
    const second = await import('./azure-auth-policy');
    await expect(second.blockImplicitAzureCli()).resolves.toBe(true);

    await expect(first.allowImplicitAzureCli(snapshot)).resolves.toBe(false);
    expect(localStorage.getItem(KEY)).toBe('cli-blocked');
    expect(first.isImplicitAzureCliBlocked()).toBe(true);
  });

  test('a late CLI login cannot replace a verified identity saved by another window', async () => {
    const first = await import('./azure-auth-policy');
    await first.blockImplicitAzureCli();
    const pending = first.captureImplicitAzureCliPolicy();
    vi.resetModules();
    const second = await import('./azure-auth-policy');
    const current = second.captureImplicitAzureCliPolicy();
    const identity = {
      username: CLI_ACCOUNT.user.name,
      tenantId: CLI_ACCOUNT.tenantId,
      environmentName: CLI_ACCOUNT.cloudName,
    };

    await expect(second.allowImplicitAzureCli(current, undefined, identity)).resolves.toBe(true);
    await expect(
      first.allowImplicitAzureCli(pending, undefined, { ...identity, username: 'late@example.com' })
    ).resolves.toBe(false);
    expect(second.getAzureCliFallbackIdentity()).toEqual(identity);
    expect(second.isImplicitAzureCliBlocked()).toBe(false);
  });

  test('a CLI login does not change policy after its initiating UI becomes inactive', async () => {
    const policy = await import('./azure-auth-policy');
    await policy.blockImplicitAzureCli();
    await expect(policy.allowImplicitAzureCli(undefined, () => false)).resolves.toBe(false);
    expect(localStorage.getItem(KEY)).toBe('cli-blocked');
    expect(policy.isImplicitAzureCliBlocked()).toBe(true);
  });

  test.each(['throw', 'ignore', 'ignore allow', 'ignore revision'])(
    'keeps a verified CLI choice blocked when identity storage fails (%s)',
    async failure => {
      const app = await reload();
      await app.policy.blockImplicitAzureCli();
      const snapshot = app.policy.captureImplicitAzureCliPolicy();
      const identity = {
        username: CLI_ACCOUNT.user.name,
        tenantId: CLI_ACCOUNT.tenantId,
        environmentName: CLI_ACCOUNT.cloudName,
      };
      const set = localStorage.setItem.bind(localStorage);
      const write = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
        if (failure === 'ignore revision') {
          if (key !== 'aks-desktop:azure-auth-policy-revision') set(key, value);
          return;
        }
        if (failure === 'ignore allow') {
          if (value !== 'cli-allowed') set(key, value);
          return;
        }
        if (key !== 'aks-desktop:azure-cli-identity') return set(key, value);
        if (failure === 'throw') throw new Error('storage full');
      });

      await expect(app.native.allowAzureCliFallback(snapshot, undefined, identity)).resolves.toBe(
        false
      );
      expect(app.policy.isImplicitAzureCliBlocked()).toBe(true);
      expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: false });
      expect(mocks.command).not.toHaveBeenCalled();
      write.mockRestore();
      const reloaded = await reload();
      expect(reloaded.policy.isImplicitAzureCliBlocked()).toBe(true);
      const retry = reloaded.policy.captureImplicitAzureCliPolicy();
      await expect(reloaded.native.allowAzureCliFallback(retry, undefined, identity)).resolves.toBe(
        true
      );
      expect(reloaded.policy.getAzureCliFallbackIdentity()).toEqual(identity);
    }
  );

  test("overlapping renderer policy probes do not remove each other's storage keys", async () => {
    const first = await import('./azure-auth-policy');
    vi.resetModules();
    const second = await import('./azure-auth-policy');
    const getItem = Storage.prototype.getItem;
    const probeReads: string[] = [];
    let otherBlocked: boolean | undefined;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (key) {
      if (key.startsWith('aks-desktop:azure-auth-policy-probe')) {
        probeReads.push(key);
        if (probeReads.length === 1) otherBlocked = second.isImplicitAzureCliBlocked();
      }
      return getItem.call(this, key);
    });
    expect(first.isImplicitAzureCliBlocked()).toBe(false);
    expect(otherBlocked).toBe(false);
    expect(new Set(probeReads).size).toBe(2);
    expect(localStorage.length).toBe(0);
  });

  test('does not start native sign-in when its policy cannot be persisted', async () => {
    const app = await reload();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('unavailable');
    });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(app.native.initiateNativeLogin()).rejects.toThrow(
      'Azure sign-in policy could not be saved'
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: false });
  });

  test('sign-out remains effective in memory when storage fails', async () => {
    const app = await reload();
    expect((await app.auth.getLoginStatus()).isLoggedIn).toBe(true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('unavailable');
    });
    expect(await app.native.logoutNative()).toBe(false);
    expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: false });
  });

  test.each([false, true])(
    'another renderer invalidates a failed explicit CLI override (already blocked=%s)',
    async alreadyBlocked => {
      if (alreadyBlocked) localStorage.setItem(KEY, 'cli-blocked');
      const first = await import('./azure-auth-policy');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('temporarily unavailable');
      });
      await first.allowImplicitAzureCli();
      expect(first.isImplicitAzureCliBlocked()).toBe(false);
      write.mockRestore();
      vi.resetModules();
      const second = await import('./azure-auth-policy');
      await expect(second.blockImplicitAzureCli()).resolves.toBe(true);
      expect(first.isImplicitAzureCliBlocked()).toBe(true);
      expect(second.isImplicitAzureCliBlocked()).toBe(true);
      warn.mockRestore();
    }
  );

  test('explicit CLI fallback is usable in memory if the persisted block cannot be cleared', async () => {
    let app = await reload();
    await app.native.logoutNative();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('unavailable');
    });
    await app.native.allowAzureCliFallback();
    expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: true });
    write.mockRestore();
    app = await reload();
    expect(await app.auth.getLoginStatus()).toMatchObject({ isLoggedIn: false });
  });

  test('unreadable storage cannot override a previously persisted allow', async () => {
    const first = await import('./azure-auth-policy');
    await first.allowImplicitAzureCli();
    vi.resetModules();
    const second = await import('./azure-auth-policy');
    await second.blockImplicitAzureCli();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('unavailable');
    });

    expect(first.isImplicitAzureCliBlocked()).toBe(true);
  });
});
