// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import React from 'react';
import {
  type BastionCandidate,
  type BastionSearchScope,
  discoverBastions,
} from '../../utils/azure/az-bastion';
import { getClusterSettings, rememberBastion } from '../../utils/shared/clusterSettings';
import { openExternalUrl } from '../../utils/shared/openExternalUrl';
import BastionPickerDialogPure, { type BastionPickerState } from './BastionPickerDialogPure';

interface BastionPickerDialogProps extends BastionSearchScope {
  onClose: () => void;
}

/** Searches while mounted and persists only a confirmed, opt-in choice. */
export default function BastionPickerDialog({
  clusterName,
  subscriptionId,
  resourceGroup,
  onClose,
}: BastionPickerDialogProps) {
  const [state, setState] = React.useState<BastionPickerState>({ phase: 'loading' });
  React.useEffect(() => {
    const abort = new AbortController();
    const accountChanged = () => {
      abort.abort();
      onClose();
    };
    window.addEventListener('azure-auth-update', accountChanged);
    window.addEventListener('azure-account-change', accountChanged);
    window.addEventListener('azure-subscription-account-change', accountChanged);
    setState({ phase: 'loading' });
    discoverBastions({ clusterName, subscriptionId, resourceGroup }, abort.signal).then(
      result => {
        if (!abort.signal.aborted) setState({ phase: 'results', result });
      },
      () => {
        if (!abort.signal.aborted) setState({ phase: 'search-error' });
      }
    );
    return () => {
      abort.abort();
      window.removeEventListener('azure-auth-update', accountChanged);
      window.removeEventListener('azure-account-change', accountChanged);
      window.removeEventListener('azure-subscription-account-change', accountChanged);
    };
  }, [clusterName, subscriptionId, resourceGroup, onClose]);

  function done(candidate: BastionCandidate, remember: boolean) {
    if (remember) {
      try {
        // A settings write (for example, from another window) can precede the row update.
        const { clusterType, azureRegistration } = getClusterSettings(clusterName);
        if (
          clusterType !== 'aksarc' &&
          azureRegistration?.subscriptionId?.toLowerCase() === subscriptionId.toLowerCase() &&
          azureRegistration.resourceGroup?.toLowerCase() === resourceGroup.toLowerCase()
        ) {
          rememberBastion(clusterName, candidate);
        }
      } catch {
        setState({ phase: 'save-error' });
        return;
      }
    }
    onClose();
  }

  return (
    <BastionPickerDialogPure
      clusterName={clusterName}
      state={state}
      onClose={onClose}
      onDone={done}
      onOpenPortal={openExternalUrl}
    />
  );
}
