// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import React, { forwardRef, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Breadcrumb } from './Breadcrumb';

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
    Box: forwardRef<
      HTMLDivElement,
      {
        sx?: ((theme: ReturnType<typeof actual.createTheme>) => unknown) | unknown;
        children?: ReactNode;
      }
    >(({ sx, children, ...props }, ref) => {
      const resolvedSx = typeof sx === 'function' ? sx(actual.createTheme()) : sx;
      return (
        <div {...props} ref={ref} data-sx={JSON.stringify(resolvedSx)}>
          {children}
        </div>
      );
    }),
  };
});

afterEach(() => cleanup());

describe('Breadcrumb responsive layout', () => {
  it('keeps padding inside the viewport while containing step overflow', () => {
    render(
      <Breadcrumb
        steps={['Basics', 'Networking Policies', 'Compute Quota', 'Access', 'Review']}
        activeStep={2}
        onStepClick={vi.fn()}
      />
    );

    const navigation = screen.getByRole('navigation', { name: 'Wizard steps' });
    const styles = navigation.getAttribute('data-sx');

    expect(styles).toContain('"boxSizing":"border-box"');
    expect(styles).toContain('"minWidth":0');
    expect(styles).toContain('"maxWidth":"100%"');
    expect(styles).toContain('"width":"100%"');
    expect(styles).toContain('"flexWrap":"wrap"');
    expect(styles).not.toContain('"overflowX"');
    const step = screen.getByRole('button', { name: 'Basics' }).getAttribute('data-sx');
    expect(step).toContain('"maxWidth":"100%"');
  });

  it('scrolls the active step into view initially and after navigation', () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    });
    const steps = ['Basics', 'Networking Policies', 'Compute Quota', 'Access', 'Review'];
    const view = render(<Breadcrumb steps={steps} activeStep={0} onStepClick={vi.fn()} />);

    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
    scrollIntoView.mockClear();

    view.rerender(<Breadcrumb steps={[...steps]} activeStep={0} onStepClick={vi.fn()} />);
    expect(scrollIntoView).not.toHaveBeenCalled();

    view.rerender(<Breadcrumb steps={steps} activeStep={4} onStepClick={vi.fn()} />);

    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
  });
});
