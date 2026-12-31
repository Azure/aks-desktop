// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBastions } from './az-bastion';
import { getAzureCloudEndpoints } from './az-cloud';
import { azListAll, AzureRequestError } from './az-http';
import { getManagedClusterDetails, type ManagedClusterDetails } from './az-managed-clusters';
import { queryResourceGraph } from './az-resource-graph';
import { getSubscriptionCredential } from './az-token';

vi.mock('./az-cloud');
vi.mock('./az-http', async importOriginal => ({
  ...(await importOriginal<typeof import('./az-http')>()),
  azListAll: vi.fn(),
}));
vi.mock('./az-managed-clusters');
vi.mock('./az-resource-graph');
vi.mock('./az-token');

const scope = { subscriptionId: 'sub-demo', resourceGroup: 'rg-demo', clusterName: 'aks-demo' };
const network = '/subscriptions/sub-demo/resourceGroups/rg-network/providers/Microsoft.Network';
const vnet = `${network}/virtualNetworks/spoke`;
const hub =
  '/subscriptions/sub-hub/resourceGroups/rg-hub/providers/Microsoft.Network/virtualNetworks/hub';
const subnet = (id: string) => `${id}/subnets/api`;
const pool = { vnetSubnetID: subnet(vnet) };
const cluster = (properties: ManagedClusterDetails['properties']) => ({ properties });
const peering = (id: string, peeringState: string) => ({
  properties: { peeringState, remoteVirtualNetwork: { id } },
});
const candidate = (name: string, sku = 'Standard', tunneling = true, state = 'Succeeded') => ({
  id: `${network}/bastionHosts/${name}`,
  name,
  vnetId: vnet,
  sku,
  tunneling,
  state,
});
const credential = { getToken: vi.fn(), clearCache: vi.fn() };

describe('discoverBastions', () => {
  beforeEach(() => {
    window.dispatchEvent(new Event('azure-account-change'));
    vi.resetAllMocks();
    vi.mocked(getAzureCloudEndpoints).mockResolvedValue({
      name: 'AzureCloud',
      endpoint: 'https://management.azure.com',
      scope: 'arm/.default',
    });
    vi.mocked(getSubscriptionCredential).mockReturnValue(credential);
    vi.mocked(getManagedClusterDetails).mockResolvedValue(cluster({ agentPoolProfiles: [pool] }));
    vi.mocked(azListAll).mockResolvedValue([]);
    vi.mocked(queryResourceGraph).mockResolvedValue([]);
  });

  it('queries the integrated API-server VNet, and only its Connected peers, in the cluster tenant', async () => {
    const api = `${network}/virtualNetworks/control-plane`;
    vi.mocked(getManagedClusterDetails).mockResolvedValue(
      cluster({
        apiServerAccessProfile: { enableVnetIntegration: true, subnetId: subnet(api) },
        agentPoolProfiles: [pool],
      })
    );
    vi.mocked(azListAll).mockResolvedValue([
      peering(hub, 'Connected'),
      peering(hub.toUpperCase(), 'Connected'),
      peering(vnet, 'Initiated'),
    ]);
    const result = await discoverBastions(scope);
    expect(result.searchedVnets).toEqual([api, hub]);
    expect(azListAll).toHaveBeenCalledTimes(1);
    expect(azListAll).toHaveBeenCalledWith(
      expect.objectContaining({ url: `${api}/virtualNetworkPeerings`, credential })
    );
    expect(getSubscriptionCredential).toHaveBeenCalledWith(scope.subscriptionId);
    expect(queryResourceGraph).toHaveBeenCalledTimes(1);
    const [query, subscriptions, options] = vi.mocked(queryResourceGraph).mock.calls[0];
    expect(query).toMatch(/\| where type =~ 'microsoft.network\/bastionhosts'\s*\|/);
    expect(query).toContain('project id,');
    expect(query).toContain(hub.toLowerCase());
    expect(query).not.toContain(vnet.toLowerCase());
    expect(subscriptions).toBeUndefined();
    expect(options?.credential).toBe(credential);
  });

  it('searches each distinct pool VNet and continues after a forbidden peering read', async () => {
    const other = `${network}/virtualNetworks/other`;
    vi.mocked(getManagedClusterDetails).mockResolvedValue(
      cluster({
        agentPoolProfiles: [
          pool,
          { vnetSubnetID: subnet(vnet.toUpperCase()) },
          { vnetSubnetID: subnet(other) },
        ],
      })
    );
    vi.mocked(azListAll)
      .mockRejectedValueOnce(new AzureRequestError('Forbidden', { status: 403 }))
      .mockResolvedValueOnce([peering(hub, 'Connected')]);
    expect(await discoverBastions(scope)).toMatchObject({
      searchedVnets: [vnet, other, hub],
      partial: [{ kind: 'peerings', vnetId: vnet }],
    });
    expect(azListAll).toHaveBeenCalledTimes(2);
  });

  it.each([0, 1, 2])(
    'only resolves the managed VNet when there is one match (%i returned)',
    async count => {
      vi.mocked(getManagedClusterDetails).mockResolvedValue(
        cluster({ nodeResourceGroup: 'rg-managed' })
      );
      const managed = `${network.replace('rg-network', 'rg-managed')}/virtualNetworks`;
      vi.mocked(azListAll).mockResolvedValueOnce(
        Array.from({ length: count }, (_, i) => ({ id: `${managed}/vnet-${i}` }))
      );
      const result = await discoverBastions(scope);
      expect(azListAll).toHaveBeenCalledWith(expect.objectContaining({ url: managed }));
      expect(result.searchedVnets).toEqual(count === 1 ? [`${managed}/vnet-0`] : []);
      expect(queryResourceGraph).toHaveBeenCalledTimes(count === 1 ? 1 : 0);
    }
  );

  it('classifies each candidate and retains the specific reason it cannot be used', async () => {
    const standard = candidate('standard');
    const premium = candidate('premium', 'Premium');
    vi.mocked(queryResourceGraph).mockResolvedValue([
      standard,
      premium,
      standard,
      candidate('basic', 'Basic'),
      candidate('no-tunnel', 'Standard', false),
      candidate('pending', 'Standard', true, 'Updating'),
      { ...candidate('not-in-scope'), vnetId: hub },
    ]);
    const result = await discoverBastions(scope);
    expect(result.usable.map(({ name }) => name)).toEqual(['standard', 'premium']);
    expect(result.unusable.map(({ name, reason }) => [name, reason])).toEqual([
      ['basic', 'sku'],
      ['no-tunnel', 'tunneling'],
      ['pending', 'provisioning'],
    ]);
    expect(result.partial).toEqual([]);
  });

  it('queries Developer Bastions by their direct VNet and reports a matching host as unusable', async () => {
    const developer = candidate('developer', 'Developer', false);
    vi.mocked(queryResourceGraph).mockResolvedValue([
      developer,
      developer,
      { ...candidate('developer-in-other-vnet', 'Developer'), vnetId: hub },
      { ...candidate('developer-with-invalid-id', 'Developer'), id: vnet },
    ]);

    const result = await discoverBastions(scope);
    // Graph is mocked: check that Developer rows survive expansion and use the direct VNet.
    const [query] = vi.mocked(queryResourceGraph).mock.calls[0];
    expect(query).toContain("| extend isDeveloper = tostring(sku.name) =~ 'Developer'");
    expect(query).toContain(
      '| mv-expand config = iff(isDeveloper, dynamic([null]), properties.ipConfigurations)'
    );
    expect(query).toContain(
      "| extend vnetId = iff(isDeveloper, tolower(tostring(properties.virtualNetwork.id)), tostring(split(subnet, '/subnets/')[0]))\n" +
        '| where vnetId in ('
    );
    expect(result.usable).toEqual([]);
    expect(result.unusable).toEqual([
      expect.objectContaining({ id: developer.id, vnetId: vnet, reason: 'sku' }),
    ]);
  });

  it('reports forbidden Graph or managed-network reads as partial, not a complete search', async () => {
    const denied = new AzureRequestError('Forbidden', { status: 403 });
    vi.mocked(queryResourceGraph).mockRejectedValueOnce(denied);
    expect(await discoverBastions(scope)).toMatchObject({
      usable: [],
      partial: [{ kind: 'graph' }],
    });
    vi.mocked(getManagedClusterDetails).mockResolvedValue(
      cluster({ nodeResourceGroup: 'rg-managed' })
    );
    vi.mocked(azListAll).mockRejectedValueOnce(denied);
    expect(await discoverBastions(scope)).toMatchObject({
      searchedVnets: [],
      partial: [{ kind: 'managed-vnet' }],
    });
  });

  it.each(['azure-account-change', 'azure-subscription-account-change'])(
    'invalidates cached searches on %s',
    async event => {
      await discoverBastions(scope);
      await discoverBastions(scope);
      expect(getManagedClusterDetails).toHaveBeenCalledTimes(1);
      window.dispatchEvent(
        new CustomEvent(event, { detail: { subscriptionId: scope.subscriptionId } })
      );
      await discoverBastions(scope);
      expect(getManagedClusterDetails).toHaveBeenCalledTimes(2);
    }
  );

  it('discards an in-flight result when the subscription account changes', async () => {
    vi.mocked(queryResourceGraph).mockImplementationOnce(async () => {
      window.dispatchEvent(
        new CustomEvent('azure-subscription-account-change', {
          detail: { subscriptionId: scope.subscriptionId },
        })
      );
      return [candidate('stale')];
    });
    await expect(discoverBastions(scope)).rejects.toThrow('Azure account changed');
    expect((await discoverBastions(scope)).usable).toEqual([]);
    expect(queryResourceGraph).toHaveBeenCalledTimes(2);
  });

  it('expires cached searches after five minutes', async () => {
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(0);
      await discoverBastions(scope);
      now.mockReturnValue(299_999);
      await discoverBastions(scope);
      expect(getManagedClusterDetails).toHaveBeenCalledTimes(1);
      now.mockReturnValue(300_000);
      await discoverBastions(scope);
      expect(getManagedClusterDetails).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });
});
