// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

/** Account, cloud, and identity-bound token coordination for managed namespace REST calls. */

import type { TokenCredential } from '@azure/identity';
import { getLoginStatus } from './az-auth';
import { accountIdentityKey } from './az-auth-observation';
import { getAzureCloudEndpoints } from './az-cloud';
import { AzureRequestError } from './az-http';
import { type AzCliCredential, getSubscriptionCredential, withAbort } from './az-token';

const MIN_TOKEN_LIFETIME_MS = 60_000;
const ACCOUNT_VERIFICATION_FRESHNESS_MS = 30_000;
const MAX_TOKEN_INVALIDATION_RETRIES = 3;

/** Resolved account, cloud endpoints, and verified credential bound to a namespace subscription. */
export interface BoundNamespaceAuth {
  /** Subscription GUID validated for the resolved request. */
  subscriptionId: string;
  /** Subscription selector used by subsequent identity observations. */
  verificationSubscriptionId: string;
  /** Allowlisted ARM origin without a trailing slash. */
  endpoint: string;
  /** Token scope allowed for the operation. */
  scope: string;
  /** Effective tenant for the resolved subscription. */
  tenantId: string;
  /**
   * CLI token credential, or native broker-compatible credential that never exposes
   * an access token to renderer code.
   */
  credential: TokenCredential;
  /** Rechecks the expected account when the request, cache, or operation requires it. */
  verifyAccount: (force: boolean, signal?: AbortSignal, changedMessage?: string) => Promise<void>;
}

function assertExpectedAccount(
  account: Awaited<ReturnType<typeof getLoginStatus>>,
  expectedIdentity: string,
  changedMessage: string
): void {
  if (!account.isLoggedIn) {
    throw new AzureRequestError(account.error ?? 'Unable to verify the selected Azure account');
  }
  if (accountIdentityKey(account) !== expectedIdentity) {
    throw new AzureRequestError(changedMessage);
  }
}

/**
 * Resolves the selected Azure account and cloud endpoints, then returns either an
 * identity-verified CLI token or a native main-process broker credential. The verifier
 * rechecks identity on invalidation, broker use, or renewal.
 *
 * @param options - Optional selectors and injected cloud settings plus subscription validation.
 * @returns Bound request context and a credential that preserves the renderer trust boundary.
 */
export async function resolveBoundNamespaceAuth(options: {
  subscriptionId?: string;
  cloudName?: string;
  endpoint?: string;
  scope?: string;
  tenantId?: string;
  signal?: AbortSignal;
  validateResolvedSubscription: (subscriptionId: string) => void;
}): Promise<BoundNamespaceAuth> {
  const account = await withAbort(
    () => getLoginStatus(options.subscriptionId, options.signal),
    options.signal
  );
  if (!account.isLoggedIn || !account.subscriptionId?.trim() || !account.tenantId) {
    throw new AzureRequestError(
      account.error ?? 'No Azure subscription or tenant; sign in to the target subscription'
    );
  }
  options.validateResolvedSubscription(account.subscriptionId);
  const sharedCredential = getSubscriptionCredential(account.subscriptionId);
  const initialGeneration = sharedCredential.invalidationGeneration;
  const discoveredCloud =
    options.endpoint && options.scope
      ? undefined
      : await getAzureCloudEndpoints(options.cloudName ?? account.environmentName, options.signal);
  const cloud = {
    endpoint: (options.endpoint ?? discoveredCloud!.endpoint).replace(/\/$/, ''),
    scope: options.scope ?? discoveredCloud!.scope,
  };
  const tenantId = options.tenantId ?? account.tenantId;
  const expectedIdentity = accountIdentityKey(account);
  const verificationSubscriptionId = options.subscriptionId ?? account.subscriptionId;
  let lastAccountVerification = Date.now();
  let verifiedGeneration = initialGeneration;
  let accountVerification: Promise<void> | undefined;

  const verifyAccount = async (
    force: boolean,
    signal?: AbortSignal,
    changedMessage = 'Azure account changed while the managed namespace operation was running'
  ): Promise<void> => {
    const invalidated = sharedCredential.invalidationGeneration !== verifiedGeneration;
    if (
      !force &&
      !invalidated &&
      Date.now() - lastAccountVerification < ACCOUNT_VERIFICATION_FRESHNESS_MS
    ) {
      return;
    }
    if (!accountVerification) {
      const generationAtStart = sharedCredential.invalidationGeneration;
      const verification = withAbort(
        () => getLoginStatus(verificationSubscriptionId, signal),
        signal
      ).then(status => {
        assertExpectedAccount(status, expectedIdentity, changedMessage);
        lastAccountVerification = Date.now();
        verifiedGeneration = generationAtStart;
      });
      accountVerification = verification.finally(() => {
        accountVerification = undefined;
      });
    }
    await withAbort(() => accountVerification!, signal);
  };

  const acquireVerifiedToken = async (
    forceRefresh: boolean,
    changedMessage: string,
    expiryMessage: string,
    startingGeneration?: number
  ) => {
    let expectedGeneration = startingGeneration;
    for (let attempt = 0; attempt < MAX_TOKEN_INVALIDATION_RETRIES; attempt++) {
      const invalidatedBeforeStart =
        expectedGeneration !== undefined &&
        sharedCredential.invalidationGeneration !== expectedGeneration;
      const shouldForceRefresh = forceRefresh || attempt > 0 || invalidatedBeforeStart;
      if (attempt > 0 || invalidatedBeforeStart) {
        await verifyAccount(true, options.signal, changedMessage);
        expectedGeneration = sharedCredential.invalidationGeneration;
      } else if (expectedGeneration === undefined) {
        expectedGeneration = sharedCredential.invalidationGeneration;
      }
      if (shouldForceRefresh) {
        sharedCredential.clearCache?.(cloud.scope);
      }
      let candidate = await sharedCredential.getToken([cloud.scope], {
        tenantId,
        abortSignal: options.signal,
      });
      if (
        !shouldForceRefresh &&
        candidate.expiresOnTimestamp - Date.now() <= MIN_TOKEN_LIFETIME_MS
      ) {
        sharedCredential.clearCache?.(cloud.scope);
        candidate = await sharedCredential.getToken([cloud.scope], {
          tenantId,
          abortSignal: options.signal,
        });
      }
      await verifyAccount(true, options.signal, changedMessage);
      if (sharedCredential.invalidationGeneration !== expectedGeneration) {
        continue;
      }
      if (candidate.expiresOnTimestamp - Date.now() <= MIN_TOKEN_LIFETIME_MS) {
        throw new AzureRequestError(expiryMessage);
      }
      return { token: candidate, generation: expectedGeneration };
    }
    throw new AzureRequestError(changedMessage);
  };

  let credential: TokenCredential &
    Partial<
      Pick<
        AzCliCredential,
        | 'accountGeneration'
        | 'subscriptionTenantGeneration'
        | 'canRequestInMainProcess'
        | 'requestInMainProcess'
      >
    >;
  if (sharedCredential.canRequestInMainProcess?.()) {
    credential = {
      get accountGeneration() {
        return sharedCredential.accountGeneration;
      },
      get subscriptionTenantGeneration() {
        return sharedCredential.subscriptionTenantGeneration;
      },
      async getToken() {
        throw new AzureRequestError('Native Azure credentials are available only in the broker');
      },
      canRequestInMainProcess: () => sharedCredential.canRequestInMainProcess?.() ?? false,
      async requestInMainProcess(request, signal) {
        const operationSignal = signal ?? options.signal;
        await verifyAccount(false, operationSignal);
        return withAbort(
          () => sharedCredential.requestInMainProcess(request, operationSignal),
          operationSignal
        );
      },
    };
  } else {
    let { token, generation: tokenGeneration } = await acquireVerifiedToken(
      false,
      'Azure account changed while preparing the managed namespace request',
      'Azure access token expires too soon to start the managed namespace operation',
      initialGeneration
    );
    credential = {
      async getToken(scopes: string | string[]) {
        const requested = Array.isArray(scopes) ? scopes : [scopes];
        if (requested.length !== 1 || requested[0] !== cloud.scope) {
          throw new AzureRequestError('Managed namespace credential scope changed');
        }
        await verifyAccount(false, options.signal);
        const tokenInvalidated = sharedCredential.invalidationGeneration !== tokenGeneration;
        if (tokenInvalidated || token.expiresOnTimestamp - Date.now() <= MIN_TOKEN_LIFETIME_MS) {
          await verifyAccount(true, options.signal);
          const renewed = await acquireVerifiedToken(
            true,
            'Azure account changed while renewing the managed namespace token',
            'Azure access token could not be renewed for the managed namespace operation'
          );
          token = renewed.token;
          tokenGeneration = renewed.generation;
        }
        return token;
      },
    };
  }

  return {
    subscriptionId: account.subscriptionId,
    verificationSubscriptionId,
    endpoint: cloud.endpoint,
    scope: cloud.scope,
    tenantId,
    credential,
    verifyAccount,
  };
}
