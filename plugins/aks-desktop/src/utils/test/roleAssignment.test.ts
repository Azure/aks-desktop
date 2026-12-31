// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// Mock az-cli functions
const mockCreateNamespaceRoleAssignment = vi.fn();
const mockVerifyNamespaceAccess = vi.fn();

vi.mock('../azure/az-namespace-access', () => ({
  createNamespaceRoleAssignment: (...args: any[]) => mockCreateNamespaceRoleAssignment(...args),
  verifyNamespaceAccess: (...args: any[]) => mockVerifyNamespaceAccess(...args),
}));

// Mock types
vi.mock('../../components/CreateAKSProject/types', () => ({
  mapUIRoleToAzureRole: (role: string) => {
    const map: Record<string, string> = {
      Admin: 'Azure Kubernetes Service RBAC Admin',
      Writer: 'Azure Kubernetes Service RBAC Writer',
      Reader: 'Azure Kubernetes Service RBAC Reader',
    };
    return map[role] || role;
  },
}));

import { assignRolesToNamespace } from '../azure/roleAssignment';

afterEach(() => vi.unstubAllGlobals());

/** Simple interpolation that mimics i18next `t()` for test assertions. */
const mockT = (key: string, opts?: Record<string, any>) => {
  if (!opts) return key;
  return Object.entries(opts).reduce(
    (str, [k, v]) => str.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v)),
    key
  );
};

const baseOptions = {
  clusterName: 'test-cluster',
  resourceGroup: 'test-rg',
  namespaceName: 'test-ns',
  subscriptionId: 'test-sub-id',
  t: mockT,
};

const testObjectId1 = '00000000-1111-2222-3333-444444444444';
const testObjectId2 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

describe('assignRolesToNamespace', () => {
  beforeEach(() => {
    mockCreateNamespaceRoleAssignment.mockReset();
    mockVerifyNamespaceAccess.mockReset();
  });

  test('does not substitute an unresolved UPN for an object ID before Azure writes', async () => {
    const result = await assignRolesToNamespace({
      ...baseOptions,
      assignments: [{ objectId: '', upn: 'alice@contoso.com', role: 'Writer' }],
    });

    expect(result.success).toBe(true);
    expect(result.results).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
    expect(mockCreateNamespaceRoleAssignment).not.toHaveBeenCalled();
    expect(mockVerifyNamespaceAccess).not.toHaveBeenCalled();
  });

  test('uses identity fallback text when no assignments and no translator are provided', async () => {
    const onProgress = vi.fn();
    const result = await assignRolesToNamespace({
      clusterName: 'test-cluster',
      resourceGroup: 'test-rg',
      namespaceName: 'test-ns',
      subscriptionId: 'test-sub-id',
      assignments: [],
      onProgress,
    });

    expect(result).toEqual({ success: true, results: [], errors: [] });
    expect(onProgress).toHaveBeenCalledWith('No user assignments to process...');
  });

  test.each([
    {
      uiRole: 'Reader',
      azureRole: 'Azure Kubernetes Service RBAC Reader',
      extraRoles: [],
      forbiddenRoles: ['Azure Kubernetes Service Namespace Contributor'],
    },
    {
      uiRole: 'Writer',
      azureRole: 'Azure Kubernetes Service RBAC Writer',
      extraRoles: [],
      forbiddenRoles: ['Azure Kubernetes Service Namespace Contributor'],
    },
    {
      uiRole: 'Admin',
      azureRole: 'Azure Kubernetes Service RBAC Admin',
      extraRoles: ['Azure Kubernetes Service Namespace Contributor'],
      forbiddenRoles: [],
    },
  ])(
    'assigns the correct namespace role matrix for $uiRole',
    async ({ uiRole, azureRole, extraRoles, forbiddenRoles }) => {
      mockCreateNamespaceRoleAssignment.mockResolvedValue({ success: true });
      mockVerifyNamespaceAccess.mockResolvedValue({ success: true, hasAccess: true });

      const result = await assignRolesToNamespace({
        ...baseOptions,
        assignments: [
          {
            objectId: testObjectId1,
            upn: 'guest_example.com#EXT#@contoso.onmicrosoft.com',
            role: uiRole,
          },
        ],
      });

      expect(result.success).toBe(true);
      expect(result.results).toHaveLength(1);
      expect(result.errors).toHaveLength(0);

      const expectedRoles = [azureRole, 'Azure Kubernetes Service Namespace User', ...extraRoles];
      expect(mockCreateNamespaceRoleAssignment).toHaveBeenCalledTimes(expectedRoles.length);
      expect(mockCreateNamespaceRoleAssignment.mock.calls.map(([options]) => options.role)).toEqual(
        expectedRoles
      );

      expect(mockVerifyNamespaceAccess).toHaveBeenCalledTimes(1);
      expect(mockVerifyNamespaceAccess).toHaveBeenCalledWith(
        expect.objectContaining({
          assigneeObjectId: testObjectId1,
          expectedRoles,
          forbiddenRoles,
        })
      );
    }
  );

  test('cancels the real namespace lookup before it can start a stale role write', async () => {
    const { createNamespaceRoleAssignment } = await vi.importActual<
      typeof import('../azure/az-namespace-access')
    >('../azure/az-namespace-access');
    const subscription = '11111111-2222-3333-4444-555555555555';
    const namespaceId = `/subscriptions/${subscription}/resourceGroups/test-rg/providers/Microsoft.ContainerService/managedClusters/test-cluster/managedNamespaces/test-ns`;
    const controller = new AbortController();
    let completeLookup!: (response: Response) => void;
    const fetch = vi
      .fn()
      .mockReturnValueOnce(new Promise<Response>(resolve => (completeLookup = resolve)));
    fetch.mockImplementation(
      async (_url: string, request: RequestInit) =>
        new Response(
          JSON.stringify(
            request.method === 'PUT'
              ? { properties: JSON.parse(String(request.body)).properties }
              : {
                  value: [
                    {
                      id: `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`,
                      properties: { roleName: 'Azure Kubernetes Service RBAC Reader' },
                    },
                  ],
                }
          )
        )
    );
    vi.stubGlobal('fetch', fetch);
    mockCreateNamespaceRoleAssignment.mockImplementation(
      (options: Parameters<typeof createNamespaceRoleAssignment>[0]) =>
        createNamespaceRoleAssignment({
          ...options,
          endpoint: 'https://management.azure.com',
          audience: 'https://management.azure.com/.default',
          credential: {
            getToken: async () => ({
              token: 'offline-test-token',
              expiresOnTimestamp: Date.now() + 3600_000,
            }),
          },
        })
    );
    const pending = assignRolesToNamespace({
      ...baseOptions,
      subscriptionId: subscription,
      signal: controller.signal,
      assignments: [{ objectId: testObjectId1, role: 'Reader' }],
    });
    const rejected = expect(pending).rejects.toThrow('Selected tenant changed');
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    controller.abort(new Error('Selected tenant changed'));
    completeLookup(new Response(JSON.stringify({ id: namespaceId })));
    await rejected;
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1].method).toBe('GET');
    expect(mockVerifyNamespaceAccess).not.toHaveBeenCalled();
  });

  test.each([true, false])(
    'cancellation during the final verification cannot resolve a batch (verification success=%s)',
    async success => {
      const controller = new AbortController();
      let complete!: (result: { success: boolean; hasAccess: boolean }) => void;
      mockCreateNamespaceRoleAssignment.mockResolvedValue({ success: true });
      mockVerifyNamespaceAccess.mockReturnValue(new Promise(resolve => (complete = resolve)));
      const pending = assignRolesToNamespace({
        ...baseOptions,
        signal: controller.signal,
        assignments: [{ objectId: testObjectId1, role: 'Reader' }],
      });
      const rejected = expect(pending).rejects.toThrow('Selected tenant changed');
      await vi.waitFor(() => expect(mockVerifyNamespaceAccess).toHaveBeenCalledOnce());
      controller.abort(new Error('Selected tenant changed'));
      complete({ success, hasAccess: success });
      await rejected;
      expect(mockVerifyNamespaceAccess).toHaveBeenCalledWith(
        expect.objectContaining({ signal: controller.signal })
      );
      expect(mockCreateNamespaceRoleAssignment).toHaveBeenCalledTimes(2);
    }
  );

  test('cancels the real final namespace lookup before it can read role assignments', async () => {
    const { verifyNamespaceAccess } = await vi.importActual<
      typeof import('../azure/az-namespace-access')
    >('../azure/az-namespace-access');
    const subscriptionId = '11111111-2222-3333-4444-555555555555';
    const controller = new AbortController();
    let complete!: (response: Response) => void;
    const fetch = vi
      .fn()
      .mockReturnValueOnce(new Promise<Response>(resolve => (complete = resolve)))
      .mockResolvedValue(new Response(JSON.stringify({ value: [] })));
    vi.stubGlobal('fetch', fetch);
    mockCreateNamespaceRoleAssignment.mockResolvedValue({ success: true });
    mockVerifyNamespaceAccess.mockImplementation(
      (options: Parameters<typeof verifyNamespaceAccess>[0]) =>
        verifyNamespaceAccess({
          ...options,
          endpoint: 'https://management.azure.com',
          audience: 'https://management.azure.com/.default',
          credential: {
            getToken: async () => ({
              token: 'offline-token',
              expiresOnTimestamp: Date.now() + 3600_000,
            }),
          },
        })
    );
    const pending = assignRolesToNamespace({
      ...baseOptions,
      subscriptionId,
      signal: controller.signal,
      assignments: [{ objectId: testObjectId1, role: 'Reader' }],
    });
    const rejected = expect(pending).rejects.toThrow('Selected tenant changed');
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    controller.abort(new Error('Selected tenant changed'));
    complete(
      new Response(
        JSON.stringify({
          id: `/subscriptions/${subscriptionId}/resourceGroups/test-rg/providers/Microsoft.ContainerService/managedClusters/test-cluster/managedNamespaces/test-ns`,
        })
      )
    );
    await rejected;
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1].method).toBe('GET');
  });

  test('handles multiple users', async () => {
    mockCreateNamespaceRoleAssignment.mockResolvedValue({ success: true });
    mockVerifyNamespaceAccess.mockResolvedValue({ success: true, hasAccess: true });

    const result = await assignRolesToNamespace({
      ...baseOptions,
      assignments: [
        { objectId: testObjectId1, role: 'Admin' },
        { objectId: testObjectId2, role: 'Reader' },
      ],
    });

    expect(result.success).toBe(true);
    expect(result.results).toHaveLength(2);
    expect(result.errors).toHaveLength(0);
    expect(mockCreateNamespaceRoleAssignment).toHaveBeenCalledTimes(5);
    expect(mockVerifyNamespaceAccess).toHaveBeenCalledTimes(2);
  });

  test('reports error when role assignment fails', async () => {
    mockCreateNamespaceRoleAssignment.mockResolvedValue({
      success: false,
      stderr: 'Permission denied',
    });

    const result = await assignRolesToNamespace({
      ...baseOptions,
      assignments: [{ objectId: testObjectId1, role: 'Writer' }],
    });

    expect(result.success).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(testObjectId1);
    expect(result.errors[0]).toContain('Permission denied');
    // Should not attempt verification when role assignment fails
    expect(mockVerifyNamespaceAccess).not.toHaveBeenCalled();
  });

  test('uses a role assignment error when stderr is absent', async () => {
    mockCreateNamespaceRoleAssignment.mockResolvedValue({
      success: false,
      error: 'Role definition is unavailable',
    });

    const result = await assignRolesToNamespace({
      ...baseOptions,
      assignments: [{ objectId: testObjectId1, role: 'Reader' }],
    });

    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain('Role definition is unavailable');
  });

  test('uses the generic role failure when no detail is returned', async () => {
    mockCreateNamespaceRoleAssignment.mockResolvedValue({ success: false });

    const result = await assignRolesToNamespace({
      ...baseOptions,
      assignments: [{ objectId: testObjectId1, role: 'Reader' }],
    });

    expect(result.errors[0]).toContain('Unknown error');
  });

  test('reports error when access verification fails', async () => {
    mockCreateNamespaceRoleAssignment.mockResolvedValue({ success: true });
    mockVerifyNamespaceAccess.mockResolvedValue({ success: true, hasAccess: false });

    const result = await assignRolesToNamespace({
      ...baseOptions,
      assignments: [{ objectId: testObjectId1, role: 'Writer' }],
    });

    expect(result.success).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('does not have the expected access');
  });

  test('retains a verification error returned without access status', async () => {
    mockCreateNamespaceRoleAssignment.mockResolvedValue({ success: true });
    mockVerifyNamespaceAccess.mockResolvedValue({
      success: false,
      hasAccess: false,
      error: '',
    });

    const result = await assignRolesToNamespace({
      ...baseOptions,
      assignments: [{ objectId: testObjectId1, role: 'Reader' }],
    });

    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain('Verification failed');
  });

  test('handles partial failure across multiple users', async () => {
    let callCount = 0;
    mockCreateNamespaceRoleAssignment.mockImplementation(() => {
      callCount++;
      // Fail the first role of the second user.
      if (callCount > 2) {
        return Promise.resolve({ success: false, stderr: 'Conflict' });
      }
      return Promise.resolve({ success: true });
    });
    mockVerifyNamespaceAccess.mockResolvedValue({ success: true, hasAccess: true });

    const result = await assignRolesToNamespace({
      ...baseOptions,
      assignments: [
        { objectId: testObjectId1, role: 'Writer' },
        { objectId: testObjectId2, role: 'Reader' },
      ],
    });

    expect(result.success).toBe(false);
    expect(result.results).toHaveLength(1); // user1 succeeded
    expect(result.errors).toHaveLength(1); // user2 failed
    expect(result.errors[0]).toContain(testObjectId2);
  });

  test('calls onProgress callback', async () => {
    mockCreateNamespaceRoleAssignment.mockResolvedValue({ success: true });
    mockVerifyNamespaceAccess.mockResolvedValue({ success: true, hasAccess: true });
    const onProgress = vi.fn();

    await assignRolesToNamespace({
      ...baseOptions,
      assignments: [{ objectId: testObjectId1, role: 'Writer' }],
      onProgress,
    });

    expect(onProgress).toHaveBeenCalled();
    expect(onProgress).toHaveBeenCalledWith(expect.stringContaining(testObjectId1));
  });

  test('handles thrown exceptions from role assignment', async () => {
    mockCreateNamespaceRoleAssignment.mockRejectedValue(new Error('Network error'));

    const result = await assignRolesToNamespace({
      ...baseOptions,
      assignments: [{ objectId: testObjectId1, role: 'Writer' }],
    });

    expect(result.success).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('Network error');
  });

  test('reports non-Error role assignment throws without losing the batch result', async () => {
    mockCreateNamespaceRoleAssignment.mockRejectedValue('network unavailable');

    const result = await assignRolesToNamespace({
      ...baseOptions,
      assignments: [{ objectId: testObjectId1, role: 'Reader' }],
    });

    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain('network unavailable');
  });

  test('filters out empty objectId assignments', async () => {
    mockCreateNamespaceRoleAssignment.mockResolvedValue({ success: true });
    mockVerifyNamespaceAccess.mockResolvedValue({ success: true, hasAccess: true });

    const result = await assignRolesToNamespace({
      ...baseOptions,
      assignments: [
        { objectId: '', role: 'Writer' },
        { objectId: '  ', role: 'Reader' },
        { objectId: testObjectId1, role: 'Admin' },
      ],
    });

    expect(result.success).toBe(true);
    expect(result.results).toHaveLength(1);
    expect(mockCreateNamespaceRoleAssignment).toHaveBeenCalledTimes(3);
  });

  test('uses fallback interpolation when t is not provided', async () => {
    mockCreateNamespaceRoleAssignment.mockResolvedValue({ success: true });
    mockVerifyNamespaceAccess.mockResolvedValue({ success: true, hasAccess: true });
    const onProgress = vi.fn();

    await assignRolesToNamespace({
      clusterName: 'test-cluster',
      resourceGroup: 'test-rg',
      namespaceName: 'test-ns',
      subscriptionId: 'test-sub-id',
      // Note: no `t` provided — uses fallback
      assignments: [{ objectId: testObjectId1, role: 'Writer' }],
      onProgress,
    });

    // Verify that interpolation placeholders were resolved, not left as raw {{...}}
    const progressMessages = onProgress.mock.calls.map(c => c[0]);
    const hasRawPlaceholder = progressMessages.some(msg => /\{\{/.test(msg));
    expect(hasRawPlaceholder).toBe(false);
    expect(progressMessages.some(msg => msg.includes(testObjectId1))).toBe(true);
  });

  test('passes objectId directly to role assignment', async () => {
    mockCreateNamespaceRoleAssignment.mockResolvedValue({ success: true });
    mockVerifyNamespaceAccess.mockResolvedValue({ success: true, hasAccess: true });

    await assignRolesToNamespace({
      ...baseOptions,
      assignments: [{ objectId: testObjectId1, role: 'Admin' }],
    });

    expect(mockCreateNamespaceRoleAssignment).toHaveBeenCalledTimes(3);
    expect(mockCreateNamespaceRoleAssignment).toHaveBeenCalledWith(
      expect.objectContaining({ assigneeObjectId: testObjectId1 })
    );
  });
});
