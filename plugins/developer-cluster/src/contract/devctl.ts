// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

// The AKS Devctl CLI (`aks-devctl`) as this plugin release uses it: the command, the fixed local
// topology, the context it writes and its failure codes. Change this module, and the argv in
// src/cli/commands.ts, together with the pinned CLI version. The plugin checks neither the CLI
// version nor a protocol version.

/** The only executable the plugin runs through AKS Desktop. */
export const CLI_COMMAND = 'aks-devctl';

/** The fixed local topology: the CLI's Windows settings defaults, read-only in the UI. */
export const LOCAL_DISTRO = 'Ubuntu-24.04';
export const LOCAL_DISTRIBUTION = 'K8s';
export const LOCAL_NODE_COUNT = 1;

/**
 * A Kubernetes distribution the plugin supports: a `--kubernetes-distribution` value of
 * `cluster create`, which the CLI records as `context_info.distribution`
 * (`aks-devctl/src/pkg/edgecore/kubeconfig.go`, `newContextInfo`).
 */
export type KubernetesDistribution = 'K8s' | 'K3s';

/**
 * Whether a value is a Kubernetes distribution the plugin supports.
 *
 * @param value - The value to check.
 * @returns True for `K8s` or `K3s`.
 */
export function isKubernetesDistribution(value: unknown): value is KubernetesDistribution {
  return value === 'K8s' || value === 'K3s';
}

/**
 * The `context_info.managedBy` the CLI records on every context it writes
 * (`aks-devctl/src/pkg/edgecore/kubeconfig.go`, `tagBareMetalContexts`). It alone identifies
 * Developer Cluster's context among the contexts Headlamp loaded; Delete's kubeconfig pruning
 * requires it too, with further checks (`aks-devctl/src/cmd/credentials.go`).
 */
export const LOCAL_CONTEXT_MANAGED_BY = 'aks-devctl';

/**
 * The catalog entry's `version` from `cluster get-versions --output json` (`v1.36.1`), passed
 * unchanged to `--kubernetes-version`: the form the CLI documents
 * (`aks-devctl/src/pkg/edgecore/versions.go`, `CatalogVersion`). The CLI records it verbatim as
 * `context_info.kubernetesVersion`.
 */
export const K8S_VERSION_ARGUMENT = /^v\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/**
 * Fixed failure categories for one CLI invocation. The UI maps each code to a fixed localized
 * string; CLI text, stderr and event data are never displayed.
 */
export const CLI_ERROR_CODES = [
  /** The native bridge is missing, or Desktop could not start the process (negative exit). */
  'unavailable',
  /** Desktop refused to run the command: policy (exit -2) or declined consent (exit -3). */
  'denied',
  /** Non-zero or signal exit without an error event, or a negative exit after output. */
  'exit',
  /** Exit 0 without a result event. */
  'missing-terminal',
  /** A result event whose values the typed wrappers in src/cli/commands.ts reject. */
  'unexpected-result',
  /** The CLI reported an error event. */
  'failed',
] as const;

/** One of CLI_ERROR_CODES, the failure category of one CLI invocation. */
export type CliErrorCode = (typeof CLI_ERROR_CODES)[number];
