// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

const preview = vi.hoisted(() => ({ bastionTunnel: false }));
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  useTranslation: () => ({
    t: (text: string, vars?: Record<string, string>) =>
      text.replace(/\{\{(\w+)\}\}/g, (_, key) => vars?.[key] ?? key),
  }),
}));
vi.mock('../../hooks/usePreviewFeatures', () => ({ usePreviewFeatures: () => preview }));
vi.mock('../../utils/azure/az-bastion', () => ({ discoverBastions: vi.fn() }));

import { discoverBastions } from '../../utils/azure/az-bastion';
import {
  getClusterSettings,
  setClusterSettings,
  setPrivateApiServerFact,
} from '../../utils/shared/clusterSettings';
import { bastion, results } from './__fixtures__/bastions';
import ForgetBastionMenuItem from './ForgetBastionMenuItem';
import PrivateClusterStatus from './PrivateClusterStatus';

const PUBLIC_SERVER = 'https://aks-1-dns-abc123.hcp.eastus.azmk8s.io:443';
const PRIVATE_SERVER = 'https://aks-1-dns-abc123.4f1c.privatelink.eastus.azmk8s.io:443';

/**
 * Calls the status callback as a plain function inside its own component, the
 * way Headlamp's cluster table runs registered status callbacks.
 */
function StatusCell({
  cluster,
  error = null,
  defaultStatus = <span>Headlamp status</span>,
}: {
  cluster: { name: string; server?: string };
  error?: unknown;
  defaultStatus?: React.ReactNode;
}) {
  return PrivateClusterStatus({ cluster, error, defaultStatus });
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  preview.bastionTunnel = false;
  vi.resetAllMocks();
});

describe('PrivateClusterStatus', () => {
  test('is a plain function, not a memo or class component', () => {
    expect(typeof PrivateClusterStatus).toBe('function');
    expect((PrivateClusterStatus as unknown as { $$typeof?: symbol }).$$typeof).toBeUndefined();
    expect(PrivateClusterStatus.prototype?.isReactComponent).toBeUndefined();
  });

  test.each([
    ['an unregistered public cluster', 'kind-1', PUBLIC_SERVER, undefined],
    [
      'a registered cluster with no fact yet',
      'aks-1',
      PUBLIC_SERVER,
      { azureRegistration: { subscriptionId: 'sub-1', resourceGroup: 'rg-1' } },
    ],
    ['a confirmed public cluster', 'aks-1', PRIVATE_SERVER, { privateApiServer: false }],
    [
      'an AKS Hybrid & Edge cluster',
      'arc-1',
      PRIVATE_SERVER,
      { clusterType: 'aksarc' as const, privateApiServer: true },
    ],
  ])('returns null for %s so Headlamp shows its own status', (_label, name, server, settings) => {
    if (settings) {
      setClusterSettings(name, settings);
    }
    const { result } = renderHook(() =>
      PrivateClusterStatus({
        cluster: { name, server },
        error: { status: 502, code: 'upstream_unreachable' },
      })
    );
    expect(result.current).toBeNull();
  });

  test('returns null without a cluster', () => {
    const { result } = renderHook(() =>
      PrivateClusterStatus({ cluster: undefined as never, error: null })
    );
    expect(result.current).toBeNull();
  });

  test('wraps Headlamp status for a reachable private cluster', () => {
    setClusterSettings('aks-1', { privateApiServer: true });
    render(
      <StatusCell
        cluster={{ name: 'aks-1', server: PUBLIC_SERVER }}
        defaultStatus={<span>Active</span>}
      />
    );
    expect(screen.getByRole('img', { name: 'Private cluster' })).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.queryByText('Private cluster')).not.toBeInTheDocument();
  });

  test('keeps Headlamp Connect for an unconnected private cluster', () => {
    render(
      <StatusCell
        cluster={{ name: 'manual-1', server: PRIVATE_SERVER }}
        error={undefined}
        defaultStatus={<button>Connect</button>}
      />
    );
    expect(screen.getByRole('button', { name: 'Connect' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Private cluster' })).toBeInTheDocument();
  });

  test('shows Private cluster instead of the default status for a reported dial failure', () => {
    render(
      <StatusCell
        cluster={{ name: 'manual-1', server: PRIVATE_SERVER }}
        error={{ status: 502, code: 'upstream_unreachable' }}
        defaultStatus={<span>Unavailable</span>}
      />
    );
    expect(screen.getByText('Private cluster')).toBeInTheDocument();
    expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
  });

  test.each([401, 403, 503])('keeps Headlamp status for a %s response', status => {
    render(
      <StatusCell
        cluster={{ name: 'manual-1', server: PRIVATE_SERVER }}
        error={{ status }}
        defaultStatus={<span>Authentication required</span>}
      />
    );
    expect(screen.getByText('Authentication required')).toBeInTheDocument();
    expect(screen.queryByText('Private cluster')).not.toBeInTheDocument();
  });

  test.each([
    [408, 'Request timed-out'],
    [502, ''],
    [502, 'TLS handshake failed'],
    [502, 'Credential plugin failed'],
    [504, 'Gateway Timeout'],
  ])('keeps Headlamp status for HTTP %s with no known failure cause', (status, message) => {
    render(
      <StatusCell
        cluster={{ name: 'manual-1', server: PRIVATE_SERVER }}
        error={Object.assign(new Error(message), { status })}
        defaultStatus={<span>Unavailable</span>}
      />
    );
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Private cluster' })).toBeInTheDocument();
  });

  test('shows discovery only for a known-private row with Azure scope and the flag on', () => {
    const cluster = { name: 'aks-1', server: PRIVATE_SERVER };
    const cell = render(<StatusCell cluster={cluster} />);
    preview.bastionTunnel = true;
    cell.rerender(<StatusCell cluster={cluster} />);
    expect(screen.queryByRole('button', { name: 'Find Bastions' })).not.toBeInTheDocument();
    act(() =>
      setClusterSettings(cluster.name, {
        azureRegistration: { subscriptionId: 'sub-demo', resourceGroup: 'rg-demo' },
      })
    );
    expect(screen.getByRole('button', { name: 'Find Bastions' })).toBeInTheDocument();
    expect(discoverBastions).not.toHaveBeenCalled();
    act(() => setPrivateApiServerFact(cluster.name, false));
    expect(screen.queryByRole('button', { name: 'Find Bastions' })).not.toBeInTheDocument();
  });

  test('remembers from the status dialog, updates the row and menu, and forgets without a reload', async () => {
    const cluster = { name: 'aks-1', server: PRIVATE_SERVER };
    const settings = {
      azureRegistration: { subscriptionId: 'sub-demo', resourceGroup: 'rg-demo' },
      headlampOwned: true,
    };
    setClusterSettings(cluster.name, settings);
    const bastionChoice = bastion('hub-bastion');
    vi.mocked(discoverBastions).mockResolvedValue(results({ usable: [bastionChoice] }));
    const handleMenuClose = vi.fn();
    const row = () => (
      <>
        <StatusCell cluster={cluster} defaultStatus={<button>Connect</button>} />
        <ul role="menu">
          <ForgetBastionMenuItem cluster={cluster} handleMenuClose={handleMenuClose} />
        </ul>
      </>
    );
    preview.bastionTunnel = true;
    const view = render(row());
    expect(screen.queryByRole('menuitem')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Find Bastions' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Remember for this cluster' }));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByText('via hub-bastion')).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Forget Bastion' })).toBeInTheDocument();

    preview.bastionTunnel = false;
    view.rerender(row());
    expect(screen.queryByRole('menuitem')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Find Bastions' })).not.toBeInTheDocument();
    expect(screen.queryByText('via hub-bastion')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect' })).toBeInTheDocument();
    expect(getClusterSettings(cluster.name).bastion?.name).toBe('hub-bastion');

    preview.bastionTunnel = true;
    view.rerender(row());
    fireEvent.click(screen.getByRole('menuitem', { name: 'Forget Bastion' }));
    expect(handleMenuClose).toHaveBeenCalledOnce();
    expect(getClusterSettings(cluster.name)).toEqual(settings);
    expect(screen.queryByText('via hub-bastion')).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem')).not.toBeInTheDocument();
  });

  test('does not offer a managed cluster’s saved choice after the name becomes Arc', () => {
    const cluster = { name: 'aks-1', server: PRIVATE_SERVER };
    const settings = {
      azureRegistration: { subscriptionId: 'sub-demo', resourceGroup: 'rg-demo' },
      bastion: { id: '/bastion/old', name: 'old-bastion' },
    };
    setClusterSettings(cluster.name, settings);
    preview.bastionTunnel = true;
    render(
      <>
        <StatusCell cluster={cluster} />
        <ForgetBastionMenuItem cluster={cluster} handleMenuClose={vi.fn()} />
      </>
    );
    expect(screen.getByText('via old-bastion')).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Forget Bastion' })).toBeInTheDocument();

    act(() => setClusterSettings(cluster.name, { ...settings, clusterType: 'aksarc' }));

    expect(screen.queryByText('via old-bastion')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Find Bastions' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Forget Bastion' })).not.toBeInTheDocument();
  });

  test('closes the picker instead of starting a new search when a row changes Azure scope', async () => {
    const cluster = { name: 'aks-1', server: PRIVATE_SERVER };
    const firstScope = { subscriptionId: 'sub-first', resourceGroup: 'rg-first' };
    const nextScope = { subscriptionId: 'sub-next', resourceGroup: 'rg-next' };
    setClusterSettings(cluster.name, { azureRegistration: firstScope });
    preview.bastionTunnel = true;
    vi.mocked(discoverBastions).mockResolvedValue(results({ usable: [bastion('old-bastion')] }));
    render(<StatusCell cluster={cluster} />);
    fireEvent.click(screen.getByRole('button', { name: 'Find Bastions' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Remember for this cluster' }));
    const [, oldSignal] = vi.mocked(discoverBastions).mock.calls[0];

    act(() => setClusterSettings(cluster.name, { azureRegistration: nextScope }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(discoverBastions).toHaveBeenCalledOnce();
    expect(oldSignal?.aborted).toBe(true);
    vi.mocked(discoverBastions).mockResolvedValue(results({ usable: [bastion('new-bastion')] }));
    fireEvent.click(screen.getByRole('button', { name: 'Find Bastions' }));
    expect(await screen.findByRole('radio', { name: /new-bastion/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Remember for this cluster' })).not.toBeChecked();
    expect(discoverBastions).toHaveBeenLastCalledWith(
      { ...nextScope, clusterName: cluster.name },
      expect.any(AbortSignal)
    );
  });

  test('shows and hides the marker when the settings store changes, without reload', () => {
    render(
      <StatusCell
        cluster={{ name: 'aks-1', server: PUBLIC_SERVER }}
        defaultStatus={<span>Active</span>}
      />
    );
    expect(screen.queryByTestId('private-cluster-lock')).not.toBeInTheDocument();

    act(() => setPrivateApiServerFact('aks-1', true));
    expect(screen.getByTestId('private-cluster-lock')).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();

    act(() => setPrivateApiServerFact('aks-1', false));
    expect(screen.queryByTestId('private-cluster-lock')).not.toBeInTheDocument();
  });
});
