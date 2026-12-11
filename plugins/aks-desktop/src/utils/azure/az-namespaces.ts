// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.
import type { NamespaceTrafficPolicy } from '../kubernetes/namespaceManifest';
import { getErrorMessage } from './az-cli-core';
import {
  ARM_ENDPOINT,
  azListAll,
  azRequest,
  type AzRequestOptions,
  azRequestRaw,
  type AzResponse,
  AzureRequestError,
  createAzureRequestSignal,
  waitForAzureRetry,
} from './az-http';
import { getManagedClusterDetails } from './az-managed-clusters';
import {
  deleteManagedNamespaceViaRest,
  type ManagedNamespaceDeleteOptions,
} from './az-managed-namespace-delete';
import {
  managedNamespaceCollectionRequest,
  type ManagedNamespaceCollectionRequestOptions,
  managedNamespaceRequest,
  type ManagedNamespaceRequestOptions,
} from './az-managed-namespace-request';

export async function getManagedNamespaces(
  options: ManagedNamespaceCollectionRequestOptions
): Promise<string[]> {
  const request = await managedNamespaceCollectionRequest(options);
  const namespaces = await azListAll<{ name?: string }>({
    ...request,
    requireValueArray: true,
  });
  return namespaces.flatMap(namespace =>
    typeof namespace.name === 'string' && namespace.name ? [namespace.name] : []
  );
}

export async function getManagedNamespaceDetails(
  options: ManagedNamespaceRequestOptions
): Promise<any> {
  return azRequest(await managedNamespaceRequest(options));
}

export async function updateManagedNamespace(options: {
  clusterName: string;
  resourceGroup: string;
  namespaceName: string;
  cpuRequest?: number; // millicores
  cpuLimit?: number; // millicores
  memoryRequest?: number; // MiB
  memoryLimit?: number; // MiB
  ingressPolicy?: 'AllowAll' | 'AllowSameNamespace' | 'DenyAll';
  egressPolicy?: 'AllowAll' | 'AllowSameNamespace' | 'DenyAll';
  subscriptionId: string;
  noWait?: boolean;
  labels?: Record<string, string>;
}): Promise<any> {
  const request = await managedNamespaceRequest(options);
  const current = await azRequest<Record<string, any>>(request);
  const properties = current?.properties ?? {};
  const toMillicores = (value?: number) => (typeof value === 'number' ? `${value}m` : undefined);
  const toMiB = (value?: number) => (typeof value === 'number' ? `${value}Mi` : undefined);
  const quota = properties.defaultResourceQuota ?? {};
  const networkPolicy = properties.defaultNetworkPolicy ?? {};
  const updated = await azRequestRaw<Record<string, any>>({
    ...request,
    method: 'PUT',
    body: {
      location: current.location,
      properties: {
        adoptionPolicy: properties.adoptionPolicy ?? 'Never',
        deletePolicy: properties.deletePolicy ?? 'Keep',
        labels: { ...(properties.labels ?? {}), ...(options.labels ?? {}) },
        annotations: properties.annotations ?? {},
        defaultResourceQuota: {
          ...quota,
          ...(toMillicores(options.cpuRequest) && { cpuRequest: toMillicores(options.cpuRequest) }),
          ...(toMillicores(options.cpuLimit) && { cpuLimit: toMillicores(options.cpuLimit) }),
          ...(toMiB(options.memoryRequest) && { memoryRequest: toMiB(options.memoryRequest) }),
          ...(toMiB(options.memoryLimit) && { memoryLimit: toMiB(options.memoryLimit) }),
        },
        defaultNetworkPolicy: {
          ...networkPolicy,
          ...(options.ingressPolicy && { ingress: options.ingressPolicy }),
          ...(options.egressPolicy && { egress: options.egressPolicy }),
        },
      },
    },
  });
  if (options.noWait) return updated.data;
  const completion = await waitForNamespaceCreation(
    request,
    updated.headers.get('azure-asyncoperation'),
    {},
    updated
  );
  if (!completion.success) {
    throw new Error(completion.error ?? 'Failed to update managed namespace');
  }
  return updated.data;
}

/** Deletes the ARM resource without changing its Keep or Delete policy. */
export async function deleteManagedNamespace(
  options: ManagedNamespaceDeleteOptions
): Promise<{ success: boolean; stdout: string; stderr: string; error?: string }> {
  return deleteManagedNamespaceViaRest(options);
}

type NamespaceOptions = ManagedNamespaceRequestOptions;
type NamespaceResource = { properties?: { provisioningState?: string } };
type NamespaceOperation = { error?: { code?: string; message?: string } };
type NamespaceCreationResult = { success: boolean; stdout: string; stderr: string; error?: string };

/** Allows polling an accepted create again without sending another PUT. */
export interface ManagedNamespaceCreation {
  waitForCompletion: (
    options?: Pick<AzRequestOptions, 'signal' | 'timeoutMs'>
  ) => Promise<NamespaceCreationResult>;
}

/** Returns undefined if Azure cannot find the namespace. Other errors are thrown. */
async function readNamespace(request: AzRequestOptions) {
  try {
    const response = await azRequestRaw<NamespaceResource>(request);
    if (
      !response.data?.properties ||
      typeof response.data.properties !== 'object' ||
      Array.isArray(response.data.properties)
    ) {
      throw new Error('Missing or invalid managed namespace properties');
    }
    return response;
  } catch (error) {
    if (
      error instanceof AzureRequestError &&
      error.status === 404 &&
      ['NotFound', 'ResourceNotFound', 'NamespaceNotFound'].includes(error.code ?? '')
    ) {
      return undefined;
    }
    throw error;
  }
}

/** Returns 'unknown' if the namespace has no provisioning state, or 'notfound' if it does not exist. */
export async function checkNamespaceStatus(options: NamespaceOptions) {
  const linked = createAzureRequestSignal(options.signal, options.timeoutMs);
  try {
    const request = await managedNamespaceRequest({ ...options, signal: linked.signal });
    const resource = await readNamespace(request);
    return resource ? resource.data?.properties?.provisioningState ?? 'unknown' : 'notfound';
  } finally {
    linked.dispose();
  }
}

/** Sends one create request and waits for Azure to finish creating the namespace. */
export async function createManagedNamespace(
  options: NamespaceOptions & {
    cpuRequest: number;
    cpuLimit: number;
    memoryRequest: number;
    memoryLimit: number;
    ingressPolicy?: NamespaceTrafficPolicy;
    egressPolicy?: NamespaceTrafficPolicy;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    onAccepted?: (creation: ManagedNamespaceCreation) => void;
  }
): Promise<NamespaceCreationResult> {
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  const linked = createAzureRequestSignal(options.signal, timeoutMs);
  try {
    const { cpuRequest, cpuLimit, memoryRequest, memoryLimit } = options;
    if (
      ![cpuRequest, cpuLimit, memoryRequest, memoryLimit].every(n => Number.isFinite(n) && n >= 0)
    ) {
      throw new Error('CPU and memory requests and limits must be finite, non-negative numbers');
    }
    const request = await managedNamespaceRequest({ ...options, signal: linked.signal, timeoutMs });
    const { location } = await getManagedClusterDetails(request);
    if (!location?.trim()) throw new Error('Missing managed AKS cluster location');
    if (await readNamespace(request)) {
      throw new Error(`Managed namespace '${options.namespaceName}' already exists`);
    }
    const created = await azRequestRaw<NamespaceResource>({
      ...request,
      method: 'PUT',
      body: {
        location,
        properties: {
          adoptionPolicy: 'Never',
          deletePolicy: 'Keep',
          labels: options.labels ?? {},
          annotations: options.annotations ?? {},
          defaultResourceQuota: {
            cpuRequest: `${cpuRequest}m`,
            cpuLimit: `${cpuLimit}m`,
            memoryRequest: `${memoryRequest}Mi`,
            memoryLimit: `${memoryLimit}Mi`,
          },
          defaultNetworkPolicy: {
            ingress: options.ingressPolicy ?? 'AllowSameNamespace',
            egress: options.egressPolicy ?? 'AllowAll',
          },
        },
      },
    });
    const operationHeader = created.headers.get('azure-asyncoperation');
    const creation: ManagedNamespaceCreation = {
      waitForCompletion: waitOptions =>
        waitForNamespaceCreation(request, operationHeader, waitOptions),
    };
    options.onAccepted?.(creation);
    return await waitForNamespaceCreation(
      request,
      operationHeader,
      { signal: linked.signal, timeoutMs },
      created
    );
  } catch (error) {
    return {
      success: false,
      stdout: '',
      stderr: '',
      error: `Failed to create managed namespace: ${getErrorMessage(error)}`,
    };
  } finally {
    linked.dispose();
  }
}

/** Polls only the namespace from the accepted request, with a fresh cancellation and timeout budget. */
async function waitForNamespaceCreation(
  originalRequest: AzRequestOptions,
  operationHeader: string | null,
  options: Pick<AzRequestOptions, 'signal' | 'timeoutMs'> = {},
  initialResponse?: AzResponse<NamespaceResource>
): Promise<NamespaceCreationResult> {
  const timeoutMs = options.timeoutMs ?? originalRequest.timeoutMs ?? 5 * 60_000;
  const linked = createAzureRequestSignal(options.signal, timeoutMs);
  const request = { ...originalRequest, signal: linked.signal, timeoutMs };
  try {
    linked.signal.throwIfAborted();
    let response = initialResponse ?? (await readNamespace(request));
    for (;;) {
      const state = response?.data?.properties?.provisioningState?.toLowerCase();
      if (state === 'succeeded') return { success: true, stdout: '', stderr: '' };
      if (state && ['failed', 'error', 'canceled', 'cancelled'].includes(state)) {
        let detail = '';
        if (operationHeader) {
          const resourceUrl = new URL(request.url, request.endpoint ?? ARM_ENDPOINT);
          const operationUrl = new URL(operationHeader, resourceUrl);
          if (
            operationUrl.origin !== resourceUrl.origin ||
            operationUrl.username ||
            operationUrl.password
          ) {
            throw new Error(
              `Namespace provisioning ${state}. Refusing to read operation details from an untrusted URL`
            );
          }
          try {
            const operation = await azRequestRaw<NamespaceOperation>({
              ...request,
              url: operationUrl.href,
            });
            detail = [operation.data?.error?.code, operation.data?.error?.message]
              .filter(Boolean)
              .join(': ');
          } catch (error) {
            if (linked.signal.aborted) throw error;
            detail = `Could not read operation details: ${getErrorMessage(error)}`;
          }
        }
        throw new Error(`Namespace provisioning ${state}${detail ? `: ${detail}` : ''}`);
      }
      await waitForAzureRetry(response?.headers, linked.signal);
      response = await readNamespace(request);
    }
  } catch (error) {
    return {
      success: false,
      stdout: '',
      stderr: '',
      error: `Failed to create managed namespace: ${getErrorMessage(error)}`,
    };
  } finally {
    linked.dispose();
  }
}
