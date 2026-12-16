// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { ApiProxy } from '@kinvolk/headlamp-plugin/lib';

/** How long one API server check may take before it counts as unreachable. */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * Result of {@link probeApiServer}: `unreachable` means the probe hit its own
 * deadline; `error` leaves the failure to Headlamp.
 */
export type ApiServerProbeResult = 'reachable' | 'unreachable' | 'error';

/**
 * Asks the cluster's API server for `/version` through Headlamp with a bounded wait.
 *
 * @param cluster - Kubeconfig context name.
 * @param signal - Cancels the check; cancellation rejects instead of resolving.
 * @returns Whether the check succeeded, hit its deadline, or failed for another reason.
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
  } catch {
    signal?.throwIfAborted();
    // The cluster proxy's 502 has no body or cause code. It can mean a dial,
    // TLS, or credential-plugin failure. Don't infer reachability from HTTP
    // status (including gateway timeouts) or status text.
    return controller.signal.aborted ? 'unreachable' : 'error';
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
