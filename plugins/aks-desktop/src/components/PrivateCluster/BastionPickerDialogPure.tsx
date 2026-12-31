// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { useTranslation } from '@kinvolk/headlamp-plugin/lib';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormControlLabel,
  FormLabel,
  Link,
  Radio,
  RadioGroup,
  Stack,
  Typography,
} from '@mui/material';
import React from 'react';
import type { BastionCandidate, BastionDiscovery } from '../../utils/azure/az-bastion';

export type BastionPickerState =
  | { phase: 'loading' | 'search-error' | 'save-error' }
  | { phase: 'results'; result: BastionDiscovery };

interface BastionPickerDialogPureProps {
  clusterName: string;
  state: BastionPickerState;
  onClose: () => void;
  onDone: (candidate: BastionCandidate, remember: boolean) => void;
  onOpenPortal: (url: string) => void;
}

const BASTION_DOCS = 'https://learn.microsoft.com/azure/bastion/connect-native-client-windows';

function networkName(id: string): string {
  const [, , , , group, , , , name] = id.split('/');
  return name ? `${name} (${group})` : id;
}

function SearchDetails({
  result,
  onOpenPortal,
}: Pick<BastionPickerDialogPureProps, 'onOpenPortal'> & {
  result: BastionDiscovery;
}) {
  const { t } = useTranslation();
  const networksHeading = React.useId();
  const graphDenied = result.partial.some(read => read.kind === 'graph');
  const reasonText = {
    sku: t('Use the Standard or Premium SKU.'),
    tunneling: t('Enable native client tunneling.'),
    provisioning: t('Wait for provisioning to succeed, or check its status in Azure.'),
  };

  return (
    <>
      {!result.searchedVnets.length && (
        <Typography>{t('Could not identify the cluster’s virtual network.')}</Typography>
      )}
      {!result.usable.length && result.searchedVnets.length > 0 && !graphDenied && (
        <Typography>{t('No eligible Bastion visible.')}</Typography>
      )}
      {result.partial.length > 0 && (
        <Alert severity="warning">
          <Typography variant="body2">{t('Azure permissions limited this search:')}</Typography>
          <Box component="ul" sx={{ my: 0, pl: 3 }}>
            {result.partial.map(read => {
              if (read.kind === 'peerings') {
                return (
                  <li key={read.vnetId}>
                    {t('Could not read peerings for {{network}}.', {
                      network: networkName(read.vnetId),
                    })}
                  </li>
                );
              }
              return (
                <li key={read.kind}>
                  {read.kind === 'graph'
                    ? t('Could not read Bastions in Azure Resource Graph.')
                    : t('Could not read networks in the AKS node resource group.')}
                </li>
              );
            })}
          </Box>
        </Alert>
      )}
      {result.searchedVnets.length > 0 && !graphDenied && (
        <Box>
          <Typography component="h3" id={networksHeading} variant="subtitle2">
            {t('Networks searched')}
          </Typography>
          <Box component="ul" aria-labelledby={networksHeading} sx={{ my: 0, pl: 3 }}>
            {result.searchedVnets.map(id => (
              <li key={id}>{networkName(id)}</li>
            ))}
          </Box>
        </Box>
      )}
      {result.unusable.length > 0 && (
        <Box>
          <Typography component="h3" variant="subtitle2">
            {t('Bastions that need changes')}
          </Typography>
          <Box component="ul" sx={{ my: 0, pl: 3 }}>
            {result.unusable.map(({ id, name, vnetId, reason, portalUrl }) => (
              <li key={id}>
                <Typography variant="body2">
                  {name} — {networkName(vnetId)}
                </Typography>
                <Typography variant="body2">{reasonText[reason]}</Typography>
                {portalUrl && (
                  <Button
                    size="small"
                    aria-label={t('Open {{bastion}} in Azure portal', { bastion: name })}
                    onClick={() => onOpenPortal(portalUrl)}
                  >
                    {t('Open in portal')}
                  </Button>
                )}
              </li>
            ))}
          </Box>
        </Box>
      )}
      <Link
        href={BASTION_DOCS}
        onClick={event => {
          event.preventDefault();
          onOpenPortal(BASTION_DOCS);
        }}
      >
        {t('Azure Bastion roles and limitations')}
      </Link>
    </>
  );
}

/** Display and selection only; the caller owns discovery and persistence. */
export default function BastionPickerDialogPure({
  clusterName,
  state,
  onClose,
  onDone,
  onOpenPortal,
}: BastionPickerDialogPureProps) {
  const { t } = useTranslation();
  const titleId = React.useId();
  const labelId = React.useId();
  const [pickedId, setPickedId] = React.useState('');
  const [remember, setRemember] = React.useState(false);
  const usable = state.phase === 'results' ? state.result.usable : [];
  const selected = usable.length === 1 ? usable[0] : usable.find(({ id }) => id === pickedId);
  const portalUrl = selected?.portalUrl;

  return (
    <Dialog open onClose={onClose} aria-labelledby={titleId} fullWidth maxWidth="sm">
      <DialogTitle id={titleId}>
        {t('Bastions for {{cluster}}', { cluster: clusterName })}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          {state.phase === 'loading' && (
            <Stack role="status" direction="row" spacing={1} alignItems="center">
              <CircularProgress size={18} aria-hidden />
              <Typography>{t('Looking for Bastions…')}</Typography>
            </Stack>
          )}
          {state.phase === 'search-error' && (
            <Alert severity="error">{t('Could not search Azure for Bastions.')}</Alert>
          )}
          {state.phase === 'save-error' && (
            <Alert severity="error">{t('Could not remember the Bastion for this cluster.')}</Alert>
          )}
          {usable.length > 0 && (
            <Box>
              <FormControl>
                <FormLabel id={labelId}>{t('Choose a Bastion')}</FormLabel>
                <RadioGroup
                  aria-labelledby={labelId}
                  value={selected?.id ?? ''}
                  onChange={(_, id) => setPickedId(id)}
                >
                  {usable.map(({ id, name, vnetId }) => (
                    <FormControlLabel
                      key={id}
                      value={id}
                      control={<Radio />}
                      label={`${name} — ${networkName(vnetId)}`}
                    />
                  ))}
                </RadioGroup>
              </FormControl>
              <Box>
                <FormControlLabel
                  control={
                    <Checkbox checked={remember} onChange={(_, checked) => setRemember(checked)} />
                  }
                  label={t('Remember for this cluster')}
                />
                {portalUrl && (
                  <Button onClick={() => onOpenPortal(portalUrl)}>{t('Open in portal')}</Button>
                )}
              </Box>
              <Typography variant="body2" color="text.secondary">
                {t('This preview does not connect through Bastion.')}
              </Typography>
            </Box>
          )}
          {state.phase === 'results' && (
            <SearchDetails result={state.result} onOpenPortal={onOpenPortal} />
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>
          {usable.length || state.phase === 'loading' ? t('Cancel') : t('Close')}
        </Button>
        {usable.length > 0 && (
          <Button
            variant="contained"
            disabled={!selected}
            onClick={() => selected && onDone(selected, remember)}
          >
            {t('Done')}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}
