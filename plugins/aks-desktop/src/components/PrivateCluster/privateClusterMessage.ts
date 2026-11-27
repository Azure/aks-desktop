// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

/** A translation function with i18next-style `{{name}}` interpolation. */
type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * Fills `{{name}}` placeholders in English, used until the plugin's
 * translations are ready.
 */
function interpolate(key: string, options?: Record<string, unknown>): string {
  return key.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options?.[name] ?? ''));
}

/** The plugin's translator, captured by a mounted plugin component. */
let translate: Translate = interpolate;

/**
 * Remembers the plugin's translator so code outside React can translate.
 * Plugin translations are only reachable through the `useTranslation` hook.
 *
 * @param t - The plugin's `t`, or `undefined` to go back to English.
 */
export function setPrivateClusterTranslator(t: Translate | undefined): void {
  translate = t ?? interpolate;
}

/**
 * The message shown when a private cluster's API server can't be reached
 * from this network.
 *
 * @param cluster - The cluster name shown in the message.
 * @returns The translated message.
 */
export function privateClusterUnreachableMessage(cluster: string): string {
  const t = translate;
  // Repeated in the t() call below so the i18n parser can extract it.
  const key =
    "“{{cluster}}” has a private API server, so AKS desktop can't reach it from this network. Connect from a network that can reach it.";
  const message = t(
    "“{{cluster}}” has a private API server, so AKS desktop can't reach it from this network. Connect from a network that can reach it.",
    { cluster }
  );
  // While translations load, or if they failed, the translator can return an
  // empty string or the raw key; show English then.
  return message && !message.includes('{{cluster}}') ? message : interpolate(key, { cluster });
}
