// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { useTranslation } from '@kinvolk/headlamp-plugin/lib';
import { Alert, Box, Button, Card, CircularProgress, Container, Typography } from '@mui/material';
import React, { useEffect, useState } from 'react';
import { useHistory, useLocation } from 'react-router-dom';
import { useAzureAuth } from '../../hooks/useAzureAuth';
import { type AzureLoginStatus, getCliLoginStatus } from '../../utils/azure/az-auth';
import { hasNativeSession } from '../../utils/azure/native-auth';
import CliLoginStep from './CliLoginStep';

/** Standalone Azure CLI sign-in route reachable from the Azure account navigation. */
export default function AzureCliLoginPage() {
  const { t } = useTranslation();
  const history = useHistory();
  const location = useLocation();
  const auth = useAzureAuth();
  const nativeAuthenticated = hasNativeSession();
  const [cliStatus, setCliStatus] = useState<AzureLoginStatus>();

  useEffect(() => {
    let active = true;
    void getCliLoginStatus().then(status => {
      if (active) setCliStatus(status);
    });
    return () => {
      active = false;
    };
  }, []);

  const redirect = new URLSearchParams(location.search).get('redirect');
  const destination =
    redirect && redirect.startsWith('/') && !redirect.startsWith('//')
      ? redirect
      : '/azure/profile';
  const cliIdentity = cliStatus?.isLoggedIn && cliStatus.username ? cliStatus : undefined;
  const differs =
    !!cliIdentity &&
    (!auth.isLoggedIn ||
      cliIdentity.username?.toLowerCase() !== auth.username?.toLowerCase() ||
      cliIdentity.tenantId?.toLowerCase() !== auth.tenantId?.toLowerCase() ||
      cliIdentity.subscriptionId?.toLowerCase() !== auth.subscriptionId?.toLowerCase());
  const showIdentity = !!cliIdentity && (!nativeAuthenticated || differs);
  const finish = () => {
    window.dispatchEvent(new CustomEvent('azure-auth-update'));
    history.push(destination);
  };

  return (
    <Box sx={{ minHeight: '100vh', backgroundColor: 'background.default', pt: 4 }}>
      <Container maxWidth="sm">
        <Button onClick={() => history.push('/azure/profile')} sx={{ mb: 2 }}>
          {t('Back to Azure account')}
        </Button>
        <Card sx={{ p: 4, textAlign: 'center' }}>
          <Typography variant="h4" sx={{ mb: 2 }}>
            {t('Azure CLI sign-in')}
          </Typography>
          {showIdentity && cliIdentity && (
            <Alert
              severity={nativeAuthenticated ? 'warning' : 'info'}
              sx={{ mb: 3, textAlign: 'left' }}
            >
              <Typography variant="subtitle2">{t('Active Azure CLI account')}</Typography>
              <Typography variant="body2">{cliIdentity.username}</Typography>
              <Typography variant="caption" display="block">
                {t('Tenant')}: {cliIdentity.tenantId}
              </Typography>
              <Typography variant="caption" display="block">
                {t('Subscription')}: {cliIdentity.subscriptionId}
              </Typography>
            </Alert>
          )}
          {!cliStatus || auth.isChecking ? (
            <CircularProgress aria-label={t('Checking Azure accounts')} />
          ) : (
            <CliLoginStep
              nativeAuthenticated={nativeAuthenticated}
              onBack={() => history.push('/azure/login')}
              onContinue={finish}
            />
          )}
        </Card>
      </Container>
    </Box>
  );
}
