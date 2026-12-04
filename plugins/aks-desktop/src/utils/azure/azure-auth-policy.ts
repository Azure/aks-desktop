// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

const POLICY_KEY = 'aks-desktop:azure-auth-policy';
const POLICY_REVISION_KEY = 'aks-desktop:azure-auth-policy-revision';
const PROBE_KEY = 'aks-desktop:azure-auth-policy-probe';
const POLICY_LOCK = 'aks-desktop:azure-auth-policy-write';
const CLI_ALLOWED = 'cli-allowed';
const CLI_BLOCKED = 'cli-blocked';

let blockedInMemory = false;
let explicitlyAllowedInMemory = false;
let explicitWriteFailed = false;
let allowedRevision: string | null | undefined;

export interface AzureCliPolicySnapshot {
  revision: string | null | undefined;
}

async function withPolicyLock<T>(operation: () => T): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  return locks ? locks.request(POLICY_LOCK, operation) : operation();
}

/** Captures the cross-renderer policy revision before an explicit CLI sign-in starts. */
export function captureImplicitAzureCliPolicy(): AzureCliPolicySnapshot {
  try {
    return { revision: localStorage.getItem(POLICY_REVISION_KEY) };
  } catch {
    return { revision: undefined };
  }
}

/**
 * Persist only the authentication policy, never credentials. Fresh installations
 * retain the historical CLI fallback, but unreadable or unwritable storage fails closed.
 */
export function isImplicitAzureCliBlocked(): boolean {
  if (blockedInMemory) return true;
  try {
    let policy = localStorage.getItem(POLICY_KEY);
    if (explicitWriteFailed && explicitlyAllowedInMemory) {
      if (localStorage.getItem(POLICY_REVISION_KEY) === allowedRevision) return false;
      explicitlyAllowedInMemory = false;
      explicitWriteFailed = false;
    }
    if (policy !== null && policy !== CLI_ALLOWED && policy !== CLI_BLOCKED) return true;
    // Never rewrite the policy while probing: another renderer may have blocked it.
    if (policy !== CLI_BLOCKED) {
      const probeKey = `${PROBE_KEY}:${crypto.randomUUID()}`;
      localStorage.setItem(probeKey, '1');
      if (localStorage.getItem(probeKey) !== '1') return true;
      localStorage.removeItem(probeKey);
      policy = localStorage.getItem(POLICY_KEY);
      if (policy !== null && policy !== CLI_ALLOWED && policy !== CLI_BLOCKED) return true;
    }
    return policy === CLI_BLOCKED;
  } catch {
    return !(explicitWriteFailed && explicitlyAllowedInMemory);
  }
}

/** Blocks CLI reuse in memory and returns whether the policy was persisted. */
export async function blockImplicitAzureCli(): Promise<boolean> {
  blockedInMemory = true;
  explicitlyAllowedInMemory = false;
  explicitWriteFailed = false;
  try {
    return await withPolicyLock(() => {
      localStorage.setItem(POLICY_REVISION_KEY, crypto.randomUUID());
      localStorage.setItem(POLICY_KEY, CLI_BLOCKED);
      return localStorage.getItem(POLICY_KEY) === CLI_BLOCKED;
    });
  } catch {
    // Keep the in-memory block when storage is unavailable.
  }
  console.warn('Could not persist Azure sign-in policy; it may not survive an app reload.');
  return false;
}

/** Records an explicit choice to use Azure CLI after a successful CLI sign-in. */
export async function allowImplicitAzureCli(snapshot?: AzureCliPolicySnapshot): Promise<boolean> {
  return withPolicyLock(() => {
    try {
      if (snapshot && localStorage.getItem(POLICY_REVISION_KEY) !== snapshot.revision) {
        return false;
      }
      blockedInMemory = false;
      explicitlyAllowedInMemory = true;
      try {
        allowedRevision = localStorage.getItem(POLICY_REVISION_KEY);
        localStorage.setItem(POLICY_KEY, CLI_ALLOWED);
        explicitWriteFailed = false;
      } catch {
        explicitWriteFailed = true;
        console.warn(
          'Could not persist Azure CLI sign-in policy; it may not survive an app reload.'
        );
      }
      return true;
    } catch {
      return false;
    }
  });
}
