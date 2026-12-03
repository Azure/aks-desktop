// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.
import type { NamespaceTrafficPolicy } from '../kubernetes/namespaceManifest';
import { debugLog, getErrorMessage, isAzError, needsRelogin, runCommandAsync } from './az-cli-core';
import {
  ARM_ENDPOINT,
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
  managedNamespaceRequest,
  type ManagedNamespaceRequestOptions,
} from './az-managed-namespace-request';

export async function getManagedNamespaces(options: {
  clusterName: string;
  resourceGroup: string;
  subscriptionId: string;
}): Promise<string[]> {
  const { clusterName, resourceGroup, subscriptionId } = options;

  const args = [
    'aks',
    'namespace',
    'list',
    '--cluster-name',
    clusterName,
    '--resource-group',
    resourceGroup,
  ];

  // Add subscription if provided
  if (subscriptionId) {
    args.push('--subscription', subscriptionId);
  }

  args.push('--output', 'json');

  debugLog('Getting managed namespaces:', 'az', args.join(' '));

  const { stdout, stderr } = await runCommandAsync('az', args);

  if (stderr && needsRelogin(stderr)) {
    throw new Error('Authentication required. Please log in to Azure CLI: az login');
  }

  if (stderr && isAzError(stderr)) {
    throw new Error(`Failed to get managed namespaces: ${stderr}`);
  }

  try {
    const result = JSON.parse(stdout || '[]');

    // Extract namespace names from the response
    if (Array.isArray(result)) {
      return result.map((ns: any) => ns.name || ns).filter(Boolean);
    }

    // If it's an object with a namespaces property
    if (result.namespaces && Array.isArray(result.namespaces)) {
      return result.namespaces.map((ns: any) => ns.name || ns).filter(Boolean);
    }

    return [];
  } catch (error) {
    throw new Error(`Failed to parse managed namespaces response: ${error}`);
  }
}

export async function getManagedNamespaceDetails(options: {
  clusterName: string;
  resourceGroup: string;
  namespaceName: string;
  subscriptionId?: string;
}): Promise<any> {
  const { clusterName, resourceGroup, namespaceName, subscriptionId } = options;

  const args = [
    'aks',
    'namespace',
    'show',
    '--cluster-name',
    clusterName,
    '--resource-group',
    resourceGroup,
    '--name',
    namespaceName,
  ];

  // Add subscription if provided
  if (subscriptionId) {
    args.push('--subscription', subscriptionId);
  }

  args.push('--output', 'json');

  debugLog('Getting managed namespace details:', 'az', args.join(' '));

  const { stdout, stderr } = await runCommandAsync('az', args);

  if (stderr && needsRelogin(stderr)) {
    throw new Error('Authentication required. Please log in to Azure CLI: az login');
  }

  if (stderr && isAzError(stderr)) {
    console.error('Failed to get managed namespace details:', stderr);
    throw new Error(`Failed to get managed namespace details: ${stderr}`);
  }

  try {
    const result = JSON.parse(stdout || '{}');

    // Return the full namespace object which typically includes:
    // - metadata: { name, labels, annotations, creationTimestamp, resourceVersion }
    // - spec: { ... }
    // - status: { ... }
    return result;
  } catch (error) {
    console.error('Failed to parse managed namespace details response:', error);
    throw new Error(`Failed to parse managed namespace details: ${error}`);
  }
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
  subscriptionId?: string;
  noWait?: boolean;
}): Promise<any> {
  const {
    clusterName,
    resourceGroup,
    namespaceName,
    cpuRequest,
    cpuLimit,
    memoryRequest,
    memoryLimit,
    ingressPolicy,
    egressPolicy,
    subscriptionId,
    noWait,
  } = options;

  const args: string[] = [
    'aks',
    'namespace',
    'update',
    '--cluster-name',
    clusterName,
    '--resource-group',
    resourceGroup,
    '--name',
    namespaceName,
  ];

  const toMillicores = (v?: number) => (typeof v === 'number' ? `${v}m` : undefined);
  const toMiB = (v?: number) => (typeof v === 'number' ? `${v}Mi` : undefined);

  const maybePush = (flag: string, value?: string) => {
    if (value) {
      args.push(flag, value);
    }
  };

  maybePush('--cpu-request', toMillicores(cpuRequest));
  maybePush('--cpu-limit', toMillicores(cpuLimit));
  maybePush('--memory-request', toMiB(memoryRequest));
  maybePush('--memory-limit', toMiB(memoryLimit));
  maybePush('--ingress-policy', ingressPolicy as string | undefined);
  maybePush('--egress-policy', egressPolicy as string | undefined);

  // Re-pass existing labels to pass into az namespace update command
  // so the ARM PUT doesn't wipe them.
  try {
    const current = await getManagedNamespaceDetails({
      clusterName,
      resourceGroup,
      namespaceName,
      subscriptionId,
    });
    const labels = current?.properties?.labels ?? current?.labels;
    const entries = labels && typeof labels === 'object' ? Object.entries(labels) : [];
    if (entries.length > 0) {
      args.push('--labels', ...entries.map(([k, v]) => `${k}=${v}`));
    }
  } catch (error) {
    throw new Error(
      `Failed to read existing namespace labels before update; aborting to avoid wiping labels: ${getErrorMessage(
        error
      )}`
    );
  }

  if (subscriptionId) {
    args.push('--subscription', subscriptionId);
  }
  if (noWait) {
    args.push('--no-wait');
  }

  args.push('--output', 'json');

  const { stdout, stderr } = await runCommandAsync('az', args);

  if (stderr && needsRelogin(stderr)) {
    throw new Error('Authentication required. Please log in to Azure CLI: az login');
  }
  if (stderr && isAzError(stderr)) {
    throw new Error(`Failed to update managed namespace: ${stderr}`);
  }

  try {
    return JSON.parse(stdout || '{}');
  } catch {
    // Some updates might not return a body; return empty object on success
    return {};
  }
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
