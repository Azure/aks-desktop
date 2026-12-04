// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { K8s } from '@kinvolk/headlamp-plugin/lib';
import {
  type ApiClient,
  resourceDefToApiFactory,
} from '@kinvolk/headlamp-plugin/lib/lib/k8s/api/v1/factories';
import type { KubeNamespace } from '@kinvolk/headlamp-plugin/lib/lib/k8s/namespace';
import { updateManagedNamespace } from '../azure/az-namespaces';
import {
  PROJECT_ID_LABEL,
  PROJECT_MANAGED_BY_LABEL,
  PROJECT_MANAGED_BY_VALUE,
  RESOURCE_GROUP_LABEL,
  SUBSCRIPTION_LABEL,
} from '../constants/projectLabels';
import {
  generateNamespaceManifestObjects,
  type GenerateNamespaceManifestOptions,
} from './namespaceManifest';

async function applyCancellable(
  object: Record<string, any>,
  clusterName: string,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const body = {
    ...object,
    metadata: { ...(object.metadata as Record<string, unknown>) },
  };
  const endpoint = await resourceDefToApiFactory(body as any, clusterName);
  signal?.throwIfAborted();

  const resourceVersion = body.metadata.resourceVersion;
  delete body.metadata.resourceVersion;
  try {
    return await endpoint.post(body as any, {}, clusterName);
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (status !== 409 && status !== 403) throw error;
    signal?.throwIfAborted();
    body.metadata.resourceVersion = resourceVersion;
    return endpoint.put(body as any, {}, clusterName);
  }
}

/**
 * Fetches a namespace object via the Headlamp K8s API.
 */
export function fetchNamespaceData(name: string, cluster: string): Promise<KubeNamespace> {
  return new Promise((resolve, reject) => {
    const cancelFn = (K8s.ResourceClasses.Namespace.apiEndpoint as ApiClient<KubeNamespace>).get(
      name,
      ns => {
        void cancelFn.then(cancel => cancel()).catch(() => {});
        resolve(ns);
      },
      (err: any) => {
        void cancelFn.then(cancel => cancel()).catch(() => {});
        // Keep the status: callers need to tell "no such namespace" apart from
        // "could not ask" — a permission error or timeout is not evidence that
        // the name is free.
        const error = new Error(`Failed to fetch namespace: ${err}`) as Error & {
          status?: number;
        };
        error.status = typeof err?.status === 'number' ? err.status : undefined;
        reject(error);
      },
      {},
      cluster
    );
  });
}

/**
 * Creates a new Kubernetes namespace with AKS Desktop project labels on the given cluster.
 */
export async function createNamespaceAsProject(
  namespaceName: string,
  clusterName: string
): Promise<void> {
  const nsBody = {
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: {
      name: namespaceName,
      labels: {
        [PROJECT_ID_LABEL]: namespaceName,
        [PROJECT_MANAGED_BY_LABEL]: PROJECT_MANAGED_BY_VALUE,
      },
    },
  };

  await (K8s.ResourceClasses.Namespace.apiEndpoint as ApiClient<KubeNamespace>).post(
    nsBody,
    {},
    clusterName
  );
}

/**
 * Applies a native Kubernetes namespace manifest (Namespace + ResourceQuota +
 * NetworkPolicy + RoleBindings) to a cluster via the Headlamp K8s API.
 *
 * This is the AKS Hybrid & Edge (Arc) counterpart to `createManagedNamespace`
 * (ARM managed namespaces): Arc clusters have no managed namespace resource, so
 * the same wizard inputs are turned into native objects and applied through the
 * cluster's kubeconfig context.
 *
 * The `Namespace` is created, not applied: a collision fails instead of adopting
 * a namespace that already exists, which would otherwise stamp someone else's
 * namespace with this project's labels and then apply quotas and policies into
 * it. This function is therefore not idempotent — re-running it for an existing
 * project fails on the Namespace.
 *
 * Its children are applied with Headlamp's own `apply()` helper — the same one
 * its "apply YAML" flow uses — which resolves the API endpoint from the object's
 * `apiVersion`/`kind` (so any kind works, no hand-maintained kind map).
 *
 * Objects are applied in manifest order — the `Namespace` first, then its
 * namespaced children — and the call fails fast on the first error, so a failure
 * can leave partially-created resources; callers should surface the error.
 *
 * @param clusterName - Headlamp cluster (kubeconfig context) name to target.
 * @param options - Manifest inputs; mirrors the managed-namespace option surface.
 * @returns `{ success, error? }`, shaped like `createManagedNamespace`.
 */
export async function applyNamespaceManifest(
  clusterName: string,
  options: GenerateNamespaceManifestOptions & { signal?: AbortSignal }
): Promise<{ success: boolean; error?: string }> {
  const objects = generateNamespaceManifestObjects(options);

  for (const obj of objects) {
    try {
      options.signal?.throwIfAborted();
      if (obj.kind === 'Namespace') {
        // Create-only for the Namespace itself. `apply` is create-or-update, which
        // would silently adopt a namespace someone else owns — stamping it with
        // this project's labels and then applying quotas and policies into it —
        // whenever the wizard's pre-check was stale or lost a race. A collision
        // must fail here instead.
        await (K8s.ResourceClasses.Namespace.apiEndpoint as ApiClient<KubeNamespace>).post(
          obj as any,
          {},
          clusterName
        );
      } else {
        await applyCancellable(obj as any, clusterName, options.signal);
      }
    } catch (error) {
      const kind = (obj.kind as string) || 'resource';
      const name = (obj.metadata as { name?: string })?.name ?? '';
      const message = error instanceof Error ? error.message : String(error);
      return { success: false, error: `Failed to apply ${kind} "${name}": ${message}` };
    }
  }

  return { success: true };
}

/**
 * Applies AKS Desktop project labels to an existing namespace.
 *
 * For managed namespaces (those with subscriptionId/resourceGroup), labels are applied
 * via the shared ARM update helper because AKS admission webhooks block direct K8s API
 * label updates on managed namespaces.
 *
 * The helper merges the four project labels into existing labels and preserves other
 * namespace settings. For regular namespaces, labels are merged via the K8s API.
 *
 * @param options - Namespace and cluster names, with subscription/resource group identifying
 * a managed namespace when both are nonempty.
 * @returns Resolves after the update completes; rejects if reading or updating fails.
 */
export async function applyProjectLabels(options: {
  namespaceName: string;
  clusterName: string;
  subscriptionId: string;
  resourceGroup: string;
}): Promise<void> {
  const { namespaceName, clusterName, subscriptionId, resourceGroup } = options;

  const isManagedNamespace = !!subscriptionId && !!resourceGroup;

  if (isManagedNamespace) {
    await updateManagedNamespace({
      namespaceName,
      clusterName,
      subscriptionId,
      resourceGroup,
      labels: {
        [PROJECT_ID_LABEL]: namespaceName,
        [PROJECT_MANAGED_BY_LABEL]: PROJECT_MANAGED_BY_VALUE,
        [SUBSCRIPTION_LABEL]: subscriptionId,
        [RESOURCE_GROUP_LABEL]: resourceGroup,
      },
    });
  } else {
    const nsData = await fetchNamespaceData(namespaceName, clusterName);

    const updatedData = { ...nsData };
    updatedData.metadata = { ...updatedData.metadata };
    updatedData.metadata.labels = {
      ...updatedData.metadata.labels,
      [PROJECT_ID_LABEL]: namespaceName,
      [PROJECT_MANAGED_BY_LABEL]: PROJECT_MANAGED_BY_VALUE,
    };

    await K8s.ResourceClasses.Namespace.apiEndpoint.put(updatedData, {}, clusterName);
  }
}
