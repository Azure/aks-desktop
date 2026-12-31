// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.
import type { ClusterCapabilities } from '../../types/ClusterCapabilities';
import { getClusterSettings } from '../shared/clusterSettings';
import { getLoginStatus, getSubscriptionLoginStatus } from './az-auth';
import { debugLog, getErrorMessage, runCommandAsync } from './az-cli-core';
import { getAzureCloudEndpoints } from './az-cloud';
import { azListAll } from './az-http';
import { type AksClusterReadOptions, getManagedClusterDetails } from './az-managed-clusters';
import {
  type EnableClusterAddonOptions,
  enableClusterAddonsViaRest,
} from './az-prometheus-provisioning';
import { getClustersViaGraph } from './az-resource-graph';
import { getSubscriptions } from './az-subscriptions';
import { AzTokenError, getNativeSubscriptionTenant, getSubscriptionCredential } from './az-token';
import { hasNativeSession } from './native-auth';

/** Fields consumed from ARM managedClusters lists; CLI responses flatten properties. */
interface ManagedClusterResource {
  id?: string;
  name?: string;
  location?: string;
  properties?: {
    kubernetesVersion?: string;
    provisioningState?: string;
    powerState?: { code?: string } | null;
    aadProfile?: { enableAzureRBAC?: boolean; [key: string]: unknown } | null;
    agentPoolProfiles?: { count?: number; vmSize?: string }[] | null;
    apiServerAccessProfile?: { enablePrivateCluster?: boolean | null } | null;
    fqdn?: string | null;
    privateFQDN?: string | null;
  } | null;
}

class ClusterResolutionError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'ClusterResolutionError';
    if (cause !== undefined) Object.assign(this, { cause });
  }
}

/**
 * Lists every page of managed AKS resources through ARM REST.
 * @param subscriptionId - Azure subscription GUID to query and authenticate against.
 * @param tenantId - Optional tenant to use for token acquisition.
 * @returns Raw ARM resources; rejects if any page or authentication fails.
 */
async function listManagedClusters(
  subscriptionId: string,
  tenantId?: string
): Promise<ManagedClusterResource[]> {
  const credential = getSubscriptionCredential(subscriptionId);
  const { endpoint, scope } = await getAzureCloudEndpoints();
  return azListAll<ManagedClusterResource>({
    endpoint,
    scope,
    credential,
    tenantId,
    url: `/subscriptions/${encodeURIComponent(
      subscriptionId
    )}/providers/Microsoft.ContainerService/managedClusters`,
    apiVersion: '2026-01-01',
  });
}

/**
 * Keeps an explicit private API server flag; anything else stays unknown.
 * @param value - `apiServerAccessProfile.enablePrivateCluster` from ARM.
 * @returns The flag, or `undefined` when ARM did not say.
 */
function privateFlag(value: boolean | null | undefined): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * Maps a managed AKS resource to the existing discovery summary shape.
 * @param cluster - Raw ARM managed cluster resource.
 * @param subscription - Owning subscription GUID.
 * @param allSubscriptions - Include ID/VM size instead of the subscription-view AAD profile.
 * @returns Flattened cluster summary with defaults for missing properties.
 */
function managedClusterSummary(
  cluster: ManagedClusterResource,
  subscription: string,
  allSubscriptions = false
) {
  const properties = cluster.properties ?? {};
  const { enableAzureRBAC, ...aadProfile } = properties.aadProfile ?? {};
  return {
    name: cluster.name,
    subscription,
    resourceGroup: resourceGroupFromId(cluster.id),
    location: cluster.location,
    version: properties.kubernetesVersion,
    status: properties.provisioningState,
    powerState: properties.powerState?.code || 'Unknown',
    nodeCount: properties.agentPoolProfiles?.reduce((sum, pool) => sum + (pool.count || 0), 0) || 0,
    isPrivate: privateFlag(properties.apiServerAccessProfile?.enablePrivateCluster),
    privateFqdn: properties.privateFQDN || undefined,
    // Preserve the existing per-path summary shapes and CLI-facing AAD casing.
    ...(allSubscriptions
      ? { id: cluster.id, vmSize: properties.agentPoolProfiles?.[0]?.vmSize || '' }
      : {
          aadProfile: properties.aadProfile && { ...aadProfile, enableAzureRbac: enableAzureRBAC },
        }),
  };
}

/**
 * Discovers managed AKS clusters, preferring Resource Graph for a single subscription.
 * @param subscriptionId - Subscription GUID; omitted to list all reachable subscriptions via REST.
 * @param query - Legacy query hint: containing `aadProfile` filters single-subscription results to AAD clusters.
 * @returns Cluster summaries. All-subscription discovery warns and skips failed subscriptions;
 * single-subscription REST and subscription-enumeration failures reject.
 */
export async function getClusters(subscriptionId?: string, query?: string): Promise<any[]> {
  if (subscriptionId) {
    const filterAad = query?.includes('aadProfile');
    try {
      return await getClustersViaGraph(subscriptionId, filterAad);
    } catch (graphError) {
      console.warn('Resource Graph query failed, falling back to ARM REST:', graphError);
    }
    return (await listManagedClusters(subscriptionId))
      .filter(cluster => !filterAad || Boolean(cluster.properties?.aadProfile))
      .map(cluster => managedClusterSummary(cluster, subscriptionId));
  }

  const clusters: any[] = [];
  for (const sub of await getSubscriptions()) {
    try {
      const resources = await listManagedClusters(sub.id, sub.tenant);
      clusters.push(...resources.map(cluster => managedClusterSummary(cluster, sub.id, true)));
    } catch (error) {
      // Keep reachable inventory, but do not present a failed subscription as successfully empty.
      console.warn(
        `Could not list AKS clusters for subscription ${sub.id}:`,
        getErrorMessage(error)
      );
    }
  }
  return clusters;
}

/** API version for listing `Microsoft.Kubernetes/connectedClusters`. */
const CONNECTED_CLUSTERS_API_VERSION = '2024-01-01';

/** The fields read from an ARM `Microsoft.Kubernetes/connectedClusters` resource. */
interface ConnectedClusterResource {
  id?: string;
  name?: string;
  location?: string;
  kind?: string | null;
  properties?: {
    kubernetesVersion?: string;
    agentVersion?: string;
    provisioningState?: string;
    connectivityStatus?: string;
    distribution?: string;
    aadProfile?: { enableAzureRBAC?: boolean };
  };
}

/** An AKS Hybrid & Edge cluster found in a subscription. */
export interface ConnectedClusterSummary {
  name: string;
  subscription: string;
  resourceGroup: string;
  location: string;
  version: string;
  status: string;
  powerState: string;
  /** Arc agent heartbeat status, such as `Connected`, `Offline` or `Expired`. */
  connectivityStatus: string;
  nodeCount: number;
  clusterType: 'aksarc';
  /** `true` when the cluster uses Azure RBAC, `false` when it uses Kubernetes RBAC. */
  azureRbacEnabled: boolean;
}

/** The AKS Hybrid & Edge clusters found in a subscription, and why listing failed if it did. */
export interface ConnectedClusterDiscovery {
  clusters: ConnectedClusterSummary[];
  /** The Azure error message when the clusters could not be listed. */
  error?: string;
}

/**
 * Reads the resource group name from an ARM resource ID.
 * @param id - ARM resource ID, such as `/subscriptions/{sub}/resourceGroups/{rg}/providers/...`.
 * @returns The resource group name, or an empty string when the ID has none.
 */
function resourceGroupFromId(id: string | undefined): string {
  return /\/resourceGroups\/([^/]+)/i.exec(id ?? '')?.[1] ?? '';
}

/**
 * Lists the AKS Hybrid & Edge (AKS Arc) clusters in a subscription through ARM REST.
 *
 * Only connected clusters with `kind: "ProvisionedCluster"` are returned; other
 * Arc-enabled Kubernetes clusters are skipped. This function never throws, so a
 * failure here cannot stop managed AKS clusters from being listed.
 *
 * @param subscriptionId - Azure subscription GUID to query.
 * @returns The clusters found, plus the error message if the request failed.
 */
export async function getConnectedClusters(
  subscriptionId: string
): Promise<ConnectedClusterDiscovery> {
  let resources: ConnectedClusterResource[];
  try {
    const { endpoint, scope } = await getAzureCloudEndpoints();
    resources = await azListAll<ConnectedClusterResource>({
      endpoint,
      scope,
      url: `/subscriptions/${encodeURIComponent(
        subscriptionId
      )}/providers/Microsoft.Kubernetes/connectedClusters`,
      apiVersion: CONNECTED_CLUSTERS_API_VERSION,
      credential: getSubscriptionCredential(subscriptionId),
    });
  } catch (error) {
    const message = getErrorMessage(error);
    console.warn('Could not list AKS Hybrid & Edge clusters:', message);
    return { clusters: [], error: message };
  }

  const clusters: ConnectedClusterSummary[] = [];
  for (const resource of resources) {
    // Generic Arc-connected clusters have no `ProvisionedCluster` kind and are not AKS clusters.
    if (resource?.kind !== 'ProvisionedCluster') {
      debugLog(
        'Skipping non-AKS-Arc connected cluster:',
        resource?.name,
        `(kind=${resource?.kind ?? 'null'}, distribution=${
          resource?.properties?.distribution ?? ''
        })`
      );
      continue;
    }
    const properties = resource.properties ?? {};
    clusters.push({
      name: resource.name ?? '',
      subscription: subscriptionId,
      resourceGroup: resourceGroupFromId(resource.id),
      location: resource.location ?? '',
      version: properties.kubernetesVersion || properties.agentVersion || '',
      status: properties.provisioningState || properties.connectivityStatus || 'Unknown',
      powerState: properties.connectivityStatus || 'Unknown',
      connectivityStatus: properties.connectivityStatus || 'Unknown',
      nodeCount: 0,
      clusterType: 'aksarc',
      azureRbacEnabled: properties.aadProfile?.enableAzureRBAC === true,
    });
  }

  return { clusters };
}

/**
 * @param options - Managed AKS coordinates and shared REST/authentication overrides.
 * @returns Observed provisioning, power and version values with Unknown fallbacks.
 * ready is true only for the pair Succeeded/Running, never provisioning alone.
 * @throws Propagated detail-read, credential or cancellation failures.
 */
export async function getAksClusterStatus(options: AksClusterReadOptions): Promise<{
  /** ARM provisioning state, or Unknown when missing/empty. */
  provisioningState: string;
  /** Observed power code, or Unknown when missing/empty. */
  powerState: string;
  /** ARM Kubernetes version, or Unknown when missing/empty. */
  kubernetesVersion: string;
  /** Whether both provisioning and power permit using the cluster. */
  ready: boolean;
}> {
  const { properties } = await getManagedClusterDetails(options);
  const provisioningState = properties.provisioningState || 'Unknown';
  const powerState = properties.powerState?.code || 'Unknown';
  return {
    provisioningState,
    powerState,
    kubernetesVersion: properties.kubernetesVersion || 'Unknown',
    ready: provisioningState === 'Succeeded' && powerState === 'Running',
  };
}

/**
 * @param options - Managed AKS coordinates and shared REST/authentication overrides.
 * @returns UI capabilities projected from nested ARM profiles. False flags stay
 * false; missing feature flags become null, missing AAD profile means aadEnabled=false,
 * and missing/empty networkPolicy becomes none. SKU remains top-level metadata.
 * @throws Propagated detail-read, credential or cancellation failures.
 */
export async function getClusterCapabilities(
  options: AksClusterReadOptions
): Promise<ClusterCapabilities> {
  const { properties, sku, location } = await getManagedClusterDetails(options);
  return {
    sku: sku?.name || null,
    tier: typeof sku?.tier === 'string' ? sku.tier : null,
    location: typeof location === 'string' ? location : null,
    kubernetesVersion:
      typeof properties.kubernetesVersion === 'string' ? properties.kubernetesVersion : null,
    aadEnabled: properties.aadProfile !== null && properties.aadProfile !== undefined,
    azureRbacEnabled: properties.aadProfile?.enableAzureRBAC ?? null,
    networkPolicy: properties.networkProfile?.networkPolicy || 'none',
    networkPlugin: properties.networkProfile?.networkPlugin || null,
    prometheusEnabled: properties.azureMonitorProfile?.metrics?.enabled ?? null,
    containerInsightsEnabled: properties.addonProfiles?.omsagent?.enabled ?? null,
    kedaEnabled: properties.workloadAutoScalerProfile?.keda?.enabled ?? null,
    vpaEnabled: properties.workloadAutoScalerProfile?.verticalPodAutoscaler?.enabled ?? null,
  };
}

export type AddonKey = 'azure-monitor-metrics' | 'keda' | 'vpa';

/**
 * Enables one or more addons via ARM REST (`2026-01-01`).
 * @param options - Target subscription GUID, resource group, cluster name, addon(s), and optional REST overrides.
 * @returns Whether the update was accepted, with an error for invalid addons or REST/auth failures.
 */
export async function enableClusterAddon(
  options: EnableClusterAddonOptions
): Promise<{ success: boolean; error?: string }> {
  return enableClusterAddonsViaRest(options);
}

/** One exact-name ARM match retained until kubeconfig disambiguation. */
interface ManagedClusterCandidate {
  /** Subscription that returned the match. */
  subscriptionId: string;
  /** Effective tenant used to query that subscription. */
  tenantId: string;
  /** Resource group extracted from the ARM identifier. */
  resourceGroup: string;
  /** Full managed cluster ARM identifier. */
  resourceId: string;
  /** Normalized public and private API server hostnames. */
  endpoints: string[];
}

/** Extract a case-insensitive hostname from an ARM FQDN or kubeconfig server URL. */
function normalizeEndpoint(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value.includes('://') ? value : `https://${value}`).hostname
      .replace(/\.$/, '')
      .toLowerCase();
  } catch {
    return undefined;
  }
}

/** Resolve a context's cluster reference before falling back to a direct cluster name. */
async function readKubeconfigServer(clusterName: string): Promise<string> {
  let stdout = '';
  try {
    ({ stdout } = await runCommandAsync('kubectl', ['config', 'view', '-o', 'json']));
  } catch (error) {
    throw new ClusterResolutionError(
      `Could not read the kubeconfig server for cluster ${clusterName}.`,
      error
    );
  }

  let config: {
    clusters?: Array<{ name?: unknown; cluster?: { server?: unknown } }>;
    contexts?: Array<{ name?: unknown; context?: { cluster?: unknown } }>;
  };
  try {
    config = JSON.parse(stdout);
  } catch (error) {
    throw new ClusterResolutionError(
      `Could not read the kubeconfig server for cluster ${clusterName}.`,
      error
    );
  }

  const normalizedName = clusterName.toLowerCase();
  const context = config.contexts?.find(
    item => typeof item.name === 'string' && item.name.toLowerCase() === normalizedName
  );
  const referencedCluster =
    typeof context?.context?.cluster === 'string' ? context.context.cluster : undefined;
  const clusterNameToRead = referencedCluster ?? clusterName;
  const cluster = config.clusters?.find(
    item =>
      typeof item.name === 'string' &&
      (referencedCluster === undefined
        ? item.name.toLowerCase() === normalizedName
        : item.name === clusterNameToRead)
  );
  const server = cluster?.cluster?.server;
  if (typeof server !== 'string' || !normalizeEndpoint(server)) {
    throw new ClusterResolutionError(
      `No kubeconfig server is known for cluster ${clusterName}. Register the exact cluster and try again.`
    );
  }
  return server;
}

/** Return the unique match or require an unambiguous kubeconfig endpoint for duplicate names. */
async function chooseManagedClusterCandidate(
  clusterName: string,
  candidates: ManagedClusterCandidate[]
): Promise<ManagedClusterCandidate | undefined> {
  if (candidates.length <= 1) return candidates[0];

  const server = normalizeEndpoint(await readKubeconfigServer(clusterName));
  const matches = candidates.filter(candidate => server && candidate.endpoints.includes(server));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new ClusterResolutionError(
      `Multiple Azure clusters named ${clusterName} have the kubeconfig server address ${server}. Register the exact cluster.`
    );
  }
  throw new ClusterResolutionError(
    `The kubeconfig server for ${clusterName} does not uniquely match an accessible Azure cluster. Register the exact cluster.`
  );
}

/**
 * @param clusterName - Exact managed cluster name to resolve.
 * @param selectedSubscriptionId - Include the current selection even if not listed.
 * @param selectedTenantId - Known tenant for that selection, if already resolved.
 * @returns The matching cluster or `undefined` for a complete inventory with no match.
 * @throws If discovery is incomplete or the name cannot be disambiguated.
 */
async function resolveManagedClusterCandidate(
  clusterName: string,
  selectedSubscriptionId: string,
  selectedTenantId: string | undefined
): Promise<ManagedClusterCandidate | undefined> {
  let subscriptions: Array<{ id?: unknown; tenant?: unknown }>;
  try {
    const discovered = await getSubscriptions(false, { failOnTenantError: true });
    subscriptions = Array.isArray(discovered) ? discovered : [];
  } catch (error) {
    throw new ClusterResolutionError(
      `Could not enumerate Azure subscriptions while resolving cluster ${clusterName}.`,
      error
    );
  }

  const tenants = new Map<string, string | undefined>();
  if (selectedSubscriptionId) {
    tenants.set(selectedSubscriptionId.toLowerCase(), selectedTenantId);
  }
  for (const subscription of subscriptions) {
    if (typeof subscription?.id !== 'string' || !subscription.id) continue;
    const id = subscription.id.toLowerCase();
    const tenant = typeof subscription.tenant === 'string' ? subscription.tenant : undefined;
    if (!tenant && !tenants.has(id)) tenants.set(id, undefined);
    else if (tenant) tenants.set(id, tenant);
  }

  for (const [normalizedId, tenantId] of tenants) {
    if (!tenantId) {
      throw new ClusterResolutionError(
        `No tenant is known for Azure subscription ${normalizedId}. Refresh Azure sign-in and try again.`
      );
    }
  }

  const candidates: ManagedClusterCandidate[] = [];
  for (const [normalizedId, knownTenantId] of tenants) {
    const tenantId = knownTenantId!;
    let clusters: ManagedClusterResource[];
    try {
      clusters = await listManagedClusters(normalizedId, tenantId);
    } catch (error) {
      throw new ClusterResolutionError(
        `Could not list managed clusters in Azure subscription ${normalizedId}: ${getErrorMessage(
          error
        )}`,
        error
      );
    }
    for (const cluster of clusters) {
      const resourceGroup = resourceGroupFromId(cluster.id);
      if (cluster.name !== clusterName || !resourceGroup) continue;
      candidates.push({
        subscriptionId: normalizedId,
        tenantId,
        resourceGroup,
        resourceId: cluster.id!,
        endpoints: [cluster.properties?.fqdn, cluster.properties?.privateFQDN]
          .map(normalizeEndpoint)
          .filter((endpoint): endpoint is string => Boolean(endpoint)),
      });
    }
  }

  return chooseManagedClusterCandidate(clusterName, candidates);
}

/**
 * Resolves a managed AKS cluster using persisted registration or exact Azure discovery.
 * @param clusterName - Exact name; omitted to try the kubectl context, then the first listed cluster.
 * @returns Cluster name, resource group, subscription and tenant; fields may be absent
 * when there is no signed-in account or successful name lookup returns no match.
 * Re-authentication, subscription discovery, tenant, listing and ambiguous-name failures reject.
 */
export async function getClusterInfo(clusterName?: string): Promise<{
  clusterName?: string;
  resourceGroup?: string;
  subscriptionId?: string;
  tenantId?: string;
}> {
  const result: {
    clusterName?: string;
    resourceGroup?: string;
    subscriptionId?: string;
    tenantId?: string;
  } = {};

  try {
    if (clusterName) {
      const settings = getClusterSettings(clusterName);
      const arcRegistration =
        typeof settings.subscriptionId === 'string' && typeof settings.resourceGroup === 'string'
          ? {
              subscriptionId: settings.subscriptionId,
              resourceGroup: settings.resourceGroup,
            }
          : undefined;
      const registration =
        settings.clusterType === 'aksarc' ? arcRegistration : settings.azureRegistration;
      if (
        typeof registration?.subscriptionId === 'string' &&
        registration.subscriptionId &&
        typeof registration.resourceGroup === 'string' &&
        registration.resourceGroup
      ) {
        let tenantId = getNativeSubscriptionTenant(registration.subscriptionId);
        if (!tenantId) {
          if (hasNativeSession()) {
            const subscriptions = await getSubscriptions();
            const subscription = subscriptions.find(
              value =>
                typeof value.id === 'string' &&
                value.id.toLowerCase() === registration.subscriptionId.toLowerCase()
            );
            tenantId = typeof subscription?.tenant === 'string' ? subscription.tenant : undefined;
          } else {
            const status = await getSubscriptionLoginStatus(registration.subscriptionId);
            tenantId =
              status.isLoggedIn &&
              status.subscriptionId?.toLowerCase() === registration.subscriptionId.toLowerCase()
                ? status.tenantId
                : undefined;
          }
        }
        if (!tenantId) {
          throw new Error(
            `No tenant is known for the registered Azure subscription ${registration.subscriptionId}. Refresh Azure sign-in and try again.`
          );
        }
        return {
          clusterName,
          subscriptionId: registration.subscriptionId,
          resourceGroup: registration.resourceGroup,
          tenantId,
        };
      }
    }

    const account = await getLoginStatus();
    const accountError = account.error ?? '';
    if (!account.isLoggedIn) {
      if (
        account.needsRelogin ||
        /InteractionRequired|interaction_required|multi-factor authentication|AADSTS50076/.test(
          accountError
        )
      ) {
        throw new Error(
          'Your Azure session requires re-authentication. Please run "az login" to sign in again.'
        );
      }
      if (accountError.includes('No subscriptions found')) {
        throw new Error(
          'No Azure subscriptions found. Please run "az login" to sign in with an account that has active subscriptions.'
        );
      }
      if (accountError) {
        throw new ClusterResolutionError(
          `Azure account observation is unavailable: ${accountError}`
        );
      }
      return result;
    }
    result.subscriptionId = account.subscriptionId;
    result.tenantId = account.tenantId;

    if (!result.subscriptionId) {
      console.warn('No subscription ID found, cannot query cluster info');
      return result;
    }

    // If cluster name is provided, find its resource group
    if (clusterName) {
      // Sanitize clusterName: allow only alphanumeric, hyphens, and underscores
      if (!/^[a-zA-Z0-9_-]+$/.test(clusterName)) {
        console.warn('getClusterInfo: Invalid cluster name format');
        return result;
      }

      result.clusterName = clusterName;
      if (!account.tenantId) {
        throw new ClusterResolutionError(
          `No tenant is known for the active Azure subscription ${result.subscriptionId}. Refresh Azure sign-in and try again.`
        );
      }
      const candidate = await resolveManagedClusterCandidate(
        clusterName,
        result.subscriptionId,
        account.tenantId
      );
      if (candidate) {
        return {
          clusterName,
          subscriptionId: candidate.subscriptionId,
          resourceGroup: candidate.resourceGroup,
          tenantId: candidate.tenantId,
        };
      }
    } else {
      // No cluster name provided, try to get from current kubectl context as fallback
      try {
        const { stdout: contextStdout } = await runCommandAsync('kubectl', [
          'config',
          'current-context',
        ]);
        if (contextStdout && contextStdout.trim()) {
          const contextName = contextStdout.trim();

          // Parse context name to extract cluster name
          if (contextName.includes('_')) {
            // Format: resourcegroup_clustername
            const parts = contextName.split('_');
            const potentialClusterName = parts[1] || parts[0];
            return getClusterInfo(potentialClusterName); // Recursive call with cluster name
          } else {
            // Try using the context name as cluster name
            return getClusterInfo(contextName);
          }
        }
      } catch (kubectlError) {
        console.warn('Could not get current context from kubectl:', kubectlError);
      }

      // If still no cluster name, get the first available cluster
      try {
        const [cluster] = await listManagedClusters(result.subscriptionId, account.tenantId);
        if (cluster) {
          result.clusterName = cluster.name;
          result.resourceGroup = resourceGroupFromId(cluster.id);
          debugLog('Using first available cluster:', result);
        }
      } catch (azError) {
        console.warn('Could not list AKS clusters:', azError);
      }
    }

    debugLog('Cluster info resolved:', result);
    return result;
  } catch (error) {
    console.error('Failed to get cluster info:', error);
    if (
      error instanceof Error &&
      (error.message.includes('re-authentication') ||
        error.message.includes('No Azure subscriptions') ||
        error.message.includes('No tenant is known') ||
        error.message.includes('Multiple ') ||
        error instanceof ClusterResolutionError)
    ) {
      throw error;
    }
    return result;
  }
}

/**
 * Finds the first exact-name managed AKS match across all ARM list pages.
 * Reads the Azure CLI account first, so a signed-out CLI rejects instead of reusing a cached token.
 * @param clusterName - Cluster name to find; an empty name returns null without a request.
 * @param subscription - Azure subscription GUID to query and authenticate against; it need
 * not be the account's default subscription.
 * @returns Resource ID and group, or null if no match with an ID exists; an invalid
 * subscription, an unavailable account and request failures reject.
 */
export async function getClusterResourceIdAndGroup(
  clusterName: string,
  subscription: string
): Promise<{ resourceId: string; resourceGroup: string } | null> {
  if (!clusterName) return null;
  // Reject an invalid subscription before any account, token or network work.
  getSubscriptionCredential(subscription);
  try {
    // Account status is checked once, at entry.
    const account = await getLoginStatus();
    if (!account.isLoggedIn) {
      if (account.needsRelogin) {
        throw new Error('Authentication required. Please log in to Azure CLI: az login');
      }
      throw new Error(account.error || 'Azure account observation is unavailable');
    }
    const sameAccount = account.subscriptionId?.toLowerCase() === subscription.toLowerCase();
    let tenantId = getNativeSubscriptionTenant(subscription);
    if (!tenantId && sameAccount) tenantId = account.tenantId;
    if (!tenantId) {
      const status = await getSubscriptionLoginStatus(subscription);
      if (
        status.isLoggedIn &&
        status.subscriptionId?.toLowerCase() === subscription.toLowerCase()
      ) {
        tenantId = status.tenantId;
      }
    }
    if (!tenantId) {
      throw new ClusterResolutionError(
        `No tenant is known for Azure subscription ${subscription}. Refresh Azure sign-in and try again.`
      );
    }

    const clusters = await listManagedClusters(subscription, tenantId);
    const candidates = clusters.flatMap(cluster => {
      const resourceGroup = resourceGroupFromId(cluster.id);
      if (cluster.name !== clusterName || !cluster.id || !resourceGroup) return [];
      return [
        {
          subscriptionId: subscription,
          tenantId,
          resourceGroup,
          resourceId: cluster.id,
          endpoints: [cluster.properties?.fqdn, cluster.properties?.privateFQDN]
            .map(normalizeEndpoint)
            .filter((endpoint): endpoint is string => Boolean(endpoint)),
        },
      ];
    });
    const candidate = await chooseManagedClusterCandidate(clusterName, candidates);
    return candidate
      ? { resourceId: candidate.resourceId, resourceGroup: candidate.resourceGroup }
      : null;
  } catch (error) {
    if (error instanceof AzTokenError && error.needsRelogin) {
      throw new Error('Authentication required. Please log in to Azure CLI: az login');
    }
    throw error;
  }
}
