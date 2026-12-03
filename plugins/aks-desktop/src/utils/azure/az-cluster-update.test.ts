// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { describe, expect, test } from 'vitest';
import { buildClusterPutBody } from './az-cluster-update';

describe('buildClusterPutBody', () => {
  test.each(['keda', 'vpa', 'combined'] as const)(
    'enables %s and preserves writable configuration',
    selection => {
      const cluster = {
        id: '/clusters/one',
        name: 'one',
        type: 'Microsoft.ContainerService/managedClusters',
        eTag: '"etag-1"',
        location: 'eastus',
        sku: { name: 'Base', tier: 'Standard' },
        identity: {
          type: 'UserAssigned',
          principalId: 'readonly',
          tenantId: 'readonly',
          userAssignedIdentities: {
            '/identities/one': { principalId: 'readonly', clientId: 'readonly' },
          },
        },
        tags: { env: 'prod' },
        properties: {
          provisioningState: 'Succeeded',
          kubernetesVersion: '1.31.0',
          azureMonitorProfile: {
            metrics: {
              enabled: true,
              kubeStateMetrics: { metricLabelsAllowlist: '', metricAnnotationsAllowList: '' },
            },
          },
          dnsPrefix: 'prod',
          aadProfile: { managed: true, enableAzureRBAC: true },
          autoScalerProfile: { 'max-node-provision-time': '15m' },
          securityProfile: { workloadIdentity: { enabled: true } },
          status: { provisioningError: { code: 'ClusterError', message: 'Previous failure' } },
          agentPoolProfiles: [
            {
              name: 'system',
              count: 3,
              vmSize: 'Standard_DS2_v2',
              nodeImageVersion: 'readonly',
              localDNSProfile: { mode: 'Required', state: 'Enabled' },
              status: {
                provisioningError: { code: 'PoolError', message: 'Previous pool failure' },
              },
            },
          ],
          networkProfile: {
            networkPlugin: 'azure',
            loadBalancerProfile: {
              managedOutboundIPs: { count: 2 },
              effectiveOutboundIPs: [{ id: '/ips/one' }],
            },
            natGatewayProfile: {
              idleTimeoutInMinutes: 4,
              effectiveOutboundIPs: [{ id: '/ips/two' }],
            },
          },
          addonProfiles: {
            omsagent: {
              enabled: true,
              config: { workspace: '/workspace' },
              identity: { clientId: 'readonly' },
            },
          },
          oidcIssuerProfile: { enabled: true, issuerURL: 'readonly' },
          ingressProfile: {
            webAppRouting: {
              enabled: true,
              dnsZoneResourceIds: ['/dns/one'],
              identity: { clientId: 'readonly' },
            },
          },
          podIdentityProfile: {
            enabled: true,
            userAssignedIdentities: [
              {
                name: 'one',
                namespace: 'default',
                identity: { resourceId: '/identities/one' },
                provisioningState: 'Succeeded',
                provisioningInfo: {},
              },
            ],
          },
          privateLinkResources: [
            {
              id: '/links/one',
              groupId: 'management',
              requiredMembers: ['management'],
              privateLinkServiceID: 'readonly',
            },
          ],
          workloadAutoScalerProfile: {
            keda: { enabled: selection === 'vpa' },
            verticalPodAutoscaler: { enabled: selection === 'keda', updateMode: 'Auto' },
          },
        },
      };
      const { body, alreadySatisfied } = buildClusterPutBody(
        cluster,
        selection === 'combined' ? ['keda', 'vpa'] : [selection]
      );
      expect(alreadySatisfied).toBe(false);
      const expected = structuredClone(cluster);
      const { identity, properties } = expected;
      Reflect.deleteProperty(expected, 'id');
      Reflect.deleteProperty(expected, 'name');
      Reflect.deleteProperty(expected, 'type');
      Reflect.deleteProperty(expected, 'eTag');
      Reflect.deleteProperty(identity, 'principalId');
      Reflect.deleteProperty(identity, 'tenantId');
      Reflect.deleteProperty(identity.userAssignedIdentities['/identities/one'], 'principalId');
      Reflect.deleteProperty(identity.userAssignedIdentities['/identities/one'], 'clientId');
      Reflect.deleteProperty(properties, 'provisioningState');
      Reflect.deleteProperty(properties, 'status');
      Reflect.deleteProperty(properties, 'agentPoolProfiles');
      Reflect.deleteProperty(properties.networkProfile.loadBalancerProfile, 'effectiveOutboundIPs');
      Reflect.deleteProperty(properties.networkProfile.natGatewayProfile, 'effectiveOutboundIPs');
      Reflect.deleteProperty(properties.addonProfiles.omsagent, 'identity');
      Reflect.deleteProperty(properties.oidcIssuerProfile, 'issuerURL');
      Reflect.deleteProperty(properties.ingressProfile.webAppRouting, 'identity');
      Reflect.deleteProperty(
        properties.podIdentityProfile.userAssignedIdentities[0],
        'provisioningState'
      );
      Reflect.deleteProperty(
        properties.podIdentityProfile.userAssignedIdentities[0],
        'provisioningInfo'
      );
      Reflect.deleteProperty(properties.privateLinkResources[0], 'privateLinkServiceID');
      properties.workloadAutoScalerProfile.keda.enabled = true;
      properties.workloadAutoScalerProfile.verticalPodAutoscaler.enabled = true;
      expect(body).toEqual(expected);
      expect(cluster.properties.oidcIssuerProfile.issuerURL).toBe('readonly');
    }
  );
});
