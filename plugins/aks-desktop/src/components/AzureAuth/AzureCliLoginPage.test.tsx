// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryHistory } from 'history';
import React from 'react';
import { Router } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  cliCommand: vi.fn(),
  hasNativeSession: vi.fn(),
}));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../hooks/useAzureAuth', () => ({ useAzureAuth: mocks.auth }));
vi.mock('../../utils/azure/native-auth', async importOriginal => ({
  ...(await importOriginal<typeof import('../../utils/azure/native-auth')>()),
  hasNativeSession: mocks.hasNativeSession,
}));
vi.mock('../../utils/shared/runCommandAsync', () => ({
  runCommandAsync: mocks.cliCommand,
}));
vi.mock('./CliLoginStep', () => ({
  default: ({ onContinue }: { onContinue: () => void }) => (
    <button onClick={onContinue}>Complete CLI sign-in</button>
  ),
}));

import AzureCliLoginPage from './AzureCliLoginPage';

describe('AzureCliLoginPage', () => {
  afterEach(cleanup);

  beforeEach(() => {
    mocks.auth.mockReset().mockReturnValue({
      isChecking: false,
      isLoggedIn: true,
      username: 'native@example.com',
      tenantId: 'tenant-a',
      subscriptionId: 'sub-a',
    });
    mocks.hasNativeSession.mockReset().mockReturnValue(true);
    mocks.cliCommand.mockReset().mockResolvedValue({
      stdout: JSON.stringify({
        user: { name: 'cli@example.com' },
        tenantId: 'tenant-b',
        id: 'sub-b',
      }),
      stderr: '',
    });
  });

  test('shows a differing active CLI identity before sign-in', async () => {
    const history = createMemoryHistory();
    render(
      <Router history={history}>
        <AzureCliLoginPage />
      </Router>
    );

    expect(await screen.findByText('Active Azure CLI account')).toBeTruthy();
    expect(screen.getByText('cli@example.com')).toBeTruthy();
    expect(screen.getByText(/tenant-b/)).toBeTruthy();
    expect(mocks.cliCommand).toHaveBeenCalledWith('az', ['account', 'show', '-o', 'json']);
  });

  test('does not display the CLI account when it matches the native identity', async () => {
    mocks.cliCommand.mockResolvedValue({
      stdout: JSON.stringify({
        user: { name: 'native@example.com' },
        tenantId: 'tenant-a',
        id: 'sub-a',
      }),
      stderr: '',
    });
    render(
      <Router history={createMemoryHistory()}>
        <AzureCliLoginPage />
      </Router>
    );

    await screen.findByRole('button', { name: 'Complete CLI sign-in' });
    expect(screen.queryByText('Active Azure CLI account')).toBeNull();
  });

  test('does not display partial account output from a failed CLI command', async () => {
    mocks.cliCommand.mockResolvedValue({
      stdout: JSON.stringify({ user: { name: 'stale@example.com' }, tenantId: 'old', id: 'sub' }),
      stderr: 'Command exited with code 1',
    });
    render(
      <Router history={createMemoryHistory()}>
        <AzureCliLoginPage />
      </Router>
    );

    await screen.findByRole('button', { name: 'Complete CLI sign-in' });
    expect(screen.queryByText('Active Azure CLI account')).toBeNull();
  });

  test('returns to the requested internal route after sign-in', async () => {
    const history = createMemoryHistory({
      initialEntries: ['/azure/cli-login?redirect=%2Fclusters'],
    });
    render(
      <Router history={history}>
        <AzureCliLoginPage />
      </Router>
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Complete CLI sign-in' }));
    await waitFor(() => expect(history.location.pathname).toBe('/clusters'));
  });
});
