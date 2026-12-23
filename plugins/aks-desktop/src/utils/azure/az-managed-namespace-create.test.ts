// @vitest-environment node
// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  checkNamespaceStatus,
  createManagedNamespace,
  getManagedNamespaceDetails,
  getManagedNamespaces,
  type ManagedNamespaceCreation,
  updateManagedNamespace,
} from './az-namespaces';

const command = vi.hoisted(() => vi.fn());
vi.mock('../shared/runCommandAsync', () => ({ runCommandAsync: command }));

const options = {
  subscriptionId: '11111111-2222-3333-4444-555555555555',
  resourceGroup: 'my group',
  clusterName: 'aks',
  namespaceName: 'project',
  cpuRequest: 250,
  cpuLimit: 1500,
  memoryRequest: 128,
  memoryLimit: 1536,
  credential: {
    getToken: async () => ({ token: 'token', expiresOnTimestamp: Date.now() + 60_000 }),
  },
  endpoint: 'https://management.example.test',
};
const fetchMock = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const cluster = () => json({ location: 'eastus2', properties: {} });
const state = (provisioningState: string) => json({ properties: { provisioningState } });
const absent = () => json({ error: { code: 'ResourceNotFound' } }, 404);
const accepted = () => new Response(null, { status: 202 });
const methods = () => fetchMock.mock.calls.map(([, init]) => init?.method);

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  expect(command).not.toHaveBeenCalled();
});

test('lists and reads managed namespaces through ARM without Azure CLI', async () => {
  fetchMock
    .mockResolvedValueOnce(
      json({
        value: [{ name: 'one' }, { name: 'two' }, {}],
      })
    )
    .mockResolvedValueOnce(
      json({
        id: 'namespace-id-one',
        name: 'one',
        type: 'Microsoft.ContainerService/managedClusters/managedNamespaces',
        location: 'eastus2',
        properties: { provisioningState: 'Succeeded' },
      })
    );

  await expect(
    getManagedNamespaces({
      clusterName: options.clusterName,
      resourceGroup: options.resourceGroup,
      subscriptionId: options.subscriptionId,
      credential: options.credential,
      endpoint: options.endpoint,
    })
  ).resolves.toEqual(['one', 'two']);
  await expect(
    getManagedNamespaceDetails({
      clusterName: options.clusterName,
      resourceGroup: options.resourceGroup,
      namespaceName: 'one',
      subscriptionId: options.subscriptionId,
      credential: options.credential,
      endpoint: options.endpoint,
    })
  ).resolves.toMatchObject({ name: 'one' });

  expect(methods()).toEqual(['GET', 'GET']);
  expect(String(fetchMock.mock.calls[0][0])).toContain('/managedNamespaces?api-version=');
});

test('updates managed namespace state and labels through ARM without Azure CLI', async () => {
  fetchMock
    .mockResolvedValueOnce(
      json({
        id: 'namespace-id',
        name: options.namespaceName,
        type: 'Microsoft.ContainerService/managedClusters/managedNamespaces',
        location: 'eastus2',
        properties: {
          labels: { existing: 'value' },
          defaultResourceQuota: { cpuRequest: '100m', memoryRequest: '64Mi' },
          defaultNetworkPolicy: { ingress: 'AllowAll' },
          provisioningState: 'Succeeded',
        },
      })
    )
    .mockResolvedValueOnce(
      json({
        id: 'namespace-id',
        name: options.namespaceName,
        type: 'Microsoft.ContainerService/managedClusters/managedNamespaces',
        location: 'eastus2',
        properties: { provisioningState: 'Succeeded' },
      })
    )
    .mockResolvedValueOnce(
      json({
        id: 'namespace-id',
        name: options.namespaceName,
        type: 'Microsoft.ContainerService/managedClusters/managedNamespaces',
        location: 'eastus2',
        properties: {
          labels: { existing: 'value', project: 'demo' },
          defaultResourceQuota: {
            cpuRequest: '250m',
            cpuLimit: '2000m',
            memoryRequest: '128Mi',
            memoryLimit: '1536Mi',
          },
          defaultNetworkPolicy: { ingress: 'DenyAll' },
          provisioningState: 'Succeeded',
        },
      })
    );

  await updateManagedNamespace({
    ...options,
    cpuLimit: 2000,
    ingressPolicy: 'DenyAll',
    labels: { project: 'demo' },
  });

  expect(methods()).toEqual(['GET', 'PUT', 'GET']);
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
    location: 'eastus2',
    properties: {
      labels: { existing: 'value', project: 'demo' },
      defaultResourceQuota: {
        cpuRequest: '250m',
        cpuLimit: '2000m',
        memoryRequest: '128Mi',
        memoryLimit: '1536Mi',
      },
      defaultNetworkPolicy: { ingress: 'DenyAll' },
    },
  });
});

test('writes the parent location, project metadata, quotas and policies to the named namespace', async () => {
  const labels = {
    'headlamp.dev/project-id': 'project',
    'headlamp.dev/project-managed-by': 'aks-desktop',
    'aks-desktop/project-subscription': options.subscriptionId,
    'aks-desktop/project-resource-group': 'rg',
  };
  const annotations = { 'example.com/owner': 'team=a' };
  fetchMock
    .mockResolvedValueOnce(cluster())
    .mockResolvedValueOnce(absent())
    .mockResolvedValueOnce(state('Succeeded'));
  expect(
    await createManagedNamespace({
      ...options,
      labels,
      annotations,
      ingressPolicy: 'DenyAll',
      egressPolicy: 'AllowSameNamespace',
    })
  ).toEqual({ success: true, stdout: '', stderr: '' });
  const parent = `${options.endpoint}/subscriptions/${options.subscriptionId}/resourceGroups/my%20group/providers/Microsoft.ContainerService/managedClusters/aks`;
  expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
    `${parent}?api-version=2026-01-01`,
    `${parent}/managedNamespaces/project?api-version=2026-01-01`,
    `${parent}/managedNamespaces/project?api-version=2026-01-01`,
  ]);
  expect(methods()).toEqual(['GET', 'GET', 'PUT']);
  expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toEqual({
    location: 'eastus2',
    properties: {
      labels,
      annotations,
      adoptionPolicy: 'Never',
      deletePolicy: 'Keep',
      defaultNetworkPolicy: { ingress: 'DenyAll', egress: 'AllowSameNamespace' },
      defaultResourceQuota: {
        cpuRequest: '250m',
        cpuLimit: '1500m',
        memoryRequest: '128Mi',
        memoryLimit: '1536Mi',
      },
    },
  });
});

test('uses CLI defaults and retries only reads while the namespace becomes visible', async () => {
  fetchMock
    .mockResolvedValueOnce(cluster())
    .mockResolvedValueOnce(absent())
    .mockResolvedValueOnce(accepted())
    .mockResolvedValueOnce(json({ error: { code: 'ResourceNotFound' } }, 404))
    .mockResolvedValueOnce(json({}, 503))
    .mockResolvedValueOnce(state('Creating'))
    .mockResolvedValueOnce(state('Succeeded'));
  const result = createManagedNamespace(options);
  await vi.runAllTimersAsync();
  expect(await result).toMatchObject({ success: true });
  expect(methods()).toEqual(['GET', 'GET', 'PUT', 'GET', 'GET', 'GET', 'GET']);
  const [[target]] = fetchMock.mock.calls.slice(1);
  expect(fetchMock.mock.calls.slice(2).every(([url]) => String(url) === String(target))).toBe(true);
  expect(
    JSON.parse(String(fetchMock.mock.calls[2][1]?.body)).properties.defaultNetworkPolicy
  ).toEqual({ ingress: 'AllowSameNamespace', egress: 'AllowAll' });
});

test.each(['Failed', 'Canceled', 'Cancelled'])(
  'stops polling when ARM reports %s',
  async terminal => {
    fetchMock
      .mockResolvedValueOnce(cluster())
      .mockResolvedValueOnce(absent())
      .mockResolvedValueOnce(accepted())
      .mockResolvedValueOnce(state(terminal));
    const result = createManagedNamespace(options);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({
      success: false,
      error: expect.stringContaining(terminal.toLowerCase()),
    });
    expect(methods()).toEqual(['GET', 'GET', 'PUT', 'GET']);
  }
);

test('surfaces an ambiguous write failure without replaying the PUT', async () => {
  fetchMock
    .mockResolvedValueOnce(cluster())
    .mockResolvedValueOnce(absent())
    .mockResolvedValueOnce(json({ error: { code: 'ServiceUnavailable' } }, 503));
  const result = createManagedNamespace(options);
  await vi.runAllTimersAsync();
  expect(await result).toMatchObject({
    success: false,
    error: expect.stringContaining('ServiceUnavailable'),
  });
  expect(methods()).toEqual(['GET', 'GET', 'PUT']);
});

test.each([
  ['ResourceGroupNotFound', 404],
  ['AuthorizationFailed', 403],
] as const)('does not treat %s as namespace propagation', async (code, status) => {
  fetchMock
    .mockResolvedValueOnce(cluster())
    .mockResolvedValueOnce(absent())
    .mockResolvedValueOnce(accepted())
    .mockResolvedValueOnce(json({ error: { code } }, status));
  const result = createManagedNamespace(options);
  await vi.runAllTimersAsync();
  expect(await result).toMatchObject({ success: false, error: expect.stringContaining(code) });
  expect(methods()).toEqual(['GET', 'GET', 'PUT', 'GET']);
});

test('stops waiting when the wizard cancels an accepted create', async () => {
  fetchMock
    .mockResolvedValueOnce(cluster())
    .mockResolvedValueOnce(absent())
    .mockResolvedValueOnce(accepted());
  const controller = new AbortController();
  const result = createManagedNamespace({ ...options, signal: controller.signal });
  await vi.advanceTimersByTimeAsync(0);
  controller.abort(new Error('Wizard closed'));
  expect(await result).toMatchObject({
    success: false,
    error: expect.stringContaining('Wizard closed'),
  });
  expect(methods()).toEqual(['GET', 'GET', 'PUT']);
  expect(vi.getTimerCount()).toBe(0);
});

test('bounds all status reads by one deadline', async () => {
  fetchMock
    .mockResolvedValueOnce(cluster())
    .mockResolvedValueOnce(absent())
    .mockResolvedValueOnce(accepted())
    .mockImplementation(async () => state('Creating'));
  const result = createManagedNamespace({ ...options, timeoutMs: 2500 });
  await vi.advanceTimersByTimeAsync(2500);
  expect(await result).toMatchObject({
    success: false,
    error: expect.stringContaining('timed out'),
  });
  expect(methods()).toEqual(['GET', 'GET', 'PUT', 'GET', 'GET']);
  expect(vi.getTimerCount()).toBe(0);
});

test.each(['poll error', 'timeout', 'cancel'])(
  'resumes an acknowledged create after %s using only GET with a fresh signal and deadline',
  async failure => {
    const onAccepted = vi.fn<(creation: ManagedNamespaceCreation) => void>();
    const controller = new AbortController();
    fetchMock
      .mockResolvedValueOnce(cluster())
      .mockResolvedValueOnce(absent())
      .mockResolvedValueOnce(accepted())
      .mockImplementation(async () =>
        failure === 'poll error'
          ? json({ error: { code: 'AuthorizationFailed' } }, 403)
          : state('Creating')
      );
    const first = createManagedNamespace({
      ...options,
      signal: controller.signal,
      timeoutMs: 2500,
      onAccepted,
    });
    await vi.advanceTimersByTimeAsync(failure === 'cancel' ? 0 : 2500);
    if (failure === 'cancel') controller.abort(new Error('Wizard closed'));
    expect(await first).toMatchObject({ success: false });
    expect(onAccepted).toHaveBeenCalledTimes(1);
    const creation = onAccepted.mock.calls[0][0];
    fetchMock
      .mockReset()
      .mockResolvedValueOnce(absent())
      .mockResolvedValueOnce(state('Creating'))
      .mockResolvedValueOnce(state('Succeeded'));
    const resumed = creation.waitForCompletion({ timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(await resumed).toEqual({ success: true, stdout: '', stderr: '' });
    expect(methods()).toEqual(['GET', 'GET', 'GET']);
    for (const [url] of fetchMock.mock.calls) {
      expect(String(url)).toBe(
        `${options.endpoint}/subscriptions/${options.subscriptionId}/resourceGroups/my%20group/providers/Microsoft.ContainerService/managedClusters/aks/managedNamespaces/project?api-version=2026-01-01`
      );
    }
    expect(vi.getTimerCount()).toBe(0);
  }
);

test('does not expose resumable creation when the PUT is rejected or its outcome is unknown', async () => {
  for (const rejected of [true, false]) {
    const onAccepted = vi.fn();
    fetchMock.mockReset().mockResolvedValueOnce(cluster()).mockResolvedValueOnce(absent());
    if (rejected) fetchMock.mockResolvedValueOnce(json({ error: { code: 'Conflict' } }, 409));
    else fetchMock.mockRejectedValueOnce(new Error('Connection lost'));
    expect(await createManagedNamespace({ ...options, onAccepted })).toMatchObject({
      success: false,
    });
    expect(onAccepted).not.toHaveBeenCalled();
    expect(methods()).toEqual(['GET', 'GET', 'PUT']);
  }
});

test('resumed polling reads current state without replaying the PUT Retry-After delay', async () => {
  const onAccepted = vi.fn<(creation: ManagedNamespaceCreation) => void>();
  fetchMock
    .mockResolvedValueOnce(cluster())
    .mockResolvedValueOnce(absent())
    .mockResolvedValueOnce(new Response(null, { status: 202, headers: { 'Retry-After': '60' } }));
  const first = createManagedNamespace({ ...options, timeoutMs: 2500, onAccepted });
  await vi.advanceTimersByTimeAsync(2500);
  expect(await first).toMatchObject({
    success: false,
    error: expect.stringContaining('timed out'),
  });
  fetchMock.mockReset().mockResolvedValueOnce(state('Succeeded'));
  expect(await onAccepted.mock.calls[0][0].waitForCompletion({ timeoutMs: 2500 })).toEqual({
    success: true,
    stdout: '',
    stderr: '',
  });
  expect(methods()).toEqual(['GET']);
  expect(vi.getTimerCount()).toBe(0);
});

test.each(['Failed', 'Canceled', 'Cancelled'])(
  'resumed creation reports terminal %s without another PUT',
  async terminal => {
    const onAccepted = vi.fn<(creation: ManagedNamespaceCreation) => void>();
    fetchMock
      .mockResolvedValueOnce(cluster())
      .mockResolvedValueOnce(absent())
      .mockResolvedValueOnce(
        new Response(null, {
          status: 202,
          headers: { 'azure-asyncoperation': '/operations/create?api-version=2026-01-01' },
        })
      )
      .mockResolvedValueOnce(json({ error: { code: 'AuthorizationFailed' } }, 403));
    const first = createManagedNamespace({ ...options, onAccepted });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await first).toMatchObject({ success: false });
    fetchMock
      .mockReset()
      .mockResolvedValueOnce(state(terminal))
      .mockResolvedValueOnce(
        json({ error: { code: 'QuotaExceeded', message: 'Namespace quota exceeded' } })
      );
    const resumed = onAccepted.mock.calls[0][0].waitForCompletion();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await resumed).toMatchObject({
      success: false,
      error: expect.stringContaining(terminal.toLowerCase()),
    });
    expect(await resumed).toMatchObject({
      error: expect.stringContaining('QuotaExceeded: Namespace quota exceeded'),
    });
    expect(String(fetchMock.mock.calls[1][0])).toBe(
      `${options.endpoint}/operations/create?api-version=2026-01-01`
    );
    expect(methods()).toEqual(['GET', 'GET']);
  }
);

test('does not write when the parent cluster has no location', async () => {
  fetchMock.mockResolvedValueOnce(json({ properties: {} }));
  expect(await createManagedNamespace(options)).toMatchObject({
    success: false,
    error: expect.stringContaining('location'),
  });
  expect(methods()).toEqual(['GET']);
});

test.each([
  { subscriptionId: '' },
  { subscriptionId: 'not-a-guid' },
  ...['', ' ', '.', '..', '../other', 'bad/name', 'bad\\name'].flatMap(value => [
    { resourceGroup: value },
    { clusterName: value },
  ]),
  ...[
    '',
    '.',
    '..',
    '../other',
    'bad/name',
    'bad\\name',
    'Uppercase',
    '-start',
    'end-',
    'with.dot',
    'a'.repeat(64),
  ].map(namespaceName => ({ namespaceName })),
])('rejects invalid names before CLI or HTTP for creation and status: %j', async invalid => {
  const request = { ...options, ...invalid, credential: undefined, endpoint: undefined };
  expect(await createManagedNamespace(request)).toMatchObject({ success: false });
  await expect(checkNamespaceStatus(request)).rejects.toThrow();
  expect(command).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each(['cpuRequest', 'cpuLimit', 'memoryRequest', 'memoryLimit'] as const)(
  'rejects missing, negative and nonfinite %s before CLI or HTTP',
  async field => {
    for (const value of [undefined, -1, NaN, Infinity]) {
      const request = { ...options, credential: undefined, endpoint: undefined };
      if (value === undefined) Reflect.deleteProperty(request, field);
      else request[field] = value;
      expect(await createManagedNamespace(request)).toMatchObject({
        success: false,
        error: expect.stringContaining(
          'CPU and memory requests and limits must be finite, non-negative numbers'
        ),
      });
    }
    expect(command).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  }
);

test.each(['Failed', 'Canceled', 'Cancelled'])(
  'includes operation diagnostics for %s creation',
  async terminal => {
    fetchMock
      .mockResolvedValueOnce(cluster())
      .mockResolvedValueOnce(absent())
      .mockResolvedValueOnce(
        new Response(null, {
          status: 202,
          headers: { 'azure-asyncoperation': '/operations/create?api-version=2026-01-01' },
        })
      )
      .mockResolvedValueOnce(state(terminal))
      .mockResolvedValueOnce(
        json({
          status: terminal,
          error: { code: 'QuotaExceeded', message: 'Namespace quota exceeded' },
        })
      );
    const result = createManagedNamespace(options);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({
      success: false,
      error: expect.stringContaining('QuotaExceeded: Namespace quota exceeded'),
    });
    expect(String(fetchMock.mock.calls[4][0])).toBe(
      `${options.endpoint}/operations/create?api-version=2026-01-01`
    );
    expect(methods()).toEqual(['GET', 'GET', 'PUT', 'GET', 'GET']);
  }
);

test.each([
  'https://untrusted.example.test/operations/create',
  'https://user:pass@management.example.test/operations/create',
])('does not send credentials to an untrusted diagnostic URL %s', async operation => {
  fetchMock
    .mockResolvedValueOnce(cluster())
    .mockResolvedValueOnce(absent())
    .mockResolvedValueOnce(
      new Response(null, { status: 202, headers: { 'azure-asyncoperation': operation } })
    )
    .mockResolvedValueOnce(state('Failed'));
  const result = createManagedNamespace(options);
  await vi.runAllTimersAsync();
  expect(await result).toMatchObject({
    success: false,
    error: expect.stringContaining('untrusted URL'),
  });
  expect(fetchMock).toHaveBeenCalledTimes(4);
});

test.each([json({ status: 'Failed' }), json({ error: { code: 'AuthorizationFailed' } }, 403)])(
  'keeps the provisioning failure when operation diagnostics are unavailable',
  async diagnostic => {
    fetchMock
      .mockResolvedValueOnce(cluster())
      .mockResolvedValueOnce(absent())
      .mockResolvedValueOnce(
        new Response(null, {
          status: 202,
          headers: { 'azure-asyncoperation': '/operations/create' },
        })
      )
      .mockResolvedValueOnce(state('Failed'))
      .mockResolvedValueOnce(diagnostic);
    const result = createManagedNamespace(options);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({
      success: false,
      error: expect.stringContaining('Namespace provisioning failed'),
    });
  }
);

test.each(['Succeeded', 'Creating', undefined])(
  'does not overwrite an existing namespace with state %s',
  async provisioningState => {
    fetchMock
      .mockResolvedValueOnce(cluster())
      .mockResolvedValueOnce(json({ properties: { provisioningState } }));
    expect(await createManagedNamespace(options)).toMatchObject({
      success: false,
      error: expect.stringContaining('already exists'),
    });
    expect(methods()).toEqual(['GET', 'GET']);
  }
);

test.each([
  ['AuthorizationFailed', 403],
  ['ResourceGroupNotFound', 404],
  ['ParentResourceNotFound', 404],
  ['UnknownError', 404],
] as const)('does not write after a preflight %s error', async (code, status) => {
  fetchMock
    .mockResolvedValueOnce(cluster())
    .mockResolvedValueOnce(json({ error: { code } }, status));
  expect(await createManagedNamespace(options)).toMatchObject({
    success: false,
    error: expect.stringContaining(code),
  });
  expect(methods()).toEqual(['GET', 'GET']);
});

test('rejects Arc before any request', async () => {
  expect(await createManagedNamespace({ ...options, clusterType: 'aksarc' })).toMatchObject({
    success: false,
    error: expect.stringContaining('Arc'),
  });
  expect(fetchMock).not.toHaveBeenCalled();
});

function delayedResponse(response: Response, delay: number, signal?: AbortSignal | null) {
  return new Promise<Response>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      cleanup();
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(response);
    }, delay);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

test.each(['cancel', 'timeout'])('stops operation diagnostic reads on %s', async mode => {
  const controller = new AbortController();
  fetchMock
    .mockResolvedValueOnce(cluster())
    .mockResolvedValueOnce(absent())
    .mockResolvedValueOnce(
      new Response(null, {
        status: 202,
        headers: { 'azure-asyncoperation': '/operations/create', 'retry-after': '0' },
      })
    )
    .mockResolvedValueOnce(state('Failed'))
    .mockImplementation(async (_url, init) =>
      delayedResponse(json({ error: { code: 'Failure' } }), 120_000, init?.signal)
    );
  const result = createManagedNamespace({ ...options, signal: controller.signal, timeoutMs: 2000 });
  await vi.advanceTimersByTimeAsync(100);
  if (mode === 'cancel') controller.abort(new Error('Wizard closed'));
  else await vi.advanceTimersByTimeAsync(1900);
  expect(await result).toMatchObject({
    success: false,
    error: expect.stringContaining(mode === 'cancel' ? 'Wizard closed' : 'timed out'),
  });
  expect(methods()).toEqual(['GET', 'GET', 'PUT', 'GET', 'GET']);
  expect(vi.getTimerCount()).toBe(0);
});

test.each(['cluster', 'preflight', 'PUT', 'poll'])(
  'allows a two-minute %s request under the default five-minute deadline',
  async stage => {
    const responses = [cluster(), absent(), accepted(), state('Succeeded')];
    const slowIndex = ['cluster', 'preflight', 'PUT', 'poll'].indexOf(stage);
    let index = 0;
    fetchMock.mockImplementation(async (_url, init) => {
      const current = index++;
      return delayedResponse(responses[current], current === slowIndex ? 120_000 : 0, init?.signal);
    });
    const result = createManagedNamespace(options);
    await vi.advanceTimersByTimeAsync(125_000);
    expect(await result).toEqual({ success: true, stdout: '', stderr: '' });
    expect(methods()).toEqual(['GET', 'GET', 'PUT', 'GET']);
    expect(vi.getTimerCount()).toBe(0);
  }
);

test('keeps the original deadline across slow cluster, preflight, PUT and poll requests', async () => {
  const responses = [cluster(), absent(), accepted(), state('Succeeded')];
  let index = 0;
  fetchMock.mockImplementation(async (_url, init) =>
    delayedResponse(responses[index++], 90_000, init?.signal)
  );
  const result = createManagedNamespace(options);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(await result).toMatchObject({
    success: false,
    error: expect.stringContaining('timed out'),
  });
  expect(methods()).toEqual(['GET', 'GET', 'PUT', 'GET']);
  expect(vi.getTimerCount()).toBe(0);
});
