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
  classifyPollResponse,
  continuation,
  isParentClusterUpdating,
  isTerminalOperationError,
  isUncertainPutError,
  operationError,
  parseOperationState,
  type PollTarget,
  runSerializedNamespaceUpdate,
  safeNoWaitTarget,
  waitForPendingNamespaceWrite,
} from './az-managed-namespace-queue';
import {
  managedNamespaceRequest,
  validateManagedNamespaceTarget,
} from './az-managed-namespace-request';

const UPDATE_TIMEOUT_MS = 10 * 60 * 1000;
type Policy = 'AllowAll' | 'AllowSameNamespace' | 'DenyAll';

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
  extra: Partial<AzRequestOptions> = {}
) {
  await context.verifyAccount(false, signal);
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

/**
 * Merges writable settings into a fresh GET and submits an ARM PUT.
 * Updates targeting the same namespace URL are serialized through service completion,
 * including waiting on pending `noWait` writes before starting a subsequent update.
 * Retries with a fresh GET and merged PUT until the update deadline only when ARM rejects
 * the PUT with HTTP 400 BadRequest because the parent AKS cluster is still Updating
 * (including with noWait); other PUT failures are surfaced without replay.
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
  const timeoutMs = options.timeoutMs ?? UPDATE_TIMEOUT_MS;
  const timeoutError = new AzureRequestError(
    timeoutMs === UPDATE_TIMEOUT_MS
      ? 'Managed namespace update timed out after 10 minutes'
      : `Managed namespace update timed out after ${timeoutMs} ms`
  );
  const timeout = setTimeout(() => controller.abort(timeoutError), timeoutMs);
  const signal = controller.signal;
  try {
    validateUpdateOptions(options);
    const context = {
      ...(await resourceContext({ ...options, signal })),
      timeoutMs,
    };
    const { url, origin } = context;
    return await runSerializedNamespaceUpdate(url, signal, async (pendingWrite, queueOps) => {
      if (pendingWrite) {
        await waitForPendingNamespaceWrite({
          pending: pendingWrite,
          url,
          origin,
          signal,
          sendGet: targetUrl => request(targetUrl, context, signal),
        });
        queueOps.clearPending();
      }
      const recordInFlight = (target: PollTarget, headers?: Headers) =>
        queueOps.recordPending({
          resourceUrl: url,
          next: target,
          headers,
          origin,
          expiresAt: Date.now() + UPDATE_TIMEOUT_MS,
        });
      let response: AzResponse<unknown>;
      for (let attempt = 0; ; attempt++) {
        const initial = await request(url, context, signal);
        const current = validateManagedNamespaceResource(initial.data);
        const etag = initial.headers.get('etag') ?? current.eTag;
        await context.verifyAccount(true, signal);
        try {
          response = await request(url, context, signal, {
            method: 'PUT',
            body: buildManagedNamespaceUpdateBody(current, options),
            ...(etag ? { ifMatch: etag } : {}),
          });
          break;
        } catch (error) {
          if (!isParentClusterUpdating(error)) {
            if (isUncertainPutError(error)) recordInFlight({ url, kind: 'resource' });
            throw error;
          }
          try {
            await waitForAzureRetry(undefined, signal, attempt);
          } catch (waitError) {
            if (waitError === timeoutError && !options.signal?.aborted) throw error;
            throw waitError;
          }
        }
      }
      if (![200, 201, 202].includes(response.status)) {
        recordInFlight({ url, kind: 'resource' });
        throw operationError('Unexpected managed namespace PUT response', response);
      }
      const hasContinuationHeader = Boolean(
        response.headers.get('azure-asyncoperation') || response.headers.get('location')
      );
      if (response.status === 202 || hasContinuationHeader) {
        recordInFlight({ url, kind: 'resource' }, response.headers);
      }
      const putState =
        isRecord(response.data) && isRecord(response.data.properties)
          ? response.data.properties.provisioningState
          : undefined;
      if (putState !== undefined) {
        try {
          if (parseOperationState(response.data, false, response) !== 'succeeded') {
            recordInFlight({ url, kind: 'resource' }, response.headers);
          }
        } catch (error) {
          if (isTerminalOperationError(error)) queueOps.clearPending();
          else recordInFlight({ url, kind: 'resource' }, response.headers);
          throw error;
        }
      }
      if (options.noWait) {
        const noWaitNext = safeNoWaitTarget(response, url, origin);
        if (noWaitNext) {
          recordInFlight(noWaitNext, response.headers);
        } else {
          queueOps.clearPending();
        }
        return response.data ?? {};
      }
      let next = continuation(response, url, origin);
      let pending = response.status === 202 || Boolean(next);
      if (putState !== undefined)
        pending = parseOperationState(response.data, false, response) !== 'succeeded' || pending;
      next ??= { url, kind: 'resource' };
      if (pending) recordInFlight(next, response.headers);
      try {
        while (pending) {
          await waitForAzureRetry(response.headers, signal);
          response = await request(next.url, context, signal);
          const outcome = classifyPollResponse(response, next.kind);
          if (outcome.state === 'failed') {
            throw operationError(`Managed namespace operation ${outcome.raw}`, response, true);
          }
          pending = outcome.state === 'pending';
          if (pending) {
            recordInFlight({ url, kind: 'resource' }, response.headers);
            next = continuation(response, next.url, origin) ?? next;
            recordInFlight(next, response.headers);
          }
        }
        for (;;) {
          const final = await request(url, context, signal);
          const result = validateManagedNamespaceResource(final.data);
          if (parseOperationState(result, false, final) === 'succeeded') {
            queueOps.clearPending();
            return result;
          }
          recordInFlight({ url, kind: 'resource' }, final.headers);
          await waitForAzureRetry(final.headers, signal);
        }
      } catch (error) {
        if (isTerminalOperationError(error)) queueOps.clearPending();
        throw error;
      }
    });
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', abort);
  }
}
