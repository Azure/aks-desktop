// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import React, { type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SourceStep from './SourceStep';

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@iconify/react', () => ({
  Icon: () => null,
}));

vi.mock('@mui/material', async () => {
  const actual = await vi.importActual<typeof import('@mui/material')>('@mui/material');
  return {
    ...actual,
    Card: ({ sx, children, ...props }: { sx?: unknown; children?: ReactNode }) => (
      <div {...props} data-sx={JSON.stringify(sx)}>
        {children}
      </div>
    ),
  };
});

afterEach(() => cleanup());

describe('SourceStep responsive layout', () => {
  it('allows source cards to grow with wrapped content', () => {
    render(<SourceStep sourceType={null} onSourceTypeChange={vi.fn()} />);

    for (const label of ['Container Image', 'Kubernetes YAML']) {
      const styles = screen.getByRole('button', { name: label }).getAttribute('data-sx');
      expect(styles).toContain('"minHeight":{"xs":0,"md":"350px"}');
      expect(styles).not.toContain('"height"');
      expect(styles).not.toContain('"maxHeight"');
    }
  });
});
