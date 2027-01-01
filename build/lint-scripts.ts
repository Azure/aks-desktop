// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { parseDocument } from 'yaml';
import { generateUnixAzWrapperScript, generateUnixPythonWrapperScript } from './az-cli-config.ts';

type Language = 'python' | 'bash' | 'sh' | 'shell' | 'powershell';
export interface Script {
  name: string;
  language: Language;
  source: string;
  filePath?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function shellLanguage(shell: string): Language | undefined {
  switch (shell.split(/\s+/)[0]) {
    case 'bash': return 'bash';
    case 'sh': return 'sh';
    case 'python': return 'python';
    case 'pwsh':
    case 'powershell':
    // The AzureCLI task has its own names for PowerShell.
    case 'ps':
    case 'pscore': return 'powershell';
    default: return undefined;
  }
}

/** The shell that GitHub uses by default on a runner, or undefined if its labels do not name a platform. */
function runnerShell(runner: unknown): string | undefined {
  const labels = [record(runner) ? runner.labels : runner].flat().map(String);
  if (labels.some(label => /^windows/i.test(label))) return 'pwsh';
  return labels.some(label => /^(ubuntu|macos|linux)/i.test(label)) ? 'bash' : undefined;
}

/** The default shell of a GitHub job, or undefined if it is unknown or differs between its matrix runners. */
function jobShell(job: Record<string, unknown>): string | undefined {
  const image = record(job.container) ? job.container.image : job.container;
  // An expression can be empty, and then the job does not use a container.
  if (image) return String(image).includes('${{') ? undefined : 'sh';
  const key = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(String(job['runs-on']))?.[1];
  if (!key) return runnerShell(job['runs-on']);
  const matrix = record(job.strategy) && record(job.strategy.matrix) ? job.strategy.matrix : {};
  const { [key]: values = [], include = [] } = matrix;
  // Either one can be an expression, whose runners are only known when the job starts.
  if (!Array.isArray(values) || !Array.isArray(include)) return undefined;
  const included = include.filter(record).filter(entry => key in entry).map(entry => entry[key]);
  const shells = new Set([...values, ...included].map(runnerShell));
  return shells.size === 1 ? [...shells][0] : undefined;
}

/** The shell that runs `script` steps on an Azure pool, or undefined if the pool does not name a system. */
function poolShell(pool: unknown): string | undefined {
  const system = record(pool) ? String(pool.os ?? pool.vmImage) : '';
  if (/^windows/i.test(system)) return 'cmd';
  return /^(ubuntu|macos|linux)/i.test(system) ? 'bash' : undefined;
}

/** The input that holds the inline script of each Azure task, and the shell if the task always uses the same one. */
const AZURE_TASKS = new Map<string, { input: string; shell?: string }>([
  ['azurecli', { input: 'inlinescript' }],
  ['azurepowershell', { input: 'inline', shell: 'pwsh' }],
  ['bash', { input: 'script', shell: 'bash' }],
  ['cmdline', { input: 'script' }],
  ['powershell', { input: 'script', shell: 'pwsh' }],
  ['pythonscript', { input: 'script', shell: 'python' }],
]);

const SHELL_PLACEHOLDER = '${CI_EXPRESSION}';
type Pipeline = 'github' | 'azure';

/**
 * Put a placeholder where the pipeline fills in a value. Azure also replaces $(name) if a variable has
 * that name, but not every variable is defined in this repository. So leave only names that look like a
 * shell command: a lowercase word, or Verb-Noun in PowerShell.
 */
export function normalizePipelineExpressions(source: string, language: Language, pipeline: Pipeline): string {
  // Python needs a literal that is valid both inside and outside quotes.
  const placeholder = language === 'powershell' ? '$env:CI_EXPRESSION'
    : language === 'python' ? '0' : SHELL_PLACEHOLDER;
  // A quoted string in an expression can contain the closing braces.
  const normalized = source.replace(/\$\{\{(?:[^']|'[^']*')*?\}\}/g, () => placeholder);
  if (pipeline === 'github') return normalized;
  return normalized.replace(/\$\(([A-Za-z_][A-Za-z0-9_.-]*)\)/g, (original, name: string) =>
    language !== 'python' && /^([a-z][a-z0-9_]*|[A-Z][a-z]+-[A-Z]\w*)$/.test(name) ? original : placeholder);
}

/**
 * ShellCheck treats single-quoted text as constant, so it would report `[ -z '${{ inputs.name }}' ]`
 * as always false. Find those strings with its own parser, then move the placeholders out of the quotes.
 */
export function exposeQuotedPlaceholders(source: string, language: Language): string {
  if (!source.includes(SHELL_PLACEHOLDER) || !source.includes("'")) return source;
  const result = spawnSync('shellcheck', [
    '--include=SC2016', `--shell=${language}`, '--format=json1', '-',
  ], { input: source, encoding: 'utf8' });
  if (result.error) throw result.error;
  const { comments } = JSON.parse(result.stdout) as {
    comments: { line: number; column: number; endLine: number; endColumn: number }[];
  };
  // ShellCheck counts code points, so an emoji is one column.
  const characters = [...source];
  const lineStarts = [0];
  characters.forEach((character, index) => {
    if (character === '\n') lineStarts.push(index + 1);
  });
  // Edit from the end, so that earlier positions stay valid.
  for (const range of comments.sort((x, y) => y.line - x.line || y.column - x.column)) {
    const start = lineStarts[range.line - 1] + range.column - 1;
    const length = lineStarts[range.endLine - 1] + range.endColumn - 1 - start;
    const quoted = characters.slice(start, start + length).join('');
    characters.splice(start, length, quoted.replaceAll(SHELL_PLACEHOLDER, () => `'"${SHELL_PLACEHOLDER}"'`));
  }
  return characters.join('');
}

export function workflowScripts(filename: string, source: string): Script[] {
  const document = parseDocument(source);
  if (document.errors.length) throw new Error(`${filename}: ${document.errors.join('\n')}`);
  const data: unknown = document.toJS();
  const scripts: Script[] = [];
  function add(name: string, shell: string | undefined, body: string, pipeline: Pipeline): void {
    const language = shell && shellLanguage(shell);
    if (!language) {
      throw new Error(`${filename}:${name}: ${shell ? `unsupported shell "${shell}"`
        : pipeline === 'github' ? 'set "shell" here or in "defaults.run", because the default is unclear'
          : 'use a "bash" or "pwsh" step, because the shell is unclear'}`);
    }
    scripts.push({
      name: `${filename}:${name}`, language, source: normalizePipelineExpressions(body, language, pipeline),
    });
  }
  function defaultShell(value: unknown): string | undefined {
    return record(value) && record(value.run) && typeof value.run.shell === 'string'
      ? value.run.shell : undefined;
  }
  function addSteps(name: string, steps: unknown, shell?: string): void {
    if (!Array.isArray(steps)) return;
    steps.forEach((step: unknown, index: number) => {
      if (record(step) && typeof step.run === 'string') {
        add(`${name}.steps[${index}]`, typeof step.shell === 'string' ? step.shell : shell, step.run, 'github');
      }
    });
  }
  /** Add the script of an Azure step, or return false if this is not a step that can have one. */
  function addAzureStep(step: Record<string, unknown>, location: string, agentShell?: string): boolean {
    if (typeof step.task === 'string') {
      const task = AZURE_TASKS.get(step.task.split('@')[0].toLowerCase());
      // Azure ignores the case of input names.
      const inputs = new Map(Object.entries(record(step.inputs) ? step.inputs : {})
        .map(([name, value]) => [name.toLowerCase(), value]));
      const script = task && inputs.get(task.input);
      if (typeof script === 'string') {
        const scriptType = inputs.get('scripttype');
        const shell = task?.shell ?? (task?.input === 'script' ? agentShell
          : typeof scriptType === 'string' ? scriptType : undefined);
        add(`${location}.inputs.${task?.input}`, shell, script, 'azure');
      }
      return true;
    }
    const key = ['bash', 'powershell', 'pwsh', 'script'].find(name => typeof step[name] === 'string');
    if (!key) return false;
    add(`${location}.${key}`, key === 'script' ? agentShell : key, String(step[key]), 'azure');
    return true;
  }
  /** Find the steps in an Azure pipeline. They are list items, and can be in templates and conditions. */
  function visitAzure(value: unknown, location: string, agentShell?: string): void {
    if (Array.isArray(value)) {
      value.forEach((item: unknown, index) => {
        const itemLocation = `${location}[${index}]`;
        if (!record(item) || !addAzureStep(item, itemLocation, agentShell)) visitAzure(item, itemLocation, agentShell);
      });
    } else if (record(value)) {
      const conditionalPool = Object.entries(value).some(([key, child]) =>
        key.startsWith('${{') && record(child) && 'pool' in child);
      const shell = conditionalPool ? undefined : 'pool' in value ? poolShell(value.pool) : agentShell;
      for (const [key, child] of Object.entries(value)) visitAzure(child, `${location}.${key}`, shell);
    }
  }
  if (record(data) && record(data.jobs)) {
    for (const [name, job] of Object.entries(data.jobs)) {
      if (!record(job)) continue;
      addSteps(name, job.steps, defaultShell(job.defaults) ?? defaultShell(data.defaults) ?? jobShell(job));
    }
  } else if (record(data) && record(data.runs)) {
    addSteps('runs', data.runs.steps);
  } else {
    visitAzure(data, 'pipeline');
  }
  return scripts;
}

export function embeddedPython(filename: string, source: string): Script[] {
  const parsed = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const scripts: Script[] = [];
  function isRawTemplate(node: ts.Node): node is ts.TaggedTemplateExpression {
    return ts.isTaggedTemplateExpression(node) && node.tag.getText(parsed) === 'String.raw';
  }
  function add(node: ts.Node | undefined, requirement: string): void {
    const raw = node && isRawTemplate(node) ? node.template : undefined;
    const literal = raw ?? node;
    if (!literal || !ts.isStringLiteralLike(literal)) throw new Error(`${filename}: ${requirement}`);
    const line = parsed.getLineAndCharacterOfPosition(literal.getStart(parsed)).line + 1;
    scripts.push({
      name: `${filename}:${line}.py`, language: 'python',
      // String.raw keeps the text between the backticks exactly as written.
      source: raw ? raw.getText(parsed).slice(1, -1) : literal.text,
    });
  }
  /** Add the code after a Python `-c`. Its list must be next to the command, which shows what runs the code. */
  function addCommand(option: ts.StringLiteralLike): void {
    const list = option.parent;
    const call = list.parent;
    if (ts.isArrayLiteralExpression(list) && ts.isCallExpression(call)) {
      const command = [call.expression, ...call.arguments.slice(0, call.arguments.indexOf(list))];
      if (command.some(part => /python/i.test(part.getText(parsed)))) {
        add(list.elements[list.elements.indexOf(option) + 1],
          'embedded Python must be a static string or a standalone .py file');
      }
      return;
    }
    // Other programs have a -c option too, but an interpreter has only options before it.
    const separate = ts.isArrayLiteralExpression(list)
      ? list.elements.slice(0, list.elements.indexOf(option))
        .every(item => ts.isStringLiteralLike(item) && item.text.startsWith('-'))
      : ts.isCallExpression(list) && /\.(push|unshift|concat)$/.test(list.expression.getText(parsed));
    if (separate) {
      const line = parsed.getLineAndCharacterOfPosition(option.getStart(parsed)).line + 1;
      throw new Error(`${filename}:${line}: put "-c" and its code in a list next to the command that runs it`);
    }
  }
  function visit(node: ts.Node): void {
    if (ts.isVariableStatement(node) && /\/\/\s*language=Python\b/i.test(
      source.slice(node.getFullStart(), node.getStart(parsed))
    )) {
      const requirement = 'annotated Python must use a static String.raw template';
      let found = false;
      function collectRawTemplate(child: ts.Node): void {
        if (isRawTemplate(child)) {
          add(child, requirement);
          found = true;
          return;
        }
        ts.forEachChild(child, collectRawTemplate);
      }
      collectRawTemplate(node);
      if (!found) throw new Error(`${filename}: ${requirement}`);
    }
    if (ts.isStringLiteralLike(node) && node.text === '-c') addCommand(node);
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return scripts;
}

function run(command: string, args: string[], input?: string, env = process.env): number {
  const result = spawnSync(command, args, { input, env, stdio: ['pipe', 'inherit', 'inherit'] });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`${command} terminated by ${result.signal}`);
  return result.status ?? 1;
}

function gitFiles(root: string, ...args: string[]): string[] {
  // The names in a large virtual environment exceed the default 1 MiB limit.
  const result = spawnSync('git', ['ls-files', '-z', ...args], {
    cwd: root, encoding: 'utf8', maxBuffer: Infinity,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ls-files failed: ${result.stderr}`);
  return result.stdout.split('\0').filter(Boolean);
}

/**
 * List every committed file, and new files other than installed dependencies. Git does not ignore all
 * of those: .gitignore re-includes packages/headlamp-source, and virtual environments can have any name.
 */
export function repositoryFiles(root: string): Set<string> {
  const untracked = gitFiles(root, '--others', '--exclude-standard', '--exclude=node_modules');
  const environments = untracked.filter(name => path.posix.basename(name) === 'pyvenv.cfg')
    .map(name => `${path.posix.dirname(name)}/`);
  return new Set([
    ...gitFiles(root, '--cached'),
    ...untracked.filter(name => !environments.some(environment => name.startsWith(environment))),
  ]);
}

/** Read only the start of a file, because one that is not a script can be very large. */
function firstLine(file: string): string {
  const descriptor = fs.openSync(file, 'r');
  try {
    const start = Buffer.alloc(256);
    return start.toString('latin1', 0, fs.readSync(descriptor, start)).split('\n', 1)[0];
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Recognize a script by its extension or, without a known one, by its interpreter line. */
function fileLanguage(filename: string, absolute: string): Language | undefined {
  // Husky runs its hooks with sh.
  if (/^\.husky\/[^./]+$/.test(filename)) return 'sh';
  const kind = /\.(py|sh|bash|ps1)$/.exec(filename)?.[1] ??
    /^#!.*[/\s](python|pwsh|powershell|(?:ba|da|k|z)?sh)[\d.]*(?:\s|$)/.exec(firstLine(absolute))?.[1];
  switch (kind) {
    case undefined: return undefined;
    case 'py':
    case 'python': return 'python';
    case 'ps1':
    case 'pwsh':
    case 'powershell': return 'powershell';
    default: return 'shell';
  }
}

function trackedScripts(root: string): Script[] {
  const scripts: Script[] = [];
  for (const filename of repositoryFiles(root)) {
    const absolute = path.join(root, filename);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) continue;
    const language = fileLanguage(filename, absolute);
    if (language) {
      scripts.push({ name: filename, language, source: fs.readFileSync(absolute, 'utf8'), filePath: absolute });
    } else if (/^(\.github\/workflows|\.azure-pipeline)\/.*\.ya?ml$/.test(filename) ||
        /(^|\/)action\.ya?ml$/.test(filename)) {
      scripts.push(...workflowScripts(filename, fs.readFileSync(absolute, 'utf8')));
    } else if (/\.[cm]?[jt]sx?$/.test(filename)) {
      scripts.push(...embeddedPython(filename, fs.readFileSync(absolute, 'utf8')));
    }
  }
  scripts.push(
    { name: 'generated az-wrapper', language: 'bash', source: generateUnixAzWrapperScript() },
    { name: 'generated python-wrapper', language: 'bash', source: generateUnixPythonWrapperScript() }
  );
  return scripts;
}

function main(): void {
  const mode = process.argv[2] ?? 'python-shell';
  if (!['python-shell', 'powershell'].includes(mode)) throw new Error(`Unknown lint mode: ${mode}`);
  const root = fileURLToPath(new URL('../', import.meta.url));
  const scripts = trackedScripts(root);
  let failures = 0;
  if (mode === 'powershell') {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aks-script-lint-'));
    try {
      const selected = scripts.filter(script => script.language === 'powershell');
      selected.forEach((script, index) => {
        console.log(`${index}.ps1: ${script.name}`);
        const destination = path.join(directory, `${index}.ps1`);
        if (script.filePath) {
          fs.copyFileSync(script.filePath, destination);
        } else {
          fs.writeFileSync(
            destination,
            script.source.startsWith('\uFEFF') ? script.source : `\uFEFF${script.source}`
          );
        }
      });
      failures = run('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
        $ErrorActionPreference = 'Stop'
        Import-Module $env:AKS_SCRIPT_ANALYZER_MANIFEST -RequiredVersion 1.25.0
        $findings = @(Invoke-ScriptAnalyzer -Path $env:AKS_SCRIPT_LINT_PATH -Recurse -Severity Warning,Error,ParseError)
        $findings | Format-Table -AutoSize | Out-String -Width 240 | Write-Output
        if ($findings.Count -gt 0) { exit 1 }
      `], undefined, {
        ...process.env,
        AKS_SCRIPT_LINT_PATH: directory,
        AKS_SCRIPT_ANALYZER_MANIFEST: path.join(
          root, 'node_modules/.cache/script-lint/modules/PSScriptAnalyzer/1.25.0/PSScriptAnalyzer.psd1'
        ),
      });
      console.log(`Checked ${selected.length} PowerShell scripts.`);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  } else {
    for (const script of scripts.filter(script => script.language !== 'powershell')) {
      console.log(`Checking ${script.name}`);
      if (script.language === 'python') {
        failures += run('ruff', ['check', '--no-cache', '--config',
          path.join(root, '.config/lint/ruff.toml'), '--stdin-filename', script.name, '-'], script.source);
      } else {
        const args = ['--severity=warning'];
        if (script.language !== 'shell') args.push(`--shell=${script.language}`);
        args.push(script.filePath ?? '-');
        failures += run('shellcheck', args,
          script.filePath ? undefined : exposeQuotedPlaceholders(script.source, script.language));
      }
    }
  }
  if (failures) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
