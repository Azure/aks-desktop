// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { getPluginTranslation } from '@kinvolk/headlamp-plugin/lib';

/**
 * The message shown when a private cluster's API server can't be reached
 * from this network.
 *
 * @param cluster - The cluster name shown in the message.
 * @returns The translated message.
 */
export async function privateClusterUnreachableMessage(cluster: string): Promise<string> {
  const t = await getPluginTranslation('aks-desktop');
  return t(
    "“{{cluster}}” has a private API server, so AKS desktop can't reach it from this network. Connect from a network that can reach it.",
    { cluster }
  );
}
