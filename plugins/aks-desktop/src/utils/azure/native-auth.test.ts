// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createAzureAuthLiveStorage } from '../test/azureAuthLiveTestUtils';

const mocks = vi.hoisted(() => ({
  getSubscriptions: vi.fn(),
}));

vi.mock('./az-subscriptions', () => ({
  getSubscriptions: mocks.getSubscriptions,
}));

function capability(overrides: Record<string, unknown> = {}) {
  const api = {
    startAzureLogin: vi.fn().mockResolvedValue({
      success: true,
      pending: true,
      prompt: {
        userCode: 'CODE',
        verificationUri: 'https://microsoft.com/devicelogin',
        message: 'Enter CODE',
      },
    }),
    getAzureLoginStatus: vi.fn().mockResolvedValue({
      success: true,
      pending: false,
      account: { username: 'José Müller', tenantId: 'home-tenant' },
    }),
    requestAzure: vi.fn().mockResolvedValue({
      success: true,
      response: {
        status: 200,
        headers: { 'content-type': 'application/json' },
        bodyText: '{}',
      },
    }),
    cancelAzureRequest: vi.fn().mockResolvedValue({ success: true }),
    cancelAzureLogin: vi.fn().mockResolvedValue({ success: true }),
    logoutAzure: vi.fn().mockResolvedValue({ success: true }),
    ...overrides,
  };
  vi.stubGlobal('pluginAzureOAuth', api);
  return api;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

async function load() {
  return import('./native-auth');
}

async function establishSession(api = capability()) {
  mocks.getSubscriptions.mockResolvedValue([
    {
      id: 'subscription-id',
      tenant: 'guest-tenant',
      status: 'Enabled',
    },
  ]);
  const auth = await load();
  await auth.initiateNativeLogin();
  await auth.synchronizeNativeLogin();
  return { api, auth };
}

describe('native authentication facade', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', createAzureAuthLiveStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('starts device login through the scoped desktop capability', async () => {
    const api = capability();
    const auth = await load();

    await expect(auth.initiateNativeLogin()).resolves.toMatchObject({ userCode: 'CODE' });

    expect(api.startAzureLogin).toHaveBeenCalledWith(
      'AzureCloud',
      'https://management.core.windows.net//.default'
    );
    expect(auth.hasNativeSession()).toBe(true);
  });

  test('rejects sign-in when the private capability is unavailable', async () => {
    const auth = await load();
    await expect(auth.initiateNativeLogin()).rejects.toThrow(
      'Desktop Azure authentication is not available'
    );
    expect(auth.hasNativeSession()).toBe(false);
    expect(auth.isAzureExplicitlySignedOut()).toBe(false);
  });

  test('rejects an already-cancelled native login before touching the capability', async () => {
    const api = capability();
    const auth = await load();
    const controller = new AbortController();
    controller.abort();

    await expect(auth.initiateNativeLogin(controller.signal)).rejects.toThrow('cancelled');
    expect(api.startAzureLogin).not.toHaveBeenCalled();
  });

  test('rejects cancellation that arrives while the policy lock is pending', async () => {
    const release = deferred<void>();
    const request = vi.fn(async (_name: string, operation: () => unknown) => {
      await release.promise;
      return operation();
    });
    vi.stubGlobal('navigator', { locks: { request } });
    const api = capability();
    const auth = await load();
    const controller = new AbortController();

    const pending = auth.initiateNativeLogin(controller.signal);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    controller.abort();
    release.resolve();

    await expect(pending).rejects.toThrow('cancelled');
    expect(api.startAzureLogin).not.toHaveBeenCalled();
    expect(auth.hasNativeSession()).toBe(false);
  });

  test('rejects native login when the blocking policy cannot be persisted', async () => {
    const api = capability();
    const auth = await load();
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });

    await expect(auth.initiateNativeLogin()).rejects.toThrow(
      'Azure sign-in policy could not be saved'
    );
    expect(api.startAzureLogin).not.toHaveBeenCalled();
  });

  test('uses the selected sovereign cloud configuration', async () => {
    const api = capability();
    const auth = await load();

    await auth.initiateNativeLogin(undefined, 'AzureUSGovernment');

    expect(api.startAzureLogin).toHaveBeenCalledWith(
      'AzureUSGovernment',
      'https://management.core.usgovcloudapi.net//.default'
    );
  });

  test.each([
    [{ success: false }, 'Azure authentication failed'],
    [{ success: true }, 'Azure authentication failed'],
  ])('rejects an incomplete native start result %#', async (result, message) => {
    const api = capability({ startAzureLogin: vi.fn().mockResolvedValue(result) });
    const auth = await load();

    await expect(auth.initiateNativeLogin()).rejects.toThrow(message);
    expect(api.logoutAzure).toHaveBeenCalledOnce();
    expect(auth.hasNativeSession()).toBe(false);
  });

  test('cancels a start result that completes after the caller aborts', async () => {
    const started = deferred<{
      success: true;
      pending: true;
      prompt: { userCode: string; verificationUri: string; message: string };
    }>();
    const api = capability({ startAzureLogin: vi.fn().mockReturnValue(started.promise) });
    const auth = await load();
    const controller = new AbortController();
    const pending = auth.initiateNativeLogin(controller.signal);

    await vi.waitFor(() => expect(api.startAzureLogin).toHaveBeenCalledOnce());
    controller.abort();
    started.resolve({
      success: true,
      pending: true,
      prompt: {
        userCode: 'LATE',
        verificationUri: '',
        message: 'Late prompt',
      },
    });

    await expect(pending).rejects.toThrow('cancelled');
    expect(api.cancelAzureLogin).toHaveBeenCalledOnce();
  });

  test('cancels the main-process flow when the caller aborts', async () => {
    const api = capability();
    const auth = await load();
    const controller = new AbortController();
    await auth.initiateNativeLogin(controller.signal);

    controller.abort();
    await vi.waitFor(() => expect(api.cancelAzureLogin).toHaveBeenCalledOnce());
    expect(auth.hasNativeSession()).toBe(false);
  });

  test('does not let a superseded attempt cancel a newer main-process session', async () => {
    const firstStart = deferred<{
      success: true;
      pending: true;
      prompt: { userCode: string; verificationUri: string; message: string };
    }>();
    const api = capability({
      startAzureLogin: vi
        .fn()
        .mockReturnValueOnce(firstStart.promise)
        .mockResolvedValueOnce({
          success: true,
          pending: true,
          prompt: {
            userCode: 'NEW',
            verificationUri: 'https://microsoft.com/devicelogin',
            message: 'Enter NEW',
          },
        }),
    });
    const auth = await load();
    const first = auth.initiateNativeLogin();
    const second = auth.initiateNativeLogin();

    firstStart.resolve({
      success: true,
      pending: true,
      prompt: {
        userCode: 'OLD',
        verificationUri: 'https://microsoft.com/devicelogin',
        message: 'Enter OLD',
      },
    });

    await expect(first).rejects.toThrow('cancelled');
    await expect(second).resolves.toMatchObject({ userCode: 'NEW' });
    expect(api.cancelAzureLogin).not.toHaveBeenCalled();
    expect(auth.hasNativeSession()).toBe(true);
  });

  test('keeps pending status without repeating subscription discovery', async () => {
    const api = capability({
      getAzureLoginStatus: vi.fn().mockResolvedValue({ success: true, pending: true }),
    });
    const auth = await load();
    await auth.initiateNativeLogin();

    await Promise.all([auth.synchronizeNativeLogin(), auth.synchronizeNativeLogin()]);

    expect(api.getAzureLoginStatus).toHaveBeenCalledOnce();
    expect(mocks.getSubscriptions).not.toHaveBeenCalled();
    expect(auth.hasNativeSession()).toBe(true);
  });

  test('fails a native login with an incomplete terminal response', async () => {
    const api = capability({
      getAzureLoginStatus: vi.fn().mockResolvedValue({
        success: true,
        pending: false,
        account: {},
      }),
    });
    const auth = await load();
    await auth.initiateNativeLogin();

    await auth.synchronizeNativeLogin();

    expect(auth.getNativeLoginError()).toContain('did not include a tenant');
    expect(api.logoutAzure).toHaveBeenCalledOnce();
  });

  test('publishes an account only after strict subscription discovery', async () => {
    const { auth } = await establishSession();

    expect(mocks.getSubscriptions).toHaveBeenCalledWith(false, { strict: true });
    expect(auth.getNativeAccount()).toEqual({
      username: 'José Müller',
      tenantId: 'guest-tenant',
      subscriptionId: 'subscription-id',
      environmentName: 'AzureCloud',
    });
  });

  test('uses the home tenant when strict discovery omits the subscription tenant', async () => {
    capability();
    mocks.getSubscriptions.mockResolvedValue([{ id: 'subscription-id', status: 'Enabled' }]);
    const auth = await load();
    await auth.initiateNativeLogin();
    await auth.synchronizeNativeLogin();

    expect(auth.getNativeAccount()).toMatchObject({ tenantId: 'home-tenant' });
  });

  test('updates only the selected account tenant after verified reconciliation', async () => {
    const { auth } = await establishSession();

    expect(auth.updateNativeAccountTenant('other-subscription', 'other-tenant')).toBe(false);
    expect(auth.updateNativeAccountTenant('SUBSCRIPTION-ID', 'reconciled-tenant')).toBe(true);
    expect(auth.getNativeAccount()).toMatchObject({
      subscriptionId: 'subscription-id',
      tenantId: 'reconciled-tenant',
    });
  });

  test('records a terminal main-process login failure', async () => {
    capability({
      getAzureLoginStatus: vi.fn().mockResolvedValue({
        success: false,
        error: 'Device authorization was declined',
      }),
    });
    const auth = await load();
    await auth.initiateNativeLogin();

    await auth.synchronizeNativeLogin();

    expect(auth.hasNativeSession()).toBe(false);
    expect(auth.getNativeLoginError()).toBe('Device authorization was declined');
  });

  test('uses a safe terminal error when main-process cleanup also lacks details', async () => {
    capability({
      getAzureLoginStatus: vi.fn().mockResolvedValue({ success: false }),
      logoutAzure: vi.fn().mockResolvedValue({ success: false }),
    });
    const auth = await load();
    await auth.initiateNativeLogin();

    await auth.synchronizeNativeLogin();

    expect(auth.getNativeLoginError()).toContain('Main-process session cleanup failed');
  });

  test('reports the genuine empty-subscription case separately', async () => {
    const api = capability();
    mocks.getSubscriptions.mockResolvedValue([]);
    const auth = await load();
    await auth.initiateNativeLogin();

    await auth.synchronizeNativeLogin();

    expect(auth.getNativeLoginError()).toBe(
      'No enabled Azure subscriptions were found for this account'
    );
    expect(api.logoutAzure).toHaveBeenCalledOnce();
    await expect(
      auth.nativeCredential.getToken('https://management.azure.com/.default')
    ).rejects.toThrow('only available in the Electron main process');
  });

  test('records non-Error subscription discovery failures without exposing the cause', async () => {
    capability();
    mocks.getSubscriptions.mockRejectedValue('directory unavailable');
    const auth = await load();
    await auth.initiateNativeLogin();

    await auth.synchronizeNativeLogin();

    expect(auth.getNativeLoginError()).toBe('Azure authentication failed');
  });

  test('rejects native requests before a session exists', async () => {
    const api = capability();
    const auth = await load();

    await expect(
      auth.nativeCredential.requestAzure({
        url: 'https://management.azure.com/subscriptions',
        method: 'GET',
        scope: 'https://management.core.windows.net//.default',
      })
    ).rejects.toThrow('Azure login is required');
    expect(api.requestAzure).not.toHaveBeenCalled();
  });

  test('brokers requests through the main process without returning access tokens', async () => {
    const { api, auth } = await establishSession();

    const request = {
      url: 'https://graph.microsoft.com/v1.0/me',
      method: 'GET',
      scope: 'https://graph.microsoft.com/.default',
      tenantId: 'guest-tenant',
    };
    await expect(auth.nativeCredential.requestAzure(request)).resolves.toMatchObject({
      status: 200,
    });
    expect(api.requestAzure).toHaveBeenCalledWith(
      expect.objectContaining({ ...request, requestId: expect.any(String) })
    );
  });

  test('cancels the matching main-process request when the renderer aborts', async () => {
    const response = deferred<{
      success: false;
      error: string;
    }>();
    const api = capability({
      requestAzure: vi.fn().mockReturnValue(response.promise),
    });
    const { auth } = await establishSession(api);
    const controller = new AbortController();
    const pending = auth.nativeCredential.requestAzure(
      {
        url: 'https://management.azure.com/subscriptions',
        method: 'GET',
        scope: 'https://management.core.windows.net//.default',
      },
      controller.signal
    );
    const requestId = api.requestAzure.mock.calls[0][0].requestId;
    controller.abort(new Error('Tenant changed'));
    response.resolve({ success: false, error: 'Azure sign-in was cancelled' });

    await expect(pending).rejects.toThrow('Tenant changed');
    expect(api.cancelAzureRequest).toHaveBeenCalledWith(requestId);
  });

  test('preserves renderer cancellation when the cancellation bridge disappears', async () => {
    const response = deferred<{ success: false; error: string }>();
    const api = capability({
      requestAzure: vi.fn().mockReturnValue(response.promise),
      cancelAzureRequest: vi.fn(() => {
        throw new Error('bridge disappeared');
      }),
    });
    const { auth } = await establishSession(api);
    const controller = new AbortController();
    const reason = new Error('Document unloaded');
    const pending = auth.nativeCredential.requestAzure(
      {
        url: 'https://management.azure.com/subscriptions',
        method: 'GET',
        scope: 'https://management.core.windows.net//.default',
      },
      controller.signal
    );
    controller.abort(reason);
    response.resolve({ success: false, error: 'Azure request cancelled' });

    await expect(pending).rejects.toBe(reason);
  });

  test('rejects an already-cancelled native request before broker invocation', async () => {
    const api = capability();
    const { auth } = await establishSession(api);
    const controller = new AbortController();
    const reason = new Error('Request was cancelled before start');
    controller.abort(reason);

    await expect(
      auth.nativeCredential.requestAzure(
        {
          url: 'https://management.azure.com/subscriptions',
          method: 'GET',
          scope: 'https://management.core.windows.net//.default',
        },
        controller.signal
      )
    ).rejects.toBe(reason);
    expect(api.requestAzure).not.toHaveBeenCalled();
  });

  test('preserves a caller-supplied broker request identifier', async () => {
    const api = capability();
    const { auth } = await establishSession(api);
    const requestId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    await auth.nativeCredential.requestAzure({
      requestId,
      url: 'https://management.azure.com/subscriptions',
      method: 'GET',
      scope: 'https://management.core.windows.net//.default',
    });

    expect(api.requestAzure).toHaveBeenCalledWith(expect.objectContaining({ requestId }));
  });

  test('maps the default ARM endpoint scope to the configured native resource scope', async () => {
    const { api, auth } = await establishSession();

    await auth.nativeCredential.requestAzure({
      url: 'https://management.azure.com/subscriptions/example',
      method: 'GET',
      scope: 'https://management.azure.com/.default',
    });

    expect(api.requestAzure).toHaveBeenCalledWith({
      url: 'https://management.azure.com/subscriptions/example',
      method: 'GET',
      requestId: expect.any(String),
      scope: 'https://management.core.windows.net//.default',
      tenantId: 'guest-tenant',
    });
  });

  test('returns a native broker failure with its fallback message intact', async () => {
    const api = capability({
      requestAzure: vi.fn().mockResolvedValue({ success: false }),
    });
    const { auth } = await establishSession(api);

    await expect(
      auth.nativeCredential.requestAzure({
        url: 'https://management.azure.com/subscriptions',
        method: 'GET',
        scope: 'https://management.core.windows.net//.default',
      })
    ).rejects.toThrow('Azure request failed');
    expect(auth.hasNativeSession()).toBe(true);
  });

  test('preserves broker transport classification for renderer retries', async () => {
    const api = capability({
      requestAzure: vi.fn().mockResolvedValue({
        success: false,
        error: 'socket reset',
        transportError: true,
      }),
    });
    const { auth } = await establishSession(api);

    const failure = await auth.nativeCredential
      .requestAzure({
        url: 'https://management.azure.com/subscriptions',
        method: 'GET',
        scope: 'https://management.core.windows.net//.default',
      })
      .catch(error => error);
    expect(failure).toMatchObject({ message: 'socket reset', code: 'AZURE_BROKER_TRANSPORT' });
  });

  test('ignores a broker response from a superseded native generation', async () => {
    const response = deferred<{
      success: true;
      response: { status: number; headers: Record<string, string>; bodyText: string };
    }>();
    const api = capability({ requestAzure: vi.fn().mockReturnValue(response.promise) });
    const { auth } = await establishSession(api);
    const pending = auth.nativeCredential.requestAzure({
      url: 'https://management.azure.com/subscriptions',
      method: 'GET',
      scope: 'https://management.core.windows.net//.default',
    });

    await auth.initiateNativeLogin();
    response.resolve({
      success: true,
      response: { status: 200, headers: {}, bodyText: '{}' },
    });

    await expect(pending).rejects.toThrow('cancelled');
  });

  test('invalidates renderer state after a session-wide request failure', async () => {
    const api = capability();
    const { auth } = await establishSession(api);
    api.requestAzure.mockResolvedValueOnce({
      success: false,
      error: 'AADSTS700082: refresh token expired',
      sessionExpired: true,
    });

    await expect(
      auth.nativeCredential.requestAzure({
        url: 'https://graph.microsoft.com/v1.0/me',
        method: 'GET',
        scope: 'https://graph.microsoft.com/.default',
      })
    ).rejects.toThrow('AADSTS700082');

    expect(auth.hasNativeSession()).toBe(false);
    expect(auth.isAzureExplicitlySignedOut()).toBe(true);
  });

  test('applies a terminal host expiry to the active session', async () => {
    const requestResponse = deferred<{
      success: false;
      error: string;
      sessionExpired: true;
    }>();
    const api = capability({ requestAzure: vi.fn().mockReturnValue(requestResponse.promise) });
    const { auth } = await establishSession(api);
    const request = auth.nativeCredential.requestAzure({
      url: 'https://graph.microsoft.com/v1.0/me',
      method: 'GET',
      scope: 'https://graph.microsoft.com/.default',
    });

    requestResponse.resolve({
      success: false,
      error: 'AADSTS700082: refresh token expired',
      sessionExpired: true,
    });

    await expect(request).rejects.toThrow('AADSTS700082');
    await vi.waitFor(() => expect(auth.hasNativeSession()).toBe(false));
    expect(auth.isAzureExplicitlySignedOut()).toBe(true);
  });

  test('permits verified CLI fallback after native session loss', async () => {
    const api = capability({
      requestAzure: vi.fn().mockResolvedValue({
        success: false,
        error: 'AADSTS700082: refresh token expired',
        sessionExpired: true,
      }),
    });
    const { auth } = await establishSession(api);
    await expect(
      auth.allowAzureCliFallback(undefined, undefined, {
        username: 'native@example.com',
        tenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        environmentName: 'AzureCloud',
      })
    ).resolves.toBe(true);

    await expect(
      auth.nativeCredential.requestAzure({
        url: 'https://graph.microsoft.com/v1.0/me',
        method: 'GET',
        scope: 'https://graph.microsoft.com/.default',
      })
    ).rejects.toThrow('refresh token expired');

    expect(auth.hasNativeSession()).toBe(false);
    expect(auth.isAzureExplicitlySignedOut()).toBe(false);
  });

  test('logs out both renderer and main-process native state', async () => {
    const { api, auth } = await establishSession();

    await expect(auth.logoutNative()).resolves.toBe(true);

    expect(api.logoutAzure).toHaveBeenCalledOnce();
    expect(auth.getNativeAccount()).toBeUndefined();
    expect(auth.isAzureExplicitlySignedOut()).toBe(true);
  });

  test('cleans up a bridge-less renderer when no native session exists', async () => {
    const auth = await load();

    await expect(auth.logoutNative()).resolves.toBe(true);

    expect(auth.hasNativeSession()).toBe(false);
    expect(auth.isAzureExplicitlySignedOut()).toBe(true);
  });

  test('fails closed when the bridge disappears during an existing native session', async () => {
    const { auth } = await establishSession();
    vi.stubGlobal('pluginAzureOAuth', undefined);

    await expect(auth.logoutNative()).rejects.toThrow(
      'Desktop Azure authentication is not available'
    );
    expect(auth.hasNativeSession()).toBe(true);
  });

  test('keeps the local session when main-process sign-out fails', async () => {
    const api = capability({
      logoutAzure: vi.fn().mockResolvedValue({ success: false, error: 'cleanup failed' }),
    });
    const { auth } = await establishSession(api);

    await expect(auth.logoutNative()).rejects.toThrow('cleanup failed');

    expect(auth.getNativeAccount()).toBeDefined();
    expect(auth.hasNativeSession()).toBe(true);
  });

  test('ignores a sign-out response superseded by a newer login', async () => {
    const cleanup = deferred<{ success: true }>();
    const api = capability();
    const { auth } = await establishSession(api);
    api.logoutAzure.mockReturnValueOnce(cleanup.promise);
    const logout = auth.logoutNative();

    await auth.initiateNativeLogin();
    cleanup.resolve({ success: true });

    await expect(logout).rejects.toThrow('account changed');
    expect(auth.hasNativeSession()).toBe(true);
    expect(auth.isAzureExplicitlySignedOut()).toBe(false);
  });

  test('allows explicit CLI fallback after native sign-out', async () => {
    const { auth } = await establishSession();
    await auth.logoutNative();

    await auth.allowAzureCliFallback();

    expect(auth.isAzureExplicitlySignedOut()).toBe(false);
  });

  test('keeps CLI fallback blocked when the initiating UI is no longer active', async () => {
    const { auth } = await establishSession();
    await auth.logoutNative();

    await expect(auth.allowAzureCliFallback(undefined, () => false)).resolves.toBe(false);
    expect(auth.isAzureExplicitlySignedOut()).toBe(true);
  });

  test('reports absent native cloud and account state after reset', async () => {
    const auth = await load();
    expect(auth.getNativeAccount()).toBeUndefined();
    expect(auth.getNativeCloudName()).toBeUndefined();
    expect(auth.getNativeLoginError()).toBeUndefined();
    await auth.synchronizeNativeLogin();
    expect(auth.hasNativeSession()).toBe(false);
  });

  test('uses a fallback logout failure message', async () => {
    const api = capability({ logoutAzure: vi.fn().mockResolvedValue({ success: false }) });
    const { auth } = await establishSession(api);

    await expect(auth.logoutNative()).rejects.toThrow('Azure native sign-out failed');
  });

  test('uses the configured device URL when the host omits one', async () => {
    capability({
      startAzureLogin: vi.fn().mockResolvedValue({
        success: true,
        pending: true,
        prompt: {
          userCode: 'CODE',
          verificationUri: '',
          message: 'Enter CODE',
        },
      }),
    });
    const auth = await load();

    await auth.initiateNativeLogin();
  });

  test('fails closed when a captured CLI policy is stale', async () => {
    const { auth } = await establishSession();
    await auth.logoutNative();
    localStorage.setItem('aks-desktop:azure-auth-policy-revision', 'newer');

    await expect(auth.allowAzureCliFallback({ revision: 'older' })).resolves.toBe(false);
    expect(auth.isAzureExplicitlySignedOut()).toBe(true);
  });

  test('reports the active native cloud after session establishment', async () => {
    const { auth } = await establishSession();
    expect(auth.getNativeCloudName()).toBe('AzureCloud');
  });

  test('uses the fallback message when host expiry omits an error', async () => {
    const api = capability({
      requestAzure: vi.fn().mockResolvedValue({ success: false, sessionExpired: true }),
    });
    const { auth } = await establishSession(api);

    await expect(
      auth.nativeCredential.requestAzure({
        url: 'https://management.azure.com/subscriptions',
        method: 'GET',
        scope: 'https://management.core.windows.net//.default',
      })
    ).rejects.toThrow('Azure request failed');
    expect(auth.getNativeLoginError()).toBe('Azure login expired');
    expect(auth.isAzureExplicitlySignedOut()).toBe(true);
  });

  test('retains the selected account when a stale tenant update does not match', async () => {
    const { auth } = await establishSession();
    expect(auth.updateNativeAccountTenant('subscription-id', 'guest-tenant')).toBe(true);
    expect(auth.getNativeAccount()).toMatchObject({ tenantId: 'guest-tenant' });
  });
});
