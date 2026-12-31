// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { ApiProxy } from '@kinvolk/headlamp-plugin/lib';

/** How long one API server check may take before it counts as unreachable. */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * Result of {@link probeApiServer}: `unreachable` means the probe hit its own
 * deadline or Headlamp reported an upstream dial failure; `error` leaves the
 * failure to Headlamp.
 */
export type ApiServerProbeResult = 'reachable' | 'unreachable' | 'error';

/** Whether Headlamp's cluster request reported a DNS or TCP dial failure. */
export function isUpstreamUnreachable(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'upstream_unreachable'
  );
}

/**
 * Asks the cluster's API server for `/version` through Headlamp with a bounded wait.
 *
 * @param cluster - Kubeconfig context name.
 * @param signal - Cancels the check; cancellation rejects instead of resolving.
 * @returns Whether the check succeeded, found the API server unreachable, or failed otherwise.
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
    // An uncoded 502 can also be a TLS or credential-plugin failure.
    return controller.signal.aborted || isUpstreamUnreachable(error) ? 'unreachable' : 'error';
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
