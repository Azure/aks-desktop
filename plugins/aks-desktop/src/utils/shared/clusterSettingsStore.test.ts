// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  forgetBastion,
  getClusterSettings,
  rememberBastion,
  setClusterSettings,
  setPrivateApiServerFact,
} from './clusterSettings';
import { subscribeClusterSettings, useClusterSettingsValue } from './clusterSettingsStore';

const KEY = 'cluster_settings.private-1';

afterEach(() => {
  localStorage.clear();
});

describe('setPrivateApiServerFact', () => {
  test('stores the fact and keeps Azure registration and Headlamp-owned keys', () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        azureRegistration: { subscriptionId: 'sub-1', resourceGroup: 'rg-1' },
        appearance: { icon: 'mdi:star' },
        allowedNamespaces: ['a'],
        headlampOwned: 42,
      })
    );

    setPrivateApiServerFact('private-1', true);

    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({
      azureRegistration: { subscriptionId: 'sub-1', resourceGroup: 'rg-1' },
      appearance: { icon: 'mdi:star' },
      allowedNamespaces: ['a'],
      headlampOwned: 42,
      privateApiServer: true,
    });
  });

  test('a confirmed public answer replaces a stale private fact', () => {
    setClusterSettings('private-1', { privateApiServer: true, allowedNamespaces: ['a'] });

    setPrivateApiServerFact('private-1', false);

    expect(getClusterSettings('private-1')).toEqual({
      privateApiServer: false,
      allowedNamespaces: ['a'],
    });
  });

  test('an unknown answer leaves the stored fact alone', () => {
    setClusterSettings('private-1', { privateApiServer: true });
    const listener = vi.fn();
    const unsubscribe = subscribeClusterSettings(listener);

    setPrivateApiServerFact('private-1', undefined);

    expect(getClusterSettings('private-1')).toEqual({ privateApiServer: true });
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });
});

test('remember and forget update the choice without losing Azure registration or Headlamp keys', () => {
  const original = {
    azureRegistration: { subscriptionId: 'sub-demo', resourceGroup: 'rg-demo' },
    privateApiServer: true,
    appearance: { icon: 'mdi:star' },
    headlampOwned: 42,
  };
  const choice = { id: '/bastion/demo', name: 'bastion-demo' };
  setClusterSettings('private-1', original);
  const listener = vi.fn();
  const unsubscribe = subscribeClusterSettings(listener);
  try {
    rememberBastion('PRIVATE-1', choice);
    expect(getClusterSettings('private-1')).toEqual({ ...original, bastion: choice });
    expect(listener).toHaveBeenCalledTimes(1);
    forgetBastion('private-1');
    expect(getClusterSettings('private-1')).toEqual(original);
    expect(listener).toHaveBeenCalledTimes(2);
    forgetBastion('private-1');
    expect(listener).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
  }
});

describe('subscribeClusterSettings', () => {
  test('notifies same-window subscribers on every write until unsubscribed', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeClusterSettings(listener);

    setClusterSettings('private-1', { privateApiServer: true });
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    setClusterSettings('private-1', { privateApiServer: false });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('notifies on cluster settings writes from another window only', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeClusterSettings(listener);

    window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' }));
    expect(listener).not.toHaveBeenCalled();

    window.dispatchEvent(new StorageEvent('storage', { key: KEY }));
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});

describe('useClusterSettingsValue', () => {
  test('re-renders with the selected value when the settings change', () => {
    const { result } = renderHook(() =>
      useClusterSettingsValue('private-1', settings => settings.privateApiServer)
    );
    expect(result.current).toBeUndefined();

    act(() => setPrivateApiServerFact('private-1', true));
    expect(result.current).toBe(true);

    act(() => setPrivateApiServerFact('private-1', false));
    expect(result.current).toBe(false);
  });
});
