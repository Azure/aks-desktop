// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

// Texts shared by Setup and Overview.

import { KubernetesDistribution } from '../../contract/devctl';
import { Translate } from './failureText';

/**
 * The networking a distribution uses by default; it does not probe the running cluster.
 *
 * @param t - The plugin's translate function.
 * @param distribution - The distribution, or null when it is unknown.
 * @returns Cilium for K8s, bundled Flannel for K3s, otherwise Unknown.
 */
export function networkingText(t: Translate, distribution: KubernetesDistribution | null): string {
  if (distribution === 'K8s') return String(t('Cilium (default)'));
  if (distribution === 'K3s') return String(t('Flannel (bundled)'));
  return String(t('Unknown'));
}

/** One name-value row of a detail card. */
export interface TextRow {
  /** The translated name, on the left. */
  readonly name: string;
  /** The value, on the right. */
  readonly value: string;
}
