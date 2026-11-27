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
}

/** ARM answers for this session, by lower-cased cluster name. */
const armAnswers = new Map<string, boolean>();

/** Forgets the ARM answers cached for this session. */
export function clearPrivateAccessCache(): void {
  armAnswers.clear();
}

/**
 * Whether a kubeconfig server URL points at an AKS private endpoint. AKS gives
 * private clusters a `privatelink` DNS zone (`<name>.<id>.privatelink.<region>.azmk8s.io`,
 * or a custom `<subzone>.privatelink.<region>.azmk8s.io`), so a `privatelink` label
 * is private. Private clusters that keep a public FQDN need ARM to tell.
 *
 * @param server - The kubeconfig server URL.
 * @returns `true` when the host has a `privatelink` label.
 */
export function isPrivateApiServerHost(server: unknown): boolean {
  if (typeof server !== 'string' || !server) {
    return false;
  }
  try {
    return new URL(server).hostname.toLowerCase().split('.').includes('privatelink');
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
  const cacheKey = clusterName.toLowerCase();
  const cached = armAnswers.get(cacheKey);
  if (cached !== undefined) {
    return { isPrivate: cached, source: 'arm' };
  }
  try {
    const details = await getManagedClusterDetails({
      subscriptionId: scope.subscriptionId,
      resourceGroup: scope.resourceGroup,
      clusterName,
      signal,
    });
    const isPrivate = details.properties.apiServerAccessProfile?.enablePrivateCluster === true;
    armAnswers.set(cacheKey, isPrivate);
    return { isPrivate, source: 'arm' };
  } catch (error) {
    signal?.throwIfAborted();
    console.warn('[AKS] Could not read the cluster API server access profile:', error);
    return unknown;
  }
}
