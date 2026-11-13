// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  embeddedPython, exposeQuotedPlaceholders, normalizePipelineExpressions, repositoryFiles, workflowScripts,
} from './lint-scripts.ts';

const root = fileURLToPath(new URL('../', import.meta.url));

function lintRepository(...args: string[]) {
  return spawnSync(process.execPath, [
    '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
    '--experimental-strip-types',
    'build/lint-scripts.ts',
    ...args,
  ], {
    cwd: root, encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.excludesFile',
      GIT_CONFIG_VALUE_0: devNull,
    },
  });
}

test('collects GitHub run scripts with inherited and explicit shells, not github-script JavaScript', () => {
  const scripts = workflowScripts('workflow.yml', `
on: push
jobs:
  linux:
    runs-on: ubuntu-latest
    defaults:
      run:
        shell: bash
    steps:
      - run: echo hello
      - run: Write-Output hello
        shell: pwsh
      - uses: actions/github-script
        with:
          script: console.log("not shell")
  windows:
    runs-on: windows-latest
    steps:
      - run: Write-Output hello
`);
  assert.deepEqual(scripts.map(script => script.language), ['bash', 'powershell', 'powershell']);
  assert.throws(() => workflowScripts('bad.yml', 'jobs: ['), /bad.yml/);
});

test('uses the default shell of the runner, and requires a shell if that is unclear', () => {
  const languages = (runner: string, matrix = '{}', step = '{ run: echo hello }') => workflowScripts('workflow.yml', `
jobs:
  build:
    runs-on: ${runner}
    strategy: { matrix: ${matrix} }
    steps: [${step}]
`).map(script => script.language);
  const runner = '${{ matrix.runner }}';
  assert.deepEqual(languages('[self-hosted, Windows, X64]'), ['powershell']);
  assert.deepEqual(languages('{ group: large, labels: [linux] }'), ['bash']);
  assert.deepEqual(languages(runner, '{ runner: [windows-2025, windows-11-arm] }'), ['powershell']);
  assert.deepEqual(languages(runner, '{ include: [{ runner: ubuntu-24.04 }, { runner: macos-15 }] }'), ['bash']);
  const mixed = '{ runner: [ubuntu-latest], include: [{ runner: [self-hosted, windows] }, { arch: x64 }] }';
  assert.deepEqual(languages(runner, mixed, '{ run: echo hello, shell: bash }'), ['bash']);
  for (const [label, matrix] of [
    [runner, mixed], [runner, '{}'], ['large'], ['${{ inputs.runner }}'], ['{ group: large }'],
    [runner, '{ runner: "${{ fromJSON(inputs.runners) }}", include: [{ runner: ubuntu-latest }] }'],
    [runner, '{ runner: [ubuntu-latest], include: "${{ fromJSON(inputs.include) }}" }'],
  ]) {
    assert.throws(() => languages(label, matrix), /workflow\.yml:build\.steps\[0\]: set "shell"/, `${label} ${matrix}`);
  }
  assert.throws(() => languages(runner, mixed, '{ run: dir, shell: cmd }'), /steps\[0\]: unsupported shell "cmd"/);
});

test('uses sh by default in container jobs, and requires a shell if the container is dynamic', () => {
  const languages = (container: string, step = '{ run: echo hello }') => workflowScripts('workflow.yml', `
jobs:
  build:
    runs-on: ubuntu-latest
    container: ${container}
    steps: [${step}]
`).map(script => script.language);
  assert.deepEqual(languages('ubuntu:24.04'), ['sh']);
  assert.deepEqual(languages('{ image: ubuntu:24.04 }'), ['sh']);
  assert.deepEqual(languages('ubuntu:24.04', '{ run: echo hello, shell: bash }'), ['bash']);
  for (const container of ['${{ matrix.container }}', '{ image: "${{ matrix.container }}" }']) {
    assert.throws(() => languages(container), /build\.steps\[0\]: set "shell"/, container);
  }
});

test('collects composite action run steps with their declared shells', () => {
  const scripts = workflowScripts('action.yml', `
runs:
  using: composite
  steps:
    - uses: actions/cache@v6
      with:
        path: node_modules
    - run: echo hello
      shell: bash
    - run: Write-Output hello
      shell: pwsh
    - run: print("hello")
      shell: python
`);
  assert.deepEqual(scripts.map(({ name, language }) => [name, language]), [
    ['action.yml:runs.steps[1]', 'bash'],
    ['action.yml:runs.steps[2]', 'powershell'],
    ['action.yml:runs.steps[3]', 'python'],
  ]);
  assert.deepEqual(workflowScripts('action.yml', 'runs:\n  using: node24\n  main: index.js\n'), []);
  assert.throws(() => workflowScripts('action.yml', 'runs: { steps: [{ run: echo hello }] }'), /set "shell"/);
});

test('collects nested Azure pipeline scripts, including PowerShell task inputs', () => {
  const scripts = workflowScripts('pipeline.yml', `
extends:
  parameters:
    pool: { os: macOS }
    stages:
      - jobs:
          - steps:
              - bash: echo hello
              - powershell: Write-Output hello
              - script: echo mac
              - \${{ if parameters.extra }}:
                  - script: echo extra
              - task: PowerShell@2
                inputs:
                  script: Write-Output task
`);
  assert.deepEqual(scripts.map(script => script.language), ['bash', 'powershell', 'bash', 'bash', 'powershell']);
});

test('collects the inline scripts of Azure tasks in the language that each one runs', () => {
  const pipeline = (os: string, ...steps: string[]) => workflowScripts('pipeline.yml', `
pool: { os: ${os} }
steps: [${steps.join(', ')}]
`).map(({ language, source }) => [language, source]);
  assert.deepEqual(pipeline(
    'windows',
    '{ task: AzureCLI@2, inputs: { scriptType: bash, scriptLocation: inlineScript, inlineScript: az version } }',
    '{ task: AzureCLI@2, inputs: { ScriptType: pscore, InlineScript: Write-Output core } }',
    '{ task: AzurePowerShell@5, inputs: { ScriptType: InlineScript, Inline: Write-Output azure } }',
    '{ task: PythonScript@0, inputs: { scriptSource: inline, script: print(1) } }',
    '{ task: Bash@3, inputs: { targetType: inline, script: echo hello } }',
    '{ task: AzureCLI@2, inputs: { scriptType: bash, scriptPath: build/example.sh } }',
  ), [
    ['bash', 'az version'], ['powershell', 'Write-Output core'], ['powershell', 'Write-Output azure'],
    ['python', 'print(1)'], ['bash', 'echo hello'],
  ]);
  assert.deepEqual(
    pipeline('linux', '{ script: echo hello }', '{ task: CmdLine@2, inputs: { script: echo task } }'),
    [['bash', 'echo hello'], ['bash', 'echo task']]
  );
  assert.throws(() => pipeline('windows', '{ script: dir }'), /pipeline\.steps\[0\]\.script: unsupported shell "cmd"/);
  assert.throws(
    () => pipeline('linux', '{ task: AzureCLI@2, inputs: { scriptType: batch, inlineScript: dir } }'),
    /unsupported shell "batch"/
  );
});

test('requires a step with a shell if the system of an Azure agent is unclear', () => {
  const pipeline = (job: string, step: string) => workflowScripts('pipeline.yml', `
pool: { vmImage: ubuntu-latest }
jobs: [{ ${job} steps: [${step}] }]
`).map(script => script.language);
  assert.deepEqual(pipeline('', '{ script: echo hello }'), ['bash']);
  for (const job of [
    'pool: private,', 'pool: { name: private },', 'pool: { vmImage: $(image) },',
    '"${{ if parameters.windows }}": { pool: { os: windows } },',
  ]) {
    assert.throws(() => pipeline(job, '{ script: echo hello }'), /\.script: use a "bash" or "pwsh" step/, job);
    assert.deepEqual(pipeline(job, '{ bash: echo hello }'), ['bash'], job);
  }
  assert.throws(() => workflowScripts('template.yml', 'steps: [{ script: echo hello }]'), /use a "bash" or "pwsh" step/);
});

test('does not treat Azure data or the inputs of other tasks as scripts', () => {
  assert.deepEqual(workflowScripts('pipeline.yml', `
pool: { os: linux }
variables: { script: echo (data) }
steps:
  - bash: echo hello
    env: { script: echo (data) }
  - task: PowerShellOnTargetMachines@3
    inputs: { InlineScript: Write-Output remote }
`).map(script => script.source), ['echo hello']);
});

test('replaces pipeline substitutions without concealing real command substitutions', () => {
  const script = [
    '${{ matrix.arch }}', '$(Build.SourcesDirectory)', '$(CACHE)', '$(CertPassword)', '$(signing-key)',
    '$(pwd)', '$(get_version)', '$(Get-Date)',
  ].join(' ');
  assert.equal(
    normalizePipelineExpressions(script, 'bash', 'azure'),
    `${'${CI_EXPRESSION} '.repeat(5)}$(pwd) $(get_version) $(Get-Date)`
  );
  assert.equal(
    normalizePipelineExpressions(script, 'bash', 'github'), script.replace('${{ matrix.arch }}', '${CI_EXPRESSION}')
  );
  // Python has no command substitution.
  assert.equal(normalizePipelineExpressions('print($(count), $(BUILD_ID))', 'python', 'azure'), 'print(0, 0)');
});

test('finds the end of a pipeline expression that has braces or quotes in a string', () => {
  for (const expression of [
    `\${{ fromJSON('{"outer":{"count":1}}').outer.count }}`, "${{ format('it''s }} {0}', github.ref) }}", "${{ '' }}",
  ]) {
    assert.equal(
      normalizePipelineExpressions(`print(${expression}, ${expression})`, 'python', 'github'), 'print(0, 0)', expression
    );
  }
});

test('pipeline condition placeholders remain runtime values for each script language', () => {
  const shell = workflowScripts('pipeline.yml', `
steps:
  - bash: |
      if [ -z "\${{ parameters.name }}" ]; then echo empty; fi
      if [ -n "$(BUILD_ID)" ]; then echo populated; fi
`);
  const result = spawnSync('shellcheck', ['--severity=warning', '--shell=bash', '-'], {
    input: shell[0].source, encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(
    normalizePipelineExpressions('Write-Output "$(BUILD_ID)"', 'powershell', 'azure'),
    'Write-Output "$env:CI_EXPRESSION"'
  );
  assert.equal(
    normalizePipelineExpressions('print("${{ matrix.arch }}", ${{ matrix.count }})', 'python', 'github'),
    'print("0", 0)'
  );
});

test('single-quoted pipeline expressions do not make shell conditions look constant', () => {
  const [{ source }] = workflowScripts('pipeline.yml', `
steps:
  - bash: |
      # Don't pair this apostrophe with a later quote.
      echo "\u{1F389} '\${{ parameters.ref }}'" '\u{1F389}' '\${{ parameters.sha }}'
      if [ -z '\${{ parameters.name }}' ]; then echo empty; fi
      if [ 'v$(BuildId)' = 'v1' ]; then echo first; fi
      case '\${{ parameters.name }}' in main) echo main;; esac
`);
  const exposed = exposeQuotedPlaceholders(source, 'bash');
  const placeholder = `'"\${CI_EXPRESSION}"'`;
  assert.equal(exposed, [
    "# Don't pair this apostrophe with a later quote.",
    `echo "\u{1F389} '\${CI_EXPRESSION}'" '\u{1F389}' '${placeholder}'`,
    `if [ -z '${placeholder}' ]; then echo empty; fi`,
    `if [ 'v${placeholder}' = 'v1' ]; then echo first; fi`,
    `case '${placeholder}' in main) echo main;; esac`,
    '',
  ].join('\n'));

  const check = (input: string) => spawnSync('shellcheck', ['--severity=warning', '--shell=bash', '-'], {
    input, encoding: 'utf8',
  });
  const valid = check(exposed);
  assert.equal(valid.status, 0, valid.stderr + valid.stdout);
  const constant = check(`${exposed}if [ -z 'constant' ]; then echo never; fi\n`);
  assert.equal(constant.status, 1);
  assert.match(constant.stdout, /line 6:[\s\S]*SC2157/);
});

test('extracts annotated raw Python without cooking escapes or executing its module', () => {
  const raw = String.raw`print(r"\d+\n")`;
  const source = [
    'throw new Error("must not execute");',
    '// language=Python',
    'export const script = String.raw`' + raw + '`.replace("__VERSION__", version);',
    'export const javascript = String.raw`console.log("not Python")`;',
  ].join('\n');
  const scripts = embeddedPython('template.ts', source);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].source, raw);
  assert.throws(() => embeddedPython('dynamic.ts', [
    '// language=Python',
    'export const script = String.raw`print(${value})`;',
  ].join('\n')), /static.*String\.raw/);
});

test('extracts decoded Python commands without executing build code, rejecting dynamic snippets', () => {
  const scripts = embeddedPython('build/example.ts', `
throw new Error('must not execute');
execFileSync(pythonExecutable, ['-c', 'import sys; print("\\\\n".join(sys.argv))']);
execFileSync('python3', ['-c', \`print("ok")\`]);
execFileSync('python3', ['-c', String.raw\`print(r"\\n")\`]);
execFileSync('node', ['-c', 'not Python']);
`);
  assert.deepEqual(scripts.map(script => script.source), [
    'import sys; print("\\n".join(sys.argv))', 'print("ok")', 'print(r"\\n")',
  ]);
  assert.equal(scripts[0].name, 'build/example.ts:3.py');
  for (const code of ['code', 'String.raw`print(${value})`', 'custom`print("ok")`']) {
    assert.throws(() => embeddedPython('dynamic.ts', `execFileSync(python, ['-c', ${code}])`), /static string/);
  }
});

test('rejects Python arguments that are separate from their command', () => {
  for (const source of [
    "const args = ['-c', 'print(1)']; spawnSync('python3', args);",
    "function snippet(code) { return ['-I', '-c', code]; }",
    "spawnSync('python3', ['-I', ...(isolated ? ['-c', code] : [])]);",
    "args.push('-c', code);",
  ]) {
    assert.throws(() => embeddedPython('separate.ts', source), /separate\.ts:1: put "-c" .* next to/, source);
  }
  assert.deepEqual(embeddedPython('other.ts', `
const vitest = ['run', '-c', 'vitest.config.ts'];
spawnSync('sh', ['-c', script]);
if (arg === '-c') throw new Error();
`), []);
  for (const call of ["runPython(['-c', 'print(1)'])", "run(python, options, ['-c', 'print(1)'])"]) {
    assert.deepEqual(embeddedPython('wrapper.ts', call).map(script => script.source), ['print(1)'], call);
  }
});

test('the configured analyzers reject Python mistakes and Bash warnings', () => {
  const python = spawnSync('ruff', ['check', '--no-cache', '--select', 'F', '-'], {
    input: 'print(undefined_name)\n', encoding: 'utf8',
  });
  assert.ifError(python.error);
  assert.equal(python.status, 1, python.stderr);
  assert.match(python.stdout, /F821/);

  const shell = spawnSync('shellcheck', ['--severity=warning', '--shell=bash', '-'], {
    input: 'export value=$(false)\n', encoding: 'utf8',
  });
  assert.ifError(shell.error);
  assert.equal(shell.status, 1, shell.stderr);
  assert.match(shell.stdout, /SC2155/);
});

test('the repository command fails when a newly added script has a diagnostic', context => {
  const directory = fs.mkdtempSync(path.join(root, 'build/.lint-fixture-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const [name, source] of [
    ['invalid.py', 'print(undefined_name)\n'],
    ['python-tool', '#!/usr/bin/env -S python3 -u\nprint(undefined_name)\n'],
    ['shell-tool', '#!/bin/bash -e\nexport value=$(false)\n'],
    ['node-tool', '#!/usr/bin/env node\nprint(undefined_name)\n'],
  ]) fs.writeFileSync(path.join(directory, name), source);
  const result = lintRepository();
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /F821.*\n.*\/invalid\.py:1/);
  assert.match(result.stdout, /F821.*\n.*\/python-tool:2/);
  assert.match(result.stdout, /\/shell-tool line 2:[\s\S]*SC2155/);
  assert.doesNotMatch(result.stdout, /node-tool/);
});

test('the repository command checks composite actions', context => {
  const directory = fs.mkdtempSync(path.join(root, 'build/.lint-fixture-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const action = (shell: string, python: string) => fs.writeFileSync(path.join(directory, 'action.yml'), `
runs:
  using: composite
  steps:
    - shell: bash
      run: ${shell}
    - shell: python
      run: ${python}
`);
  action("if [ -z '${{ inputs.name }}' ]; then echo empty; fi", 'print(${{ inputs.count }})');
  const valid = lintRepository();
  assert.ifError(valid.error);
  assert.equal(valid.status, 0, valid.stderr + valid.stdout);

  action('export value=$(false)', 'print(undefined_name)');
  const invalid = lintRepository();
  assert.ifError(invalid.error);
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stdout, /SC2155/);
  assert.match(invalid.stdout, /F821/);
});

test('Husky hooks reject Bash-only syntax under the POSIX shell dialect', context => {
  const fixture = path.join(root, '.husky', `lint-fixture-${process.pid}`);
  fs.writeFileSync(fixture, '[[ -n "$HOME" ]]\n', { flag: 'wx' });
  context.after(() => fs.rmSync(fixture));
  const result = lintRepository();
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /SC3010/);
});

test('PowerShell syntax errors fail the repository command', context => {
  const directory = fs.mkdtempSync(path.join(root, 'build/.lint-fixture-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'invalid.ps1'), 'if ($true) {\n');
  const result = lintRepository('powershell');
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout + result.stderr, /MissingEndCurlyBrace/);
});

test('virtual environment dependencies are not linted as project Python', context => {
  const directory = fs.mkdtempSync(path.join(root, 'build/.lint-fixture-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const dependency = path.join(directory, '.venv/lib/python3.12/site-packages/dependency.py');
  fs.mkdirSync(path.dirname(dependency), { recursive: true });
  fs.writeFileSync(dependency, 'print(undefined_dependency_name)\n');
  const result = lintRepository();
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.doesNotMatch(result.stdout, /dependency\.py/);
});

test('checks every committed file, but not installed dependencies that Git does not ignore', context => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'lint-files-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  function git(...args: string[]): void {
    const result = spawnSync('git', args, { cwd: directory, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
  function write(...names: string[]): void {
    for (const name of names) {
      fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
      fs.writeFileSync(path.join(directory, name), '');
    }
  }
  git('init', '--quiet');
  git('config', 'core.excludesFile', devNull);
  const committed = ['tool/node_modules/committed.py', 'tool/pyvenv.cfg', 'tool/script.py'];
  write(...committed);
  git('add', '.');
  fs.writeFileSync(path.join(directory, '.gitignore'), 'node_modules\n!package/**\n');
  write('package/node_modules/dependency.py', 'venv/pyvenv.cfg', 'venv/lib/dependency.py', 'venv-tools/new.py');
  assert.deepEqual([...repositoryFiles(directory)].sort(), ['.gitignore', ...committed, 'venv-tools/new.py']);
});

test('standalone shell scripts use their declared shebang dialect', context => {
  const directory = fs.mkdtempSync(path.join(root, 'build/.lint-fixture-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const script = path.join(directory, 'example.sh');
  fs.writeFileSync(script, '#!/bin/sh\n[[ -n "$HOME" ]]\n');
  const posix = lintRepository();
  assert.ifError(posix.error);
  assert.equal(posix.status, 1, posix.stderr);
  assert.match(posix.stdout, /SC3010/);

  fs.writeFileSync(script, '#!/usr/bin/env bash\n[[ -n "$HOME" ]]\n');
  const bash = lintRepository();
  assert.ifError(bash.error);
  assert.equal(bash.status, 0, bash.stderr + bash.stdout);
});

test('inline PowerShell accepts non-ASCII text without a synthetic encoding warning', context => {
  const workflow = path.join(root, '.github/workflows', `lint-fixture-${process.pid}.yml`);
  fs.writeFileSync(workflow, `
on: push
jobs:
  encoding:
    runs-on: windows-latest
    steps:
      - shell: pwsh
        run: Write-Output 'caf\u00e9'
`, { flag: 'wx' });
  context.after(() => fs.rmSync(workflow));
  const result = lintRepository('powershell');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
});

test('standalone PowerShell retains its original encoding diagnostics', context => {
  const directory = fs.mkdtempSync(path.join(root, 'build/.lint-fixture-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const script = path.join(directory, 'encoding.ps1');
  const source = "Write-Output 'caf\u00e9'\n";
  for (const [encoding, bytes, expectedStatus] of [
    ['UTF-8 without BOM', Buffer.from(source), 1],
    ['UTF-8 with BOM', Buffer.from(`\uFEFF${source}`), 0],
    ['UTF-16 with BOM', Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(source, 'utf16le')]), 0],
  ] as const) {
    fs.writeFileSync(script, bytes);
    const result = lintRepository('powershell');
    assert.ifError(result.error);
    assert.equal(result.status, expectedStatus, `${encoding}\n${result.stderr}${result.stdout}`);
    if (expectedStatus === 1) assert.match(result.stdout, /PSUseBOMForUnicodeEncodedFile/);
  }
});

test('Python lint installation rejects replacement wheel bytes without contacting a registry', context => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'lint-wheel-integrity-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'ruff-0.17.4-py3-none-any.whl'), 'unreviewed wheel bytes');
  const result = spawnSync('python3', [
    '-m', 'pip', 'install', '--disable-pip-version-check', '--no-cache-dir',
    '--no-index', '--find-links', directory, '--target', path.join(directory, 'installed'),
    '-r', path.join(root, '.config/lint/requirements.txt'),
  ], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /DO NOT MATCH THE HASHES/);
  assert.equal(fs.existsSync(path.join(directory, 'installed', 'ruff')), false);
});

test('PowerShell analyzer installation rejects replacement archive bytes before extraction', context => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'lint-analyzer-integrity-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const archive = path.join(directory, 'analyzer.nupkg');
  const modules = path.join(directory, 'modules');
  fs.writeFileSync(archive, 'unreviewed analyzer bytes');
  const result = spawnSync('pwsh', [
    '-NoProfile', '-NonInteractive', '-File', path.join(root, '.config/lint/install-powershell.ps1'),
    '-ArchivePath', archive, '-ModuleRoot', modules,
  ], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SHA-256 mismatch/);
  assert.equal(fs.existsSync(modules), false);
});

test('raw Python templates reach Ruff and fail on undefined names, also in tests', context => {
  for (const name of ['build/.lint-fixture-/template.ts', 'test/.lint-fixture-/template.test.ts']) {
    const directory = fs.mkdtempSync(path.join(root, path.dirname(name)));
    context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.writeFileSync(path.join(directory, path.basename(name)), [
      'throw new Error("must not execute");',
      '// language=Python',
      'export const script = String.raw`print(undefined_template_name)`;',
    ].join('\n'));
  }
  const result = lintRepository();
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /F821.*\n.*--> build\/.*\/template\.ts:3\.py/);
  assert.match(result.stdout, /F821.*\n.*--> test\/.*\/template\.test\.ts:3\.py/);
});
