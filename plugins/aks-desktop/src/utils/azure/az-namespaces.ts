// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.
import type { NamespaceTrafficPolicy } from '../kubernetes/namespaceManifest';
import { getErrorMessage } from './az-cli-core';
import {
  ARM_ENDPOINT,
  azListAll,
  type AzRequestOptions,
  azRequestRaw,
  type AzResponse,
  AzureRequestError,
  createAzureRequestSignal,
  waitForAzureRetry,
} from './az-http';
import { getManagedClusterDetails } from './az-managed-clusters';
import { resolveBoundNamespaceAuth } from './az-managed-namespace-auth';
import {
  deleteManagedNamespaceViaRest,
  type ManagedNamespaceDeleteOptions,
} from './az-managed-namespace-delete';
import {
  managedNamespaceCollectionRequest,
  type ManagedNamespaceCollectionRequestOptions,
  managedNamespaceRequest,
  type ManagedNamespaceRequestOptions,
  validateManagedNamespaceTarget,
} from './az-managed-namespace-request';
import type {
  ManagedNamespaceResource,
  ManagedNamespaceScope,
  ManagedNamespaceUpdateOptions,
} from './az-managed-namespace-update';
import {
  getManagedNamespaceResource,
  updateManagedNamespaceResource,
} from './az-managed-namespace-update';

/**
 * @param options - Cluster target and optional subscription. Injected credentials require
 * an explicit subscription; otherwise the current account supplies the default.
 * @returns Managed namespace names across all ARM pages.
 */
export async function getManagedNamespaces(
  options: ManagedNamespaceCollectionRequestOptions
): Promise<string[]> {
  const auth =
    options.credential === undefined
      ? await resolveBoundNamespaceAuth({
          subscriptionId: options.subscriptionId,
          cloudName: options.cloudName,
          endpoint: options.endpoint,
          scope: options.scope,
          tenantId: options.tenantId,
          signal: options.signal,
          validateResolvedSubscription: subscriptionId =>
            validateManagedNamespaceTarget(
              {
                subscriptionId,
                resourceGroup: options.resourceGroup,
                clusterName: options.clusterName,
                namespaceName: 'validation',
                clusterType: options.clusterType,
              },
              true
            ),
        })
      : undefined;
  const subscriptionId = auth?.subscriptionId ?? options.subscriptionId;
  if (!subscriptionId) throw new AzureRequestError('The subscription ID must be a GUID.');
  const request = await managedNamespaceCollectionRequest({
    ...options,
    subscriptionId,
    endpoint: auth?.endpoint ?? options.endpoint,
    scope: auth?.scope ?? options.scope,
    tenantId: auth?.tenantId ?? options.tenantId,
    credential: auth?.credential ?? options.credential,
  });
  const namespaces = await azListAll<{ name?: string }>({
    ...request,
    requireValueArray: true,
  });
  return namespaces.flatMap(namespace =>
    typeof namespace.name === 'string' && namespace.name ? [namespace.name] : []
  );
}

/**
 * Reads a managed namespace as its full ARM resource.
 * @param options - Cluster, resource group, namespace, optional subscription and cancellation.
 * @returns Validated full managed namespace ARM resource.
 */
export async function getManagedNamespaceDetails(
  options: ManagedNamespaceScope
): Promise<ManagedNamespaceResource> {
  return getManagedNamespaceResource(options);
}

/**
 * Updates writable namespace settings without clearing unrelated settings.
 * @param options - Scope and quota/policy changes or labels merged over existing labels.
 * @returns Final ARM resource after success, or accepted PUT body when noWait is true.
 */
export function updateManagedNamespace(
  options: ManagedNamespaceUpdateOptions & { noWait?: false }
): Promise<ManagedNamespaceResource>;
export function updateManagedNamespace(options: ManagedNamespaceUpdateOptions): Promise<unknown>;
export async function updateManagedNamespace(
  options: ManagedNamespaceUpdateOptions
): Promise<unknown> {
  return updateManagedNamespaceResource(options);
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
