// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import type { ClusterPreOpenContext } from '@kinvolk/headlamp-plugin/lib';
import { isPrivateApiServerHost, resolvePrivateAccess } from '../../utils/azure/aksPrivateAccess';
import { probeApiServer } from '../../utils/kubernetes/apiServerReachability';
import { getClusterSettings, setPrivateApiServerFact } from '../../utils/shared/clusterSettings';
import { privateClusterUnreachableMessage } from './privateClusterMessage';

/**
 * The single AKS pre-open flow for private clusters. When a cluster that is,
 * or may be, private can't be reached from this network, it blocks opening
 * with a clear message instead of Headlamp's generic connection error.
 *
 * The probe's deadline or a reported upstream dial failure can trigger the
 * message. Other errors stay with Headlamp. A cluster not yet known to be private is
 * confirmed by one ARM read, and the answer is stored for the cluster list.
 * Later work inserts the Bastion picker and tunnel start before the throw.
 *
 * @param context.cluster - The kubeconfig context being opened.
 * @param context.clusterConf - The cluster's config; carries the server URL.
 * @param context.signal - Aborts the checks when the user leaves the cluster.
 * @returns A promise that resolves when the cluster may open.
 */
export async function privateClusterPreOpenHook({
  cluster,
  clusterConf,
  signal,
}: ClusterPreOpenContext): Promise<void> {
  if (!cluster) {
    return;
  }
  const settings = getClusterSettings(cluster);
  if (settings.clusterType === 'aksarc' || settings.privateApiServer === false) {
    return;
  }
  const server = (clusterConf as { server?: unknown } | null | undefined)?.server;
  const hasAzureScope = Boolean(
    settings.azureRegistration?.subscriptionId && settings.azureRegistration.resourceGroup
  );
  const mayBePrivate =
    settings.privateApiServer === true || isPrivateApiServerHost(server) || hasAzureScope;
  if (!mayBePrivate) {
    return;
  }

  if ((await probeApiServer(cluster, signal)) !== 'unreachable') {
    return;
  }

  const access = await resolvePrivateAccess({ clusterName: cluster, server, signal });
  let isPrivate = access.isPrivate;
  if (access.source === 'arm') {
    // Settings may have changed while ARM answered (for example a re-registration).
    // A newer stored fact wins, and an answer for another Azure scope is dropped.
    const current = getClusterSettings(cluster);
    if (typeof current.privateApiServer === 'boolean') {
      isPrivate = current.privateApiServer;
    } else if (!sameScope(current.azureRegistration, access.scope)) {
      return;
    } else {
      setPrivateApiServerFact(cluster, isPrivate);
    }
  }
  if (isPrivate) {
    throw new Error(await privateClusterUnreachableMessage(cluster));
  }
}

/** Whether two Azure scopes name the same subscription and resource group. */
function sameScope(
  a: { subscriptionId?: string; resourceGroup?: string } | undefined,
  b: { subscriptionId?: string; resourceGroup?: string } | undefined
): boolean {
  return (
    !!a &&
    !!b &&
    a.subscriptionId?.toLowerCase() === b.subscriptionId?.toLowerCase() &&
    a.resourceGroup?.toLowerCase() === b.resourceGroup?.toLowerCase()
  );
}
