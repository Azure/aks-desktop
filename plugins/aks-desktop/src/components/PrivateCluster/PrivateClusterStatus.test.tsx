// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  useTranslation: () => ({ t: (text: string) => text }),
}));

import { setClusterSettings, setPrivateApiServerFact } from '../../utils/shared/clusterSettings';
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
