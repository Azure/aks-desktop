// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WizardShell } from './WizardShell';

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => cleanup());

describe('WizardShell responsive layout', () => {
  it('keeps all steps and footer actions available in a narrow shell', () => {
    window.innerWidth = 320;

    render(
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

    const stepper = screen.getByLabelText('Wizard steps');
    expect(stepper).toHaveStyle({ overflowX: 'auto' });
    expect(screen.getByText('Connect Source')).toBeInTheDocument();
    expect(screen.getByText('Set up Copilot Agent')).toBeInTheDocument();
    expect(screen.getByText('Review & Merge')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue setup' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });
});
