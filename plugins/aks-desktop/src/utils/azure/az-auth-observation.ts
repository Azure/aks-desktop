// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

/** Shared observation lifecycle and account-change arbitration for Azure CLI login reads. */

import type { AzureLoginStatus } from './az-auth';

const PEER_OBSERVATION_TIMEOUT_MS = 30_000;

let observedAccount: string | undefined;
let observedDefaultSubscription: string | undefined;
let defaultAccountGeneration = 0;
let latestAccountObservation: Promise<AzureLoginStatus> | undefined;
const observedSubscriptionAccounts = new Map<string, string>();
const scopedSubscriptionGenerations = new Map<string, number>();
const latestSubscriptionObservations = new Map<string, Promise<AzureLoginStatus>>();
const retiredObservations = new WeakSet<Promise<AzureLoginStatus>>();

interface ObservationSlot {
  get: () => Promise<AzureLoginStatus> | undefined;
  set: (observation: Promise<AzureLoginStatus>) => void;
  clearIfCurrent: (observation: Promise<AzureLoginStatus>) => void;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(typeof signal.reason === 'string' ? signal.reason : 'Aborted');
}

/** Returns a canonical comparison key for an Azure CLI account observation. */
export function accountIdentityKey(status: AzureLoginStatus): string {
  return JSON.stringify([
    status.isLoggedIn,
    status.username,
    status.tenantId,
    status.subscriptionId?.toLowerCase(),
    status.environmentName,
  ]);
}

function notifyAccountChange() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('azure-account-change'));
  }
}

function notifySubscriptionAccountChange(subscriptionId: string) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('azure-subscription-account-change', {
        detail: { subscriptionId: subscriptionId.toLowerCase() },
      })
    );
  }
}

function followObservation(
  observation: Promise<AzureLoginStatus>,
  signal?: AbortSignal
): Promise<{ status: AzureLoginStatus } | { timedOut: true }> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (result: { status: AzureLoginStatus } | { timedOut: true }) => {
      cleanup();
      resolve(result);
    };
    const onAbort = () => {
      cleanup();
      reject(abortError(signal!));
    };
    const timer = setTimeout(() => finish({ timedOut: true }), PEER_OBSERVATION_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    observation.then(
      status => finish({ status }),
      error => {
        cleanup();
        reject(error);
      }
    );
  });
}

function runObservation(config: {
  slot: ObservationSlot;
  read: () => Promise<AzureLoginStatus>;
  retry: () => Promise<AzureLoginStatus>;
  isStaleFollowed: (status: AzureLoginStatus) => boolean;
  isStaleDirect: (status: AzureLoginStatus) => boolean;
  publish: (status: AzureLoginStatus) => void;
  signal?: AbortSignal;
}): Promise<AzureLoginStatus> {
  const { slot, read, retry, isStaleFollowed, isStaleDirect, publish, signal } = config;
  if (signal?.aborted) {
    return Promise.reject(abortError(signal));
  }
  let onAbort: (() => void) | undefined;
  const observation: Promise<AzureLoginStatus> = new Promise<AzureLoginStatus>(
    (resolve, reject) => {
      onAbort = () => {
        retiredObservations.add(observation);
        reject(abortError(signal!));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      read().then(status => {
        if (signal?.aborted) return;
        if (retiredObservations.has(observation)) {
          retry().then(resolve, reject);
          return;
        }
        const current = slot.get();
        if (current && current !== observation) {
          followObservation(current, signal).then(
            result => {
              if ('timedOut' in result) {
                retiredObservations.add(current);
                slot.clearIfCurrent(current);
                retry().then(resolve, reject);
                return;
              }
              if (slot.get() !== current || isStaleFollowed(result.status)) {
                retry().then(resolve, reject);
                return;
              }
              resolve(result.status);
            },
            err => {
              if (retiredObservations.has(current) && !signal?.aborted) {
                retry().then(resolve, reject);
                return;
              }
              reject(err);
            }
          );
          return;
        }
        if (isStaleDirect(status)) {
          slot.clearIfCurrent(observation);
          retry().then(resolve, reject);
          return;
        }
        publish(status);
        resolve(status);
      }, reject);
    }
  ).finally(() => {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  });
  slot.set(observation);
  return observation;
}

function publishScopedStatus(
  selectorKey: string,
  subscriptionId: string,
  status: AzureLoginStatus
) {
  const resolvedKey = (status.subscriptionId ?? subscriptionId).toLowerCase();
  const identity = accountIdentityKey(status);
  const previous =
    observedSubscriptionAccounts.get(resolvedKey) ?? observedSubscriptionAccounts.get(selectorKey);
  const isObservedDefault =
    observedDefaultSubscription !== undefined &&
    (resolvedKey === observedDefaultSubscription || selectorKey === observedDefaultSubscription);
  observedSubscriptionAccounts.set(resolvedKey, identity);
  if (previous !== identity) {
    if (resolvedKey !== selectorKey) {
      observedSubscriptionAccounts.set(selectorKey, identity);
    }
    const shouldNotifyDefault =
      status.isLoggedIn && isObservedDefault && identity !== observedAccount;
    if (shouldNotifyDefault) {
      defaultAccountGeneration += 1;
      observedAccount = identity;
      observedDefaultSubscription = resolvedKey;
      observedSubscriptionAccounts.clear();
      observedSubscriptionAccounts.set(resolvedKey, identity);
      if (resolvedKey !== selectorKey) {
        observedSubscriptionAccounts.set(selectorKey, identity);
      }
    }
    if (resolvedKey !== selectorKey) {
      notifySubscriptionAccountChange(selectorKey);
    }
    notifySubscriptionAccountChange(resolvedKey);
    if (shouldNotifyDefault) {
      notifyAccountChange();
    }
  }
  scopedSubscriptionGenerations.set(
    resolvedKey,
    (scopedSubscriptionGenerations.get(resolvedKey) ?? 0) + 1
  );
}

function publishDefaultStatus(status: AzureLoginStatus) {
  const identity = accountIdentityKey(status);
  const resolvedKey = status.subscriptionId?.toLowerCase();
  defaultAccountGeneration += 1;
  if (identity !== observedAccount) {
    observedAccount = identity;
    observedDefaultSubscription = resolvedKey;
    observedSubscriptionAccounts.clear();
    notifyAccountChange();
  }
  if (resolvedKey) {
    const previous = observedSubscriptionAccounts.get(resolvedKey);
    observedSubscriptionAccounts.set(resolvedKey, identity);
    if (previous !== identity) {
      notifySubscriptionAccountChange(resolvedKey);
    }
  }
}

/**
 * Arbitrates overlapping Azure CLI account reads so older responses follow newer peers,
 * respect cross-selector generation guards, and emit cache-invalidation events on changes.
 */
export function observeLoginStatus(
  readLoginStatus: (subscriptionId?: string) => Promise<AzureLoginStatus>,
  subscriptionId?: string,
  signal?: AbortSignal
): Promise<AzureLoginStatus> {
  if (subscriptionId !== undefined) {
    const selectorKey = subscriptionId.toLowerCase();
    const startGen = defaultAccountGeneration;
    return runObservation({
      slot: {
        get: () => latestSubscriptionObservations.get(selectorKey),
        set: obs => {
          latestSubscriptionObservations.set(selectorKey, obs);
        },
        clearIfCurrent: obs => {
          if (latestSubscriptionObservations.get(selectorKey) === obs) {
            latestSubscriptionObservations.delete(selectorKey);
          }
        },
      },
      read: () => readLoginStatus(subscriptionId),
      retry: () => observeLoginStatus(readLoginStatus, subscriptionId, signal),
      isStaleFollowed: () => defaultAccountGeneration !== startGen,
      isStaleDirect: () => defaultAccountGeneration !== startGen,
      publish: status => publishScopedStatus(selectorKey, subscriptionId, status),
      signal,
    });
  }

  const defaultSubscriptionAtStart = observedDefaultSubscription;
  const subscriptionBaselineAtStart = new Map(observedSubscriptionAccounts);
  const scopedGenerationsAtStart = new Map(scopedSubscriptionGenerations);
  return runObservation({
    slot: {
      get: () => latestAccountObservation,
      set: obs => {
        latestAccountObservation = obs;
      },
      clearIfCurrent: obs => {
        if (latestAccountObservation === obs) latestAccountObservation = undefined;
      },
    },
    read: () => readLoginStatus(),
    retry: () => observeLoginStatus(readLoginStatus, undefined, signal),
    isStaleFollowed: status => {
      const guardKey = status.subscriptionId?.toLowerCase() ?? defaultSubscriptionAtStart;
      return Boolean(
        guardKey &&
          scopedSubscriptionGenerations.get(guardKey) !== scopedGenerationsAtStart.get(guardKey)
      );
    },
    isStaleDirect: status => {
      const guardKey = status.subscriptionId?.toLowerCase() ?? defaultSubscriptionAtStart;
      return Boolean(
        guardKey &&
          (observedSubscriptionAccounts.get(guardKey) !==
            subscriptionBaselineAtStart.get(guardKey) ||
            scopedSubscriptionGenerations.get(guardKey) !== scopedGenerationsAtStart.get(guardKey))
      );
    },
    publish: publishDefaultStatus,
    signal,
  });
}
