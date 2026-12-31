// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { K8s } from '@kinvolk/headlamp-plugin/lib';
import {
  type ApiClient,
  post as kubernetesPost,
  put as kubernetesPut,
} from '@kinvolk/headlamp-plugin/lib/ApiProxy';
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

const NAMESPACED_MANIFEST_APIS = {
  ResourceQuota: ['', 'v1', 'resourcequotas'],
  NetworkPolicy: ['networking.k8s.io', 'v1', 'networkpolicies'],
  RoleBinding: ['rbac.authorization.k8s.io', 'v1', 'rolebindings'],
} as const;
const KUBERNETES_WRITE_TIMEOUT_MS = 60_000;

function apiRoot(group: string, version: string): string {
  return group ? `/apis/${group}/${version}` : `/api/${version}`;
}

function namespacedCollectionUrl(
  api: (typeof NAMESPACED_MANIFEST_APIS)[keyof typeof NAMESPACED_MANIFEST_APIS],
  namespace: string
): string {
  const [group, version, resource] = api;
  return `${apiRoot(group, version)}/namespaces/${encodeURIComponent(namespace)}/${resource}`;
}

function namespaceUrl(namespace: string): string {
  return `${apiRoot('', 'v1')}/namespaces/${encodeURIComponent(namespace)}`;
}

async function runKubernetesWrite<T>(
  signal: AbortSignal | undefined,
  write: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  const abortFromCaller = () =>
    controller.abort(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
  if (signal?.aborted) {
    abortFromCaller();
  } else {
    signal?.addEventListener('abort', abortFromCaller, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(new Error('Kubernetes request timed out')),
    KUBERNETES_WRITE_TIMEOUT_MS
  );
  const requestSignal = controller.signal;
  let onAbort = () => {};
  try {
    requestSignal.throwIfAborted();
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(requestSignal.reason ?? new DOMException('Aborted', 'AbortError'));
      requestSignal.addEventListener('abort', onAbort, { once: true });
    });
    const result = await Promise.race([write(requestSignal), aborted]);
    requestSignal.throwIfAborted();
    return result;
  } catch (error) {
    requestSignal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abortFromCaller);
    requestSignal.removeEventListener('abort', onAbort!);
  }
}

async function applyCancellable(
  object: Record<string, any>,
  clusterName: string,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const kind = object.kind as string;
  const body = {
    ...object,
    metadata: { ...(object.metadata as Record<string, unknown>) },
  };
  const api = NAMESPACED_MANIFEST_APIS[kind as keyof typeof NAMESPACED_MANIFEST_APIS];
  if (!api) {
    throw new Error(`Unsupported namespaced manifest kind: ${kind}`);
  }
  const resourceVersion = body.metadata.resourceVersion;
  delete body.metadata.resourceVersion;
  try {
    const collectionUrl = namespacedCollectionUrl(
      api,
      (body.metadata as { namespace: string }).namespace
    );
    return await runKubernetesWrite(signal, requestSignal =>
      kubernetesPost(collectionUrl, body, true, { cluster: clusterName, signal: requestSignal })
    );
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (status !== 409 && status !== 403) throw error;
    signal?.throwIfAborted();
    body.metadata.resourceVersion = resourceVersion;
    const metadata = body.metadata as { namespace: string; name: string };
    const objectUrl = `${namespacedCollectionUrl(api, metadata.namespace)}/${encodeURIComponent(
      metadata.name
    )}`;
    return runKubernetesWrite(signal, requestSignal =>
      kubernetesPut(objectUrl, body as any, true, {
        cluster: clusterName,
        signal: requestSignal,
      })
    );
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
  clusterName: string,
  signal?: AbortSignal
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

  await runKubernetesWrite(signal, requestSignal =>
    kubernetesPost(`${apiRoot('', 'v1')}/namespaces`, nsBody, true, {
      cluster: clusterName,
      signal: requestSignal,
    })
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
 * Its supported children are applied through the packaged Headlamp `ApiProxy`
 * factory using an explicit kind-to-group/resource table.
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
      if (obj.kind === 'Namespace') {
        // Create-only for the Namespace itself. `apply` is create-or-update, which
        // would silently adopt a namespace someone else owns — stamping it with
        // this project's labels and then applying quotas and policies into it —
        // whenever the wizard's pre-check was stale or lost a race. A collision
        // must fail here instead.
        await runKubernetesWrite(options.signal, requestSignal =>
          kubernetesPost(`${apiRoot('', 'v1')}/namespaces`, obj, true, {
            cluster: clusterName,
            signal: requestSignal,
          })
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
  signal?: AbortSignal;
}): Promise<void> {
  const { namespaceName, clusterName, subscriptionId, resourceGroup, signal } = options;

  const isManagedNamespace = !!subscriptionId && !!resourceGroup;

  if (isManagedNamespace) {
    await updateManagedNamespace({
      namespaceName,
      clusterName,
      subscriptionId,
      resourceGroup,
      ...(signal ? { signal } : {}),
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

    await runKubernetesWrite(signal, requestSignal =>
      kubernetesPut(namespaceUrl(namespaceName), updatedData, true, {
        cluster: clusterName,
        signal: requestSignal,
      })
    );
  }
}
