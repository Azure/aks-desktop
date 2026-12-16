// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import '@testing-library/jest-dom/vitest';
import { virtual } from '@guidepup/virtual-screen-reader';
import { cleanup, render, screen } from '@testing-library/react';
import axe from 'axe-core';
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { bastion, results, spoke } from './__fixtures__/bastions';
import BastionPickerDialogPure, { type BastionPickerState } from './BastionPickerDialogPure';

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  useTranslation: () => ({
    t: (text: string, vars?: Record<string, string>) =>
      text.replace(/\{\{(\w+)\}\}/g, (_, key) => vars?.[key] ?? key),
  }),
}));

function showPicker(state: BastionPickerState) {
  render(
    <BastionPickerDialogPure
      clusterName="aks-demo"
      state={state}
      onClose={vi.fn()}
      onDone={vi.fn()}
      onOpenPortal={vi.fn()}
    />
  );
}

async function spokenPhrases() {
  await virtual.start({ container: document.body });
  const phrases: string[] = [];
  for (let i = 0; i < 100; i++) {
    const phrase = await virtual.lastSpokenPhrase();
    if (phrase === 'end of document') break;
    phrases.push(phrase);
    await virtual.next();
  }
  return phrases.join('\n');
}

afterEach(async () => {
  await virtual.stop();
  cleanup();
});

it('announces the dialog, choices, opt-in checkbox and disabled Done action', async () => {
  showPicker({
    phase: 'results',
    result: results({ usable: [bastion('hub-bastion'), bastion('spoke-bastion', spoke)] }),
  });
  const spoken = await spokenPhrases();
  expect(spoken).toMatch(/dialog.*Bastions for aks-demo/i);
  expect(spoken).toMatch(/radio.*hub-bastion/i);
  expect(spoken).toMatch(/radio.*spoke-bastion/i);
  expect(spoken).toMatch(/checkbox.*Remember for this cluster/i);
  expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled();
});

it('announces permission gaps and has no axe violations with partial results', async () => {
  showPicker({
    phase: 'results',
    result: results({ partial: [{ kind: 'peerings', vnetId: spoke }] }),
  });
  const spoken = await spokenPhrases();
  expect(spoken).toMatch(/alert/i);
  expect(spoken).toMatch(/Could not read peerings for aks-spoke/i);
  expect(spoken).toMatch(/No eligible Bastion visible/i);
  const result = await axe.run(document.body, { rules: { region: { enabled: false } } });
  expect(result.violations).toEqual([]);
});
