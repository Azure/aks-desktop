// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import type { ClusterType } from './aks';
import type { AzRequestOptions, AzResponse } from './az-http';
import {
  ARM_ENDPOINT,
  azRequestRaw,
  AzureRequestError,
  createAzureRequestSignal,
  waitForAzureRetry,
} from './az-http';
import { resolveBoundNamespaceAuth } from './az-managed-namespace-auth';
import {
  buildManagedNamespaceUpdateBody,
  isRecord,
  validateManagedNamespaceResource,
  validateUpdateOptions,
} from './az-managed-namespace-payload';
import {
  managedNamespaceRequest,
  validateManagedNamespaceTarget,
} from './az-managed-namespace-request';

const UPDATE_TIMEOUT_MS = 10 * 60 * 1000;
type Policy = 'AllowAll' | 'AllowSameNamespace' | 'DenyAll';
type PollTarget = { url: string; kind: 'operation' | 'location' | 'resource' };

/** Scope of a single AKS managed namespace and optional REST/authentication overrides. */
export interface ManagedNamespaceScope
  extends Pick<
    AzRequestOptions,
    'credential' | 'endpoint' | 'scope' | 'tenantId' | 'signal' | 'timeoutMs'
  > {
  /** Name of the AKS cluster. */
  clusterName: string;
  /** Resource group containing the cluster. */
  resourceGroup: string;
  /** Managed namespace name. */
  namespaceName: string;
  /** Subscription ID; required with an injected credential, otherwise defaults to the active CLI account. */
  subscriptionId?: string;
  /** Optional discriminator; any supplied value other than aks is rejected before HTTP. */
  clusterType?: ClusterType;
  /** Optional cloud name for CLI cloud discovery; defaults to the active CLI account's cloud. */
  cloudName?: string;
}

/** Writable changes merged over the current managed namespace. */
export interface ManagedNamespaceUpdateOptions extends ManagedNamespaceScope {
  /** CPU request in millicores; undefined preserves the current value. */
  cpuRequest?: number;
  /** CPU limit in millicores; undefined preserves the current value. */
  cpuLimit?: number;
  /** Memory request in MiB; undefined preserves the current value. */
  memoryRequest?: number;
  /** Memory limit in MiB; undefined preserves the current value. */
  memoryLimit?: number;
  /** Ingress policy; undefined preserves the current value. */
  ingressPolicy?: Policy;
  /** Egress policy; undefined preserves the current value. */
  egressPolicy?: Policy;
  /** Labels to merge over current labels, retaining unrelated keys. */
  labels?: Record<string, string>;
  /** Return the accepted PUT body without polling or the final GET. */
  noWait?: boolean;
}

/** Full ARM resource returned by managed namespace GET. */
export interface ManagedNamespaceResource {
  /** ARM resource ID. */
  id: string;
  /** Resource name. */
  name: string;
  /** ARM resource type. */
  type: string;
  /** Azure resource location. */
  location: string;
  /** Optional ARM tags. */
  tags?: Record<string, string>;
  /** Read-only concurrency token, when returned by ARM. */
  eTag?: string;
  /** Namespace properties, including read-only service response fields. */
  properties: Record<string, unknown>;
  /** Other ARM response fields are retained for callers. */
  [key: string]: unknown;
}

function resolveNamespaceUrl(path: string, endpoint = ARM_ENDPOINT): URL {
  let url: URL;
  try {
    url = new URL(path, endpoint);
  } catch {
    throw new AzureRequestError(`Invalid Azure endpoint URL: ${endpoint}`);
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new AzureRequestError(`Azure requests must use HTTPS without credentials: ${url.origin}`);
  }
  return url;
}

async function resourceContext(options: ManagedNamespaceScope) {
  if (options.endpoint !== undefined) {
    resolveNamespaceUrl('/', options.endpoint);
  }
  if (options.credential) {
    const targetRequest = await managedNamespaceRequest({
      ...options,
      subscriptionId: options.subscriptionId ?? '',
    });
    const resourceUrl = resolveNamespaceUrl(targetRequest.url, targetRequest.endpoint);
    return {
      url: resourceUrl.href,
      origin: resourceUrl.origin,
      apiVersion: targetRequest.apiVersion,
      endpoint: targetRequest.endpoint,
      tenantId: targetRequest.tenantId,
      scope: targetRequest.scope,
      credential: targetRequest.credential,
      subscriptionId: options.subscriptionId,
      verifyAccount: async () => {},
    };
  }
  validateManagedNamespaceTarget(options, false);
  const auth = await resolveBoundNamespaceAuth({
    subscriptionId: options.subscriptionId,
    cloudName: options.cloudName,
    endpoint: options.endpoint,
    scope: options.scope,
    tenantId: options.tenantId,
    signal: options.signal,
    validateResolvedSubscription: subscriptionId =>
      validateManagedNamespaceTarget({ ...options, subscriptionId }, true),
  });
  const targetRequest = await managedNamespaceRequest({
    subscriptionId: auth.subscriptionId,
    resourceGroup: options.resourceGroup,
    clusterName: options.clusterName,
    namespaceName: options.namespaceName,
    clusterType: options.clusterType,
    endpoint: auth.endpoint,
    scope: auth.scope,
    tenantId: auth.tenantId,
    credential: auth.credential,
    signal: options.signal,
  });
  const resourceUrl = resolveNamespaceUrl(targetRequest.url, auth.endpoint);
  return {
    url: resourceUrl.href,
    origin: resourceUrl.origin,
    apiVersion: targetRequest.apiVersion,
    endpoint: targetRequest.endpoint,
    tenantId: targetRequest.tenantId,
    scope: targetRequest.scope,
    credential: targetRequest.credential,
    subscriptionId: auth.verificationSubscriptionId,
    verifyAccount: auth.verifyAccount,
  };
}

async function request(
  url: string,
  context: Awaited<ReturnType<typeof resourceContext>> &
    Partial<Pick<AzRequestOptions, 'timeoutMs'>>,
  signal?: AbortSignal,
  extra: Partial<AzRequestOptions> = {},
  forceAccountVerification = false
) {
  await context.verifyAccount(forceAccountVerification, signal);
  return azRequestRaw<unknown>({
    url,
    apiVersion: context.apiVersion,
    endpoint: context.endpoint,
    tenantId: context.tenantId,
    scope: context.scope,
    credential: context.credential,
    timeoutMs: context.timeoutMs,
    signal,
    ...extra,
  });
}

/**
 * Reads a managed namespace without flattening its ARM resource shape.
 * @param options - Namespace scope and optional cancellation signal.
 * @returns The validated full ARM resource, retaining read-only response fields.
 */
export async function getManagedNamespaceResource(
  options: ManagedNamespaceScope
): Promise<ManagedNamespaceResource> {
  const linked = createAzureRequestSignal(options.signal, options.timeoutMs);
  try {
    const context = {
      ...(await resourceContext({ ...options, signal: linked.signal })),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };
    return validateManagedNamespaceResource(
      (await request(context.url, context, linked.signal)).data
    );
  } finally {
    linked.dispose();
  }
}

function state(value: unknown, operation: boolean, response: AzResponse<unknown>): string {
  const raw = isRecord(value)
    ? operation
      ? value.status
      : isRecord(value.properties)
      ? value.properties.provisioningState
      : undefined
    : undefined;
  if (typeof raw !== 'string' || !raw.trim())
    throw operationError('Malformed operation status', response);
  const status = raw.toLowerCase();
  if (['failed', 'error', 'canceled', 'cancelled'].includes(status)) {
    throw operationError(`Managed namespace operation ${raw}`, response);
  }
  if (status === 'succeeded') return status;
  return status;
}

function operationError(message: string, response: AzResponse<unknown>): AzureRequestError {
  const error = isRecord(response.data) && isRecord(response.data.error) ? response.data.error : {};
  const requestId =
    response.headers.get('x-ms-request-id') ?? response.headers.get('request-id') ?? undefined;
  const correlationId = response.headers.get('x-ms-correlation-request-id') ?? undefined;
  const code = typeof error.code === 'string' ? error.code : undefined;
  const detail = typeof error.message === 'string' ? error.message : undefined;
  return new AzureRequestError(
    [
      message,
      code,
      detail,
      requestId && `request ID ${requestId}`,
      correlationId && `correlation ID ${correlationId}`,
    ]
      .filter(Boolean)
      .join(': '),
    { status: response.status, requestId, correlationId, code }
  );
}

function continuation(
  response: AzResponse<unknown>,
  base: string,
  origin: string
): PollTarget | undefined {
  const asyncUrl = response.headers.get('azure-asyncoperation');
  const location = asyncUrl ?? response.headers.get('location');
  if (!location) return undefined;
  let next: URL;
  try {
    next = new URL(location, base);
  } catch {
    throw operationError('Invalid operation URL', response);
  }
  if (next.origin !== origin || next.username || next.password) {
    throw operationError('Refusing untrusted managed namespace operation URL', response);
  }
  return { url: next.href, kind: asyncUrl ? 'operation' : 'location' };
}

/**
 * Merges writable settings into a fresh GET and submits one ARM PUT.
 * If ARM returns an ETag, it is forwarded as If-Match; enforcement by this API is not guaranteed.
 * @param options - Scope, desired quota/policy/label changes, and optional no-wait or cancellation.
 * @returns Accepted PUT body for noWait; otherwise the full resource from the final successful GET.
 */
export function updateManagedNamespaceResource(
  options: ManagedNamespaceUpdateOptions & { noWait?: false }
): Promise<ManagedNamespaceResource>;
export function updateManagedNamespaceResource(
  options: ManagedNamespaceUpdateOptions
): Promise<unknown>;
export async function updateManagedNamespaceResource(
  options: ManagedNamespaceUpdateOptions
): Promise<unknown> {
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(
    () =>
      controller.abort(
        new AzureRequestError('Managed namespace update timed out after 10 minutes')
      ),
    UPDATE_TIMEOUT_MS
  );
  const signal = controller.signal;
  try {
    validateUpdateOptions(options);
    const context = {
      ...(await resourceContext({ ...options, signal })),
      timeoutMs: UPDATE_TIMEOUT_MS,
    };
    const { url, origin } = context;
    const initial = await request(url, context, signal);
    const current = validateManagedNamespaceResource(initial.data);
    const etag = initial.headers.get('etag') ?? current.eTag;
    let response = await request(
      url,
      context,
      signal,
      {
        method: 'PUT',
        body: buildManagedNamespaceUpdateBody(current, options),
        ...(etag ? { ifMatch: etag } : {}),
      },
      true
    );
    if (![200, 201, 202].includes(response.status)) {
      throw operationError('Unexpected managed namespace PUT response', response);
    }
    const putState =
      isRecord(response.data) && isRecord(response.data.properties)
        ? response.data.properties.provisioningState
        : undefined;
    if (putState !== undefined) state(response.data, false, response);
    if (options.noWait) return response.data ?? {};
    let next = continuation(response, url, origin);
    let pending = response.status === 202 || Boolean(next);
    if (putState !== undefined)
      pending = state(response.data, false, response) !== 'succeeded' || pending;
    next ??= { url, kind: 'resource' };
    while (pending) {
      await waitForAzureRetry(response.headers, signal);
      response = await request(next.url, context, signal);
      if (
        next.kind === 'location' &&
        response.data === undefined &&
        [200, 204].includes(response.status)
      ) {
        break;
      }
      // Location polling may return an operation status or a resource body.
      const operation =
        next.kind === 'operation' || (isRecord(response.data) && 'status' in response.data);
      if (response.status === 202 && (next.kind === 'location' || !operation)) {
        if (isRecord(response.data)) {
          if (typeof response.data.status === 'string') {
            state(response.data, true, response);
          }
          if (
            isRecord(response.data.properties) &&
            typeof response.data.properties.provisioningState === 'string'
          ) {
            state(response.data, false, response);
          }
        }
        pending = true;
      } else {
        pending = state(response.data, operation, response) !== 'succeeded';
      }
      if (pending) next = continuation(response, next.url, origin) ?? next;
    }
    for (;;) {
      const final = await request(url, context, signal);
      const result = validateManagedNamespaceResource(final.data);
      if (state(result, false, final) === 'succeeded') return result;
      await waitForAzureRetry(final.headers, signal);
    }
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', abort);
  }
}
