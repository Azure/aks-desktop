// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import type { AccessToken, TokenCredential } from '@azure/identity';
import { type AzureLoginStatus, getSubscriptionLoginStatus } from '../azure/az-auth';
import { getAzureCloudEndpoints } from '../azure/az-cloud';
import { azRequestRaw, createAzureRequestSignal } from '../azure/az-http';
import {
  getAzureAccountGeneration,
  getAzureSubscriptionTenantGeneration,
  getSubscriptionCredential,
  withAbort,
} from '../azure/az-token';
import { hasNativeSession, type NativeTokenOptions } from '../azure/native-auth';

const PROMETHEUS_SCOPES: Record<string, string> = {
  AzureCloud: 'https://prometheus.monitor.azure.com/.default',
  AzureChinaCloud: 'https://prometheus.monitor.azure.cn/.default',
};
const inFlightRefreshes = new Map<string, Promise<AccessToken>>();

const pendingIdentityChecks = new Map<string, Promise<AzureLoginStatus>>();

function getMetricsLoginStatus(subscription: string): Promise<AzureLoginStatus> {
  const key = subscription.toLowerCase();
  let pending = pendingIdentityChecks.get(key);
  if (!pending) {
    const deadline = createAzureRequestSignal(undefined, 30_000);
    pending = withAbort(() => getSubscriptionLoginStatus(subscription), deadline.signal).finally(
      () => {
        deadline.dispose();
        if (pendingIdentityChecks.get(key) === pending) pendingIdentityChecks.delete(key);
      }
    );
    pendingIdentityChecks.set(key, pending);
  }
  return pending;
}

/**
 * Refreshes an expired or rejected Prometheus access token, deduplicating concurrent
 * refresh attempts for the same `(subscription, rejectedToken)` pair so parallel failing
 * queries trigger at most one cache eviction and token acquisition.
 *
 * @param subscription - Azure subscription ID used to key the in-flight refresh.
 * @param credential - Token credential used to clear the cached token (if supported) and acquire a new one.
 * @param rejectedToken - The bearer token string that received a 401 response.
 * @param scope - The selected cloud's Prometheus token scope.
 * @param accountGeneration - Account version captured before the query.
 * @param subscriptionTenantGeneration - Tenant binding version captured before the query.
 * @param signal - Cancellation signal for the caller's wait; the underlying refresh still completes for other waiters.
 * @returns A fresh Prometheus {@link AccessToken}.
 * @throws {Error} When the credential fails to return a non-empty access token or the caller's signal aborts.
 */
function refreshPrometheusToken(
  subscription: string,
  credential: TokenCredential,
  rejectedToken: string,
  scope: string,
  accountGeneration: number,
  subscriptionTenantGeneration: number,
  signal: AbortSignal
): Promise<AccessToken> {
  const key = [
    subscription.toLowerCase(),
    scope,
    rejectedToken,
    accountGeneration,
    subscriptionTenantGeneration,
  ].join('|');
  const pending = inFlightRefreshes.get(key);
  if (pending) {
    return withAbort(() => pending, signal);
  }
  const refresh = (async () => {
    if ('clearCache' in credential && typeof credential.clearCache === 'function') {
      (credential.clearCache as (scope?: string) => void)(scope);
    }
    const options: NativeTokenOptions = { rejectedToken };
    const next = await credential.getToken(scope, options);
    if (!next?.token) {
      throw new Error('Failed to acquire Prometheus access token');
    }
    return next;
  })();
  inFlightRefreshes.set(key, refresh);
  const cleanup = () => {
    if (inFlightRefreshes.get(key) === refresh) {
      inFlightRefreshes.delete(key);
    }
  };
  void refresh.then(cleanup, cleanup);
  return withAbort(() => refresh, signal);
}

/** Optional controls for {@link queryPrometheus}. */
export interface QueryPrometheusOptions {
  /** Optional token credential override (defaults to subscription-bound CLI credential). */
  credential?: TokenCredential;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
  /** Optional request timeout in milliseconds (defaults to 60s). */
  timeoutMs?: number;
}

/**
 * Executes a PromQL range query against the given Azure Monitor Prometheus endpoint.
 * Acquires and caches/refreshes the `https://prometheus.monitor.azure.com/.default`
 * token via the shared subscription credential without invoking CLI subprocesses directly.
 *
 * @param endpoint - HTTPS Prometheus query endpoint URL.
 * @param query - PromQL query string.
 * @param start - Range start (Unix epoch seconds).
 * @param end - Range end (Unix epoch seconds).
 * @param step - Query resolution step in seconds.
 * @param subscription - Azure subscription ID used to acquire the access token.
 * @param options - Optional credential, cancellation, and timeout controls.
 * @returns Array of Prometheus result objects, or an empty array on failure.
 */
export async function queryPrometheus(
  endpoint: string,
  query: string,
  start: number,
  end: number,
  step = 60,
  subscription: string,
  options: QueryPrometheusOptions = {}
): Promise<any[]> {
  const linked = createAzureRequestSignal(options.signal, options.timeoutMs);
  const accountGeneration = options.credential ? undefined : getAzureAccountGeneration();
  const subscriptionTenantGeneration = options.credential
    ? undefined
    : getAzureSubscriptionTenantGeneration(subscription);
  const assertIdentityUnchanged = () => {
    if (
      !options.credential &&
      (getAzureAccountGeneration() !== accountGeneration ||
        getAzureSubscriptionTenantGeneration(subscription) !== subscriptionTenantGeneration)
    ) {
      throw new Error('Azure account or tenant changed during Prometheus query');
    }
  };
  try {
    const baseUrl = endpoint.trim().replace(/\/+$/, '');
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'https:') {
      throw new Error('Prometheus query endpoint must use HTTPS');
    }

    let scope = PROMETHEUS_SCOPES.AzureCloud;
    if (!options.credential) {
      const cliAccount = hasNativeSession()
        ? undefined
        : await withAbort(() => getMetricsLoginStatus(subscription), linked.signal);
      if (cliAccount && !cliAccount.isLoggedIn) {
        throw new Error(
          cliAccount.error ?? 'Azure login is required for the selected subscription'
        );
      }
      const cloud = await getAzureCloudEndpoints(cliAccount?.environmentName, linked.signal);
      scope = PROMETHEUS_SCOPES[cloud.name];
      if (!scope) {
        throw new Error(`Prometheus metrics are not supported for Azure cloud ${cloud.name}`);
      }
    }
    assertIdentityUnchanged();
    const credential = options.credential ?? getSubscriptionCredential(subscription);
    const rangeUrl = `${baseUrl}/api/v1/query_range`;

    const formData = new URLSearchParams();
    formData.append('query', query);
    formData.append('start', start.toString());
    formData.append('end', end.toString());
    formData.append('step', step.toString());

    if (hasNativeSession() && !options.credential) {
      const response = await azRequestRaw<{
        status?: string;
        data?: { result?: any[] };
      }>({
        url: rangeUrl,
        method: 'POST',
        body: formData,
        contentType: 'application/x-www-form-urlencoded',
        scope,
        credential,
        signal: linked.signal,
        timeoutMs: options.timeoutMs,
      });
      assertIdentityUnchanged();
      return response.data?.status === 'success' ? response.data.data?.result ?? [] : [];
    }

    const sendQuery = async (accessToken: AccessToken) => {
      assertIdentityUnchanged();
      if (!accessToken?.token) {
        throw new Error('Failed to acquire Prometheus access token');
      }
      return fetch(rangeUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken.token}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: formData,
        signal: linked.signal,
      });
    };

    let accessToken = await withAbort(
      () => credential.getToken(scope, { abortSignal: linked.signal }),
      linked.signal
    );
    let response = await sendQuery(accessToken);
    if (response.status === 401 && !options.credential) {
      assertIdentityUnchanged();
      accessToken = await refreshPrometheusToken(
        subscription,
        credential,
        accessToken.token,
        scope,
        accountGeneration!,
        subscriptionTenantGeneration!,
        linked.signal
      );
      response = await sendQuery(accessToken);
    }

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const data = await response.json();
    assertIdentityUnchanged();

    if (data.status === 'success' && data.data.result) {
      return data.data.result;
    }

    return [];
  } catch (error) {
    console.error('MetricsTab: Prometheus query failed:', error);
    return [];
  } finally {
    linked.dispose();
  }
}
