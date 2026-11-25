// @vitest-environment node
// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { createLiveAksCluster, waitForLiveAksCluster } from '../test/azureLiveAksTestUtils';
import { type AzureLiveAuthBridge, createAzureLiveAuthBridge } from '../test/azureLiveAuthBridge';
import {
  AZURE_LIVE_TEST_TIMEOUT,
  azureLiveEnabled,
  getLiveAzureContext,
  withAzureTestResourceGroup,
} from '../test/azureLiveTestUtils';
import { getAzureCloudEndpoints } from './az-cloud';
import {
  buildClusterPutBody,
  type ManagedClusterResource,
  requireClusterETag,
} from './az-cluster-update';
import { azListAll, azRequest, azRequestRaw } from './az-http';
import { enableClusterAddonsViaRest } from './az-prometheus-provisioning';
import { getSubscriptionCredential } from './az-token';

interface LiveCluster extends ManagedClusterResource {
  id?: string;
  eTag?: string;
  location: string;
  tags?: Record<string, string>;
  identity?: { type?: string; principalId?: string };
  properties: {
    kubernetesVersion?: string;
    dnsPrefix?: string;
    enableRBAC?: boolean;
    aadProfile?: unknown;
    networkProfile?: { networkPlugin?: string; networkPluginMode?: string; serviceCidr?: string };
    oidcIssuerProfile?: { enabled?: boolean; issuerURL?: string };
    securityProfile?: unknown;
    agentPoolProfiles?: Array<{ name: string; count?: number; vmSize?: string }>;
    azureMonitorProfile?: { metrics?: { enabled?: boolean } };
    workloadAutoScalerProfile?: {
      keda?: { enabled?: boolean };
      verticalPodAutoscaler?: { enabled?: boolean };
    };
  };
}

function preservedConfiguration(cluster: LiveCluster) {
  const { properties } = cluster;
  return {
    tags: cluster.tags,
    identity: cluster.identity,
    kubernetesVersion: properties.kubernetesVersion,
    dnsPrefix: properties.dnsPrefix,
    enableRBAC: properties.enableRBAC,
    aadProfile: properties.aadProfile,
    networkPlugin: properties.networkProfile?.networkPlugin,
    networkPluginMode: properties.networkProfile?.networkPluginMode,
    serviceCidr: properties.networkProfile?.serviceCidr,
    oidcIssuerProfile: properties.oidcIssuerProfile,
    securityProfile: properties.securityProfile,
    pools: properties.agentPoolProfiles?.map(({ name, count, vmSize }) => ({
      name,
      count,
      vmSize,
    })),
  };
}

describe.runIf(azureLiveEnabled)(
  'managed Prometheus provisioning REST E2E',
  { timeout: AZURE_LIVE_TEST_TIMEOUT + 30 * 60_000 },
  () => {
    let context: ReturnType<typeof getLiveAzureContext>;
    let bridge: AzureLiveAuthBridge;

    beforeAll(async () => {
      context = getLiveAzureContext();
      bridge = createAzureLiveAuthBridge(context.subscriptionId);
      vi.stubGlobal('pluginRunCommand', bridge.runCommand);
      getSubscriptionCredential(context.subscriptionId).clearCache();
      expect((await getAzureCloudEndpoints()).endpoint).toBe('https://management.azure.com');
    }, 70_000);

    afterAll(() => vi.unstubAllGlobals());

    test('enables KEDA and VPA separately, preserves configuration and rejects a stale ETag', async () => {
      await withAzureTestResourceGroup('autoscalers', context, async run => {
        const cluster = await createLiveAksCluster(run);
        const request = {
          ...run,
          url: `${run.resourceGroupId}/providers/Microsoft.ContainerService/managedClusters/${cluster.clusterName}`,
          apiVersion: '2026-01-01',
        };
        const options = {
          subscriptionId: run.subscriptionId,
          tenantId: run.tenantId,
          resourceGroup: run.resourceGroup,
          clusterName: cluster.clusterName,
        };
        const original = await azRequest<LiveCluster>(request);
        expect(original.properties.workloadAutoScalerProfile?.keda?.enabled).not.toBe(true);
        expect(
          original.properties.workloadAutoScalerProfile?.verticalPodAutoscaler?.enabled
        ).not.toBe(true);

        for (const addon of ['keda', 'vpa'] as const) {
          console.info(`Enabling ${addon} in ${run.resourceGroup}`);
          expect(await enableClusterAddonsViaRest({ ...options, addon })).toEqual({
            success: true,
          });
          await waitForLiveAksCluster(cluster, Date.now() + 20 * 60_000);
          const updated = await azRequest<LiveCluster>(request);
          expect(updated.properties.workloadAutoScalerProfile?.keda?.enabled).toBe(true);
          if (addon === 'vpa') {
            expect(
              updated.properties.workloadAutoScalerProfile?.verticalPodAutoscaler?.enabled
            ).toBe(true);
          }
          expect(preservedConfiguration(updated)).toEqual(preservedConfiguration(original));
        }

        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        try {
          expect(await enableClusterAddonsViaRest({ ...options, addon: ['keda', 'vpa'] })).toEqual({
            success: true,
          });
          expect(fetchSpy.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
        } finally {
          fetchSpy.mockRestore();
        }

        const stale = await azRequest<LiveCluster>(request);
        await azRequest({
          ...request,
          method: 'PATCH',
          body: { tags: { ...stale.tags, 'etag-check': run.runId } },
        });
        await waitForLiveAksCluster(cluster, Date.now() + 20 * 60_000);
        const latest = await azRequest<LiveCluster>(request);
        expect(requireClusterETag(latest)).not.toBe(requireClusterETag(stale));
        await expect(
          azRequestRaw({
            ...request,
            method: 'PUT',
            ifMatch: requireClusterETag(stale),
            body: buildClusterPutBody({ ...stale }, ['keda', 'vpa']).body,
          })
        ).rejects.toMatchObject({ status: 412 });
        const afterConflict = await azRequest<LiveCluster>(request);
        expect(afterConflict.tags).toEqual(latest.tags);
        expect(afterConflict.properties.workloadAutoScalerProfile).toEqual(
          latest.properties.workloadAutoScalerProfile
        );
      });
    });

    test('provisions Prometheus with KEDA and VPA, preserves configuration and skips repeat writes', async () => {
      await withAzureTestResourceGroup('prometheus', context, async run => {
        const cluster = await createLiveAksCluster(run);
        const clusterUrl = `${run.resourceGroupId}/providers/Microsoft.ContainerService/managedClusters/${cluster.clusterName}`;
        const original = await azRequest<LiveCluster>({
          ...run,
          url: clusterUrl,
          apiVersion: '2026-01-01',
        });
        expect(original.properties.azureMonitorProfile?.metrics?.enabled).not.toBe(true);
        expect(original.properties.workloadAutoScalerProfile?.keda?.enabled).not.toBe(true);
        expect(
          original.properties.workloadAutoScalerProfile?.verticalPodAutoscaler?.enabled
        ).not.toBe(true);
        console.info(`Enabling Prometheus, KEDA and VPA in ${run.resourceGroup}`);
        const enableResult = await enableClusterAddonsViaRest({
          subscriptionId: run.subscriptionId,
          tenantId: run.tenantId,
          resourceGroup: run.resourceGroup,
          clusterName: cluster.clusterName,
          addon: ['azure-monitor-metrics', 'keda', 'vpa'],
        });
        expect(enableResult).toEqual({ success: true });

        await waitForLiveAksCluster(cluster, Date.now() + 20 * 60_000);

        const updated = await azRequest<LiveCluster>({
          ...run,
          url: clusterUrl,
          apiVersion: '2026-01-01',
        });
        expect(updated.properties?.azureMonitorProfile?.metrics?.enabled).toBe(true);
        expect(updated.properties?.workloadAutoScalerProfile?.keda?.enabled).toBe(true);
        expect(updated.properties?.workloadAutoScalerProfile?.verticalPodAutoscaler?.enabled).toBe(
          true
        );
        expect(preservedConfiguration(updated)).toEqual(preservedConfiguration(original));

        const dcrs = await azListAll<{
          properties?: {
            destinations?: { monitoringAccounts?: Array<{ accountResourceId?: string }> };
          };
        }>({
          ...run,
          url: `${run.resourceGroupId}/providers/Microsoft.Insights/dataCollectionRules`,
          apiVersion: '2022-06-01',
        });
        const amwId = dcrs[0]?.properties?.destinations?.monitoringAccounts?.[0]?.accountResourceId;
        expect(amwId).toBeTruthy();
        console.info(`Shared Azure Monitor workspace retained: ${amwId}`);

        const workspace = await azRequest<{
          id?: string;
          properties?: { provisioningState?: string };
        }>({
          ...run,
          url: amwId!,
          apiVersion: '2023-04-03',
        });
        expect(workspace?.id?.toLowerCase()).toBe(amwId!.toLowerCase());

        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        try {
          const rerunResult = await enableClusterAddonsViaRest({
            subscriptionId: run.subscriptionId,
            tenantId: run.tenantId,
            resourceGroup: run.resourceGroup,
            clusterName: cluster.clusterName,
            addon: ['azure-monitor-metrics', 'keda', 'vpa'],
          });
          expect(rerunResult).toEqual({ success: true });
          expect(fetchSpy.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
        } finally {
          fetchSpy.mockRestore();
        }
      });
    });
  }
);
