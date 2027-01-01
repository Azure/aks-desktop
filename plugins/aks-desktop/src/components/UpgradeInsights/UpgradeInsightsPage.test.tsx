// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AzureAuthStatus } from '../../hooks/useAzureAuth';
import type { ClusterInventory, Insight } from '../../types/upgradeInsights';
import { cluster, passed, provider } from './__fixtures__/fixtures';
import UpgradeInsightsPage from './UpgradeInsightsPage';

const mocks = vi.hoisted(() => ({
  preview: true,
  app: true,
  context: null as string | null,
  auth: {
    isLoggedIn: true,
    isChecking: false,
    username: 'first@example.test',
    tenantId: 'tenant',
    subscriptionId: 'subscription-a',
  } as AzureAuthStatus,
  readStatus: vi.fn(),
  useAzureAuth: vi.fn(),
  subscriptions: vi.fn(),
  createProvider: vi.fn(),
}));
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  Headlamp: { isRunningAsApp: () => mocks.app },
  K8s: { useCluster: () => mocks.context },
  useTranslation: () => ({
    t: (text: string, values?: Record<string, unknown>) =>
      text.replace(/\{\{(\w+)\}\}/g, (_: string, key: string) => String(values?.[key] ?? '')),
  }),
}));
vi.mock('../../hooks/useAzureAuth', async importOriginal => ({
  ...(await importOriginal<typeof import('../../hooks/useAzureAuth')>()),
  useAzureAuth: mocks.useAzureAuth,
}));
vi.mock('../../hooks/usePreviewFeatures', () => ({
  usePreviewFeatures: () => ({ upgradeInsights: mocks.preview }),
}));
vi.mock('../../utils/azure/az-auth', () => ({ getLoginStatus: mocks.readStatus }));
vi.mock('../../utils/azure/upgrade-insights', () => ({
  getUpgradeInsightSubscriptions: mocks.subscriptions,
  createUpgradeInsightsProvider: mocks.createProvider,
}));

const subscription = { id: cluster.subscription, name: 'Test subscription', tenantId: 'tenant' };
const renderPage = (selected = false) =>
  render(
    <MemoryRouter>
      <UpgradeInsightsPage requireClusterSelection={selected} />
    </MemoryRouter>
  );
async function loadSubscriptions() {
  fireEvent.click(await screen.findByRole('checkbox', { name: /Test subscription/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Load selected subscriptions' }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.preview = true;
  mocks.app = true;
  mocks.context = null;
  mocks.auth = {
    isLoggedIn: true,
    isChecking: false,
    username: 'first@example.test',
    tenantId: 'tenant',
    subscriptionId: 'subscription-a',
  };
  mocks.useAzureAuth.mockImplementation(() => mocks.auth);
  mocks.readStatus.mockResolvedValue(mocks.auth);
  mocks.subscriptions.mockResolvedValue([subscription]);
  mocks.createProvider.mockReturnValue(provider());
});
afterEach(cleanup);

describe('native Azure and preview gates', () => {
  it('recovers from a scoped notification with the real authentication hook', async () => {
    const { useAzureAuth } = await vi.importActual<typeof import('../../hooks/useAzureAuth')>(
      '../../hooks/useAzureAuth'
    );
    mocks.useAzureAuth.mockImplementation(useAzureAuth);

    renderPage();
    expect(await screen.findByRole('checkbox', { name: /Test subscription/ })).toBeTruthy();
    expect(mocks.readStatus).toHaveBeenCalledOnce();

    act(() =>
      window.dispatchEvent(
        new CustomEvent('azure-account-change', {
          detail: { subscriptionIds: ['SUBSCRIPTION-A'] },
        })
      )
    );

    await waitFor(() => expect(mocks.readStatus).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('checkbox', { name: /Test subscription/ })).toBeTruthy();
  });

  it('blocks disabled preview direct navigation before subscriptions or provider calls', () => {
    mocks.preview = false;
    renderPage();
    expect(screen.getByText(/Upgrade Insights is disabled/)).toBeTruthy();
    expect(mocks.subscriptions).not.toHaveBeenCalled();
    expect(mocks.createProvider).not.toHaveBeenCalled();
  });
  it('blocks non-desktop use', () => {
    mocks.app = false;
    renderPage();
    expect(screen.getByText(/Upgrade Insights is disabled/)).toBeTruthy();
    expect(mocks.subscriptions).not.toHaveBeenCalled();
  });
  it('offers the existing Azure login when signed out, without listing subscriptions', () => {
    mocks.auth = { isLoggedIn: false, isChecking: false };
    renderPage();
    expect(screen.getByRole('link', { name: 'Sign in to Azure' }).getAttribute('href')).toBe(
      '/azure/login'
    );
    expect(mocks.subscriptions).not.toHaveBeenCalled();
  });
  it('requires explicit subscriptions and works without a Kubernetes context', async () => {
    const api = provider();
    mocks.createProvider.mockReturnValue(api);
    renderPage();
    await screen.findByRole('checkbox', { name: /Test subscription/ });
    expect(api.listClusters).not.toHaveBeenCalled();
    expect(mocks.createProvider).not.toHaveBeenCalled();
    await loadSubscriptions();
    await screen.findByRole('table', { name: 'Cluster readiness on current page' });
    expect(mocks.createProvider).toHaveBeenCalledWith([subscription]);
    expect(api.listClusters).toHaveBeenCalledTimes(1);
  });
  it('surfaces subscription errors and supports retry without data fallback', async () => {
    mocks.subscriptions.mockRejectedValueOnce(new Error('Azure login expired'));
    renderPage();
    expect(
      await screen.findByText(/Could not load subscriptions: Azure login expired/)
    ).toBeTruthy();
    expect(mocks.createProvider).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('checkbox', { name: /Test subscription/ });
  });
});

describe('inventory and account isolation', () => {
  it.each(['azure-account-change', 'azure-subscription-tenant-change'])(
    'refreshes a listed but unselected subscription on %s without discarding the workspace',
    async event => {
      const other = { id: 'subscription-b', name: 'Other subscription', tenantId: 'old' };
      const updated = { ...other, tenantId: 'replacement' };
      mocks.subscriptions
        .mockResolvedValueOnce([subscription, other])
        .mockResolvedValue([subscription, updated]);
      const current = provider();
      mocks.createProvider.mockReturnValueOnce(current);
      renderPage();
      await loadSubscriptions();
      const table = await screen.findByRole('table');

      act(() => {
        window.dispatchEvent(
          new CustomEvent(event, { detail: { subscriptionIds: ['SUBSCRIPTION-B'] } })
        );
      });
      const otherCheckbox = screen.getByRole<HTMLInputElement>('checkbox', {
        name: /Other subscription/,
      });
      await waitFor(() => expect(otherCheckbox.disabled).toBe(false));
      expect(mocks.subscriptions).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('table')).toBe(table);
      expect(current.listClusters).toHaveBeenCalledOnce();
      expect(mocks.createProvider).toHaveBeenCalledOnce();

      fireEvent.click(otherCheckbox);
      fireEvent.click(screen.getByRole('button', { name: 'Load selected subscriptions' }));
      expect(mocks.createProvider).toHaveBeenLastCalledWith([subscription, updated]);
    }
  );

  it('prevents applying stale inventory during a refresh and after a failed read', async () => {
    let fail!: (error: Error) => void;
    mocks.subscriptions
      .mockResolvedValueOnce([subscription])
      .mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
      .mockResolvedValue([{ ...subscription, tenantId: 'new' }]);
    renderPage();
    const checkbox = await screen.findByRole<HTMLInputElement>('checkbox', {
      name: /Test subscription/,
    });
    act(() => {
      window.dispatchEvent(
        new CustomEvent('azure-account-change', { detail: { subscriptionIds: [subscription.id] } })
      );
    });
    expect(checkbox.disabled).toBe(true);
    await act(async () => fail(new Error('Discovery failed')));
    expect(checkbox.disabled).toBe(true);
    expect(mocks.createProvider).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(checkbox.disabled).toBe(false));
    await loadSubscriptions();
    expect(mocks.createProvider).toHaveBeenCalledWith([{ ...subscription, tenantId: 'new' }]);
  });

  it.each(['azure-account-change', 'azure-subscription-tenant-change'])(
    'retires an applied non-default subscription and reloads its binding on %s',
    async event => {
      const { useAzureAuth } = await vi.importActual<typeof import('../../hooks/useAzureAuth')>(
        '../../hooks/useAzureAuth'
      );
      mocks.useAzureAuth.mockImplementation(useAzureAuth);
      const first = provider({ listInsights: vi.fn().mockReturnValue(new Promise(() => {})) });
      mocks.createProvider.mockReturnValueOnce(first);
      renderPage();
      await loadSubscriptions();
      await waitFor(() => expect(first.listInsights).toHaveBeenCalled());
      const signal = vi.mocked(first.listInsights).mock.calls[0][1]!;
      const checkbox = screen.getByRole('checkbox', { name: /Test subscription/ });
      fireEvent.click(checkbox);
      const notify = (id: string) =>
        act(() => {
          window.dispatchEvent(new CustomEvent(event, { detail: { subscriptionIds: [id] } }));
        });
      notify('unrelated');
      expect(signal.aborted).toBe(false);
      expect(mocks.subscriptions).toHaveBeenCalledOnce();

      const updated = { ...subscription, tenantId: 'replacement' };
      let finish!: (bindings: (typeof subscription)[]) => void;
      mocks.subscriptions.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
      notify(subscription.id.toUpperCase());
      expect(signal.aborted).toBe(true);
      expect(screen.queryByRole('checkbox')).toBeNull();
      expect(screen.getByRole('progressbar', { name: 'Loading subscriptions' })).toBeTruthy();
      expect(mocks.readStatus).toHaveBeenCalledOnce();
      await act(async () => finish([updated]));
      await loadSubscriptions();
      expect(mocks.createProvider).toHaveBeenLastCalledWith([updated]);
      await screen.findByRole('table');
    }
  );

  it('invalidates a selected subscription before it is applied', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('checkbox', { name: /Test subscription/ }));
    act(() => {
      window.dispatchEvent(
        new CustomEvent('azure-account-change', { detail: { subscriptionIds: [subscription.id] } })
      );
    });
    const refreshed = await screen.findByRole('checkbox', { name: /Test subscription/ });
    expect((refreshed as HTMLInputElement).checked).toBe(false);
    expect(mocks.subscriptions).toHaveBeenCalledTimes(2);
    expect(mocks.createProvider).not.toHaveBeenCalled();
  });

  it.each(['azure-auth-update', 'azure-account-change'])(
    'discards the provider and aborts readiness on %s',
    async event => {
      let resolve!: (value: Insight[]) => void;
      const first = provider({
        listInsights: vi.fn().mockReturnValue(
          new Promise<Insight[]>(done => {
            resolve = done;
          })
        ),
      });
      const second = provider();
      mocks.createProvider.mockReturnValueOnce(first).mockReturnValue(second);
      const view = renderPage();
      await loadSubscriptions();
      await waitFor(() => expect(first.listInsights).toHaveBeenCalled());
      const signal = vi.mocked(first.listInsights).mock.calls[0][1]!;
      act(() => window.dispatchEvent(new Event(event)));
      expect(signal.aborted).toBe(true);
      expect(screen.queryByText('Choose subscriptions')).toBeNull();
      // The native hook publishes a new status object even when account fields are unchanged.
      mocks.auth = { ...mocks.auth };
      view.rerender(
        <MemoryRouter>
          <UpgradeInsightsPage />
        </MemoryRouter>
      );
      const checkbox = await screen.findByRole('checkbox', { name: /Test subscription/ });
      expect((checkbox as HTMLInputElement).checked).toBe(false);
      await act(async () => resolve([passed()]));
      expect(screen.queryByRole('table')).toBeNull();
      expect(second.listClusters).not.toHaveBeenCalled();
      await loadSubscriptions();
      await screen.findByRole('table');
      expect(mocks.createProvider).toHaveBeenCalledTimes(2);
      expect(second.listClusters).toHaveBeenCalledTimes(1);
    }
  );

  it('shows partial inventory and fleet warnings explicitly', async () => {
    mocks.createProvider.mockReturnValue(
      provider({
        listClusters: vi.fn().mockResolvedValue({
          clusters: [cluster],
          warnings: ['Subscription B: Forbidden'],
          fleetWarnings: ['Fleet members denied'],
        }),
      })
    );
    renderPage();
    await loadSubscriptions();
    expect(await screen.findByText(/Partial cluster inventory/)).toBeTruthy();
    expect(screen.getByText('Subscription B: Forbidden')).toBeTruthy();
    expect(screen.getByText('Fleet members denied')).toBeTruthy();
  });
  it('surfaces an inventory error instead of showing successful empty inventory', async () => {
    mocks.createProvider.mockReturnValue(
      provider({
        listClusters: vi.fn().mockRejectedValue(new Error('Inventory forbidden')),
      })
    );
    renderPage();
    await loadSubscriptions();
    expect(
      await screen.findByText('Could not load cluster inventory: Inventory forbidden')
    ).toBeTruthy();
    expect(screen.queryByText('Ready on page: 1')).toBeNull();
  });
  it('disabling preview cancels outstanding reads and hides cached readiness', async () => {
    const api = provider({ listInsights: vi.fn().mockReturnValue(new Promise(() => {})) });
    mocks.createProvider.mockReturnValue(api);
    const view = renderPage();
    await loadSubscriptions();
    await waitFor(() => expect(api.listInsights).toHaveBeenCalled());
    const signal = vi.mocked(api.listInsights).mock.calls[0][1]!;
    mocks.preview = false;
    view.rerender(
      <MemoryRouter>
        <UpgradeInsightsPage />
      </MemoryRouter>
    );
    expect(signal.aborted).toBe(true);
    expect(screen.queryByText('Choose subscriptions')).toBeNull();
    expect(screen.getByText(/Upgrade Insights is disabled/)).toBeTruthy();
  });
  it('does not auto-select a same-name context, even with one candidate', async () => {
    mocks.context = cluster.name;
    renderPage(true);
    await loadSubscriptions();
    await screen.findByRole('table');
    expect(screen.getByText(/Context names are not authoritative/)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /Cluster insights:/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: cluster.name }));
    expect(
      await screen.findByRole('heading', { name: `Cluster insights: ${cluster.name}` })
    ).toBeTruthy();
  });
  it('invalidates stored insights once on manual refresh', async () => {
    const api = provider();
    mocks.createProvider.mockReturnValue(api);
    renderPage();
    await loadSubscriptions();
    await screen.findByRole('table');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh inventory and current page' }));
    await waitFor(() => expect(api.invalidateInsights).toHaveBeenCalledTimes(1));
    expect(api.listInsights).toHaveBeenCalledWith(cluster, expect.any(AbortSignal));
    expect(vi.mocked(api.listInsights).mock.calls.every(call => call[2] !== true)).toBe(true);
  });
  it.each(['failure', 'selected cluster removal'])(
    'unlocks workspace and subscription edits when inventory %s cancels generation',
    async outcome => {
      let finishInventory!: (value: ClusterInventory) => void;
      let failInventory!: (error: Error) => void;
      let finishGeneration!: (value: Insight) => void;
      const inventory = { clusters: [cluster], warnings: [], fleetWarnings: [] };
      const api = provider({
        listClusters: vi
          .fn()
          .mockResolvedValueOnce(inventory)
          .mockImplementationOnce(
            () =>
              new Promise<ClusterInventory>((resolve, reject) => {
                finishInventory = resolve;
                failInventory = reject;
              })
          )
          .mockResolvedValue(inventory),
        generate: vi.fn().mockImplementation(
          () =>
            new Promise<Insight>(resolve => {
              finishGeneration = resolve;
            })
        ),
      });
      mocks.createProvider.mockReturnValue(api);
      renderPage();
      await loadSubscriptions();
      fireEvent.click(await screen.findByRole('button', { name: cluster.name }));
      const selectTarget = async () => {
        await waitFor(() =>
          expect(
            screen
              .getByRole('combobox', { name: 'Target Kubernetes version' })
              .getAttribute('aria-disabled')
          ).not.toBe('true')
        );
        fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Target Kubernetes version' }));
        fireEvent.click(await screen.findByRole('option', { name: '1.34.2' }));
      };
      const submit = () => {
        fireEvent.click(screen.getByRole('button', { name: 'Review generation request' }));
        fireEvent.click(screen.getByRole('button', { name: 'Confirm POST and generate' }));
      };
      await selectTarget();
      fireEvent.click(screen.getByRole('button', { name: 'Refresh inventory and current page' }));
      await waitFor(() => expect(api.listClusters).toHaveBeenCalledTimes(2));
      await selectTarget();
      submit();
      await waitFor(() => expect(api.generate).toHaveBeenCalledTimes(1));
      const cancelledSignal = vi.mocked(api.generate).mock.calls[0][2]!;
      const cancelledGeneration = finishGeneration;
      expect(
        (
          screen.getByRole('checkbox', {
            name: /Test subscription/,
            hidden: true,
          }) as HTMLInputElement
        ).disabled
      ).toBe(true);
      await act(async () => {
        if (outcome === 'failure') failInventory(new Error('Inventory unavailable'));
        else finishInventory({ clusters: [], warnings: [], fleetWarnings: [] });
      });
      expect(cancelledSignal.aborted).toBe(true);
      expect(
        (screen.getByRole('checkbox', { name: /Test subscription/ }) as HTMLInputElement).disabled
      ).toBe(false);
      fireEvent.click(
        screen.getByRole('button', {
          name: outcome === 'failure' ? 'Retry inventory' : 'Refresh inventory and current page',
        })
      );
      await waitFor(() => expect(api.listClusters).toHaveBeenCalledTimes(3));
      const selection = await screen.findByRole('combobox', {
        name: 'Cluster details — select ARM resource',
      });
      expect(selection.getAttribute('aria-disabled')).not.toBe('true');
      expect(
        (
          screen.getByRole('button', {
            name: 'Refresh inventory and current page',
          }) as HTMLButtonElement
        ).disabled
      ).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: cluster.name }));
      await selectTarget();
      submit();
      await waitFor(() => expect(api.generate).toHaveBeenCalledTimes(2));
      const currentSignal = vi.mocked(api.generate).mock.calls[1][2]!;
      const currentGeneration = finishGeneration;
      await act(async () => cancelledGeneration(passed()));
      expect(currentSignal.aborted).toBe(false);
      expect(
        (
          screen.getByRole('checkbox', {
            name: /Test subscription/,
            hidden: true,
          }) as HTMLInputElement
        ).disabled
      ).toBe(true);
      await act(async () => currentGeneration(passed()));
      await waitFor(() =>
        expect(
          (screen.getByRole('checkbox', { name: /Test subscription/ }) as HTMLInputElement).disabled
        ).toBe(false)
      );
      fireEvent.click(screen.getByRole('checkbox', { name: /Test subscription/ }));
      fireEvent.click(screen.getByRole('checkbox', { name: /Test subscription/ }));
      expect(
        (screen.getByRole('checkbox', { name: /Test subscription/ }) as HTMLInputElement).checked
      ).toBe(true);
    }
  );
  it('cancels and clears in-flight inventory immediately on auth update; ignores late responses', async () => {
    let resolve!: (value: ClusterInventory) => void;
    const api = provider({
      listClusters: vi.fn().mockReturnValue(
        new Promise<ClusterInventory>(done => {
          resolve = done;
        })
      ),
    });
    mocks.createProvider.mockReturnValue(api);
    const view = renderPage();
    await loadSubscriptions();
    await waitFor(() => expect(api.listClusters).toHaveBeenCalled());
    const signal = vi.mocked(api.listClusters).mock.calls[0][0]!;
    act(() => window.dispatchEvent(new Event('azure-auth-update')));
    expect(signal.aborted).toBe(true);
    expect(screen.queryByText('Choose subscriptions')).toBeNull();
    mocks.auth = { isLoggedIn: false, isChecking: false };
    view.rerender(
      <MemoryRouter>
        <UpgradeInsightsPage />
      </MemoryRouter>
    );
    await act(async () => resolve({ clusters: [cluster], warnings: [], fleetWarnings: [] }));
    expect(screen.getByRole('link', { name: 'Sign in to Azure' })).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });
  it('creates a new provider and discards selection when the account changes', async () => {
    const first = provider();
    const second = provider({
      listClusters: vi.fn().mockResolvedValue({ clusters: [], warnings: [], fleetWarnings: [] }),
    });
    mocks.createProvider.mockReturnValueOnce(first).mockReturnValue(second);
    const view = renderPage();
    await loadSubscriptions();
    await screen.findByRole('table');
    const signal = vi.mocked(first.listClusters).mock.calls[0][0]!;
    mocks.auth = { ...mocks.auth, username: 'second@example.test' };
    view.rerender(
      <MemoryRouter>
        <UpgradeInsightsPage />
      </MemoryRouter>
    );
    await screen.findByRole('checkbox', { name: /Test subscription/ });
    expect(signal.aborted).toBe(true);
    expect(screen.queryByRole('table')).toBeNull();
    expect(second.listClusters).not.toHaveBeenCalled();
    await loadSubscriptions();
    await waitFor(() => expect(second.listClusters).toHaveBeenCalledTimes(1));
  });
});
