// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

/** A user's saved Bastion choice, not a verified connection. */
export interface BastionChoice {
  id: string;
  name: string;
}

/** Persisted Headlamp settings associated with one canonical cluster identity. */
export interface ClusterSettings {
  /** Namespace restriction retained for existing cluster visibility behavior. */
  allowedNamespaces?: string[];
  /** Azure resource identity used when this kubeconfig cluster was registered. */
  azureRegistration?: {
    /** Azure subscription containing the registered cluster. */
    subscriptionId: string;
    /** Azure resource group containing the registered cluster. */
    resourceGroup: string;
  };
  /**
   * Discriminator persisted at registration time. Only `'aksarc'` is stored, for
   * Arc-connected (AKS Hybrid & Edge) clusters — it identifies them in the list
   * view and enables the proxy actions. Managed AKS clusters leave this unset, so
   * absence implies a managed cluster.
   */
  clusterType?: 'aks' | 'aksarc';
  /** Azure subscription ID owning the cluster (needed for AKS Hybrid & Edge proxy actions). */
  subscriptionId?: string;
  /** Azure resource group containing the cluster (needed for AKS Hybrid & Edge proxy actions). */
  resourceGroup?: string;
  /**
   * Per-cluster badge appearance. Shared verbatim with Headlamp core, which
   * reads `appearance.icon` / `appearance.accentColor` from this same
   * localStorage key to render the cluster-name badge on the Home table.
   */
  appearance?: {
    accentColor?: string;
    icon?: string;
  };
  /**
   * Whether the cluster's API server is private, as last confirmed from Azure.
   * `true` is private, `false` is public, and absence means not known yet.
   */
  privateApiServer?: boolean;
  /** Bastion explicitly chosen for this cluster. */
  bastion?: BastionChoice;
  /** Additional Headlamp-owned settings preserved during read-modify-write updates. */
  [key: string]: unknown;
}

/** Prefix of the localStorage keys that hold cluster settings. */
export const CLUSTER_SETTINGS_PREFIX = 'cluster_settings.';

/** Window event dispatched after this window writes any cluster settings. */
export const CLUSTER_SETTINGS_CHANGED_EVENT = 'aks-desktop:cluster-settings-changed';

/**
 * Resolves the stored settings key for a case-insensitive cluster identity.
 * Throws when legacy storage contains multiple case variants so callers fail closed.
 *
 * @param clusterName - Cluster name whose settings key should be resolved.
 * @returns The existing case-preserving key, or the requested key when none exists.
 */
function findClusterSettingsKey(clusterName: string): string {
  const exactKey = `${CLUSTER_SETTINGS_PREFIX}${clusterName}`;
  const normalizedKey = exactKey.toLowerCase();
  const matchingKeys: string[] = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (key?.toLowerCase() === normalizedKey) {
      matchingKeys.push(key);
    }
  }
  if (matchingKeys.length > 1) {
    throw new Error(`Multiple settings entries exist for cluster '${clusterName}'.`);
  }
  return matchingKeys[0] ?? exactKey;
}

/**
 * Iconify icon and accent color used to mark AKS Hybrid & Edge (Arc-connected) clusters
 * on the Home cluster-name badge. `#0078d4` is the Azure brand blue.
 */
const AKS_HYBRID_EDGE_BADGE_ICON = 'mdi:server';
const AKS_HYBRID_EDGE_BADGE_ACCENT = '#0078d4';

/**
 * Gives an AKS Hybrid & Edge cluster a distinct name-badge (server icon + Azure-blue
 * accent) by writing Headlamp's `appearance` fields on the shared cluster
 * settings. Read-modify-write so unrelated settings are preserved; a
 * user-chosen icon is left untouched.
 *
 * @param clusterName - The kubeconfig context / Headlamp cluster name.
 */
export function markAksHybridEdgeAppearance(clusterName: string): void {
  if (!clusterName) {
    return;
  }
  const existing = getClusterSettings(clusterName);
  const appearance = existing.appearance ?? {};
  setClusterSettings(clusterName, {
    ...existing,
    appearance: {
      ...appearance,
      icon: appearance.icon ?? AKS_HYBRID_EDGE_BADGE_ICON,
      accentColor: appearance.accentColor ?? AKS_HYBRID_EDGE_BADGE_ACCENT,
    },
  });
}

/**
 * Reads and parses cluster settings from localStorage.
 * Returns a plain object with the parsed settings,
 * or an empty object if the key is missing or unparseable.
 *
 * @param clusterName - Cluster whose persisted settings should be read.
 * @returns Parsed cluster settings, or an empty object when unavailable or invalid.
 */
export function getClusterSettings(clusterName: string): ClusterSettings {
  try {
    const raw = localStorage.getItem(findClusterSettingsKey(clusterName));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as ClusterSettings;
      }
    }
    return {};
  } catch {
    return {};
  }
}

/**
 * Writes cluster settings back to localStorage.
 *
 * @param clusterName - Cluster whose persisted settings should be replaced.
 * @param settings - Complete settings object to serialize.
 * @returns Nothing.
 */
export function setClusterSettings(clusterName: string, settings: ClusterSettings): void {
  localStorage.setItem(findClusterSettingsKey(clusterName), JSON.stringify(settings));
  window.dispatchEvent(new Event(CLUSTER_SETTINGS_CHANGED_EVENT));
}

/**
 * Stores whether the cluster's API server is private, keeping every other setting.
 * A known answer replaces the stored one; an unknown answer leaves it alone.
 *
 * @param clusterName - Cluster whose settings are updated.
 * @param isPrivate - `true` for private, `false` for public, `undefined` when not known.
 */
export function setPrivateApiServerFact(clusterName: string, isPrivate: boolean | undefined): void {
  if (isPrivate === undefined) {
    return;
  }
  const settings = getClusterSettings(clusterName);
  if (settings.privateApiServer === isPrivate) {
    return;
  }
  setClusterSettings(clusterName, { ...settings, privateApiServer: isPrivate });
}

/** Saves only the Bastion choice, keeping every other cluster setting. */
export function rememberBastion(clusterName: string, { id, name }: BastionChoice): void {
  setClusterSettings(clusterName, { ...getClusterSettings(clusterName), bastion: { id, name } });
}

/** Removes the remembered Bastion without changing any other cluster setting. */
export function forgetBastion(clusterName: string): void {
  const settings = getClusterSettings(clusterName);
  if (!('bastion' in settings)) return;
  delete settings.bastion;
  setClusterSettings(clusterName, settings);
}
