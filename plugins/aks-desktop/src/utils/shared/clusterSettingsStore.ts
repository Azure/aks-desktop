// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { useCallback, useSyncExternalStore } from 'react';
import {
  CLUSTER_SETTINGS_CHANGED_EVENT,
  CLUSTER_SETTINGS_PREFIX,
  type ClusterSettings,
  getClusterSettings,
} from './clusterSettings';

/**
 * Calls `onChange` after any cluster settings write: from this window, or from
 * another window through the `storage` event.
 *
 * @param onChange - Called with no arguments after each change.
 * @returns A function that stops the notifications.
 */
export function subscribeClusterSettings(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    // A null key means another window cleared all of localStorage.
    if (event.key === null || event.key.startsWith(CLUSTER_SETTINGS_PREFIX)) {
      onChange();
    }
  };
  window.addEventListener(CLUSTER_SETTINGS_CHANGED_EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CLUSTER_SETTINGS_CHANGED_EVENT, onChange);
    window.removeEventListener('storage', onStorage);
  };
}

/**
 * Reads one value from a cluster's settings and re-renders when it changes.
 *
 * @param clusterName - Cluster whose settings are read.
 * @param select - Picks a primitive value; objects would re-render on every change.
 * @returns The selected value.
 */
export function useClusterSettingsValue<T extends string | number | boolean | undefined>(
  clusterName: string,
  select: (settings: ClusterSettings) => T
): T {
  const getSnapshot = useCallback(
    () => select(clusterName ? getClusterSettings(clusterName) : {}),
    [clusterName, select]
  );
  return useSyncExternalStore(subscribeClusterSettings, getSnapshot);
}
