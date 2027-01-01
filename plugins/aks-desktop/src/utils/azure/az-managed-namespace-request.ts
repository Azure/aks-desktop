// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { K8S_DNS_LABEL_PATTERN } from '../kubernetes/k8sNames';
import { isValidGuid } from './az-cli-core';
import { getAzureCloudEndpoints } from './az-cloud';
import { AzureRequestError } from './az-http';
import type { AksClusterReadOptions } from './az-managed-clusters';
import { getSubscriptionCredential } from './az-token';

/** Identifies a managed namespace and its ARM authentication and request options. */
export type ManagedNamespaceRequestOptions = AksClusterReadOptions & {
  namespaceName: string;
  /** Uses the active CLI cloud when omitted. */
  cloudName?: string;
};

/** Cluster coordinates and optional account selection for a managed namespace list. */
export type ManagedNamespaceCollectionRequestOptions = Omit<
  ManagedNamespaceRequestOptions,
  'namespaceName' | 'subscriptionId'
> & {
  /** Subscription ID; omitted values use the active bound account subscription. */
  subscriptionId?: string;
};

/** Validates managed namespace target identifiers; omits subscription check when optional and undefined. */
export function validateManagedNamespaceTarget(
  target: {
    subscriptionId?: string;
    resourceGroup: string;
    clusterName: string;
    namespaceName: string;
    clusterType?: AksClusterReadOptions['clusterType'];
  },
  requireSubscriptionId = true
): void {
  if (target.clusterType && target.clusterType !== 'aks') {
    throw new AzureRequestError('Managed namespace requests do not support Arc clusters');
  }
  const { subscriptionId, resourceGroup, clusterName, namespaceName } = target;
  if (
    (requireSubscriptionId || subscriptionId !== undefined) &&
    (typeof subscriptionId !== 'string' || !isValidGuid(subscriptionId))
  ) {
    throw new AzureRequestError('The subscription ID must be a GUID.');
  }
  for (const [field, value] of Object.entries({ resourceGroup, clusterName })) {
    if (
      typeof value !== 'string' ||
      !value.trim() ||
      ['.', '..'].includes(value.trim()) ||
      /[/\\]/.test(value)
    ) {
      throw new AzureRequestError(
        `Invalid ${field}: expected a nonempty name without slashes, other than "." or "..".`
      );
    }
  }
  if (typeof namespaceName !== 'string' || !K8S_DNS_LABEL_PATTERN.test(namespaceName)) {
    throw new AzureRequestError('The namespace name must be a Kubernetes DNS label.');
  }
}

/** Validates the namespace target and resolves its ARM URL, cloud and credential. */
export async function managedNamespaceRequest(options: ManagedNamespaceRequestOptions) {
  validateManagedNamespaceTarget(options, true);
  const { subscriptionId, resourceGroup, clusterName, namespaceName } = options;
  const cloud =
    !options.credential && (!options.endpoint || !options.scope)
      ? await getAzureCloudEndpoints(options.cloudName, options.signal)
      : undefined;
  return {
    ...options,
    endpoint: options.endpoint ?? cloud?.endpoint,
    scope: options.scope ?? cloud?.scope,
    credential: options.credential ?? getSubscriptionCredential(subscriptionId),
    url: `/subscriptions/${subscriptionId}/resourceGroups/${encodeURIComponent(
      resourceGroup
    )}/providers/Microsoft.ContainerService/managedClusters/${encodeURIComponent(
      clusterName
    )}/managedNamespaces/${encodeURIComponent(namespaceName)}`,
    apiVersion: '2026-01-01',
  };
}

/**
 * @param options - Cluster target with an already resolved subscription and credential.
 * @returns An ARM request for the managed namespace collection rather than one item.
 */
export async function managedNamespaceCollectionRequest(
  options: ManagedNamespaceCollectionRequestOptions & { subscriptionId: string }
) {
  const request = await managedNamespaceRequest({
    ...options,
    namespaceName: 'validation',
  });
  return { ...request, url: request.url.replace(/\/validation$/, '') };
}
