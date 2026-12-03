// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import type { AddonKey } from './az-clusters';
import { AzureRequestError } from './az-http';

export interface ManagedClusterResource {
  id?: string;
  name?: string;
  type?: string;
  eTag?: string;
  location?: string;
  systemData?: unknown;
  properties?: Record<string, unknown>;
  [key: string]: unknown;
}

export const TERMINAL_FAILURE_STATES = new Set(['failed', 'canceled', 'cancelled']);

const READONLY_CLUSTER_FIELDS = new Set([
  'id',
  'name',
  'type',
  'systemData',
  'eTag',
  'identity.principalId',
  'identity.tenantId',
  'identity.userAssignedIdentities.*.principalId',
  'identity.userAssignedIdentities.*.clientId',
  'properties.provisioningState',
  'properties.powerState',
  'properties.fqdn',
  'properties.privateFQDN',
  'properties.azurePortalFQDN',
  'properties.currentKubernetesVersion',
  'properties.maxAgentPools',
  'properties.resourceUID',
  'properties.status',
  'properties.addonProfiles.*.identity',
  'properties.podIdentityProfile.userAssignedIdentities.provisioningState',
  'properties.podIdentityProfile.userAssignedIdentities.provisioningInfo',
  'properties.oidcIssuerProfile.issuerURL',
  'properties.networkProfile.loadBalancerProfile.effectiveOutboundIPs',
  'properties.networkProfile.natGatewayProfile.effectiveOutboundIPs',
  'properties.privateLinkResources.privateLinkServiceID',
  'properties.ingressProfile.webAppRouting.identity',
]);

/** Removes read-only fields from the AKS PUT payload. */
function writableClusterValue(value: unknown, path = ''): unknown {
  if (Array.isArray(value)) return value.map(item => writableClusterValue(item, path));
  if (!value || typeof value !== 'object') return value;
  const isResourceMap =
    path === 'identity.userAssignedIdentities' || path === 'properties.addonProfiles';
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, child]) => {
      const childPath = path ? `${path}.${isResourceMap ? '*' : key}` : key;
      return READONLY_CLUSTER_FIELDS.has(childPath)
        ? []
        : [[key, writableClusterValue(child, childPath)]];
    })
  );
}

export function buildClusterPutBody(
  cluster: ManagedClusterResource,
  addons: AddonKey[]
): { body: Record<string, unknown>; alreadySatisfied: boolean } {
  const properties: Record<string, unknown> = { ...(cluster.properties ?? {}) };
  // Leaves independently versioned node pools unchanged.
  delete properties.agentPoolProfiles;

  const wantsPrometheus = addons.includes('azure-monitor-metrics');
  const existingMonitor = (properties.azureMonitorProfile ?? {}) as Record<string, unknown>;
  const existingMetrics = (existingMonitor.metrics ?? {}) as Record<string, unknown>;
  const alreadyPrometheusEnabled = existingMetrics.enabled === true;

  if (wantsPrometheus) {
    properties.azureMonitorProfile = {
      ...existingMonitor,
      metrics: {
        ...existingMetrics,
        enabled: true,
        kubeStateMetrics: existingMetrics.kubeStateMetrics ?? {
          metricLabelsAllowlist: '',
          metricAnnotationsAllowList: '',
        },
      },
    };
  }

  const wantsKeda = addons.includes('keda');
  const wantsVpa = addons.includes('vpa');
  const existingAutoScaler = (properties.workloadAutoScalerProfile ?? {}) as Record<
    string,
    unknown
  >;
  const alreadyKedaEnabled =
    (existingAutoScaler.keda as Record<string, unknown> | undefined)?.enabled === true;
  const alreadyVpaEnabled =
    (existingAutoScaler.verticalPodAutoscaler as Record<string, unknown> | undefined)?.enabled ===
    true;
  if (wantsKeda || wantsVpa) {
    properties.workloadAutoScalerProfile = {
      ...existingAutoScaler,
      ...(wantsKeda && {
        keda: {
          ...((existingAutoScaler.keda as Record<string, unknown> | undefined) ?? {}),
          enabled: true,
        },
      }),
      ...(wantsVpa && {
        verticalPodAutoscaler: {
          ...((existingAutoScaler.verticalPodAutoscaler as Record<string, unknown> | undefined) ??
            {}),
          enabled: true,
        },
      }),
    };
  }

  const body = writableClusterValue({ ...cluster, properties }) as Record<string, unknown>;

  return {
    body,
    alreadySatisfied:
      !TERMINAL_FAILURE_STATES.has(
        String(cluster.properties?.provisioningState ?? '').toLowerCase()
      ) &&
      (!wantsPrometheus || alreadyPrometheusEnabled) &&
      (!wantsKeda || alreadyKedaEnabled) &&
      (!wantsVpa || alreadyVpaEnabled),
  };
}

export function requireClusterETag(cluster: ManagedClusterResource): string {
  if (typeof cluster.eTag !== 'string' || !cluster.eTag.trim() || cluster.eTag.trim() === '*') {
    throw new AzureRequestError('Managed AKS cluster response is missing an ETag for safe update');
  }
  return cluster.eTag;
}
