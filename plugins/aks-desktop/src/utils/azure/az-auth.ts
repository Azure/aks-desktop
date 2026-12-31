// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.
import { LOGIN_POLL_INTERVAL_MS, LOGIN_TIMEOUT_MS } from '../constants/timing';
import { observeLoginStatus } from './az-auth-observation';
import {
  getErrorMessage,
  isAzError,
  isCliNotFoundError,
  needsRelogin,
  runCommandAsync,
} from './az-cli-core';
import { getInstallationInstructions } from './az-cli-path';
import { getNativeSubscriptionTenant, invalidateAzureSubscriptionCredentials } from './az-token';
import {
  type AzureCliIdentity,
  getAzureCliFallbackIdentity,
  isAzureCliFallbackIdentityAllowed,
  isAzureCliFallbackScopedIdentityAllowed,
} from './azure-auth-policy';
import {
  getNativeAccount,
  getNativeLoginError,
  hasNativeSession,
  initiateNativeLogin,
  isAzureExplicitlySignedOut,
  synchronizeNativeLogin,
} from './native-auth';

/** Native or CLI account state used by authentication flows. */
export interface AzureLoginStatus {
  /** Whether the active authentication provider has a usable selected account. */
  isLoggedIn: boolean;
  /** Signed-in account name when available. */
  username?: string;
  /** Selected Azure tenant identifier when available. */
  tenantId?: string;
  /** Selected Azure subscription identifier when available. */
  subscriptionId?: string;
  /** Named CLI cloud containing the selected account. */
  environmentName?: string;
  /** Whether Azure CLI explicitly requires another login. */
  needsRelogin?: boolean;
  /** Actionable status error when account lookup fails. */
  error?: string;
}

/** Result returned after initiating authentication. */
export interface AzureLoginResult {
  /** Whether the login command completed without a terminal command error. */
  success: boolean;
  /** User-facing description of the result. */
  message: string;
  /** Device code to display while native authentication is pending. */
  userCode?: string;
  /** Verified unscoped CLI account retained for policy-bound fallback after reload. */
  account?: AzureCliIdentity;
}

/** Account-status update emitted by {@link monitorLoginStatus}. */
export interface AzureLoginStatusUpdate {
  /** Whether login has completed. */
  isLoggedIn: boolean;
  /** User-facing progress, success, or failure message. */
  message: string;
}

const OPERATION_TIMED_OUT = Symbol('operation-timed-out');

/**
 * Waits for an operation until a shared deadline is reached.
 *
 * @param operation - Promise to wait for.
 * @param deadline - Absolute deadline in milliseconds since the Unix epoch.
 * @returns Operation result, or a timeout sentinel when the deadline wins.
 */
async function waitUntilDeadline<T>(
  operation: Promise<T>,
  deadline: number
): Promise<T | typeof OPERATION_TIMED_OUT> {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<typeof OPERATION_TIMED_OUT>(resolve => {
    timeout = setTimeout(() => resolve(OPERATION_TIMED_OUT), Math.max(0, deadline - Date.now()));
  });

  try {
    return await Promise.race([operation, timeoutPromise]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

/**
 * Determines whether raw stderr represents a failed command.
 *
 * @param stderr - Raw Azure CLI or command-bridge error output.
 * @returns Whether the command failed before producing usable output.
 */
function isCommandFailure(stderr: string): boolean {
  const error = stderr.trim();
  return (
    isAzError(error) ||
    error.startsWith('Command exited with code ') ||
    error.startsWith('Command execution error:') ||
    error.startsWith('Failed to execute command:') ||
    error === 'pluginRunCommand is not available.'
  );
}

/**
 * Reads and validates the selected Azure CLI account without changing the default account.
 *
 * @param subscriptionId - Subscription to inspect; omitted selects the current CLI account.
 * @returns Validated login status. Command and parsing failures are returned in `error`.
 */
async function readLoginStatus(subscriptionId?: string): Promise<AzureLoginStatus> {
  try {
    const args = ['account', 'show', '-o', 'json'];
    if (subscriptionId !== undefined) args.push('--subscription', subscriptionId);
    const { stdout, stderr } = await runCommandAsync('az', args);
    const accountOutput = stdout.trim();
    const errorOutput = stderr.trim();

    if (errorOutput && isCliNotFoundError(errorOutput)) {
      const instructions = getInstallationInstructions();
      return {
        isLoggedIn: false,
        error: `Azure CLI could not be started.\n\n${instructions}`,
      };
    }

    if (errorOutput && isCommandFailure(errorOutput)) {
      const needsReloginFlag = needsRelogin(errorOutput);
      return {
        isLoggedIn: false,
        needsRelogin: needsReloginFlag,
        error: errorOutput,
      };
    }

    if (!accountOutput) {
      const needsReloginFlag = needsRelogin(errorOutput);
      if (needsReloginFlag) console.warn('AKS-plugin: Azure CLI requires re-login');
      return {
        isLoggedIn: false,
        needsRelogin: needsReloginFlag,
        error: errorOutput || 'Not logged in',
      };
    }

    try {
      const account = JSON.parse(accountOutput);
      if (
        !account ||
        typeof account !== 'object' ||
        Array.isArray(account) ||
        typeof account.id !== 'string' ||
        !account.id ||
        typeof account.tenantId !== 'string' ||
        !account.tenantId ||
        (account.user?.name !== undefined && typeof account.user.name !== 'string')
      ) {
        return { isLoggedIn: false, error: 'Failed to parse account information' };
      }
      return {
        isLoggedIn: true,
        username: account.user?.name,
        tenantId: account.tenantId,
        subscriptionId: account.id,
        ...(typeof (account.cloudName ?? account.environmentName) === 'string'
          ? { environmentName: account.cloudName ?? account.environmentName }
          : {}),
      };
    } catch (err) {
      return { isLoggedIn: false, error: 'Failed to parse account information' };
    }
  } catch (error) {
    console.error('Error getting Azure login status:', error);
    return {
      isLoggedIn: false,
      error: getErrorMessage(error),
    };
  }
}

function nativeAccountStatus(
  nativeAccount: NonNullable<ReturnType<typeof getNativeAccount>>,
  subscriptionId?: string
): AzureLoginStatus {
  if (subscriptionId === undefined) return { isLoggedIn: true, ...nativeAccount };
  const nativeTenantId = getNativeSubscriptionTenant(subscriptionId);
  if (!nativeTenantId) {
    return {
      isLoggedIn: false,
      error: 'No tenant is known for the selected subscription; refresh subscriptions',
    };
  }
  return {
    isLoggedIn: true,
    ...nativeAccount,
    subscriptionId,
    tenantId: nativeTenantId,
  };
}

const observedStandaloneSubscriptions = new Set<string>();

async function readEffectiveLoginStatus(subscriptionId?: string): Promise<AzureLoginStatus> {
  if (hasNativeSession() && !getNativeAccount()) await synchronizeNativeLogin();
  const nativeAccount = getNativeAccount();
  const nativeLoginError = getNativeLoginError();
  if (nativeAccount) return nativeAccountStatus(nativeAccount, subscriptionId);
  if (isAzureExplicitlySignedOut()) return { isLoggedIn: false, error: 'Not logged in' };
  if (hasNativeSession()) {
    return {
      isLoggedIn: false,
      needsRelogin: !nativeLoginError,
      error: nativeLoginError ?? 'Not logged in',
    };
  }

  const status = await readLoginStatus(subscriptionId);
  const fallbackIdentity = getAzureCliFallbackIdentity();
  const activeStatus =
    fallbackIdentity && subscriptionId !== undefined ? await readLoginStatus() : status;
  const account = getNativeAccount();
  if (account) return nativeAccountStatus(account, subscriptionId);
  if (isAzureExplicitlySignedOut()) return { isLoggedIn: false, error: 'Not logged in' };
  if (hasNativeSession()) {
    const error = getNativeLoginError();
    return {
      isLoggedIn: false,
      needsRelogin: !error,
      error: error ?? 'Not logged in',
    };
  }
  if (
    status.isLoggedIn &&
    !(subscriptionId === undefined
      ? isAzureCliFallbackIdentityAllowed({
          username: status.username,
          tenantId: status.tenantId,
          environmentName: status.environmentName,
        })
      : isAzureCliFallbackScopedIdentityAllowed({
          username: status.username,
          environmentName: status.environmentName,
        }))
  ) {
    return {
      isLoggedIn: false,
      error:
        'Azure CLI active account differs from the account verified by AKS Desktop. Sign in again to continue.',
    };
  }
  if (
    activeStatus !== status &&
    (!activeStatus.isLoggedIn ||
      !isAzureCliFallbackIdentityAllowed({
        username: activeStatus.username,
        tenantId: activeStatus.tenantId,
        environmentName: activeStatus.environmentName,
      }))
  ) {
    return {
      isLoggedIn: false,
      error:
        'Azure CLI active account differs from the account verified by AKS Desktop. Sign in again to continue.',
    };
  }
  return status;
}

/**
 * Reads the current account and invalidates cached authentication on external changes.
 * Overlapping reads follow the newest active observation instead of publishing stale results.
 * @param subscriptionId - Optional subscription selector. Native sessions use its discovered
 * tenant binding; CLI-only sessions read that selector without changing the active account.
 * @param signal - Optional abort signal to retire canceled observations without blocking peers.
 * @returns Validated account status; lookup failures invalidate the previous context.
 */
export function getLoginStatus(
  subscriptionId?: string,
  signal?: AbortSignal
): Promise<AzureLoginStatus> {
  return observeLoginStatus(readEffectiveLoginStatus, subscriptionId, signal);
}

/**
 * Reads the CLI account selected by a subscription without changing the active account.
 * This path is used only when no native session exists and remains subject to explicit sign-out.
 * Observations invalidate only that subscription's credentials and follow the newest read.
 * @param subscriptionId - Subscription to check without switching the CLI default.
 * @returns The observed CLI status or a signed-out/native-session diagnostic.
 */
export async function getSubscriptionLoginStatus(
  subscriptionId: string
): Promise<AzureLoginStatus> {
  if (hasNativeSession()) {
    return { isLoggedIn: false, error: 'Native Azure authentication is active' };
  }
  if (isAzureExplicitlySignedOut()) {
    return { isLoggedIn: false, error: 'Not logged in' };
  }
  const key = subscriptionId.toLowerCase();
  const status = await getLoginStatus(subscriptionId);
  if (!observedStandaloneSubscriptions.has(key)) {
    observedStandaloneSubscriptions.add(key);
    invalidateAzureSubscriptionCredentials([key]);
  }
  return status;
}

/**
 * Starts native Azure login.
 *
 * @param signal - Cancels an in-progress native login.
 * @param selectedCloud - Explicit native cloud selection; otherwise use the CLI's active cloud.
 * @returns Login initiation result with a user-facing message.
 */
export async function initiateLogin(
  signal?: AbortSignal,
  selectedCloud?: string
): Promise<AzureLoginResult> {
  try {
    const cloudName = selectedCloud ?? (await getActiveLoginCloud(signal));
    if (signal?.aborted) throw new Error('Azure login was cancelled');
    const prompt = await initiateNativeLogin(signal, cloudName);
    return {
      success: true,
      message: prompt.message,
      userCode: prompt.userCode,
    };
  } catch (error) {
    console.error('Error initiating Azure login:', error);
    const errorMessage = getErrorMessage(error);
    return {
      success: false,
      message: `Failed to initiate login: ${errorMessage}`,
    };
  }
}

async function getActiveLoginCloud(signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new Error('Azure login was cancelled');
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('Azure login was cancelled'));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const cloudStatus = signal
      ? runCommandAsync('az', ['cloud', 'show', '--output', 'json'], signal)
      : runCommandAsync('az', ['cloud', 'show', '--output', 'json']);
    const { stdout, stderr } = await Promise.race([cloudStatus, cancelled]);
    if (isCliNotFoundError(stderr) || stderr.trim() === 'pluginRunCommand is not available.') {
      return 'AzureCloud';
    }
    if (isCommandFailure(stderr)) {
      throw new Error(`Could not determine the selected Azure CLI cloud: ${stderr.trim()}`);
    }
    let cloud: unknown;
    try {
      cloud = JSON.parse(stdout);
    } catch {
      throw new Error('Could not determine the selected Azure CLI cloud.');
    }
    if (
      !cloud ||
      typeof cloud !== 'object' ||
      typeof (cloud as { name?: unknown }).name !== 'string' ||
      !(cloud as { name: string }).name.trim()
    ) {
      throw new Error('Could not determine the selected Azure CLI cloud.');
    }
    return (cloud as { name: string }).name;
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Reads native authentication status without falling back to an existing CLI account.
 *
 * @returns A completed native account, pending/not-logged status, or terminal native error.
 */
export async function getNativeLoginStatus(): Promise<AzureLoginStatus> {
  await synchronizeNativeLogin();
  const account = getNativeAccount();
  const error = getNativeLoginError();
  return Promise.resolve(
    account
      ? { isLoggedIn: true, ...account }
      : { isLoggedIn: false, needsRelogin: !error, error: error ?? 'Not logged in' }
  );
}

/**
 * Reads the CLI account independently of native authentication.
 *
 * @param subscriptionId - Optional subscription selector; omitted reads the CLI default.
 * @returns The parsed CLI account or a non-throwing login/command error status.
 */
export function getCliLoginStatus(subscriptionId?: string): Promise<AzureLoginStatus> {
  return readLoginStatus(subscriptionId);
}

interface PendingCliLogin {
  controller: AbortController;
  signal?: AbortSignal;
  promise: Promise<AzureLoginResult>;
}
let pendingCliLogin: PendingCliLogin | undefined;

/**
 * Signs into Azure CLI with its browser-based flow and current selected cloud.
 * The bridge returns only when the command exits, so callers must show pending UI.
 *
 * @param signal - Cancels this attempt; a new signal supersedes a different pending attempt.
 * @returns The in-flight result shared by callers using the same signal. Command and identity
 * failures are represented by `success: false` rather than rejected.
 * @throws If the caller's signal is already aborted.
 */
export function initiateCliLogin(signal?: AbortSignal): Promise<AzureLoginResult> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('Azure CLI sign-in was cancelled'));
  }
  if (pendingCliLogin && (!signal || pendingCliLogin.signal === signal)) {
    return pendingCliLogin.promise;
  }
  pendingCliLogin?.controller.abort(new Error('Superseded by a newer Azure CLI sign-in'));
  const controller = new AbortController();
  const operation: PendingCliLogin = {
    controller,
    signal,
    promise: Promise.resolve({ success: false, message: 'Azure CLI sign-in failed.' }),
  };
  const onAbort = () =>
    controller.abort(signal?.reason ?? new Error('Azure CLI sign-in was cancelled'));
  signal?.addEventListener('abort', onAbort, { once: true });
  operation.promise = runCliLogin(controller.signal).finally(() => {
    signal?.removeEventListener('abort', onAbort);
    if (pendingCliLogin === operation) pendingCliLogin = undefined;
  });
  pendingCliLogin = operation;
  return operation.promise;
}

async function runCliLogin(signal: AbortSignal): Promise<AzureLoginResult> {
  try {
    const { stdout, stderr } = await runCommandAsync('az', ['login', '--output', 'json'], signal);
    if (isCliNotFoundError(stderr)) {
      return {
        success: false,
        message: `Azure CLI could not be started.\n\n${getInstallationInstructions()}`,
      };
    }
    if (isCommandFailure(stderr)) {
      return { success: false, message: stderr.trim() };
    }
    let accounts: unknown;
    try {
      accounts = JSON.parse(stdout);
    } catch {
      return { success: false, message: stderr.trim() || 'Azure CLI login did not complete.' };
    }
    if (!Array.isArray(accounts) || accounts.length === 0) {
      return {
        success: false,
        message: stderr.trim() || 'Azure CLI login did not return an account.',
      };
    }
    signal.throwIfAborted();
    const native = getNativeAccount();
    const activeStatus = await getCliLoginStatus();
    signal.throwIfAborted();
    const selectedStatus = native ? await getCliLoginStatus(native.subscriptionId) : activeStatus;
    signal.throwIfAborted();
    if (!activeStatus.isLoggedIn || (native && !selectedStatus.isLoggedIn)) {
      return {
        success: false,
        message: activeStatus.error || selectedStatus.error || 'Azure CLI login did not complete.',
      };
    }
    if (native) {
      if (native !== getNativeAccount()) {
        return {
          success: false,
          message: 'Azure account changed during CLI sign-in. Please retry.',
        };
      }
      if (
        !native.username ||
        !selectedStatus.username ||
        !native.environmentName ||
        !selectedStatus.environmentName ||
        !activeStatus.username ||
        !activeStatus.tenantId ||
        !activeStatus.environmentName
      ) {
        return {
          success: false,
          message:
            'Unable to verify that Azure CLI and native sign-in use the same account and cloud.',
        };
      }
      if (
        native.username.toLowerCase() !== selectedStatus.username.toLowerCase() ||
        native.tenantId.toLowerCase() !== selectedStatus.tenantId?.toLowerCase() ||
        native.subscriptionId.toLowerCase() !== selectedStatus.subscriptionId?.toLowerCase() ||
        native.environmentName.toLowerCase() !== selectedStatus.environmentName.toLowerCase() ||
        native.username.toLowerCase() !== activeStatus.username.toLowerCase() ||
        native.tenantId.toLowerCase() !== activeStatus.tenantId.toLowerCase() ||
        native.environmentName.toLowerCase() !== activeStatus.environmentName.toLowerCase()
      ) {
        return {
          success: false,
          message:
            'Azure CLI signed in with a different account, tenant, or cloud. Sign in again with the same account and cloud.',
        };
      }
    }
    if (!activeStatus.username || !activeStatus.tenantId || !activeStatus.environmentName) {
      return {
        success: false,
        message: 'Unable to verify the active Azure CLI account identity.',
      };
    }
    return {
      success: true,
      message: 'Azure CLI sign-in successful.',
      account: {
        username: activeStatus.username,
        tenantId: activeStatus.tenantId,
        environmentName: activeStatus.environmentName,
      },
    };
  } catch (error) {
    return { success: false, message: `Azure CLI sign-in failed: ${getErrorMessage(error)}` };
  }
}

/**
 * Polls Azure CLI account state and emits progress until success, failure, timeout, or cancellation.
 *
 * @param onStatusChange - Receives each progress or terminal status update.
 * @param intervalMs - Delay between status checks in milliseconds.
 * @returns Function that cancels pending and in-flight monitoring effects.
 */
export function monitorLoginStatus(
  onStatusChange: (status: AzureLoginStatusUpdate) => void,
  intervalMs = LOGIN_POLL_INTERVAL_MS
): () => void {
  let isPolling = true;
  let pollCount = 0;
  let pollingTimeout: ReturnType<typeof setTimeout> | null = null;
  const maxPolls = 60;

  /** Checks account state once and schedules the next check when appropriate. */
  const poll = async () => {
    if (!isPolling) return;
    pollCount++;

    try {
      const status = await getLoginStatus();
      if (!isPolling) return;

      if (status.isLoggedIn) {
        onStatusChange({ isLoggedIn: true, message: 'Login successful!' });
        isPolling = false;
      } else if (status.error && !status.needsRelogin && status.error !== 'Not logged in') {
        onStatusChange({ isLoggedIn: false, message: status.error });
        isPolling = false;
      } else if (pollCount >= maxPolls) {
        onStatusChange({ isLoggedIn: false, message: 'Login timeout. Please try again.' });
        isPolling = false;
      } else {
        const remaining = ((maxPolls - pollCount) * intervalMs) / 1000;
        onStatusChange({
          isLoggedIn: false,
          message: `Waiting for login... (${Math.floor(remaining / 60)}:${String(
            remaining % 60
          ).padStart(2, '0')})`,
        });
        pollingTimeout = setTimeout(poll, intervalMs);
      }
    } catch (error) {
      if (!isPolling) return;
      onStatusChange({ isLoggedIn: false, message: 'Error checking login status' });
      isPolling = false;
    }
  };

  poll();
  return () => {
    isPolling = false;
    if (pollingTimeout) {
      clearTimeout(pollingTimeout);
      pollingTimeout = null;
    }
  };
}

/**
 * Completes Azure login within one shared deadline.
 *
 * @param timeoutMs - Maximum duration for status checks, login initiation, and polling.
 * @param onLoginPrompt - Receives the device code before login polling begins.
 * @returns Whether a usable Azure session was established before the deadline.
 */
export async function login(
  timeoutMs = LOGIN_TIMEOUT_MS,
  onLoginPrompt?: (prompt: AzureLoginResult) => void
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const initialStatus = await waitUntilDeadline(getNativeLoginStatus(), deadline);
  if (initialStatus === OPERATION_TIMED_OUT) return false;
  if (initialStatus.isLoggedIn) return true;

  const controller = new AbortController();
  const init = await waitUntilDeadline(initiateLogin(controller.signal), deadline);
  if (init === OPERATION_TIMED_OUT || !init.success) {
    controller.abort();
    return false;
  }
  if (!onLoginPrompt) {
    controller.abort();
    return false;
  }
  try {
    onLoginPrompt(init);
  } catch {
    controller.abort();
    return false;
  }

  return new Promise(resolve => {
    /** Checks login status once and schedules another bounded check when needed. */
    const poll = async () => {
      const status = await waitUntilDeadline(getNativeLoginStatus(), deadline);
      if (status === OPERATION_TIMED_OUT) {
        controller.abort();
        return resolve(false);
      }
      if (status.isLoggedIn) return resolve(true);

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        controller.abort();
        return resolve(false);
      }
      setTimeout(poll, Math.min(LOGIN_POLL_INTERVAL_MS, remaining));
    };
    poll();
  });
}
