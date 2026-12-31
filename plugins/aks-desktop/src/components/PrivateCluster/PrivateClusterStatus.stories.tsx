// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { Meta, StoryFn } from '@storybook/react';
import React from 'react';
import PrivateClusterStatus from './PrivateClusterStatus';

export default {
  title: 'PrivateCluster/PrivateClusterStatus',
} as Meta;

/** Calls the status the way Headlamp's cluster table does: as a plain function. */
function StatusCell({ name, server }: { name: string; server: string }) {
  return (
    PrivateClusterStatus({
      cluster: { name, server },
      error: null,
      defaultStatus: <span>Active</span>,
    }) ?? <span>(Headlamp status)</span>
  );
}

/** A cluster whose kubeconfig server is in a `privatelink` DNS zone. */
export const PrivateCluster: StoryFn = () => (
  <StatusCell
    name="contoso-dev-private"
    server="https://contoso-dev-private-dns-1a2b3c.4f1c.privatelink.eastus.azmk8s.io:443"
  />
);

/** A public cluster: the status returns null and Headlamp shows its own status. */
export const PublicCluster: StoryFn = () => (
  <StatusCell name="contoso-web" server="https://contoso-web-dns-9z8y7x.hcp.eastus.azmk8s.io:443" />
);
