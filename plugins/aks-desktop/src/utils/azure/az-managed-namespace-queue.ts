// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

/** Per-namespace update serialization and deferred completion tracking for `noWait` writes. */

import { type AzResponse, AzureRequestError, waitForAzureRetry } from './az-http';
import { isRecord, validateManagedNamespaceResource } from './az-managed-namespace-payload';

export type PollTarget = { url: string; kind: 'operation' | 'location' | 'resource' };

export interface PendingNamespaceWrite {
  resourceUrl: string;
  next: PollTarget;
  headers?: Headers;
  origin: string;
  expiresAt: number;
  resourceOnly?: boolean;
}

const SUCCEEDED_STATE = 'succeeded';
const FAILED_STATES = new Set(['failed', 'error', 'canceled', 'cancelled']);
const activeUpdates = new Map<string, Promise<void>>();
const pendingNoWaitWrites = new Map<string, PendingNamespaceWrite>();
let authGeneration = 0;

export type PollClassification =
  | { state: 'pending' | 'succeeded' }
  | { state: 'failed'; raw: string };

function namespaceQueueKey(url: string): string {
  const parsed = new URL(url);
  const decodedPath = parsed.pathname
    .split('/')
    .map(segment => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join('/');
  return `${parsed.origin.toLowerCase()}${decodedPath.toLowerCase()}`;
}

function downgradePendingToResource(write: PendingNamespaceWrite): PendingNamespaceWrite {
  return {
    resourceUrl: write.resourceUrl,
    next: { url: write.resourceUrl, kind: 'resource' },
    origin: write.origin,
    expiresAt: Number.POSITIVE_INFINITY,
    resourceOnly: true,
  };
}

function downgradePendingWritesOnAuthChange(subscriptionId?: string): void {
  authGeneration += 1;
  const needle = subscriptionId ? `/subscriptions/${subscriptionId.toLowerCase()}/` : undefined;
  for (const [key, write] of pendingNoWaitWrites.entries()) {
    if (!needle || key.includes(needle)) {
      pendingNoWaitWrites.set(key, downgradePendingToResource(write));
    }
  }
}

/** Clears tracked pending writes for test isolation. */
export function resetPendingNamespaceWrites(): void {
  pendingNoWaitWrites.clear();
}

if (typeof window !== 'undefined') {
  window.addEventListener('azure-auth-update', () => downgradePendingWritesOnAuthChange());
  window.addEventListener('azure-account-change', () => downgradePendingWritesOnAuthChange());
  window.addEventListener('azure-subscription-account-change', (event: Event) => {
    const subscriptionId = (event as CustomEvent<{ subscriptionId?: string }>).detail
      ?.subscriptionId;
    downgradePendingWritesOnAuthChange(subscriptionId);
  });
}

function waitForTurn(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    previous.then(() => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    });
  });
}

class TerminalNamespaceOperationError extends AzureRequestError {}

/** Whether an error represents an explicit terminal ARM failure state (not a transport/parse failure). */
export function isTerminalOperationError(error: unknown): boolean {
  return error instanceof TerminalNamespaceOperationError;
}

/** Whether ARM rejected a PUT because the parent AKS cluster is still reconciling. */
export function isParentClusterUpdating(error: unknown): boolean {
  return (
    error instanceof AzureRequestError &&
    error.status === 400 &&
    error.code === 'BadRequest' &&
    /\bmanaged cluster\s+\S+\s+is in Updating state\b/i.test(error.message)
  );
}

/** Whether a failed PUT may still have been accepted by ARM (abort, timeout, network, 408, or 5xx). */
export function isUncertainPutError(error: unknown): boolean {
  return !(
    error instanceof AzureRequestError &&
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  );
}

export function operationError(
  message: string,
  response: AzResponse<unknown>,
  terminal = false
): AzureRequestError {
  const error = isRecord(response.data) && isRecord(response.data.error) ? response.data.error : {};
  const requestId =
    response.headers.get('x-ms-request-id') ?? response.headers.get('request-id') ?? undefined;
  const correlationId = response.headers.get('x-ms-correlation-request-id') ?? undefined;
  const code = typeof error.code === 'string' ? error.code : undefined;
  const detail = typeof error.message === 'string' ? error.message : undefined;
  const ErrorType = terminal ? TerminalNamespaceOperationError : AzureRequestError;
  return new ErrorType(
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

function classifyStateValue(raw: unknown, response: AzResponse<unknown>): PollClassification {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw operationError('Malformed operation status', response);
  }
  const status = raw.toLowerCase();
  if (FAILED_STATES.has(status)) {
    return { state: 'failed', raw };
  }
  return { state: status === SUCCEEDED_STATE ? 'succeeded' : 'pending' };
}

export function parseOperationState(
  value: unknown,
  operation: boolean,
  response: AzResponse<unknown>
): 'pending' | 'succeeded' {
  const raw = isRecord(value)
    ? operation
      ? value.status
      : isRecord(value.properties)
      ? value.properties.provisioningState
      : undefined
    : undefined;
  const classified = classifyStateValue(raw, response);
  if (classified.state === 'failed') {
    throw operationError(`Managed namespace operation ${classified.raw}`, response, true);
  }
  return classified.state;
}

/** Classifies an ARM poll response without enforcing caller-specific failure handling. */
export function classifyPollResponse(
  response: AzResponse<unknown>,
  kind: PollTarget['kind']
): PollClassification {
  if (kind === 'location' && response.data === undefined && [200, 204].includes(response.status)) {
    return { state: 'succeeded' };
  }
  // Location polling may return an operation status or a resource body.
  const operation = kind === 'operation' || (isRecord(response.data) && 'status' in response.data);
  if (response.status === 202 && (kind === 'location' || !operation)) {
    if (isRecord(response.data)) {
      if (typeof response.data.status === 'string') {
        const statusOutcome = classifyStateValue(response.data.status, response);
        if (statusOutcome.state === 'failed') return statusOutcome;
      }
      if (
        isRecord(response.data.properties) &&
        typeof response.data.properties.provisioningState === 'string'
      ) {
        const provisioningOutcome = classifyStateValue(
          response.data.properties.provisioningState,
          response
        );
        if (provisioningOutcome.state === 'failed') return provisioningOutcome;
      }
    }
    return { state: 'pending' };
  }
  const raw = isRecord(response.data)
    ? operation
      ? response.data.status
      : isRecord(response.data.properties)
      ? response.data.properties.provisioningState
      : undefined
    : undefined;
  return classifyStateValue(raw, response);
}

export function continuation(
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

export function safeNoWaitTarget(
  response: AzResponse<unknown>,
  url: string,
  origin: string
): PollTarget | undefined {
  const putState =
    isRecord(response.data) && isRecord(response.data.properties)
      ? response.data.properties.provisioningState
      : undefined;
  let next: PollTarget | undefined;
  try {
    next = continuation(response, url, origin);
  } catch {
    next = { url, kind: 'resource' };
  }
  const pending =
    response.status === 202 ||
    Boolean(next) ||
    (putState !== undefined && parseOperationState(response.data, false, response) !== 'succeeded');
  return pending ? next ?? { url, kind: 'resource' } : undefined;
}

/**
 * Waits for a previously accepted `noWait` (or canceled mid-poll) write on the same namespace
 * to reach a terminal state before a subsequent update reads and merges its own PUT.
 */
export async function waitForPendingNamespaceWrite(params: {
  pending: PendingNamespaceWrite;
  url: string;
  origin: string;
  signal: AbortSignal;
  sendGet: (targetUrl: string) => Promise<AzResponse<unknown>>;
}): Promise<void> {
  const { pending, url, origin, signal, sendGet } = params;
  let next = pending.origin === origin ? pending.next : { url, kind: 'resource' as const };
  let headers: Headers | undefined = pending.headers;

  if (next.kind !== 'resource') {
    for (;;) {
      await waitForAzureRetry(headers, signal);
      let response: AzResponse<unknown>;
      try {
        response = await sendGet(next.url);
      } catch (error) {
        if (error instanceof AzureRequestError && error.status === 404) break;
        throw error;
      }
      headers = response.headers;
      if (classifyPollResponse(response, next.kind).state !== 'pending') break;
      next = continuation(response, next.url, origin) ?? next;
    }
  }

  for (;;) {
    if (next.kind === 'resource' && headers) {
      await waitForAzureRetry(headers, signal);
      headers = undefined;
    }
    const current = await sendGet(url);
    const validated = validateManagedNamespaceResource(current.data);
    if (classifyStateValue(validated.properties.provisioningState, current).state !== 'pending') {
      return;
    }
    await waitForAzureRetry(current.headers, signal);
  }
}

/**
 * Serializes updates targeting the same canonical namespace URL so concurrent calls
 * cannot read the same pre-PUT snapshot and erase each other's changes.
 */
export async function runSerializedNamespaceUpdate<T>(
  url: string,
  signal: AbortSignal,
  run: (
    pending: PendingNamespaceWrite | undefined,
    ops: {
      clearPending: () => void;
      recordPending: (write: PendingNamespaceWrite) => void;
    }
  ) => Promise<T>
): Promise<T> {
  const key = namespaceQueueKey(url);
  const previous = activeUpdates.get(key);
  let release!: () => void;
  const current = new Promise<void>(resolve => {
    release = resolve;
  });
  const tail = (previous ? previous.then(() => current) : current).finally(() => {
    if (activeUpdates.get(key) === tail) {
      activeUpdates.delete(key);
    }
  });
  activeUpdates.set(key, tail);

  try {
    if (previous) {
      await waitForTurn(previous, signal);
    }
    const authGenAtTurnStart = authGeneration;
    const existing = pendingNoWaitWrites.get(key);
    const pending = existing
      ? Date.now() <= existing.expiresAt
        ? existing
        : downgradePendingToResource(existing)
      : undefined;
    if (existing && pending && pending !== existing) {
      pendingNoWaitWrites.set(key, pending);
    }
    return await run(pending, {
      clearPending: () => {
        pendingNoWaitWrites.delete(key);
      },
      recordPending: write => {
        const currentPending = pendingNoWaitWrites.get(key);
        pendingNoWaitWrites.set(
          key,
          currentPending?.resourceOnly || authGeneration !== authGenAtTurnStart
            ? downgradePendingToResource(write)
            : write
        );
      },
    });
  } finally {
    release();
  }
}
