// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.
// Azure Container Registry functions.

import { getErrorMessage, isValidGuid } from './az-cli-core';
import { getAzureCloudEndpoints } from './az-cloud';
import {
  azListAll,
  azRequest,
  type AzRequestOptions,
  azRequestRaw,
  type AzResponse,
  AzureRequestError,
  waitForAzureRetry,
} from './az-http';
import { registerContainerRegistryProvider } from './az-resource-providers';
import { getSubscriptionCredential } from './az-token';
import { isValidAzResourceGroupName } from './az-validation';

const ACR_API_VERSION = '2023-07-01';
const CREATE_TIMEOUT_MS = 10 * 60 * 1000;

/** Azure Container Registry name: 5-50 lowercase alphanumeric characters. */
export const ACR_NAME_PATTERN = /^[a-z0-9]{5,50}$/;

/** Full ARM resource ID for an Azure Container Registry, capturing the subscription ID. */
const ACR_RESOURCE_ID_PATTERN =
  /^\/subscriptions\/([^/?#]+)\/resourceGroups\/[^/?#]+\/providers\/Microsoft\.ContainerRegistry\/registries\/[a-zA-Z0-9]+$/i;

/** Registry RBAC permission mode reported by ARM (`2025-11-01`). */
export type AcrRoleAssignmentMode = 'AbacRepositoryPermissions' | 'LegacyRegistryPermissions';

/**
 * Reads a registry's `roleAssignmentMode` via ARM (`2025-11-01`) so callers can
 * select between legacy (`AcrPush`/`AcrPull`) and ABAC repository roles.
 *
 * @param acrResourceId - Full ARM resource ID of the container registry.
 * @returns `'AbacRepositoryPermissions'` or `'LegacyRegistryPermissions'`.
 * @throws When `acrResourceId` is malformed or the ARM read fails.
 */
export async function getRegistryRoleAssignmentMode(
  acrResourceId: string
): Promise<AcrRoleAssignmentMode> {
  const normalized = acrResourceId.trim().replace(/\/+$/, '');
  const match = ACR_RESOURCE_ID_PATTERN.exec(normalized);
  if (!match) {
    throw new Error('Invalid ACR resource ID');
  }
  const { endpoint, scope } = await getAzureCloudEndpoints();
  const response = await azRequest<{ properties?: { roleAssignmentMode?: string } }>({
    url: normalized,
    apiVersion: '2025-11-01',
    credential: getSubscriptionCredential(match[1]),
    endpoint,
    scope,
  });
  return response?.properties?.roleAssignmentMode === 'AbacRepositoryPermissions'
    ? 'AbacRepositoryPermissions'
    : 'LegacyRegistryPermissions';
}

/** Shared validation error for invalid ACR names. */
export const ACR_NAME_ERROR = 'Registry name must be 5-50 lowercase alphanumeric characters.';

interface RegistryResource {
  id: string;
  name: string;
  location: string;
  sku?: { name?: AcrSku } | AcrSku;
  properties?: {
    loginServer?: string;
    provisioningState?: string;
  };
}

interface RegistryOperation {
  status?: string;
  error?: {
    code?: string;
    message?: string;
  };
}

type RegistryRequest = Required<
  Pick<
    AzRequestOptions,
    'endpoint' | 'scope' | 'credential' | 'apiVersion' | 'signal' | 'timeoutMs'
  >
>;

function registryResourceGroup(id: string): string {
  const segments = id.split('/');
  const index = segments.findIndex(segment => segment.toLowerCase() === 'resourcegroups');
  return index >= 0 && segments[index + 1] ? decodeURIComponent(segments[index + 1]) : '';
}

async function submitRegistryCreation(
  subscriptionId: string,
  createRequest: RegistryRequest & Pick<AzRequestOptions, 'url' | 'method' | 'body'>
): Promise<AzResponse<RegistryResource>> {
  let registrationRequested = false;
  let registrationRetryAttempt = 0;
  for (;;) {
    try {
      return await azRequestRaw<RegistryResource>(createRequest);
    } catch (error) {
      if (
        !(error instanceof AzureRequestError) ||
        error.code !== 'MissingSubscriptionRegistration'
      ) {
        throw error;
      }
      if (registrationRequested) {
        await waitForAzureRetry(undefined, createRequest.signal, registrationRetryAttempt++);
      } else {
        const registration = await registerContainerRegistryProvider(subscriptionId, {
          endpoint: createRequest.endpoint,
          scope: createRequest.scope,
          credential: createRequest.credential,
          signal: createRequest.signal,
          timeoutMs: createRequest.timeoutMs,
          waitUntilRegistered: false,
        });
        if (!registration.success) throw new Error(registration.error);
        registrationRequested = true;
      }
    }
  }
}

async function waitForRegistryOperation(
  request: RegistryRequest,
  url: string,
  response: AzResponse<RegistryResource>
): Promise<AzResponse<RegistryResource>> {
  const operationHeader = response.headers.get('azure-asyncoperation');
  if (!operationHeader) return response;

  const resourceUrl = new URL(url, request.endpoint);
  const operationUrl = new URL(operationHeader, resourceUrl);
  if (operationUrl.origin !== resourceUrl.origin) {
    throw new AzureRequestError('Refusing to poll registry creation on an untrusted host');
  }

  let headers = response.headers;
  for (;;) {
    await waitForAzureRetry(headers, request.signal);
    const operation = await azRequestRaw<RegistryOperation>({
      ...request,
      url: operationUrl.href,
    });
    headers = operation.headers;
    const status = operation.data?.status;
    if (typeof status !== 'string' || !status.trim()) {
      throw new AzureRequestError('Registry creation operation response is missing its status');
    }
    const normalizedStatus = status.toLowerCase();
    if (normalizedStatus === 'succeeded') break;
    if (['failed', 'canceled', 'cancelled'].includes(normalizedStatus)) {
      const detail = operation.data?.error;
      throw new AzureRequestError(
        [detail?.code, detail?.message ?? 'Registry creation failed'].filter(Boolean).join(': '),
        { code: detail?.code }
      );
    }
  }
  return azRequestRaw<RegistryResource>({ ...request, url });
}

async function waitForRegistryProvisioning(
  request: RegistryRequest,
  url: string,
  response: AzResponse<RegistryResource>
): Promise<RegistryResource | undefined> {
  let registry = response.data;
  let state = registry?.properties?.provisioningState;
  if (state !== undefined && (typeof state !== 'string' || !state.trim())) {
    throw new AzureRequestError('Registry creation response is missing its provisioning state');
  }
  if (typeof state === 'string') {
    let headers = response.headers;
    for (;;) {
      const normalizedState = state.toLowerCase();
      if (normalizedState === 'succeeded') break;
      if (['failed', 'canceled', 'cancelled'].includes(normalizedState)) {
        throw new AzureRequestError(`Registry provisioning failed: ${state}`);
      }
      await waitForAzureRetry(headers, request.signal);
      const progress = await azRequestRaw<RegistryResource>({ ...request, url });
      headers = progress.headers;
      registry = progress.data;
      state = registry?.properties?.provisioningState;
      if (typeof state !== 'string' || !state.trim()) {
        throw new AzureRequestError(
          'Registry provisioning response is missing its provisioning state'
        );
      }
    }
  }
  return registry;
}

/**
 * Creates an Azure Container Registry.
 */
export async function createContainerRegistry(options: {
  registryName: string;
  resourceGroup: string;
  subscriptionId: string;
  location: string;
  sku?: 'Basic' | 'Standard' | 'Premium';
}): Promise<{ success: boolean; id?: string; loginServer?: string; error?: string }> {
  const { registryName, resourceGroup, subscriptionId, location, sku = 'Basic' } = options;

  if (!isValidGuid(subscriptionId)) {
    return { success: false, error: 'Invalid subscription ID format' };
  }
  if (!ACR_NAME_PATTERN.test(registryName)) {
    return {
      success: false,
      error: `Invalid registry name: ${ACR_NAME_ERROR}`,
    };
  }
  if (!isValidAzResourceGroupName(resourceGroup)) {
    return { success: false, error: 'Invalid resource group name format' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new AzureRequestError('Registry creation timed out')),
    CREATE_TIMEOUT_MS
  );
  try {
    const cloud = await getAzureCloudEndpoints(undefined, controller.signal);
    const request: RegistryRequest = {
      endpoint: cloud.endpoint,
      scope: cloud.scope,
      credential: getSubscriptionCredential(subscriptionId),
      apiVersion: ACR_API_VERSION,
      signal: controller.signal,
      timeoutMs: CREATE_TIMEOUT_MS,
    };
    const url =
      `/subscriptions/${encodeURIComponent(subscriptionId)}` +
      `/resourceGroups/${encodeURIComponent(resourceGroup)}` +
      `/providers/Microsoft.ContainerRegistry/registries/${encodeURIComponent(registryName)}`;
    const response = await submitRegistryCreation(subscriptionId, {
      ...request,
      url,
      method: 'PUT',
      body: { location, sku: { name: sku } },
    });
    const completed = await waitForRegistryOperation(request, url, response);
    const registry = await waitForRegistryProvisioning(request, url, completed);

    if (
      typeof registry?.id !== 'string' ||
      !registry.id.trim() ||
      typeof registry.properties?.loginServer !== 'string' ||
      !registry.properties.loginServer.trim()
    ) {
      throw new AzureRequestError('Registry creation returned an incomplete registry');
    }
    return {
      success: true,
      id: registry.id,
      loginServer: registry.properties.loginServer,
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to create container registry: ${getErrorMessage(error)}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export type AcrSku = 'Basic' | 'Standard' | 'Premium';

export interface AcrInfo {
  id: string;
  name: string;
  resourceGroup: string;
  loginServer: string;
  location: string;
  sku: AcrSku;
}

export async function getContainerRegistries(subscriptionId: string): Promise<AcrInfo[]> {
  if (!isValidGuid(subscriptionId)) {
    throw new Error('Invalid subscription ID format');
  }

  try {
    const cloud = await getAzureCloudEndpoints();
    const registries = await azListAll<RegistryResource>({
      requireValueArray: true,
      url:
        `/subscriptions/${encodeURIComponent(subscriptionId)}` +
        '/providers/Microsoft.ContainerRegistry/registries',
      apiVersion: ACR_API_VERSION,
      endpoint: cloud.endpoint,
      scope: cloud.scope,
      credential: getSubscriptionCredential(subscriptionId),
    });
    return registries.map(registry => ({
      id: registry.id,
      name: registry.name,
      resourceGroup: registryResourceGroup(registry.id),
      loginServer: registry.properties?.loginServer ?? '',
      location: registry.location,
      sku: (typeof registry.sku === 'string' ? registry.sku : registry.sku?.name) ?? 'Basic',
    }));
  } catch (error) {
    throw new Error(`Failed to get container registries: ${getErrorMessage(error)}`);
  }
}
