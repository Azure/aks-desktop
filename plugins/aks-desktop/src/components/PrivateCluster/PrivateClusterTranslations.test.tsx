// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import '@testing-library/jest-dom/vitest';
import { cleanup, render } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

const mockT = vi.hoisted(() =>
  vi.fn(
    (key: string, options?: Record<string, string>) =>
      `[fr] ${key.replace('{{cluster}}', options?.cluster ?? '')}`
  )
);
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  useTranslation: () => ({ t: mockT }),
}));

import { privateClusterUnreachableMessage } from './privateClusterMessage';
import { setPrivateClusterTranslator } from './privateClusterMessage';
import PrivateClusterTranslations from './PrivateClusterTranslations';

const ENGLISH =
  "“aks-1” has a private API server, so AKS desktop can't reach it from this network. " +
  'Connect from a network that can reach it.';

afterEach(cleanup);

describe('privateClusterUnreachableMessage', () => {
  test('falls back to English before the plugin translations are available', () => {
    expect(privateClusterUnreachableMessage('aks-1')).toBe(ENGLISH);
  });

  test('uses the plugin translations while the bridge is mounted', () => {
    const { container, unmount } = render(<PrivateClusterTranslations />);
    expect(container).toBeEmptyDOMElement();
    expect(privateClusterUnreachableMessage('aks-1')).toBe(`[fr] ${ENGLISH}`);

    unmount();
    expect(privateClusterUnreachableMessage('aks-1')).toBe(ENGLISH);
  });

  test.each([
    ['an empty string while translations load', () => ''],
    ['the raw key when translations failed', (key: string) => key],
  ])('falls back to English when the translator returns %s', (_label, t) => {
    setPrivateClusterTranslator(t);
    expect(privateClusterUnreachableMessage('aks-1')).toBe(ENGLISH);
    setPrivateClusterTranslator(undefined);
  });
});
