// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { beforeEach, describe, expect, test, vi } from 'vitest';

// Mock the K8s API. These are declared with vi.hoisted so the vi.mock factory
// (hoisted above imports) can safely reference them.
const {
  mockGet,
  mockPut,
  mockPost,
  mockFactory,
  mockChildPost,
  mockChildPut,
  mockKubernetesPost,
  mockKubernetesPut,
} = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPut: vi.fn(),
  mockPost: vi.fn(),
  mockFactory: vi.fn(),
  mockChildPost: vi.fn(),
  mockChildPut: vi.fn(),
  mockKubernetesPost: vi.fn(),
  mockKubernetesPut: vi.fn(),
}));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: {
    ResourceClasses: {
      Namespace: {
        apiEndpoint: {
          get: (...args: any[]) => mockGet(...args),
          put: (...args: any[]) => mockPut(...args),
          post: (...args: any[]) => mockPost(...args),
        },
      },
    },
  },
}));

vi.mock('@kinvolk/headlamp-plugin/lib/ApiProxy', () => ({
  apiFactoryWithNamespace: (...args: any[]) => mockFactory(...args),
  post: (...args: any[]) => mockKubernetesPost(...args),
  put: (...args: any[]) => mockKubernetesPut(...args),
}));

const mockUpdateManagedNamespace = vi.hoisted(() => vi.fn());
vi.mock('../azure/az-namespaces', () => ({
  updateManagedNamespace: mockUpdateManagedNamespace,
}));

import {
  applyNamespaceManifest,
  applyProjectLabels,
  fetchNamespaceData,
} from '../kubernetes/namespaceUtils';

/**
 * Helper: creates a mockGet implementation that calls the success callback
 * asynchronously (via queueMicrotask) so that cancelFn is assigned before
 * the callback accesses it — matching real Headlamp API behaviour.
 */
function mockGetSuccess(response: any, mockCancel: ReturnType<typeof vi.fn> = vi.fn()) {
  mockGet.mockImplementation((_name: string, successCb: (ns: any) => void) => {
    const cancelPromise = Promise.resolve(mockCancel);
    queueMicrotask(() => successCb(response));
    return cancelPromise;
  });
  return mockCancel;
}

function mockGetError(error: any, mockCancel: ReturnType<typeof vi.fn> = vi.fn()) {
  mockGet.mockImplementation(
    (_name: string, _successCb: (ns: any) => void, errorCb: (err: any) => void) => {
      const cancelPromise = Promise.resolve(mockCancel);
      queueMicrotask(() => errorCb(error));
      return cancelPromise;
    }
  );
  return mockCancel;
}

describe('fetchNamespaceData', () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockPut.mockReset();
  });

  test('resolves with namespace data', async () => {
    const mockNs = { metadata: { name: 'test-ns', labels: {} } };
    mockGetSuccess(mockNs);

    const result = await fetchNamespaceData('test-ns', 'test-cluster');

    expect(result).toEqual(mockNs);
    expect(mockGet).toHaveBeenCalledWith(
      'test-ns',
      expect.any(Function),
      expect.any(Function),
      {},
      'test-cluster'
    );
  });

  test('calls cancel function on success', async () => {
    const mockCancel = mockGetSuccess({ metadata: {} });

    await fetchNamespaceData('test-ns', 'test-cluster');

    // Wait for the cancelFn.then to resolve
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockCancel).toHaveBeenCalled();
  });

  test('rejects with error on failure', async () => {
    mockGetError('Not found');

    await expect(fetchNamespaceData('missing-ns', 'test-cluster')).rejects.toThrow(
      'Failed to fetch namespace: Not found'
    );
  });

  test('calls cancel function on error', async () => {
    const mockCancel = mockGetError('Not found');

    try {
      await fetchNamespaceData('missing-ns', 'test-cluster');
    } catch {
      // Expected
    }

    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockCancel).toHaveBeenCalled();
  });
});

describe('applyNamespaceManifest', () => {
  beforeEach(() => {
    mockPost.mockReset();
    mockFactory.mockReset().mockReturnValue({
      post: (...args: any[]) => mockChildPost(...args),
      put: (...args: any[]) => mockChildPut(...args),
    });
    mockChildPost.mockReset();
    mockChildPut.mockReset();
    mockKubernetesPost.mockReset();
    mockKubernetesPut.mockReset();
  });

  const baseOptions = {
    namespaceName: 'my-project',
    cpuRequest: 2000,
    cpuLimit: 4000,
    memoryRequest: 4096,
    memoryLimit: 8192,
    ingressPolicy: 'AllowSameNamespace' as const,
    egressPolicy: 'AllowAll' as const,
    labels: { 'headlamp.dev/project-id': 'my-project' },
    userAssignments: [
      { objectId: '11111111-1111-1111-1111-111111111111', upn: 'ada@contoso.com', role: 'Admin' },
    ],
  };

  test('creates the Namespace create-only, then applies its children', async () => {
    // `apply` is create-or-update, which would adopt someone else's namespace and
    // stamp it with this project's labels if the wizard's pre-check lost a race.
    mockKubernetesPost.mockResolvedValue({});

    const result = await applyNamespaceManifest('arc-cluster', baseOptions);

    expect(result).toEqual({ success: true });
    expect(mockKubernetesPost).toHaveBeenCalledTimes(4);
    expect(mockKubernetesPost.mock.calls[0][1].kind).toBe('Namespace');
    expect(mockKubernetesPost.mock.calls[0][3]).toMatchObject({
      cluster: 'arc-cluster',
      signal: expect.any(AbortSignal),
    });

    const appliedKinds = mockKubernetesPost.mock.calls.slice(1).map(call => call[1].kind);
    expect(appliedKinds).toEqual(['ResourceQuota', 'NetworkPolicy', 'RoleBinding']);
    expect(mockKubernetesPost.mock.calls.slice(1).map(call => call[0])).toEqual([
      '/api/v1/namespaces/my-project/resourcequotas',
      '/apis/networking.k8s.io/v1/namespaces/my-project/networkpolicies',
      '/apis/rbac.authorization.k8s.io/v1/namespaces/my-project/rolebindings',
    ]);
    for (const call of mockKubernetesPost.mock.calls) {
      expect(call[3]).toMatchObject({
        cluster: 'arc-cluster',
        signal: expect.any(AbortSignal),
      });
    }
  });

  test('does not apply stale RoleBindings after cancellation during namespace creation', async () => {
    const controller = new AbortController();
    mockKubernetesPost.mockImplementationOnce(async () => {
      controller.abort(new Error('Selected tenant changed'));
      return {};
    });

    const result = await applyNamespaceManifest('arc-cluster', {
      ...baseOptions,
      signal: controller.signal,
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Selected tenant changed');
    expect(mockKubernetesPost).toHaveBeenCalledTimes(1);
    expect(mockKubernetesPut).not.toHaveBeenCalled();
  });

  test('clears the timeout when cancellation is already pending', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    controller.abort(new Error('Selected tenant changed'));

    const result = await applyNamespaceManifest('arc-cluster', {
      ...baseOptions,
      signal: controller.signal,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Selected tenant changed');
    expect(mockKubernetesPost).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  test('times out a Kubernetes write without an external signal', async () => {
    vi.useFakeTimers();
    mockKubernetesPost.mockReturnValue(new Promise(() => {}));

    const applying = applyNamespaceManifest('arc-cluster', {
      ...baseOptions,
      userAssignments: [],
    });
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(applying).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining('Kubernetes request timed out'),
    });
    vi.useRealTimers();
  });

  test('rejects a write whose kubeconfig resolution completes after cancellation', async () => {
    const controller = new AbortController();
    let finishNamespaceWrite!: () => void;
    mockKubernetesPost.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishNamespaceWrite = () => resolve({});
        })
    );
    const applying = applyNamespaceManifest('arc-cluster', {
      ...baseOptions,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(mockKubernetesPost).toHaveBeenCalledTimes(1));
    controller.abort(new Error('Selected tenant changed'));
    const result = await applying;

    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining('Selected tenant changed'),
    });
    expect(mockKubernetesPost.mock.calls[0][3].signal).toBeInstanceOf(AbortSignal);
    expect(mockKubernetesPost.mock.calls[0][3].signal).not.toBe(controller.signal);
    expect(mockKubernetesPost).toHaveBeenCalledTimes(1);
    expect(mockKubernetesPut).not.toHaveBeenCalled();
    finishNamespaceWrite();
  });

  test('does not retry a conflicted write after cancellation', async () => {
    const controller = new AbortController();
    mockKubernetesPost.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
      controller.abort(new Error('Selected tenant changed'));
      throw { status: 409 };
    });
    const result = await applyNamespaceManifest('arc-cluster', {
      ...baseOptions,
      signal: controller.signal,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Selected tenant changed');
    expect(mockKubernetesPut).not.toHaveBeenCalled();
  });

  test('reports the collision when the namespace already exists', async () => {
    mockKubernetesPost.mockRejectedValue(new Error('namespaces "my-project" already exists'));

    const result = await applyNamespaceManifest('arc-cluster', baseOptions);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Namespace');
    // Nothing is applied into a namespace we do not own.
    expect(mockKubernetesPost).toHaveBeenCalledTimes(1);
    expect(mockKubernetesPut).not.toHaveBeenCalled();
  });

  test('fails fast and reports the failing kind on error', async () => {
    // Namespace succeeds, ResourceQuota rejects.
    mockKubernetesPost.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('quota exceeded'));

    const result = await applyNamespaceManifest('arc-cluster', baseOptions);

    expect(result.success).toBe(false);
    expect(result.error).toContain('ResourceQuota');
    expect(result.error).toContain('quota exceeded');
    // Stopped after the failure — NetworkPolicy/RoleBinding were not attempted.
    // Only one apply: the Namespace is created through the endpoint, not applied.
    expect(mockKubernetesPost).toHaveBeenCalledTimes(2);
  });
});

describe('applyProjectLabels', () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockPut.mockReset();
    mockKubernetesPut.mockReset();
    mockUpdateManagedNamespace.mockReset();
  });

  describe('managed namespaces (via the shared ARM update helper)', () => {
    const managedOptions = {
      namespaceName: 'test-ns',
      clusterName: 'test-cluster',
      subscriptionId: 'sub-123',
      resourceGroup: 'rg-test',
    };

    test('passes only four label overrides and scope, delegating existing-state merging to the helper', async () => {
      const currentState = {
        id: '/subscriptions/sub-123/resourceGroups/rg-test/providers/Microsoft.ContainerService/managedClusters/test-cluster/managedNamespaces/test-ns',
        properties: {
          labels: {
            'existing-label': 'keep',
            'headlamp.dev/project-id': 'test-ns',
            'headlamp.dev/project-managed-by': 'aks-desktop',
            'aks-desktop/project-subscription': 'sub-123',
            'aks-desktop/project-resource-group': 'rg-test',
          },
          annotations: { owner: 'team-a' },
          defaultResourceQuota: { cpuRequest: '500m', memoryLimit: '512Mi' },
          defaultNetworkPolicy: { ingress: 'DenyAll', egress: 'AllowAll' },
        },
      };
      mockUpdateManagedNamespace.mockResolvedValue(currentState);

      await expect(applyProjectLabels(managedOptions)).resolves.toBeUndefined();

      expect(mockUpdateManagedNamespace).toHaveBeenCalledTimes(1);
      expect(mockUpdateManagedNamespace).toHaveBeenCalledWith({
        ...managedOptions,
        labels: {
          'headlamp.dev/project-id': 'test-ns',
          'headlamp.dev/project-managed-by': 'aks-desktop',
          'aks-desktop/project-subscription': 'sub-123',
          'aks-desktop/project-resource-group': 'rg-test',
        },
      });
      // No replacement state, quota/policy defaults or noWait opt-out is supplied.
      // The helper owns the GET and label merge; the caller must not duplicate it.
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockPut).not.toHaveBeenCalled();
    });

    test('waits for the shared helper to finish before completing conversion', async () => {
      let finishUpdate!: (value: object) => void;
      mockUpdateManagedNamespace.mockReturnValue(
        new Promise(resolve => {
          finishUpdate = resolve;
        })
      );
      const completed = vi.fn();
      const applying = applyProjectLabels(managedOptions).then(completed);

      expect(mockUpdateManagedNamespace).toHaveBeenCalledTimes(1);
      await Promise.resolve();
      expect(completed).not.toHaveBeenCalled();

      finishUpdate({ properties: { provisioningState: 'Succeeded' } });
      await applying;
      expect(completed).toHaveBeenCalledTimes(1);
    });

    test.each([
      'GET failed: HTTP 403 Forbidden',
      'PUT failed: HTTP 409 Conflict',
      'Operation failed: terminal provisioning failure',
    ])('propagates helper failure unchanged: %s', async message => {
      const error = new Error(message);
      mockUpdateManagedNamespace.mockRejectedValue(error);

      await expect(applyProjectLabels(managedOptions)).rejects.toBe(error);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockPut).not.toHaveBeenCalled();
    });
  });

  describe('regular namespaces (via K8s API)', () => {
    test.each([
      { subscriptionId: '', resourceGroup: '' },
      { subscriptionId: 'sub-123', resourceGroup: '' },
      { subscriptionId: '', resourceGroup: 'rg-test' },
    ])('preserves the full K8s object when Azure scope is incomplete: %j', async scope => {
      const existingNs = {
        apiVersion: 'v1',
        kind: 'Namespace',
        metadata: {
          name: 'test-ns',
          labels: { 'existing-label': 'value', 'headlamp.dev/project-id': 'old-project' },
          annotations: { owner: 'team-a' },
          resourceVersion: '12345',
          uid: 'namespace-uid',
        },
        spec: { finalizers: ['kubernetes'] },
        status: { phase: 'Active' },
      };
      mockGetSuccess(existingNs);
      mockKubernetesPut.mockResolvedValue({});

      await applyProjectLabels({
        namespaceName: 'test-ns',
        clusterName: 'test-cluster',
        ...scope,
      });

      expect(mockKubernetesPut).toHaveBeenCalledTimes(1);
      expect(mockGet).toHaveBeenCalledTimes(1);
      expect(mockKubernetesPut).toHaveBeenCalledWith(
        '/api/v1/namespaces/test-ns',
        {
          ...existingNs,
          metadata: {
            ...existingNs.metadata,
            labels: {
              'existing-label': 'value',
              'headlamp.dev/project-id': 'test-ns',
              'headlamp.dev/project-managed-by': 'aks-desktop',
            },
          },
        },
        true,
        { cluster: 'test-cluster', signal: expect.any(AbortSignal) }
      );
      expect(existingNs.metadata.labels['headlamp.dev/project-id']).toBe('old-project');
      const updatedLabels = mockKubernetesPut.mock.calls[0][1].metadata.labels;
      expect(updatedLabels['existing-label']).toBe('value');
      expect(updatedLabels['headlamp.dev/project-id']).toBe('test-ns');
      expect(updatedLabels['headlamp.dev/project-managed-by']).toBe('aks-desktop');
      expect(updatedLabels).not.toHaveProperty('aks-desktop/project-subscription');
      expect(updatedLabels).not.toHaveProperty('aks-desktop/project-resource-group');
      expect(mockKubernetesPut.mock.calls[0][3].cluster).toBe('test-cluster');

      expect(mockUpdateManagedNamespace).not.toHaveBeenCalled();
    });

    test('handles namespace with no existing labels', async () => {
      const existingNs = {
        metadata: { name: 'test-ns' },
      };
      mockGetSuccess(existingNs);
      mockKubernetesPut.mockResolvedValue({});

      await applyProjectLabels({
        namespaceName: 'test-ns',
        clusterName: 'test-cluster',
        subscriptionId: '',
        resourceGroup: '',
      });

      const updatedLabels = mockKubernetesPut.mock.calls[0][1].metadata.labels;
      expect(updatedLabels['headlamp.dev/project-id']).toBe('test-ns');
      expect(updatedLabels['headlamp.dev/project-managed-by']).toBe('aks-desktop');
    });

    test('throws when fetch fails', async () => {
      mockGetError('Namespace not found');

      await expect(
        applyProjectLabels({
          namespaceName: 'missing-ns',
          clusterName: 'test-cluster',
          subscriptionId: '',
          resourceGroup: '',
        })
      ).rejects.toThrow('Failed to fetch namespace');
    });

    test('throws when put fails', async () => {
      const existingNs = { metadata: { name: 'test-ns', labels: {} } };
      mockGetSuccess(existingNs);
      mockKubernetesPut.mockRejectedValue(new Error('Forbidden'));

      await expect(
        applyProjectLabels({
          namespaceName: 'test-ns',
          clusterName: 'test-cluster',
          subscriptionId: '',
          resourceGroup: '',
        })
      ).rejects.toThrow('Forbidden');
    });
  });
});
