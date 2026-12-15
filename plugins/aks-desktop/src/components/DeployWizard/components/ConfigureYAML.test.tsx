// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@monaco-editor/react', () => ({
  default: (props: {
    height?: string;
    value?: string;
    onChange?: (val: string | undefined) => void;
  }) => (
    <textarea
      data-testid="monaco-editor"
      data-height={props.height}
      value={props.value}
      onChange={e => props.onChange?.(e.target.value)}
    />
  ),
}));

import ConfigureYAML from './ConfigureYAML';

afterEach(() => cleanup());

describe('ConfigureYAML', () => {
  it('fills its container with a flex column layout and 100% editor height instead of fixed vh', () => {
    const { container } = render(
      <ConfigureYAML
        yamlEditorValue=""
        yamlError={null}
        onYamlChange={vi.fn()}
        onYamlErrorChange={vi.fn()}
      />
    );

    const root = container.firstElementChild as HTMLElement;
    const editor = screen.getByTestId('monaco-editor');
    const editorWrapper = editor.parentElement as HTMLElement;

    expect(editor).toHaveAttribute('data-height', '100%');
    expect(getComputedStyle(root).display).toBe('flex');
    expect(getComputedStyle(root).flexDirection).toBe('column');
    expect(getComputedStyle(root).height).toBe('100%');
    expect(getComputedStyle(editorWrapper).display).toBe('flex');
    expect(getComputedStyle(editorWrapper).flexGrow).toBe('1');
    expect(getComputedStyle(editorWrapper).minHeight).toBe('200px');
  });

  it('appends uploaded YAML files with document separators, clears errors, and resets file input', async () => {
    const onYamlChange = vi.fn();
    const onYamlErrorChange = vi.fn();
    const { container } = render(
      <ConfigureYAML
        yamlEditorValue="kind: ConfigMap"
        yamlError="Previous error"
        onYamlChange={onYamlChange}
        onYamlErrorChange={onYamlErrorChange}
      />
    );

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const fileA = new File(['kind: Deployment'], 'deploy.yaml', { type: 'text/yaml' });
    const fileB = new File(['kind: Service'], 'svc.yml', { type: 'text/yaml' });

    fireEvent.change(input, { target: { files: [fileA, fileB] } });

    await waitFor(() => {
      expect(onYamlChange).toHaveBeenCalledWith(
        'kind: ConfigMap\n---\n# deploy.yaml\nkind: Deployment\n---\n# svc.yml\nkind: Service'
      );
    });
    expect(onYamlErrorChange).toHaveBeenCalledWith(null);
    expect(input.value).toBe('');
  });
});
