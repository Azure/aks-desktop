// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type BastionDiscovery, discoverBastions } from '../../utils/azure/az-bastion';
import { getClusterSettings, setClusterSettings } from '../../utils/shared/clusterSettings';
import { openExternalUrl } from '../../utils/shared/openExternalUrl';
import { bastion, results, spoke } from './__fixtures__/bastions';
import BastionPickerDialog from './BastionPickerDialog';

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  useTranslation: () => ({
    t: (text: string, vars?: Record<string, string>) =>
      text.replace(/\{\{(\w+)\}\}/g, (_, key) => vars?.[key] ?? key),
  }),
}));
vi.mock('../../utils/azure/az-bastion', () => ({ discoverBastions: vi.fn() }));
vi.mock('../../utils/shared/openExternalUrl', () => ({ openExternalUrl: vi.fn() }));

const scope = { subscriptionId: 'sub-demo', resourceGroup: 'rg-demo', clusterName: 'aks-demo' };
const candidate = bastion('hub-bastion');
const button = (name: string) => screen.getByRole('button', { name });

function showPicker(result?: BastionDiscovery) {
  if (result) vi.mocked(discoverBastions).mockResolvedValue(result);
  const onClose = vi.fn();
  const props = render(<BastionPickerDialog {...scope} onClose={onClose} />);
  return { ...props, onClose };
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  localStorage.clear();
});

describe('BastionPickerDialog', () => {
  it('shows loading, and aborts the search when closed', async () => {
    let finish!: (result: BastionDiscovery) => void;
    vi.mocked(discoverBastions).mockReturnValue(
      new Promise(resolve => {
        finish = resolve;
      })
    );
    const { onClose, unmount } = showPicker();
    expect(screen.getByRole('dialog', { name: 'Bastions for aks-demo' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Looking for Bastions');
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    const [, signal] = vi.mocked(discoverBastions).mock.calls[0];
    fireEvent.click(button('Cancel'));
    expect(onClose).toHaveBeenCalledOnce();
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => finish(results({ usable: [candidate] })));
    expect(getClusterSettings(scope.clusterName)).toEqual({});
  });

  it('closes on a subscription account change even when results are already shown', async () => {
    const { onClose } = showPicker(results({ usable: [candidate] }));
    expect(await screen.findByRole('radio', { name: /hub-bastion/ })).toBeChecked();
    const [, signal] = vi.mocked(discoverBastions).mock.calls[0];
    act(() => {
      window.dispatchEvent(
        new CustomEvent('azure-subscription-account-change', {
          detail: { subscriptionId: scope.subscriptionId },
        })
      );
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(true);
    expect(getClusterSettings(scope.clusterName)).toEqual({});
  });

  it('preselects the only match, can open it in the portal, and makes no write with Remember off', async () => {
    const existing = { bastion: { id: '/bastion/old', name: 'old-bastion' }, headlampOwned: true };
    setClusterSettings(scope.clusterName, existing);
    const { onClose } = showPicker(results({ usable: [candidate] }));
    expect(await screen.findByRole('radio', { name: /hub-bastion/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Remember for this cluster' })).not.toBeChecked();
    fireEvent.click(button('Open in portal'));
    expect(openExternalUrl).toHaveBeenCalledWith(candidate.portalUrl);
    fireEvent.click(button('Done'));
    expect(onClose).toHaveBeenCalledOnce();
    expect(getClusterSettings(scope.clusterName)).toEqual(existing);
  });

  it('requires a pick with multiple results and stores only the chosen resource identity', async () => {
    const second = bastion('second-bastion', spoke);
    const azureRegistration = { subscriptionId: 'SUB-DEMO', resourceGroup: 'RG-DEMO' };
    setClusterSettings(scope.clusterName, { azureRegistration });
    const { onClose } = showPicker(results({ usable: [candidate, second] }));
    const secondRadio = await screen.findByRole('radio', { name: /second-bastion/ });
    expect(button('Done')).toBeDisabled();
    fireEvent.click(secondRadio);
    expect(button('Done')).toBeEnabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Remember for this cluster' }));
    fireEvent.click(button('Done'));
    expect(onClose).toHaveBeenCalledOnce();
    expect(getClusterSettings(scope.clusterName)).toEqual({
      azureRegistration,
      bastion: { id: second.id, name: second.name },
    });
  });

  it('does not save if registration changed before the picker received updated props', async () => {
    setClusterSettings(scope.clusterName, {
      azureRegistration: {
        subscriptionId: scope.subscriptionId,
        resourceGroup: scope.resourceGroup,
      },
    });
    const { onClose } = showPicker(results({ usable: [candidate] }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Remember for this cluster' }));
    const replacement = {
      azureRegistration: { subscriptionId: scope.subscriptionId, resourceGroup: 'other-rg' },
    };
    setClusterSettings(scope.clusterName, replacement);
    fireEvent.click(button('Done'));
    expect(onClose).toHaveBeenCalledOnce();
    expect(getClusterSettings(scope.clusterName)).toEqual(replacement);
  });

  it('names the networks searched when no eligible Bastion is visible', async () => {
    showPicker(results());
    expect(await screen.findByText('No eligible Bastion visible.')).toBeInTheDocument();
    const searched = screen.getByRole('list', { name: 'Networks searched' });
    expect(within(searched).getByText(/aks-spoke/)).toBeInTheDocument();
    expect(within(searched).getByText(/hub/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
  });

  it('explains unusable candidates and names peerings that could not be read', async () => {
    showPicker(
      results({
        unusable: [
          { ...candidate, reason: 'sku' },
          { ...bastion('no-tunnel'), reason: 'tunneling' },
          { ...bastion('not-ready'), reason: 'provisioning' },
        ],
        partial: [{ kind: 'peerings', vnetId: spoke }],
      })
    );
    expect(await screen.findByText('Use the Standard or Premium SKU.')).toBeInTheDocument();
    expect(screen.getByText('Enable native client tunneling.')).toBeInTheDocument();
    expect(
      screen.getByText('Wait for provisioning to succeed, or check its status in Azure.')
    ).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/could not read peerings for aks-spoke/i);
    expect(screen.getByRole('button', { name: 'Open hub-bastion in Azure portal' })).toBeEnabled();
  });

  it('does not report an empty search when the cluster network could not be resolved', async () => {
    showPicker(results({ searchedVnets: [] }));
    expect(
      await screen.findByText('Could not identify the cluster’s virtual network.')
    ).toBeInTheDocument();
    expect(screen.queryByText('No eligible Bastion visible.')).not.toBeInTheDocument();
  });

  it('does not present Azure read errors as an empty result or expose raw diagnostics', async () => {
    vi.mocked(discoverBastions).mockRejectedValue(new Error('raw Azure response'));
    showPicker();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not search Azure for Bastions.'
    );
    expect(screen.queryByText('No eligible Bastion visible.')).not.toBeInTheDocument();
    expect(screen.queryByText(/raw Azure response/)).not.toBeInTheDocument();
  });
});
