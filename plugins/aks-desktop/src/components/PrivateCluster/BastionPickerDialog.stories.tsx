// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import type { Meta, StoryObj } from '@storybook/react';
import { bastion, results, spoke } from './__fixtures__/bastions';
import BastionPickerDialogPure from './BastionPickerDialogPure';

const meta = {
  title: 'PrivateCluster/BastionPickerDialog',
  component: BastionPickerDialogPure,
  args: { clusterName: 'aks-demo', onClose: () => {}, onDone: () => {}, onOpenPortal: () => {} },
} satisfies Meta<typeof BastionPickerDialogPure>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Loading: Story = { args: { state: { phase: 'loading' } } };
export const OneMatch: Story = {
  args: { state: { phase: 'results', result: results({ usable: [bastion('hub-bastion')] }) } },
};
export const MultipleMatches: Story = {
  args: {
    state: {
      phase: 'results',
      result: results({ usable: [bastion('hub-bastion'), bastion('spoke-bastion', spoke)] }),
    },
  },
};
export const NoMatches: Story = { args: { state: { phase: 'results', result: results() } } };
export const PartialWithUnusableCandidate: Story = {
  args: {
    state: {
      phase: 'results',
      result: results({
        unusable: [{ ...bastion('spoke-bastion', spoke), reason: 'tunneling' }],
        partial: [{ kind: 'peerings', vnetId: spoke }],
        searchedVnets: [spoke],
      }),
    },
  },
};
