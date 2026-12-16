// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import type { BastionCandidate, BastionDiscovery } from '../../../utils/azure/az-bastion';

const networkPath = '/subscriptions/sub-demo/resourceGroups/rg-network/providers/Microsoft.Network';
export const spoke = `${networkPath}/virtualNetworks/aks-spoke`;
export const hub = `${networkPath}/virtualNetworks/hub`;

export function bastion(name: string, vnetId = hub): BastionCandidate {
  const id = `${networkPath}/bastionHosts/${name}`;
  return { id, name, vnetId, portalUrl: `https://portal.azure.com/#resource${id}/overview` };
}

export function results(overrides: Partial<BastionDiscovery> = {}): BastionDiscovery {
  return { usable: [], unusable: [], searchedVnets: [spoke, hub], partial: [], ...overrides };
}
