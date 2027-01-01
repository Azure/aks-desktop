// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import type { AccessToken, GetTokenOptions, TokenCredential } from '@azure/identity';
import {
  allowImplicitAzureCli,
  type AzureCliIdentity,
  type AzureCliPolicySnapshot,
  blockImplicitAzureCli,
  isImplicitAzureCliBlocked,
} from './azure-auth-policy';
import { getNativeCloudConfiguration, NativeCloudConfiguration } from './azure-cloud-config';

interface AzureOAuthResult {
  success: boolean;
  error?: string;
  code?: string;
  transportError?: boolean;
  sessionExpired?: boolean;
  pending?: boolean;
  account?: { username?: string; tenantId?: string };
  prompt?: NativeLoginPrompt;
  response?: NativeAzureHttpResponse;
}

/** Request sent to the main-process broker without exposing bearer credentials to the renderer. */
export interface NativeAzureHttpRequest {
  /** UUIDv4 used to cancel this exact main-process operation. */
  requestId?: string;
  /** Absolute, allowlisted HTTPS destination. */
  url: string;
  /** Uppercase HTTP method accepted by the broker. */
  method: string;
  /** OAuth `.default` scope used by the main process to acquire the request token. */
  scope: string;
  /** Optional Entra tenant binding; defaults to the active subscription tenant. */
  tenantId?: string;
  /** UTF-8 request body serialized by the caller. */
  bodyText?: string;
  /** Explicit request content type; the broker otherwise does not synthesize one. */
  contentType?: string;
  /** Optional optimistic-concurrency ETag forwarded as `If-Match`. */
  ifMatch?: string;
  /** Optional end-to-end timeout in milliseconds. */
  timeoutMs?: number;
}

/** Resource response with only the headers allowed by the main-process broker. */
export interface NativeAzureHttpResponse {
  /** Final HTTP status after any broker-managed authentication retry. */
  status: number;
  /** Lower-cased, allowlisted response headers. */
  headers: Record<string, string>;
  /** Unredacted UTF-8 resource response; the broker does not return its bearer header. */
  bodyText: string;
}

interface PluginAzureOAuth {
  startAzureLogin(cloud: string, scope: string): Promise<AzureOAuthResult>;
  getAzureLoginStatus(): Promise<AzureOAuthResult>;
  requestAzure(request: NativeAzureHttpRequest): Promise<AzureOAuthResult>;
  cancelAzureRequest(requestId: string): Promise<AzureOAuthResult>;
  cancelAzureLogin(): Promise<AzureOAuthResult>;
  logoutAzure(): Promise<AzureOAuthResult>;
}

declare const pluginAzureOAuth: PluginAzureOAuth | undefined;

interface NativeAccount {
  /** User principal name supplied by the completed device login. */
  username?: string;
  /** Effective tenant for the currently selected native subscription. */
  tenantId: string;
  /** GUID selected from strict subscription discovery. */
  subscriptionId: string;
  /** Native national cloud used by the active session. */
  environmentName: NativeCloudConfiguration['name'];
}

/** Device-code prompt returned to the renderer for user display. */
export interface NativeLoginPrompt {
  /** Short code entered at `verificationUri`. */
  userCode: string;
  /** Microsoft device-verification page. */
  verificationUri: string;
  /** User-facing instruction text from the identity platform. */
  message: string;
}

let account: NativeAccount | undefined;
let loginPending = false;
let loginError: string | undefined;
let loginGeneration = 0;
let explicitlySignedOut = false;
let nativeCloud: NativeCloudConfiguration | undefined;
let homeTenantId: string | undefined;
let completion: Promise<void> | undefined;
let removeAbortListener: (() => void) | undefined;

function bridge(): PluginAzureOAuth {
  if (typeof pluginAzureOAuth === 'undefined') {
    throw new Error('Desktop Azure authentication is not available.');
  }
  return pluginAzureOAuth;
}

function dispatchAccountChange(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('azure-account-change'));
  }
}

function resetNativeSession(): void {
  loginGeneration++;
  account = undefined;
  loginPending = false;
  loginError = undefined;
  nativeCloud = undefined;
  homeTenantId = undefined;
  completion = undefined;
  removeAbortListener?.();
  removeAbortListener = undefined;
}

async function failSession(message: string): Promise<void> {
  const generation = loginGeneration;
  const cleanup = await bridge().logoutAzure();
  if (generation !== loginGeneration) return;
  resetNativeSession();
  loginError = cleanup.success
    ? message
    : `${message}. Main-process session cleanup failed: ${
        cleanup.error ?? 'Azure authentication failed'
      }`;
  dispatchAccountChange();
}

async function completeNativeLogin(generation: number): Promise<void> {
  if (!loginPending || generation !== loginGeneration) return;
  const status = await bridge().getAzureLoginStatus();
  if (generation !== loginGeneration) return;
  if (!status.success) {
    await failSession(status.error ?? 'Azure authentication failed');
    return;
  }
  if (status.pending) return;
  if (!status.account?.tenantId) {
    await failSession('Azure authentication response did not include a tenant.');
    return;
  }
  homeTenantId = status.account.tenantId;
  const { getSubscriptions } = await import('./az-subscriptions');
  if (generation !== loginGeneration) return;
  const subscriptions = await getSubscriptions(false, { strict: true });
  if (generation !== loginGeneration) return;
  const subscription = subscriptions.find(
    value => value.status === 'Enabled' && typeof value.id === 'string' && value.id
  );
  if (!subscription) {
    await failSession('No enabled Azure subscriptions were found for this account');
    return;
  }
  account = {
    username: status.account.username,
    tenantId: typeof subscription.tenant === 'string' ? subscription.tenant : homeTenantId,
    subscriptionId: subscription.id,
    environmentName: nativeCloud!.name,
  };
  explicitlySignedOut = false;
  loginPending = false;
  removeAbortListener?.();
  removeAbortListener = undefined;
  dispatchAccountChange();
}

/**
 * Starts capability-scoped desktop device authentication without requiring Azure CLI.
 *
 * @param signal - Cancels the pending device authorization and clears its renderer state.
 * @param cloudName - Supported native cloud; defaults to public Azure.
 * @returns The device code, verification URL, and prompt message to display.
 * @throws {Error} If the capability is unavailable, policy persistence fails, the prompt is
 * incomplete, or sign-in is cancelled.
 * @see https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code
 */
export async function initiateNativeLogin(
  signal?: AbortSignal,
  cloudName = 'AzureCloud'
): Promise<NativeLoginPrompt> {
  if (signal?.aborted) throw new Error('Azure login was cancelled');
  const oauth = bridge();
  const cloud = getNativeCloudConfiguration(cloudName);
  if (!(await blockImplicitAzureCli())) {
    throw new Error(
      'Azure sign-in policy could not be saved; enable application storage and retry.'
    );
  }
  if (signal?.aborted) throw new Error('Azure login was cancelled');
  resetNativeSession();
  const generation = loginGeneration;
  nativeCloud = cloud;
  loginPending = true;
  if (signal) {
    const onAbort = () => {
      if (generation !== loginGeneration || !loginPending) return;
      void oauth.cancelAzureLogin();
      resetNativeSession();
      dispatchAccountChange();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    removeAbortListener = () => signal.removeEventListener('abort', onAbort);
  }
  const result = await oauth.startAzureLogin(cloud.name, cloud.arm.scope);
  if (generation !== loginGeneration) {
    throw new Error('Azure login was cancelled');
  }
  if (!result.success || !result.prompt) {
    await failSession(result.error ?? 'Azure authentication failed');
    throw new Error(result.error ?? 'Azure authentication failed');
  }
  return result.prompt;
}

/**
 * Synchronizes pending renderer state with the main-process authentication session.
 *
 * @returns Resolves after the current poll attempt completes; terminal errors are retained
 * as native login state for subsequent status reads.
 */
export async function synchronizeNativeLogin(): Promise<void> {
  if (!loginPending) return;
  if (!completion) {
    const generation = loginGeneration;
    const operation = completeNativeLogin(generation).catch(async error => {
      if (generation !== loginGeneration) return;
      await failSession(error instanceof Error ? error.message : 'Azure authentication failed');
    });
    const tracked = operation.finally(() => {
      if (completion === tracked) completion = undefined;
    });
    completion = tracked;
  }
  await completion;
}

/** @returns The in-memory completed account, or `undefined` while absent or pending. */
export function getNativeAccount(): NativeAccount | undefined {
  return account;
}

/**
 * Updates the selected subscription tenant after a verified CLI login.
 *
 * @param subscriptionId - Subscription GUID whose binding was verified.
 * @param tenantId - Effective tenant GUID to retain for the active account.
 * @returns `true` when the active account matched the subscription; otherwise `false`.
 */
export function updateNativeAccountTenant(subscriptionId: string, tenantId: string): boolean {
  if (!account || account.subscriptionId.toLowerCase() !== subscriptionId.toLowerCase()) {
    return false;
  }
  if (account.tenantId.toLowerCase() !== tenantId.toLowerCase()) {
    account = { ...account, tenantId };
  }
  return true;
}

/** @returns The latest terminal native-login error, if one exists. */
export function getNativeLoginError(): string | undefined {
  return loginError;
}

/** @returns Whether native login has established an account or is still pending. */
export function hasNativeSession(): boolean {
  return loginPending || account !== undefined;
}

/** @returns The active native cloud, including during subscription discovery, if any. */
export function getNativeCloudName(): NativeCloudConfiguration['name'] | undefined {
  return hasNativeSession() ? nativeCloud?.name : undefined;
}

/** @returns Monotonic generation incremented when native session state is reset. */
export function getNativeAuthGeneration(): number {
  return loginGeneration;
}

/** @returns Whether sign-out or a terminal credential failure blocks implicit CLI reuse. */
export function isAzureExplicitlySignedOut(): boolean {
  return explicitlySignedOut || (!hasNativeSession() && isImplicitAzureCliBlocked());
}

/**
 * Allows CLI account discovery following an explicit choice to sign in with the CLI.
 *
 * @param snapshot - Policy revision captured before CLI login, when concurrent writers
 * must not overwrite a newer native block.
 * @param isActive - Revalidates the initiating UI after the cross-renderer lock is acquired.
 * @param identity - Verified default CLI identity to persist before permitting fallback.
 * @returns Whether the policy and any required account binding were accepted.
 */
export async function allowAzureCliFallback(
  snapshot?: AzureCliPolicySnapshot,
  isActive?: () => boolean,
  identity?: AzureCliIdentity
): Promise<boolean> {
  if (!(await allowImplicitAzureCli(snapshot, isActive, identity))) return false;
  explicitlySignedOut = false;
  return true;
}

/**
 * Signs out and prevents automatic reuse of an Azure CLI account.
 *
 * @returns Whether the blocking policy was persisted to renderer storage.
 * @throws {Error} If main-process logout fails or the native account changes during sign-out.
 */
export async function logoutNative(): Promise<boolean> {
  let oauth: PluginAzureOAuth;
  try {
    oauth = bridge();
  } catch (error) {
    if (hasNativeSession()) throw error;
    const persisted = await blockImplicitAzureCli();
    resetNativeSession();
    explicitlySignedOut = true;
    dispatchAccountChange();
    return persisted;
  }
  const persisted = await blockImplicitAzureCli();
  const generation = loginGeneration;
  const result = await oauth.logoutAzure();
  if (generation !== loginGeneration) {
    throw new Error('Azure account changed during sign-out');
  }
  if (!result.success) {
    throw new Error(result.error ?? 'Azure native sign-out failed');
  }
  resetNativeSession();
  explicitlySignedOut = true;
  dispatchAccountChange();
  return persisted;
}

/** In-memory credential backed by the main-process public-client session. */
export type NativeTokenOptions = GetTokenOptions & {
  /** Refresh only this tenant/scope if the main cache still contains the rejected bearer. */
  rejectedToken?: string;
};

export const nativeCredential: TokenCredential & {
  getToken(scopes: string | string[], options?: NativeTokenOptions): Promise<AccessToken>;
  requestAzure(
    request: NativeAzureHttpRequest,
    signal?: AbortSignal
  ): Promise<NativeAzureHttpResponse>;
} = {
  async getToken(): Promise<AccessToken> {
    throw new Error('Native Azure access tokens are only available in the Electron main process');
  },
  async requestAzure(
    request: NativeAzureHttpRequest,
    signal?: AbortSignal
  ): Promise<NativeAzureHttpResponse> {
    if (!hasNativeSession()) throw new Error('Azure login is required');
    if (signal?.aborted) throw signal.reason ?? new Error('Azure request was cancelled');
    const generation = loginGeneration;
    const requestId = request.requestId ?? crypto.randomUUID();
    const cancel = () => {
      try {
        void Promise.resolve(bridge().cancelAzureRequest(requestId)).catch(() => undefined);
      } catch {
        // The bridge can disappear during document teardown; the main request is then cleared too.
      }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    let result: AzureOAuthResult;
    try {
      result = await bridge().requestAzure({
        ...request,
        requestId,
        scope: normalizeNativeScope(request.scope),
        tenantId: request.tenantId ?? account?.tenantId,
      });
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
    if (signal?.aborted) throw signal.reason ?? new Error('Azure request was cancelled');
    if (generation !== loginGeneration) throw new Error('Azure login was cancelled');
    if (result.sessionExpired) {
      await failSession(result.error ?? 'Azure login expired');
      throw new Error(result.error ?? 'Azure request failed');
    }
    if (!result.success || !result.response) {
      const error = new Error(result.error ?? 'Azure request failed') as Error & { code?: string };
      if (result.transportError) error.code = 'AZURE_BROKER_TRANSPORT';
      throw error;
    }
    return result.response;
  },
};

/**
 * Maps ARM endpoint scopes used by Azure SDK callers to the configured resource identifier.
 *
 * Azure resource identifiers can retain a trailing slash, producing a double slash before
 * `.default`; see https://learn.microsoft.com/en-us/entra/identity-platform/scopes-oidc#trailing-slash-and-default
 */
function normalizeNativeScope(scope: string): string {
  if (!nativeCloud) return scope;
  for (const service of [nativeCloud.arm, nativeCloud.graph]) {
    const endpoint = service.endpoint.replace(/\/+$/, '');
    if (scope === `${endpoint}/.default` || scope === `${endpoint}//.default`) {
      return service.scope;
    }
  }
  return scope;
}
