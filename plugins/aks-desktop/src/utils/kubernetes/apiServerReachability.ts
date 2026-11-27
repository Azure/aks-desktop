// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { ApiProxy } from '@kinvolk/headlamp-plugin/lib';

/** How long one API server check may take before it counts as unreachable. */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * Status codes for a request that never reached the API server: Headlamp's proxy
 * answers 502 when it can't connect, and a gateway may answer 504. A 503 can come
 * from a live API server, so it keeps its own error like any other status.
 */
const UNREACHABLE_STATUSES = new Set([502, 504]);

/**
 * Result of {@link probeApiServer}: `unreachable` is a network failure or a
 * timeout; `error` is any other failure, such as 401 or 403.
 */
export type ApiServerProbeResult = 'reachable' | 'unreachable' | 'error';

/**
 * Asks the cluster's API server for `/version` through Headlamp, and tells a
 * network failure apart from an API error.
 *
 * @param cluster - Kubeconfig context name.
 * @param signal - Cancels the check; cancellation rejects instead of resolving.
 * @returns Whether the API server answered, couldn't be reached, or answered with an error.
 */
export async function probeApiServer(
  cluster: string,
  signal?: AbortSignal
): Promise<ApiServerProbeResult> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await ApiProxy.clusterRequest('/version', {
      cluster,
      isJSON: true,
      autoLogoutOnAuthError: false,
      signal: controller.signal,
    });
    return 'reachable';
  } catch (error) {
    signal?.throwIfAborted();
    if (controller.signal.aborted) {
      return 'unreachable';
    }
    const status = (error as { status?: unknown } | null)?.status;
    return typeof status === 'number' && UNREACHABLE_STATUSES.has(status) ? 'unreachable' : 'error';
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
