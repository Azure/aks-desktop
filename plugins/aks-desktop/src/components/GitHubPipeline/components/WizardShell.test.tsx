// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import React, { type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WizardShell } from './WizardShell';

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@mui/material', async () => {
  const actual = await vi.importActual<typeof import('@mui/material')>('@mui/material');
  return {
    ...actual,
    Box: ({
      sx,
      children,
      component = 'div',
      ...props
    }: {
      sx?: unknown;
      children?: ReactNode;
      component?: React.ElementType;
    }) => {
      const Element = component;
      return (
        <Element {...props} data-sx={typeof sx === 'object' ? JSON.stringify(sx) : String(sx)}>
          {children}
        </Element>
      );
    },
  };
});

afterEach(() => cleanup());

describe('WizardShell responsive layout', () => {
  it('keeps all steps and footer actions available in a narrow shell', () => {
    const { container } = render(
      <div style={{ width: 320 }}>
        <WizardShell
          activeStep={1}
          onClose={vi.fn()}
          onCancel={vi.fn()}
          footerActions={
            <>
              <button>Previous</button>
              <button>Continue setup</button>
            </>
          }
          steps={['Connect Source', 'Set up Copilot Agent', 'Review & Merge']}
        >
          <div>Step content</div>
        </WizardShell>
      </div>
    );

    const shell = container.firstElementChild?.firstElementChild;
    expect(shell).toHaveAttribute('data-sx');
    expect(shell?.getAttribute('data-sx')).toContain('"minHeight":0');
    expect(shell?.getAttribute('data-sx')).toContain('"overflow":"auto"');
    const stepper = screen.getByRole('group', { name: 'Wizard steps' });
    expect(stepper).toHaveAttribute('data-sx');
    expect(stepper.getAttribute('data-sx')).toContain('"xs":"column"');
    expect(stepper.getAttribute('data-sx')).toContain('"sm":"row"');
    expect(stepper.getAttribute('data-sx')).toContain('"overflowX":"visible"');
    expect(screen.getByText('Connect Source')).toBeInTheDocument();
    expect(screen.getByText('Connect Source').parentElement?.getAttribute('data-sx')).toContain(
      '"flexShrink":{"xs":0,"sm":1}'
    );
    expect(screen.getByText('Set up Copilot Agent')).toBeInTheDocument();
    expect(screen.getByText('Review & Merge')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue setup' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });
});
