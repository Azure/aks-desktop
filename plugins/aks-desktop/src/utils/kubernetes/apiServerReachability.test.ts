// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mockClusterRequest = vi.hoisted(() => vi.fn());

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  ApiProxy: { clusterRequest: mockClusterRequest },
}));

import { probeApiServer } from './apiServerReachability';

/** Builds an error shaped like Headlamp's failed cluster request. */
const statusError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('probeApiServer', () => {
  test('reachable when /version answers', async () => {
    mockClusterRequest.mockResolvedValue({ gitVersion: 'v1.32.0' });

    await expect(probeApiServer('aks-1')).resolves.toBe('reachable');
    expect(mockClusterRequest).toHaveBeenCalledWith(
      '/version',
      expect.objectContaining({ cluster: 'aks-1', autoLogoutOnAuthError: false })
    );
  });

  test.each([502, 504])('unreachable when the proxy answers %s', async status => {
    mockClusterRequest.mockRejectedValue(statusError(status));
    await expect(probeApiServer('aks-1')).resolves.toBe('unreachable');
  });

  test.each([401, 403, 404, 500, 503])(
    'a %s is an API error, not a network failure',
    async status => {
      mockClusterRequest.mockRejectedValue(statusError(status));
      await expect(probeApiServer('aks-1')).resolves.toBe('error');
    }
  );

  test('an error without a status is not treated as unreachable', async () => {
    mockClusterRequest.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(probeApiServer('aks-1')).resolves.toBe('error');
  });

  test('unreachable when the check times out', async () => {
    vi.useFakeTimers();
    mockClusterRequest.mockImplementation(
      (_path: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })
    );

    const result = probeApiServer('aks-1');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toBe('unreachable');
  });

  test('rejects when the caller cancels', async () => {
    const controller = new AbortController();
    mockClusterRequest.mockImplementation(
      (_path: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })
    );

    const result = probeApiServer('aks-1', controller.signal);
    controller.abort();
    await expect(result).rejects.toThrow();
  });
});
