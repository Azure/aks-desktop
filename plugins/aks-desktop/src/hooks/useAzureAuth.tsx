// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useHistory, useLocation } from 'react-router-dom';
import { getLoginStatus } from '../utils/azure/az-auth';

export interface AzureAuthStatus {
  isLoggedIn: boolean;
  isChecking: boolean;
  username?: string;
  tenantId?: string;
  subscriptionId?: string;
  error?: string;
}

/**
 * @param event - Global or subscription-scoped account notification.
 * @param subscriptionId - Subscription currently shown, if known.
 * @returns Whether the event is global or explicitly includes that subscription.
 */
export function isAzureAuthEventRelevant(event: Event, subscriptionId?: string): boolean {
  if (!(event instanceof CustomEvent)) return true;
  const scopedIds = Array.isArray(event.detail?.subscriptionIds)
    ? event.detail.subscriptionIds
    : event.detail && typeof event.detail.subscriptionId === 'string'
    ? [event.detail.subscriptionId]
    : undefined;
  if (!scopedIds) return true;
  return (
    subscriptionId !== undefined &&
    scopedIds.some(
      (id: unknown) => typeof id === 'string' && id.toLowerCase() === subscriptionId.toLowerCase()
    )
  );
}

/**
 * Hook to check Azure authentication status
 * @param redirectToLogin - If true, redirects to /azure/login when not authenticated
 * @returns Authentication status
 */
export function useAzureAuth(redirectToLogin = false): AzureAuthStatus {
  const history = useHistory();
  const location = useLocation();
  const [authStatus, setAuthStatus] = useState<AzureAuthStatus>({
    isLoggedIn: false,
    isChecking: true,
  });

  // Use refs so the event listener always reads current values
  const locationRef = useRef(location);
  locationRef.current = location;
  const redirectToLoginRef = useRef(redirectToLogin);
  redirectToLoginRef.current = redirectToLogin;
  const latestCheck = useRef(0);
  const authStatusRef = useRef(authStatus);
  authStatusRef.current = authStatus;

  const checkAuth = useCallback(async () => {
    const check = ++latestCheck.current;
    setAuthStatus({ isLoggedIn: false, isChecking: true });
    try {
      const status = await getLoginStatus();
      if (check !== latestCheck.current) return;

      const newAuthStatus = {
        isLoggedIn: status.isLoggedIn,
        isChecking: false,
        username: status.username,
        tenantId: status.tenantId,
        subscriptionId: status.subscriptionId,
        error: status.error,
      };

      setAuthStatus(newAuthStatus);

      // Expose auth status to window object for headlamp components
      (window as any).__azureAuthStatus = newAuthStatus;

      if (!status.isLoggedIn && redirectToLoginRef.current) {
        const loc = locationRef.current;
        const currentPath = loc.pathname + loc.search;
        history.push({
          pathname: '/azure/login',
          search: `?redirect=${encodeURIComponent(currentPath)}`,
        });
      }
    } catch (error) {
      if (check !== latestCheck.current) return;
      console.error('Error checking Azure authentication:', error);
      const errorAuthStatus = {
        isLoggedIn: false,
        isChecking: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };

      setAuthStatus(errorAuthStatus);

      // Expose auth status to window object for headlamp components
      (window as any).__azureAuthStatus = errorAuthStatus;

      if (redirectToLoginRef.current) {
        const loc = locationRef.current;
        const currentPath = loc.pathname + loc.search;
        history.push(`/azure/login?redirect=${encodeURIComponent(currentPath)}`);
      }
    }
  }, [history]);

  useEffect(() => {
    checkAuth();

    const handleAuthUpdate = (event: Event) => {
      if (!isAzureAuthEventRelevant(event, authStatusRef.current.subscriptionId)) return;
      checkAuth();
    };
    window.addEventListener('azure-auth-update', handleAuthUpdate);
    window.addEventListener('azure-account-change', handleAuthUpdate);
    return () => {
      latestCheck.current++;
      window.removeEventListener('azure-auth-update', handleAuthUpdate);
      window.removeEventListener('azure-account-change', handleAuthUpdate);
    };
  }, [checkAuth]);

  return authStatus;
}
