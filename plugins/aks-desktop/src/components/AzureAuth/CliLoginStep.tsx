// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { useTranslation } from '@kinvolk/headlamp-plugin/lib';
import { Box, Button, CircularProgress, Typography } from '@mui/material';
import React, { useEffect, useRef, useState } from 'react';
import { initiateCliLogin } from '../../utils/azure/az-auth';
import {
  allowCliOperations,
  blockCliOperations,
  isAzCliInstalled,
} from '../../utils/azure/az-cli-core';
import { captureImplicitAzureCliPolicy } from '../../utils/azure/azure-auth-policy';
import {
  allowAzureCliFallback,
  getNativeAuthGeneration,
  logoutNative,
} from '../../utils/azure/native-auth';

/** Navigation and session state for the optional or standalone CLI step. */
interface CliLoginStepProps {
  /** Finish once sign-in succeeds or the optional step is skipped. */
  onContinue: () => void;
  /** Leave standalone sign-in without enabling CLI operations. */
  onBack?: () => void;
  /** Whether an existing native session makes CLI sign-in optional. */
  nativeAuthenticated?: boolean;
}

/** Offers a separate CLI sign-in for workflows that still use Azure CLI. */
export default function CliLoginStep({
  onContinue,
  onBack,
  nativeAuthenticated = true,
}: CliLoginStepProps) {
  const { t } = useTranslation();
  const [state, setState] = useState<'checking' | 'ready' | 'pending' | 'failed' | 'unavailable'>(
    'checking'
  );
  const [error, setError] = useState('');
  const mounted = useRef(false);
  const pending = useRef(false);
  const loginController = useRef<AbortController | undefined>(undefined);
  const continued = useRef(false);
  const onContinueRef = useRef(onContinue);
  onContinueRef.current = onContinue;

  const continueOnce = () => {
    if (continued.current) return;
    continued.current = true;
    onContinueRef.current();
  };

  const continueWithoutCli = () => {
    if (continued.current) return;
    loginController.current?.abort();
    blockCliOperations();
    continueOnce();
  };

  const goBack = () => {
    if (continued.current) return;
    continued.current = true;
    loginController.current?.abort();
    blockCliOperations();
    onBack?.();
  };

  const signIn = async () => {
    if (pending.current) return;
    pending.current = true;
    setState('pending');
    setError('');
    try {
      if (!nativeAuthenticated) {
        const persisted = await logoutNative();
        if (!mounted.current || continued.current) return;
        if (!persisted) {
          throw new Error(
            t('Azure sign-out policy could not be saved. Enable application storage and retry.')
          );
        }
      }
      const policySnapshot = captureImplicitAzureCliPolicy();
      const generation = getNativeAuthGeneration();
      const controller = new AbortController();
      loginController.current = controller;
      const result = await initiateCliLogin(controller.signal);
      if (!mounted.current || continued.current) return;
      if (generation !== getNativeAuthGeneration()) {
        setError(t('Azure account changed during CLI sign-in. Please retry.'));
        setState('failed');
        return;
      }
      if (result.success) {
        if (!result.account) {
          setError(t('Azure CLI account identity could not be verified. Please retry.'));
          setState('failed');
          return;
        }
        const fallbackAllowed = await allowAzureCliFallback(
          policySnapshot,
          () => mounted.current && !continued.current && generation === getNativeAuthGeneration(),
          result.account
        );
        if (!mounted.current || continued.current) return;
        if (generation !== getNativeAuthGeneration()) {
          setError(t('Azure account changed during CLI sign-in. Please retry.'));
          setState('failed');
          return;
        }
        if (fallbackAllowed === false) {
          setError(t('Azure account policy changed during CLI sign-in. Please retry.'));
          setState('failed');
          return;
        }
        allowCliOperations();
        continueOnce();
      } else {
        setError(result.message);
        setState('failed');
      }
    } catch (error) {
      if (!mounted.current || continued.current) return;
      setError(error instanceof Error ? error.message : t('Azure CLI sign-in failed.'));
      setState('failed');
    } finally {
      pending.current = false;
    }
  };

  useEffect(() => {
    mounted.current = true;
    blockCliOperations();
    isAzCliInstalled().then(installed => {
      if (!mounted.current || continued.current) return;
      if (installed && nativeAuthenticated) setState('ready');
      else if (installed) void signIn();
      else if (nativeAuthenticated) continueWithoutCli();
      else setState('unavailable');
    });
    return () => {
      mounted.current = false;
      loginController.current?.abort();
    };
  }, []);

  if (state === 'checking') {
    return (
      <Box>
        <Typography>{t('Checking Azure CLI availability')}...</Typography>
        {nativeAuthenticated ? (
          <Button onClick={continueWithoutCli}>{t('Continue without Azure CLI')}</Button>
        ) : (
          <Button onClick={goBack}>{t('Back')}</Button>
        )}
      </Box>
    );
  }

  if (state === 'unavailable') {
    return (
      <Box>
        <Typography role="alert">{t('Azure CLI is not available.')}</Typography>
        <Button onClick={goBack}>{t('Back')}</Button>
      </Box>
    );
  }

  return (
    <Box>
      <Typography sx={{ mb: 2 }}>
        {nativeAuthenticated
          ? t(
              'Sign in to Azure CLI with the same account to use CLI-dependent features. Your selected Azure CLI cloud will be used.'
            )
          : t('Sign in with Azure CLI using your selected Azure CLI cloud.')}
      </Typography>
      {nativeAuthenticated && (
        <Typography sx={{ mb: 2 }}>
          {t(
            'If Azure CLI uses a different cloud, select the same cloud in Azure CLI before retrying. AKS Desktop will not change your Azure CLI cloud.'
          )}
        </Typography>
      )}
      {state === 'pending' ? (
        <Box role="status">
          <CircularProgress size={24} />
          <Typography>
            {t('Complete Azure CLI sign-in in your browser. This may take a few minutes.')}
          </Typography>
          <Typography>
            {t('You can leave this page and start a new Azure CLI sign-in later.')}
          </Typography>
          {nativeAuthenticated ? (
            <Button onClick={continueWithoutCli}>
              {t('Continue without waiting for Azure CLI')}
            </Button>
          ) : (
            <Button onClick={goBack}>{t('Back')}</Button>
          )}
        </Box>
      ) : (
        <Box sx={{ display: 'flex', justifyContent: 'center', flexWrap: 'wrap', gap: 2 }}>
          <Button variant="contained" onClick={signIn}>
            {state === 'failed' ? t('Retry Azure CLI sign-in') : t('Sign in to Azure CLI')}
          </Button>
          {nativeAuthenticated ? (
            <Button variant="outlined" onClick={continueWithoutCli}>
              {t('Continue without Azure CLI')}
            </Button>
          ) : (
            <Button variant="outlined" onClick={goBack}>
              {t('Back')}
            </Button>
          )}
        </Box>
      )}
      {error && (
        <Typography role="alert" sx={{ mt: 2, whiteSpace: 'pre-wrap', color: 'error.main' }}>
          {error}
        </Typography>
      )}
    </Box>
  );
}
