// @vitest-environment node
// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { createLiveAksCluster } from '../test/azureLiveAksTestUtils';
import { type AzureLiveAuthBridge, createAzureLiveAuthBridge } from '../test/azureLiveAuthBridge';
import { createLiveManagedNamespace } from '../test/azureLiveKubernetesTestUtils';
import {
  AZURE_LIVE_TEST_TIMEOUT,
  azureLiveEnabled,
  getLiveAzureContext,
  withAzureTestResourceGroup,
} from '../test/azureLiveTestUtils';
import { getAzureCloudEndpoints } from './az-cloud';
import { azRequestRaw } from './az-http';
import {
  getManagedNamespaceResource,
  type ManagedNamespaceResource,
  updateManagedNamespaceResource,
} from './az-managed-namespace-update';
import { getSubscriptionCredential } from './az-token';

describe.runIf(azureLiveEnabled)(
  'managed namespace update REST E2E',
  { timeout: AZURE_LIVE_TEST_TIMEOUT + 30 * 60_000 },
  () => {
    let context: ReturnType<typeof getLiveAzureContext>;
    let bridge: AzureLiveAuthBridge;
    let pendingUpdateObserved = false;

    beforeAll(async () => {
      context = getLiveAzureContext();
      bridge = createAzureLiveAuthBridge(context.subscriptionId);
      vi.stubGlobal('pluginRunCommand', bridge.runCommand);
      const fetch = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await fetch(input, init);
        if (
          init?.method === 'PUT' &&
          String(input).includes('/managedNamespaces/') &&
          (response.status === 202 ||
            response.headers.has('azure-asyncoperation') ||
            response.headers.has('location'))
        ) {
          pendingUpdateObserved = true;
        }
        return response;
      });
      getSubscriptionCredential(context.subscriptionId).clearCache();
      expect((await getAzureCloudEndpoints()).endpoint).toBe('https://management.azure.com');
    }, 70_000);

    afterAll(() => vi.unstubAllGlobals());

    test('reads, updates quotas/labels losslessly, and polls completion on a live managed namespace', async () => {
      await withAzureTestResourceGroup('namespace-update', context, async run => {
        const cluster = await createLiveAksCluster(run);
        const namespaceName = 'rest-e2e-update';
        await createLiveManagedNamespace(cluster, namespaceName, 'Delete');

        const scope = {
          subscriptionId: run.subscriptionId,
          resourceGroup: run.resourceGroup,
          clusterName: cluster.clusterName,
          namespaceName,
        };

        const initial = await getManagedNamespaceResource(scope);
        expect(initial.name).toBe(namespaceName);
        expect(initial.properties.provisioningState).toBe('Succeeded');
        const initialRead = await azRequestRaw<ManagedNamespaceResource>({
          ...context,
          url: initial.id,
          apiVersion: '2026-01-01',
        });
        const initialEtag =
          initialRead.headers.get('etag') ?? initialRead.data?.eTag ?? initial.eTag;
        expect(initialEtag).toBeTruthy();

        const initialQuota = (initial.properties.defaultResourceQuota ?? {}) as Record<
          string,
          string | undefined
        >;
        const nextCpuRequest = initialQuota.cpuRequest === '250m' ? 350 : 250;
        const expectedQuota = { ...initialQuota, cpuRequest: `${nextCpuRequest}m` };
        pendingUpdateObserved = false;

        const quotaUpdated = (await updateManagedNamespaceResource({
          ...scope,
          cpuRequest: nextCpuRequest,
        })) as ManagedNamespaceResource;
        expect(quotaUpdated.properties.provisioningState).toBe('Succeeded');
        expect(quotaUpdated.properties.defaultResourceQuota).toMatchObject(expectedQuota);
        expect(quotaUpdated.tags).toEqual(initial.tags);
        expect(quotaUpdated.properties.labels).toEqual(initial.properties.labels);
        expect(quotaUpdated.properties.annotations).toEqual(initial.properties.annotations);
        expect(quotaUpdated.properties.defaultNetworkPolicy).toEqual(
          initial.properties.defaultNetworkPolicy
        );
        expect(quotaUpdated.properties.adoptionPolicy).toEqual(initial.properties.adoptionPolicy);
        expect(quotaUpdated.properties.deletePolicy).toEqual(initial.properties.deletePolicy);

        const labelAndPolicyUpdated = (await updateManagedNamespaceResource({
          ...scope,
          labels: { 'aks-desktop.io/test': 'updated' },
          ingressPolicy: 'DenyAll',
          egressPolicy: 'DenyAll',
        })) as ManagedNamespaceResource;
        expect(labelAndPolicyUpdated.properties.provisioningState).toBe('Succeeded');
        expect(labelAndPolicyUpdated.properties.defaultResourceQuota).toMatchObject(expectedQuota);
        expect(labelAndPolicyUpdated.tags).toEqual(initial.tags);
        expect(labelAndPolicyUpdated.properties.annotations).toEqual(
          initial.properties.annotations
        );
        expect(labelAndPolicyUpdated.properties.labels).toEqual({
          ...(initial.properties.labels as Record<string, string> | undefined),
          'aks-desktop.io/test': 'updated',
        });
        expect(labelAndPolicyUpdated.properties.defaultNetworkPolicy).toEqual({
          ingress: 'DenyAll',
          egress: 'DenyAll',
        });
        expect(labelAndPolicyUpdated.properties.adoptionPolicy).toEqual(
          initial.properties.adoptionPolicy
        );
        expect(labelAndPolicyUpdated.properties.deletePolicy).toEqual(
          initial.properties.deletePolicy
        );

        const reread = await getManagedNamespaceResource(scope);
        expect(reread.properties.defaultResourceQuota).toEqual(
          labelAndPolicyUpdated.properties.defaultResourceQuota
        );
        expect(reread.tags).toEqual(initial.tags);
        expect(reread.properties.labels).toEqual(labelAndPolicyUpdated.properties.labels);
        expect(reread.properties.annotations).toEqual(initial.properties.annotations);
        expect(reread.properties.defaultNetworkPolicy).toEqual({
          ingress: 'DenyAll',
          egress: 'DenyAll',
        });
        expect(reread.properties.adoptionPolicy).toEqual(initial.properties.adoptionPolicy);
        expect(reread.properties.deletePolicy).toEqual(initial.properties.deletePolicy);
        expect(pendingUpdateObserved).toBe(true);
      });
    });
  }
);
