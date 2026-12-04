// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  command: vi.fn(),
  fetch: vi.fn(),
  hasNativeSession: vi.fn(() => false),
  getNativeCloudName: vi.fn<() => string | undefined>(() => undefined),
}));
vi.mock('../shared/runCommandAsync', () => ({ runCommandAsync: mocks.command }));
vi.mock('./native-auth', async importOriginal => ({
  ...(await importOriginal<typeof import('./native-auth')>()),
  hasNativeSession: mocks.hasNativeSession,
  getNativeCloudName: mocks.getNativeCloudName,
}));

import { getAzureCloudEndpoints, getAzureGraphEndpoints } from './az-cloud';
import { registerContainerServiceProvider } from './az-resource-providers';
import { getNativeCloudConfiguration } from './azure-cloud-config';

const credential = {
  getToken: vi.fn(async () => ({ token: 'test-token', expiresOnTimestamp: Date.now() + 3600_000 })),
};
const metadata = (resourceManager: string, activeDirectoryResourceId: string, name?: string) => ({
  stdout: JSON.stringify({ name, endpoints: { resourceManager, activeDirectoryResourceId } }),
  stderr: '',
});
beforeEach(() => {
  window.dispatchEvent(new CustomEvent('azure-auth-update'));
  mocks.command.mockReset();
  mocks.hasNativeSession.mockReset().mockReturnValue(false);
  mocks.getNativeCloudName.mockReset().mockReturnValue(undefined);
  mocks.fetch
    .mockReset()
    .mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ registrationState: 'Registered' })))
    );
  credential.getToken.mockClear();
  vi.stubGlobal('fetch', mocks.fetch);
});
afterEach(() => vi.unstubAllGlobals());

describe('native cloud configuration', () => {
  test.each([
    [
      'AzureCloud',
      'https://login.microsoftonline.com',
      'https://management.azure.com',
      'https://management.core.windows.net/',
      'https://graph.microsoft.com',
    ],
    [
      'AzureUSGovernment',
      'https://login.microsoftonline.us',
      'https://management.usgovcloudapi.net',
      'https://management.core.usgovcloudapi.net/',
      'https://graph.microsoft.us',
    ],
    [
      'AzureChinaCloud',
      'https://login.chinacloudapi.cn',
      'https://management.chinacloudapi.cn',
      'https://management.core.chinacloudapi.cn/',
      'https://microsoftgraph.chinacloudapi.cn',
    ],
  ])('uses %s session endpoints without the CLI', async (name, authority, arm, audience, graph) => {
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeCloudName.mockReturnValue(name);
    expect(getNativeCloudConfiguration(name)).toMatchObject({
      name,
      authority,
      arm: { endpoint: arm, scope: `${audience}/.default` },
      graph: { endpoint: graph, scope: `${graph}/.default` },
    });
    expect(await getAzureCloudEndpoints()).toEqual({
      name,
      endpoint: arm,
      scope: `${audience}/.default`,
    });
    expect(await getAzureGraphEndpoints(name)).toEqual({
      name,
      endpoint: graph,
      scope: `${graph}/.default`,
    });
    expect(mocks.command).not.toHaveBeenCalled();
  });

  test('defaults to public cloud but rejects unsupported native clouds', () => {
    expect(getNativeCloudConfiguration().name).toBe('AzureCloud');
    expect(() => getNativeCloudConfiguration('CustomCloud')).toThrow('Unsupported Azure cloud');
    expect(() => getNativeCloudConfiguration('toString')).toThrow('Unsupported Azure cloud');
  });

  test('rejects missing, unsupported or mismatched native session clouds', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    await expect(getAzureCloudEndpoints()).rejects.toThrow('session cloud is missing');
    mocks.getNativeCloudName.mockReturnValue('CustomCloud');
    await expect(getAzureCloudEndpoints()).rejects.toThrow('Unsupported Azure cloud');
    mocks.getNativeCloudName.mockReturnValue('AzureUSGovernment');
    await expect(getAzureGraphEndpoints('AzureCloud')).rejects.toThrow('does not match');
    expect(mocks.command).not.toHaveBeenCalled();
  });

  test('reads the current native session rather than cached CLI or previous session metadata', async () => {
    mocks.command.mockResolvedValue(
      metadata(
        'https://management.custom.example/',
        'https://audience.custom.example/',
        'CustomCloud'
      )
    );
    expect((await getAzureCloudEndpoints()).name).toBe('CustomCloud');
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeCloudName.mockReturnValue('AzureUSGovernment');
    expect((await getAzureCloudEndpoints()).endpoint).toBe('https://management.usgovcloudapi.net');
    mocks.getNativeCloudName.mockReturnValue('AzureChinaCloud');
    expect((await getAzureCloudEndpoints()).endpoint).toBe('https://management.chinacloudapi.cn');
    mocks.hasNativeSession.mockReturnValue(false);
    expect((await getAzureCloudEndpoints()).name).toBe('CustomCloud');
    expect(mocks.command).toHaveBeenCalledTimes(1);
  });

  test('honors an already aborted native metadata request', async () => {
    mocks.hasNativeSession.mockReturnValue(true);
    mocks.getNativeCloudName.mockReturnValue('AzureCloud');
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(getAzureCloudEndpoints(undefined, controller.signal)).rejects.toThrow('cancelled');
  });
});

describe('configured Microsoft Graph endpoints', () => {
  test.each([
    ['AzureCloud', 'https://graph.microsoft.com/'],
    ['AzureUSGovernment', 'https://graph.microsoft.us'],
    ['AzureChinaCloud', 'https://microsoftgraph.chinacloudapi.cn/'],
  ])('uses %s Graph rather than legacy directory configuration', async (cloud, resource) => {
    mocks.command.mockResolvedValue({
      stdout: JSON.stringify({
        endpoints: {
          microsoftGraphResourceId: resource,
          activeDirectoryGraphResourceId: 'https://graph.windows.net/',
        },
      }),
      stderr: '',
    });
    const endpoint = resource.replace(/\/$/, '');
    expect(await getAzureGraphEndpoints(cloud)).toEqual({
      name: cloud,
      endpoint,
      scope: `${endpoint}/.default`,
    });
    await getAzureGraphEndpoints(cloud);
    expect(mocks.command).toHaveBeenCalledTimes(1);
    expect(mocks.command).toHaveBeenCalledWith('az', [
      'cloud',
      'show',
      '--name',
      cloud,
      '--output',
      'json',
    ]);
    window.dispatchEvent(new CustomEvent('azure-account-change'));
    await getAzureGraphEndpoints(cloud);
    expect(mocks.command).toHaveBeenCalledTimes(2);
  });

  test.each([
    undefined,
    'http://graph.example/',
    'https://graph.example/?query=x',
    'https://graph.example/#fragment',
    'https://user:password@graph.example/',
  ])('rejects missing/unsafe Graph configuration %s without public fallback', async resource => {
    mocks.command.mockResolvedValue({
      stdout: JSON.stringify({
        endpoints: {
          microsoftGraphResourceId: resource,
          activeDirectoryGraphResourceId: 'https://graph.windows.net/',
        },
      }),
      stderr: '',
    });
    await expect(getAzureGraphEndpoints('ConfiguredCloud')).rejects.toThrow();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test('does not cache failed Graph metadata', async () => {
    mocks.command
      .mockResolvedValueOnce({ stdout: '', stderr: 'ERROR: metadata unavailable' })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          endpoints: { microsoftGraphResourceId: 'https://graph.microsoft.us/' },
        }),
        stderr: '',
      });
    await expect(getAzureGraphEndpoints('AzureUSGovernment')).rejects.toThrow(
      'metadata unavailable'
    );
    await expect(getAzureGraphEndpoints('AzureUSGovernment')).resolves.toEqual({
      name: 'AzureUSGovernment',
      endpoint: 'https://graph.microsoft.us',
      scope: 'https://graph.microsoft.us/.default',
    });
  });
});

describe('selected account Azure cloud registration', () => {
  test.each([
    ['AzureCloud', 'https://management.azure.com/', 'https://management.core.windows.net/'],
    [
      'AzureUSGovernment',
      'https://management.usgovcloudapi.net/',
      'https://management.core.usgovcloudapi.net/',
    ],
    [
      'AzureChinaCloud',
      'https://management.chinacloudapi.cn/',
      'https://management.core.chinacloudapi.cn/',
    ],
    ['CustomCloud', 'https://management.custom.example/', 'https://audience.custom.example/'],
  ])('uses the configured %s ARM endpoint and audience', async (cloudName, endpoint, audience) => {
    mocks.command.mockResolvedValue(metadata(endpoint, audience));
    const options = { cloudName, tenantId: 'selected-tenant', credential };
    expect(await registerContainerServiceProvider('selected-sub', options)).toMatchObject({
      success: true,
    });
    expect(await registerContainerServiceProvider('selected-sub', options)).toMatchObject({
      success: true,
    });
    expect(mocks.command).toHaveBeenCalledTimes(1);
    expect(mocks.command).toHaveBeenCalledWith('az', [
      'cloud',
      'show',
      '--name',
      cloudName,
      '--output',
      'json',
    ]);
    expect(mocks.fetch.mock.calls.map(([url]) => String(url))).toEqual(
      Array(2).fill(
        `${endpoint}subscriptions/selected-sub/providers/Microsoft.ContainerService/register?api-version=2021-04-01`
      )
    );
    expect(credential.getToken).toHaveBeenCalledWith(
      `${audience}/.default`,
      expect.objectContaining({ tenantId: 'selected-tenant' })
    );
    expect(mocks.fetch.mock.calls.every(([, init]) => init.method === 'POST')).toBe(true);
  });

  test.each([
    'https://management.core.windows.net/',
    'https://management.core.windows.net',
    'https://audience.custom.example/resource/',
  ])('preserves the configured audience exactly when forming its scope: %s', async audience => {
    mocks.command.mockResolvedValue(metadata('https://management.azure.com/', audience));
    expect(await getAzureCloudEndpoints('ConfiguredAudience')).toEqual({
      name: 'ConfiguredAudience',
      endpoint: 'https://management.azure.com',
      scope: `${audience}/.default`,
    });
  });

  test('never falls back to public Azure after cloud metadata failure and allows a later retry', async () => {
    mocks.command
      .mockResolvedValueOnce({ stdout: '', stderr: 'ERROR: cloud configuration unavailable' })
      .mockResolvedValueOnce(
        metadata(
          'https://management.usgovcloudapi.net/',
          'https://management.core.usgovcloudapi.net/'
        )
      );
    const options = { credential, cloudName: 'AzureUSGovernment' };
    expect(await registerContainerServiceProvider('sub', options)).toMatchObject({
      success: false,
      error: expect.stringContaining('cloud configuration unavailable'),
    });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(await registerContainerServiceProvider('sub', options)).toMatchObject({ success: true });
    expect(mocks.command).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['http://management.example/', 'https://audience.example/'],
    ['https://management.example/', undefined],
  ])(
    'rejects invalid cloud configuration instead of selecting public Azure',
    async (endpoint, audience) => {
      mocks.command.mockResolvedValue({
        stdout: JSON.stringify({
          endpoints: { resourceManager: endpoint, activeDirectoryResourceId: audience },
        }),
        stderr: '',
      });
      expect(
        await registerContainerServiceProvider('sub', { credential, cloudName: 'BadCloud' })
      ).toMatchObject({ success: false, error: expect.any(String) });
      expect(mocks.fetch).not.toHaveBeenCalled();
    }
  );

  test('cancels a pending metadata read without starting registration', async () => {
    let release!: (result: { stdout: string; stderr: string }) => void;
    mocks.command.mockReturnValue(
      new Promise(resolve => {
        release = resolve;
      })
    );
    const controller = new AbortController();
    const pending = registerContainerServiceProvider('sub', {
      credential,
      cloudName: 'AzureUSGovernment',
      signal: controller.signal,
    });
    controller.abort(new Error('subscription changed'));
    expect(await pending).toMatchObject({
      success: false,
      error: expect.stringContaining('subscription changed'),
    });
    release(
      metadata(
        'https://management.usgovcloudapi.net/',
        'https://management.core.usgovcloudapi.net/'
      )
    );
    await Promise.resolve();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test('reads the active CLI cloud when no cloud name is given', async () => {
    mocks.command.mockResolvedValue(
      metadata(
        'https://management.chinacloudapi.cn/',
        'https://management.core.chinacloudapi.cn/',
        'AzureChinaCloud'
      )
    );
    expect(await getAzureCloudEndpoints()).toEqual({
      name: 'AzureChinaCloud',
      endpoint: 'https://management.chinacloudapi.cn',
      scope: 'https://management.core.chinacloudapi.cn//.default',
    });
    expect(mocks.command).toHaveBeenCalledWith('az', ['cloud', 'show', '--output', 'json']);
  });

  test.each([undefined, '--bad'])(
    'rejects an active cloud with a missing or invalid name: %s',
    async name => {
      mocks.command.mockResolvedValue(
        metadata('https://management.azure.com/', 'https://management.core.windows.net/', name)
      );
      await expect(getAzureCloudEndpoints()).rejects.toThrow('Azure cloud name');
    }
  );

  test('invalidates cached local cloud metadata after an account change', async () => {
    mocks.command.mockResolvedValue(
      metadata('https://management.azure.com/', 'https://management.core.windows.net/')
    );
    await getAzureCloudEndpoints('AzureCloud');
    window.dispatchEvent(new CustomEvent('azure-auth-update'));
    await getAzureCloudEndpoints('AzureCloud');
    expect(mocks.command).toHaveBeenCalledTimes(2);
  });

  test('invalidates the active cloud cache after a scoped subscription observation', async () => {
    mocks.command
      .mockResolvedValueOnce(
        metadata(
          'https://management.azure.com/',
          'https://management.core.windows.net/',
          'AzureCloud'
        )
      )
      .mockResolvedValueOnce(
        metadata(
          'https://management.usgovcloudapi.net/',
          'https://management.core.usgovcloudapi.net/',
          'AzureUSGovernment'
        )
      );
    await expect(getAzureCloudEndpoints()).resolves.toMatchObject({
      name: 'AzureCloud',
    });
    window.dispatchEvent(
      new CustomEvent('azure-subscription-account-change', {
        detail: { subscriptionId: 'scoped-sub' },
      })
    );
    await expect(getAzureCloudEndpoints()).resolves.toMatchObject({
      name: 'AzureUSGovernment',
    });
    expect(mocks.command).toHaveBeenCalledTimes(2);
  });

  test('preserves named cloud cache entries after a scoped subscription observation', async () => {
    mocks.command.mockResolvedValue(
      metadata(
        'https://management.usgovcloudapi.net/',
        'https://management.core.usgovcloudapi.net/'
      )
    );
    await getAzureCloudEndpoints('AzureUSGovernment');
    window.dispatchEvent(
      new CustomEvent('azure-subscription-account-change', {
        detail: { subscriptionId: 'scoped-sub' },
      })
    );
    await getAzureCloudEndpoints('AzureUSGovernment');
    expect(mocks.command).toHaveBeenCalledTimes(1);
  });
});
