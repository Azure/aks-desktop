// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { getClusterSettings } from '../shared/clusterSettings';
import { getManagedClusterDetails } from './az-managed-clusters';

/** How {@link resolvePrivateAccess} decided, from cheapest to most expensive. */
export type PrivateAccessSource = 'settings' | 'hostname' | 'arm' | 'unknown';

/** Whether a cluster's API server is private, and how that was decided. */
export interface PrivateAccess {
  /** `true` private, `false` public, `undefined` not known. */
  isPrivate: boolean | undefined;
  /** Where the answer came from; only `arm` answers are worth storing. */
  source: PrivateAccessSource;
  /** For `arm` answers: the registered Azure scope that was read. */
  scope?: { subscriptionId: string; resourceGroup: string };
}

/** ARM answers for this session, by lower-cased Azure resource path. */
const armAnswers = new Map<string, boolean>();

/** Hosts AKS uses for private API servers in the public, US Government and China clouds. */
const AKS_PRIVATE_DNS_SUFFIXES = ['.azmk8s.io', '.containerservice.azure.us', '.azk8s.cn'];

/** Forgets the ARM answers cached for this session. */
export function clearPrivateAccessCache(): void {
  armAnswers.clear();
}

/**
 * Whether a kubeconfig server URL points at an AKS private endpoint. AKS gives
 * private clusters a `privatelink` DNS zone (`<name>.<id>.privatelink.<region>.azmk8s.io`,
 * or a custom `<subzone>.privatelink.<region>.azmk8s.io`, with other suffixes in
 * sovereign clouds). Private clusters that keep a public FQDN need ARM to tell.
 *
 * @param server - The kubeconfig server URL.
 * @returns `true` for an AKS host with a `privatelink` label.
 */
export function isPrivateApiServerHost(server: unknown): boolean {
  if (typeof server !== 'string' || !server) {
    return false;
  }
  try {
    const host = new URL(server).hostname.toLowerCase().replace(/\.$/, '');
    return (
      host.split('.').includes('privatelink') &&
      AKS_PRIVATE_DNS_SUFFIXES.some(suffix => host.endsWith(suffix))
    );
  } catch {
    return false;
  }
}

/** Input for {@link resolvePrivateAccess}. */
export interface ResolvePrivateAccessOptions {
  /** Kubeconfig context name; for registered AKS clusters also the Azure resource name. */
  clusterName: string;
  /** The kubeconfig server URL, if known. */
  server?: unknown;
  /** Cancels the Azure read. */
  signal?: AbortSignal;
}

/**
 * Decides whether a cluster's API server is private: the stored fact first,
 * then the server host name, then (for registered managed AKS clusters) one
 * ARM read, cached for the session. Arc clusters are never checked.
 *
 * @returns The answer and where it came from; `unknown` when nothing could tell.
 * @throws Only when `signal` aborts the ARM read.
 */
export async function resolvePrivateAccess({
  clusterName,
  server,
  signal,
}: ResolvePrivateAccessOptions): Promise<PrivateAccess> {
  const unknown: PrivateAccess = { isPrivate: undefined, source: 'unknown' };
  const settings = getClusterSettings(clusterName);
  if (settings.clusterType === 'aksarc') {
    return unknown;
  }
  if (typeof settings.privateApiServer === 'boolean') {
    return { isPrivate: settings.privateApiServer, source: 'settings' };
  }
  if (isPrivateApiServerHost(server)) {
    return { isPrivate: true, source: 'hostname' };
  }

  const scope = settings.azureRegistration;
  if (!scope?.subscriptionId || !scope.resourceGroup) {
    return unknown;
  }
  const cacheKey = [scope.subscriptionId, scope.resourceGroup, clusterName].join('/').toLowerCase();
  const cached = armAnswers.get(cacheKey);
  if (cached !== undefined) {
    return { isPrivate: cached, source: 'arm', scope };
  }
  try {
    const details = await getManagedClusterDetails({
      subscriptionId: scope.subscriptionId,
      resourceGroup: scope.resourceGroup,
      clusterName,
      signal,
    });
    const isPrivate = details.properties.apiServerAccessProfile?.enablePrivateCluster;
    if (typeof isPrivate !== 'boolean') {
      // Only an explicit answer is cached or stored.
      return unknown;
    }
    armAnswers.set(cacheKey, isPrivate);
    return { isPrivate, source: 'arm', scope };
  } catch (error) {
    signal?.throwIfAborted();
    console.warn('[AKS] Could not read the cluster API server access profile:', error);
    return unknown;
  }
}
