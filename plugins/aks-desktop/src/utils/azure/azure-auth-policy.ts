// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

const POLICY_KEY = 'aks-desktop:azure-auth-policy';
const POLICY_REVISION_KEY = 'aks-desktop:azure-auth-policy-revision';
const CLI_IDENTITY_KEY = 'aks-desktop:azure-cli-identity';
const PROBE_KEY = 'aks-desktop:azure-auth-policy-probe';
const POLICY_LOCK = 'aks-desktop:azure-auth-policy-write';
const CLI_ALLOWED = 'cli-allowed';
const CLI_BLOCKED = 'cli-blocked';

let blockedInMemory = false;
let explicitlyAllowedInMemory = false;
let explicitWriteFailed = false;
let allowedRevision: string | null | undefined;
let allowedCliIdentity: AzureCliIdentity | undefined;

/** Identity established by a completed, verified Azure CLI sign-in. */
export interface AzureCliIdentity {
  /** CLI account name verified after login. */
  username: string;
  /** Default account tenant; guest subscriptions may use another tenant. */
  tenantId: string;
  /** Named Azure cloud shared by the CLI and the selected subscription. */
  environmentName: string;
}

/** Revision snapshot used to reject a CLI fallback that started before a newer policy write. */
export interface AzureCliPolicySnapshot {
  /**
   * Persisted revision, `null` when no revision has been written, or `undefined` when
   * storage could not be read.
   */
  revision: string | null | undefined;
}

async function withPolicyLock<T>(operation: () => T): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  return locks ? locks.request(POLICY_LOCK, operation) : operation();
}

/**
 * Captures the cross-renderer policy revision before an explicit CLI sign-in starts.
 *
 * @returns The revision to compare after CLI login; an unreadable store produces `undefined`.
 */
export function captureImplicitAzureCliPolicy(): AzureCliPolicySnapshot {
  try {
    return { revision: localStorage.getItem(POLICY_REVISION_KEY) };
  } catch {
    return { revision: undefined };
  }
}

function validCliIdentity(value: unknown): value is AzureCliIdentity {
  if (!value || typeof value !== 'object') return false;
  const identity = value as Partial<AzureCliIdentity>;
  return [identity.username, identity.tenantId, identity.environmentName].every(
    field => typeof field === 'string' && !!field.trim()
  );
}

function sameIdentityValue(a: string, b?: string): boolean {
  return typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
}

function sameCliIdentity(a?: AzureCliIdentity, b?: AzureCliIdentity): boolean {
  return a === undefined
    ? b === undefined
    : b !== undefined &&
        sameIdentityValue(a.username, b.username) &&
        sameIdentityValue(a.tenantId, b.tenantId) &&
        sameIdentityValue(a.environmentName, b.environmentName);
}

/** Returns the persisted verified CLI identity, if this renderer has a usable policy store. */
export function getAzureCliFallbackIdentity(): AzureCliIdentity | undefined {
  try {
    const serialized = localStorage.getItem(CLI_IDENTITY_KEY);
    const identity =
      serialized === null
        ? undefined
        : (() => {
            const parsed = JSON.parse(serialized);
            return validCliIdentity(parsed) ? parsed : undefined;
          })();
    const changed = !sameCliIdentity(allowedCliIdentity, identity);
    allowedCliIdentity = identity;
    if (changed && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('azure-account-change'));
    }
    return identity;
  } catch {
    return allowedCliIdentity;
  }
}

/**
 * Accepts an account only when it matches a verified fallback identity saved by an earlier CLI
 * sign-in. A missing binding retains compatibility for fresh installations and legacy policies.
 */
export function isAzureCliFallbackIdentityAllowed(account: {
  username?: string;
  tenantId?: string;
  environmentName?: string;
}): boolean {
  const identity = getAzureCliFallbackIdentity();
  return (
    identity === undefined ||
    (sameIdentityValue(identity.username, account.username) &&
      sameIdentityValue(identity.tenantId, account.tenantId) &&
      sameIdentityValue(identity.environmentName, account.environmentName))
  );
}

/** Accepts a scoped subscription when only its tenant may differ from the active CLI account. */
export function isAzureCliFallbackScopedIdentityAllowed(account: {
  username?: string;
  environmentName?: string;
}): boolean {
  const identity = getAzureCliFallbackIdentity();
  return (
    identity === undefined ||
    (sameIdentityValue(identity.username, account.username) &&
      sameIdentityValue(identity.environmentName, account.environmentName))
  );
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
    const serializedIdentity = localStorage.getItem(CLI_IDENTITY_KEY);
    if (serializedIdentity !== null) {
      let persistedIdentity: unknown;
      try {
        persistedIdentity = JSON.parse(serializedIdentity);
      } catch {
        return true;
      }
      if (!validCliIdentity(persistedIdentity)) return true;
    }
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

/**
 * Blocks CLI reuse in memory and persists that decision when storage is available.
 *
 * @returns `true` only when the blocking value was persisted and read back successfully;
 * the in-memory block remains active when persistence returns `false`.
 */
export async function blockImplicitAzureCli(): Promise<boolean> {
  blockedInMemory = true;
  explicitlyAllowedInMemory = false;
  explicitWriteFailed = false;
  allowedCliIdentity = undefined;
  try {
    return await withPolicyLock(() => {
      localStorage.setItem(POLICY_REVISION_KEY, crypto.randomUUID());
      localStorage.setItem(POLICY_KEY, CLI_BLOCKED);
      localStorage.removeItem(CLI_IDENTITY_KEY);
      return localStorage.getItem(POLICY_KEY) === CLI_BLOCKED;
    });
  } catch {
    // Keep the in-memory block when storage is unavailable.
  }
  console.warn('Could not persist Azure sign-in policy; it may not survive an app reload.');
  return false;
}

/**
 * Records an explicit choice to use Azure CLI after a successful CLI sign-in.
 *
 * @param snapshot - Optional pre-login revision; a changed revision rejects this late write.
 * @param isActive - Revalidates the initiating UI after the cross-renderer lock is acquired.
 * @param identity - Verified CLI binding. When supplied it must be persisted before reuse.
 * @returns `false` for stale choices or failed binding writes. Only callers without a
 * binding may retain an explicit choice in memory when persistence fails.
 */
export async function allowImplicitAzureCli(
  snapshot?: AzureCliPolicySnapshot,
  isActive: () => boolean = () => true,
  identity?: AzureCliIdentity
): Promise<boolean> {
  return withPolicyLock(() => {
    try {
      if (
        !isActive() ||
        (snapshot && localStorage.getItem(POLICY_REVISION_KEY) !== snapshot.revision)
      ) {
        return false;
      }
      if (identity) {
        // Do not expose a partially saved binding to this renderer or a reload.
        blockedInMemory = true;
        explicitlyAllowedInMemory = false;
        explicitWriteFailed = false;
        const serialized = JSON.stringify(identity);
        localStorage.setItem(POLICY_KEY, CLI_BLOCKED);
        if (localStorage.getItem(POLICY_KEY) !== CLI_BLOCKED) return false;
        // Retire other windows' pre-login snapshots before publishing this binding.
        const revision = crypto.randomUUID();
        localStorage.setItem(POLICY_REVISION_KEY, revision);
        if (localStorage.getItem(POLICY_REVISION_KEY) !== revision) return false;
        localStorage.setItem(CLI_IDENTITY_KEY, serialized);
        if (localStorage.getItem(CLI_IDENTITY_KEY) !== serialized) return false;
        localStorage.setItem(POLICY_KEY, CLI_ALLOWED);
        if (localStorage.getItem(POLICY_KEY) !== CLI_ALLOWED) return false;
        allowedCliIdentity = identity;
        blockedInMemory = false;
        return true;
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
      console.warn('Could not verify the persisted Azure CLI sign-in policy.');
      return false;
    }
  });
}
