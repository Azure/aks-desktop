// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { getAzureCloudEndpoints } from './az-cloud';
import { azListAll, AzureRequestError } from './az-http';
import { getManagedClusterDetails, type ManagedClusterDetails } from './az-managed-clusters';
import { queryResourceGraph } from './az-resource-graph';
import { getSubscriptionCredential } from './az-token';

export interface BastionSearchScope {
  subscriptionId: string;
  resourceGroup: string;
  clusterName: string;
}

export interface BastionCandidate {
  id: string;
  name: string;
  vnetId: string;
  portalUrl?: string;
}

export type BastionIneligibility = 'sku' | 'tunneling' | 'provisioning';

type PartialRead = { kind: 'peerings'; vnetId: string } | { kind: 'managed-vnet' | 'graph' };

export interface BastionDiscovery {
  usable: BastionCandidate[];
  unusable: (BastionCandidate & { reason: BastionIneligibility })[];
  searchedVnets: string[];
  partial: PartialRead[];
}

interface BastionRow {
  id?: string;
  name?: string;
  vnetId?: string;
  sku?: string;
  tunneling?: boolean;
  state?: string;
}

interface Peering {
  properties?: { peeringState?: string; remoteVirtualNetwork?: { id?: string } };
}

const NETWORK_API_VERSION = '2024-05-01';
const CACHE_MS = 5 * 60_000;
const cache = new Map<string, { expiresAt: number; result: BastionDiscovery }>();
let accountGeneration = 0;

function invalidateCache() {
  cache.clear();
  accountGeneration++;
}

if (typeof window !== 'undefined') {
  window.addEventListener('azure-auth-update', invalidateCache);
  window.addEventListener('azure-account-change', invalidateCache);
  // Scoped account changes also invalidate the shared active cloud endpoints.
  window.addEventListener('azure-subscription-account-change', invalidateCache);
}

// Validate the path shape before using service-provided IDs in requests or links.
const VNET_ID =
  /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft\.Network\/virtualNetworks\/([^/]+)$/i;
const BASTION_ID =
  /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft\.Network\/bastionHosts\/([^/]+)$/i;

function resourceId(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value !== 'string') return undefined;
  const segments = pattern.exec(value)?.slice(1);
  return segments?.every(
    segment => segment !== '.' && segment !== '..' && !/[?#%\\\s]/.test(segment)
  )
    ? value
    : undefined;
}

function pathFor(id: string): string {
  return id.split('/').map(encodeURIComponent).join('/');
}

function subnetVnet(subnetId?: string | null): string | undefined {
  return resourceId(subnetId?.replace(/\/subnets\/[^/]+$/i, ''), VNET_ID);
}

function distinctIds(ids: (string | undefined)[]): string[] {
  const distinct = new Map<string, string>();
  for (const id of ids) {
    if (id && !distinct.has(id.toLowerCase())) distinct.set(id.toLowerCase(), id);
  }
  return [...distinct.values()];
}

function clusterVnets(properties: ManagedClusterDetails['properties']): string[] {
  const profile = properties.apiServerAccessProfile;
  const apiVnet = profile?.enableVnetIntegration ? subnetVnet(profile.subnetId) : undefined;
  return apiVnet
    ? [apiVnet]
    : distinctIds(properties.agentPoolProfiles?.map(pool => subnetVnet(pool.vnetSubnetID)) ?? []);
}

function graphQuery(networks: string[]): string {
  const vnetList = networks.map(id => JSON.stringify(id.toLowerCase())).join(', ');
  // Developer Bastions have no IP configs; expand one placeholder and use their direct VNet.
  return `Resources
| where type =~ 'microsoft.network/bastionhosts'
| extend isDeveloper = tostring(sku.name) =~ 'Developer'
| mv-expand config = iff(isDeveloper, dynamic([null]), properties.ipConfigurations)
| extend subnet = tolower(tostring(config.properties.subnet.id))
| extend vnetId = iff(isDeveloper, tolower(tostring(properties.virtualNetwork.id)), tostring(split(subnet, '/subnets/')[0]))
| where vnetId in (${vnetList})
| project id, name, vnetId, sku = tostring(sku.name), tunneling = tobool(properties.enableTunneling), state = tostring(properties.provisioningState)
| order by id asc`;
}

const PORTALS: Readonly<Record<string, string>> = {
  AzureCloud: 'https://portal.azure.com',
  AzureUSGovernment: 'https://portal.azure.us',
  AzureChinaCloud: 'https://portal.azure.cn',
};

function classify(
  rows: BastionRow[],
  networks: string[],
  portal: string | undefined,
  result: BastionDiscovery
) {
  const seen = new Set<string>();
  const byId = new Map(networks.map(id => [id.toLowerCase(), id]));
  for (const row of rows) {
    const id = resourceId(row.id, BASTION_ID);
    const vnetId = byId.get(row.vnetId?.toLowerCase() ?? '');
    if (!id || !row.name || !vnetId || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    const candidate = {
      id,
      name: row.name,
      vnetId,
      portalUrl: portal && `${portal}/#resource${pathFor(id)}/overview`,
    };
    const sku = row.sku?.toLowerCase();
    if (sku !== 'standard' && sku !== 'premium') {
      result.unusable.push({ ...candidate, reason: 'sku' });
    } else if (row.tunneling !== true) {
      result.unusable.push({ ...candidate, reason: 'tunneling' });
    } else if (row.state?.toLowerCase() !== 'succeeded') {
      result.unusable.push({ ...candidate, reason: 'provisioning' });
    } else {
      result.usable.push(candidate);
    }
  }
}

function forbidden(error: unknown): boolean {
  return error instanceof AzureRequestError && error.status === 403;
}

async function search(scope: BastionSearchScope, signal?: AbortSignal): Promise<BastionDiscovery> {
  const { properties } = await getManagedClusterDetails({ ...scope, signal });
  const result: BastionDiscovery = { usable: [], unusable: [], searchedVnets: [], partial: [] };
  let vnets = clusterVnets(properties);
  if (!vnets.length && !properties.nodeResourceGroup) return result;

  const { endpoint, scope: audience, name } = await getAzureCloudEndpoints(undefined, signal);
  const credential = getSubscriptionCredential(scope.subscriptionId);
  const options = {
    endpoint,
    scope: audience,
    credential,
    signal,
    apiVersion: NETWORK_API_VERSION,
    requireValueArray: true,
  };
  if (!vnets.length && properties.nodeResourceGroup) {
    const url = `/subscriptions/${encodeURIComponent(
      scope.subscriptionId
    )}/resourceGroups/${encodeURIComponent(
      properties.nodeResourceGroup
    )}/providers/Microsoft.Network/virtualNetworks`;
    try {
      const managed = await azListAll<{ id?: string }>({ ...options, url });
      vnets = distinctIds(managed.map(network => resourceId(network.id, VNET_ID)));
      if (vnets.length !== 1) return result;
    } catch (error) {
      if (!forbidden(error)) throw error;
      result.partial.push({ kind: 'managed-vnet' });
      return result;
    }
  }

  const peerings = await Promise.all(
    vnets.map(async vnetId => {
      try {
        const rows = await azListAll<Peering>({
          ...options,
          url: `${pathFor(vnetId)}/virtualNetworkPeerings`,
        });
        return {
          peers: rows.flatMap(({ properties: peering }) =>
            peering?.peeringState === 'Connected'
              ? [resourceId(peering.remoteVirtualNetwork?.id, VNET_ID)]
              : []
          ),
        };
      } catch (error) {
        if (!forbidden(error)) throw error;
        return { denied: vnetId, peers: [] };
      }
    })
  );
  for (const { denied } of peerings) {
    if (denied) result.partial.push({ kind: 'peerings', vnetId: denied });
  }
  result.searchedVnets = distinctIds([...vnets, ...peerings.flatMap(({ peers }) => peers)]);

  try {
    // Omit the subscription filter to include peers in other subscriptions in this tenant.
    const rows = await queryResourceGraph<BastionRow>(graphQuery(result.searchedVnets), undefined, {
      credential,
      signal,
    });
    classify(
      rows,
      result.searchedVnets,
      Object.prototype.hasOwnProperty.call(PORTALS, name) ? PORTALS[name] : undefined,
      result
    );
  } catch (error) {
    if (!forbidden(error)) throw error;
    result.partial.push({ kind: 'graph' });
  }
  return result;
}

/**
 * Finds visible Bastion hosts on the API server's network or its Connected peers.
 * A usable result matches the known eligibility rules; it doesn't prove reachability.
 * @param scope - The registered managed AKS resource.
 * @param signal - Cancels this caller's ARM and Resource Graph reads.
 * @returns Candidates, searched VNets (empty if unresolved) and permission gaps.
 */
export async function discoverBastions(
  scope: BastionSearchScope,
  signal?: AbortSignal
): Promise<BastionDiscovery> {
  signal?.throwIfAborted();
  const key = JSON.stringify([
    scope.subscriptionId,
    scope.resourceGroup,
    scope.clusterName,
  ]).toLowerCase();
  const cached = cache.get(key);
  if (cached && Date.now() < cached.expiresAt) return cached.result;
  const generation = accountGeneration;
  const result = await search(scope, signal);
  signal?.throwIfAborted();
  if (generation !== accountGeneration)
    throw new Error('Azure account changed during Bastion discovery');
  // Leave incomplete searches retryable in case permissions were just granted.
  if (!result.partial.length) cache.set(key, { expiresAt: Date.now() + CACHE_MS, result });
  return result;
}
