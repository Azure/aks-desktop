// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  record,
  redact,
  WORKFLOW_PATH,
  type AcrRun,
  type Config,
  type Evidence,
  type Files,
  type WorkflowRun,
} from './acr-workflow';

const batchMeta = /[()\][%!^"`<>&|;, *?]/g;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const runIdPattern = /^[a-zA-Z0-9_-]+$/;

/**
 * Resolves a Windows command from PATH without spawning an external lookup helper.
 *
 * @param binary Executable basename.
 * @param env Environment containing PATH and PATHEXT.
 * @returns First matching executable path, or undefined.
 */
function resolveWindowsExecutable(
  binary: string,
  env: NodeJS.ProcessEnv
): string | undefined {
  if (path.win32.isAbsolute(binary) || binary.includes('\\') || binary.includes('/')) {
    return existsSync(binary) ? binary : undefined;
  }
  const environmentValue = (name: string) => {
    const entry = Object.entries(env).find(
      ([candidate]) => candidate.toLowerCase() === name.toLowerCase()
    );
    return entry?.[1];
  };
  const extensions = path.win32.extname(binary)
    ? ['']
    : (environmentValue('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .filter(Boolean);
  const pathValue = environmentValue('PATH') ?? '';
  const delimiter = process.platform === 'win32' ? ';' : path.delimiter;
  for (const rawDirectory of pathValue.split(delimiter).filter(Boolean)) {
    const trimmed = rawDirectory.trim();
    const directory =
      trimmed.length >= 2 &&
      trimmed.startsWith('"') &&
      trimmed.endsWith('"')
        ? trimmed.slice(1, -1)
        : trimmed;
    for (const extension of extensions) {
      const candidate = path.join(directory, `${binary}${extension}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function batchArgument(value: string): string {
  assert.doesNotMatch(
    value,
    /[\r\n\0]/,
    'Windows batch arguments cannot contain line breaks or NUL'
  );
  let escaped = `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
  for (let level = 0; level < 2; level++) {
    escaped = escaped.replace(batchMeta, '^$&');
  }
  return escaped;
}

/**
 * Injectable CLI boundary; rejects on command failure and resolves to captured stdout.
 * @param binary Executable name.
 * @param args Argument vector; Windows Azure batch shims use escaped cmd.exe arguments.
 * @param input Optional text written to stdin.
 * @returns Command stdout.
 */
export type Command = (binary: string, args: string[], input?: string) => Promise<string>;

/** A known controller access shortfall that may skip live tests before any mutations. */
export class LiveTestPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiveTestPermissionError';
  }
}

/** A registry explicitly reported that the requested manifest or repository does not exist. */
export class RegistryArtifactNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryArtifactNotFoundError';
  }
}

/**
 * Runs a CLI with a one-minute deadline and withholds output from failure messages.
 * Windows Azure termination additionally allows up to five seconds for process-tree cleanup.
 * @param binary Executable name.
 * @param args Argument vector; only Windows Azure batch shims may require cmd.exe.
 * @param input Optional text written to stdin.
 * @returns Captured stdout, limited to a 16 MiB buffer.
 * @throws If execution, stdin, timeout or output-buffer handling fails.
 */
export const command: Command = (binary, args, input) =>
  new Promise((resolve, reject) => {
    const failure = (code: string | number = 'unknown', diagnostic = '') => {
      const message = `${binary} ${
        args[0] ?? ''
      } failed (code ${code}). Check authentication, permissions, network and tool availability; command output withheld to protect credentials.`;
      const denied =
        ['gh', 'az'].includes(binary) &&
        typeof code === 'number' &&
        !/rate limit|secondary rate|abuse detection/i.test(diagnostic) &&
        /HTTP (401|403)\b|\((AuthorizationFailed|AuthorizationPermissionMismatch|Forbidden|Unauthorized|InvalidAuthenticationToken)\)|not logged into any GitHub hosts|Please run:?\s+['"]?(az login|gh auth login)/i.test(
          diagnostic
        );
      // Azure CLI maps registry HTTP 404 responses to resource-not-found exit code 3.
      const missingArtifact =
        binary === 'az' &&
        args[0] === 'acr' &&
        args[1] === 'repository' &&
        ['show', 'delete'].includes(args[2]) &&
        args.includes('--image') &&
        typeof code === 'number' &&
        !/HTTP (408|429|5\d\d)\b|timed? out|timeout|rate limit/i.test(diagnostic) &&
        (code === 3 ||
          /\b(MANIFEST_UNKNOWN|NAME_UNKNOWN)\b|The requested data does not exist\.|The specified (manifest|tag|repository) does not exist/i.test(
            diagnostic
          ));
      reject(
        denied
          ? new LiveTestPermissionError(
              `${message} Authenticate with the required controller access.`
            )
          : missingArtifact
          ? new RegistryArtifactNotFoundError(message)
          : new Error(message)
      );
    };
    const env = { ...process.env, GH_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' };
    if (process.platform === 'win32' && binary === 'az') {
      const deadline = Date.now() + 60_000;
      const system32 = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
      let executable = process.env.SystemRoot
        ? resolveWindowsExecutable(binary, env)
        : undefined;
      if (!executable) {
        const lookup = spawnSync(path.win32.join(system32, 'where.exe'), [binary], {
          env,
          encoding: 'utf8',
          timeout: 5000,
          windowsHide: true,
        });
        if (!lookup.error && lookup.status === 0) {
          executable = lookup.stdout.trim().split(/\r?\n/)[0] || undefined;
        }
      }
      if (!executable) {
        failure('ENOENT');
        return;
      }
      const batch = /\.(cmd|bat)$/i.test(executable);
      assert.ok(
        batch || /\.(exe|com)$/i.test(executable),
        'Azure CLI resolved to an unsupported Windows entry point'
      );
      // Arguments pass through cmd.exe and then the batch wrapper's %* expansion.
      const argv = batch
        ? [
            '/d',
            '/s',
            '/v:off',
            '/c',
            `"${executable.replace(batchMeta, '^$&')} ${args.map(batchArgument).join(' ')}"`,
          ]
        : args;
      const child = spawn(batch ? path.win32.join(system32, 'cmd.exe') : executable, argv, {
        env,
        windowsHide: true,
        stdio: 'pipe',
        windowsVerbatimArguments: batch,
      });
      const chunks: Buffer[] = [];
      let diagnostic = '';
      let size = 0;
      let settled = false;
      const finish = (code?: string | number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === undefined) resolve(Buffer.concat(chunks).toString('utf8'));
        else failure(code, diagnostic);
      };
      const stop = (reason: string) => {
        if (settled) return;
        // Do not wait for close: descendants can retain inherited output pipes.
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (child.pid) {
          const cleanup = spawnSync(
            path.win32.join(system32, 'taskkill.exe'),
            ['/pid', String(child.pid), '/T', '/F'],
            { timeout: 5000, windowsHide: true, stdio: 'ignore' }
          );
          if (cleanup.error || cleanup.status !== 0) {
            reason += '; owned Windows process-tree cleanup could not be confirmed';
          }
        } else {
          child.kill();
        }
        finish(reason);
      };
      const timer = setTimeout(() => stop('ETIMEDOUT'), Math.max(0, deadline - Date.now()));
      child.stdout?.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) {
          stop('ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
        } else {
          chunks.push(chunk);
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        diagnostic = (diagnostic + chunk.toString('utf8')).slice(-8192);
      });
      child.once('error', (error: NodeJS.ErrnoException) => finish(error.code ?? 'unknown'));
      child.once('close', (code, signal) => {
        if (code === 0) finish();
        else finish(code ?? signal ?? 'unknown');
      });
      child.stdin?.on('error', () => stop('EPIPE'));
      child.stdin?.end(input);
      return;
    }
    const child = execFile(
      binary,
      args,
      {
        encoding: 'utf8',
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        env,
      },
      (error, stdout, stderr) => {
        if (error) {
          failure(
            error.code ?? error.signal ?? 'unknown',
            `${stderr ?? ''}\n${stdout}`.slice(-8192)
          );
        } else {
          resolve(stdout);
        }
      }
    );
    child.stdin?.on('error', reject);
    child.stdin?.end(input);
  });

function text(value: unknown, label: string): string {
  assert.equal(typeof value, 'string', `Invalid ${label}`);
  return value as string;
}
function list(value: unknown, label: string): unknown[] {
  assert.ok(Array.isArray(value), `Invalid ${label}`);
  return value;
}
function number(value: unknown, label: string): number {
  assert.equal(typeof value, 'number', `Invalid ${label}`);
  return value as number;
}
function nullableText(value: unknown, label: string): string | null {
  return value === null ? null : text(value, label);
}

function requireAzurePermissions(value: unknown, abac: boolean): void {
  const permissions = list(record(value, 'Azure permissions').value, 'Azure permissions').map(
    value => {
      const permission = record(value, 'Azure permission');
      const strings = (key: string) =>
        list(permission[key] ?? [], key).map(value => text(value, key));
      return {
        actions: strings('actions'),
        notActions: strings('notActions'),
        dataActions: strings('dataActions'),
        notDataActions: strings('notDataActions'),
      };
    }
  );
  const matches = (patterns: string[], action: string) =>
    patterns.some(pattern =>
      new RegExp(
        `^${pattern
          .split('*')
          .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*')}$`,
        'i'
      ).test(action)
    );
  const granted = (action: string, data = false) =>
    permissions.some(
      permission =>
        matches(data ? permission.dataActions : permission.actions, action) &&
        !matches(data ? permission.notDataActions : permission.notActions, action)
    );
  const registry = 'Microsoft.ContainerRegistry/registries/';
  const required = ['read', 'runs/read', 'runs/listLogSasUrl/action', 'runs/cancel/action'];
  const images = abac
    ? [
        'repositories/metadata/read',
        'repositories/content/read',
        'repositories/metadata/delete',
        'repositories/content/delete',
      ]
    : ['pull/read', 'artifacts/delete'];
  const missing = [
    ...required.filter(action => !granted(registry + action)),
    ...images.filter(action => !granted(registry + action, abac)),
  ];
  if (missing.length) {
    throw new LiveTestPermissionError(
      `Azure controller lacks required ACR permissions: ${missing.join(', ')}. ` +
        'Use an approved controller with run read/log/cancel and test-image read/delete access.'
    );
  }
}

/**
 * Validates an ARM ACR run response and extracts correlation/output-image evidence.
 * @param value Untrusted ACR run response.
 * @returns Run ID, status and output-image repository/tag pairs; missing images become an empty list.
 * @throws If required response fields have unexpected shapes or types.
 */
export function parseAcrRun(value: unknown): AcrRun {
  const run = record(value, 'ACR run');
  const properties = record(run.properties, 'ACR run properties');
  const identifier = text(properties.runId, 'ACR run ID');
  assert.match(identifier, runIdPattern, 'Invalid ACR run ID');
  return {
    id: identifier,
    status: text(properties.status, 'ACR run status'),
    images: list(properties.outputImages ?? [], 'ACR output images').map(value => {
      const image = record(value, 'ACR output image');
      const digest = image.digest == null ? undefined : text(image.digest, 'output image digest');
      if (digest !== undefined) assert.match(digest, digestPattern, 'Invalid output image digest');
      return {
        repository: text(image.repository, 'image repository'),
        tag: text(image.tag, 'image tag'),
        ...(digest === undefined ? {} : { digest }),
      };
    }),
  };
}

function parseWorkflowRun(value: unknown): WorkflowRun {
  const run = record(value, 'workflow run');
  return {
    id: number(run.id, 'GitHub run ID'),
    sha: text(run.head_sha, 'fixture SHA'),
    status: text(run.status, 'GitHub status'),
    conclusion: nullableText(run.conclusion, 'GitHub conclusion'),
    url: text(run.html_url, 'GitHub run URL'),
  };
}

/**
 * Creates sandbox-scoped GitHub/ACR adapters; constructing them performs no remote operations.
 * Resources are owner-provisioned: no implicit branch/registry deletion occurs. Cancellation
 * and image deletion are explicit operations. Methods reject on CLI/API or response-validation errors.
 *
 * @param config Validated sandbox repository, existing branch and exclusive test registry.
 * @param outputDir Local directory for evidence.json and optional redacted acr.log.
 * @param execute Injectable CLI runner; defaults to the bounded real-command implementation.
 * @returns Remote read/write, cancellation, image cleanup and local evidence operations.
 */
export function createServices(config: Config, outputDir: string, execute: Command = command) {
  const repo = `repos/${config.repository}`;
  const arm = `https://management.azure.com${config.registryId}`;
  const registryPath = new URL(arm).pathname.toLowerCase();
  const apiVersion = '2019-04-01';
  const armUrl = (suffix: string) => `${arm}/${suffix}?api-version=${apiVersion}`;
  const github = async (endpoint: string, method = 'GET', body?: unknown): Promise<unknown> => {
    const output = await execute(
      'gh',
      ['api', endpoint, '--method', method, ...(body === undefined ? [] : ['--input', '-'])],
      body === undefined ? undefined : JSON.stringify(body)
    );
    return output.trim() ? JSON.parse(output) : undefined;
  };
  const azure = async (url: string, method = 'GET'): Promise<unknown> => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://management.azure.com');
    assert.ok(target.pathname.toLowerCase().startsWith(`${registryPath}/`));
    const output = await execute('az', [
      'rest',
      '--method',
      method,
      '--url',
      target.href,
      '--only-show-errors',
      '--output',
      'json',
    ]);
    return output.trim() ? JSON.parse(output) : undefined;
  };
  const branchPath = `git/refs/heads/${config.branch.split('/').map(encodeURIComponent).join('/')}`;
  const assertImage = (image: string) => {
    assert.match(image, /^rest29-[a-z0-9-]+:[0-9a-f]{40}$/, 'Refusing non-E2E image mutation');
  };
  const imageMetadata = async (image: string): Promise<Record<string, unknown> | undefined> => {
    try {
      return record(
        JSON.parse(
          await execute('az', [
            'acr',
            'repository',
            'show',
            '--name',
            config.registryName,
            '--subscription',
            config.registryId.split('/')[2],
            '--image',
            image,
            '--only-show-errors',
            '--output',
            'json',
          ])
        ),
        'registry image'
      );
    } catch (error) {
      if (!(error instanceof RegistryArtifactNotFoundError)) throw error;
      return undefined;
    }
  };
  return {
    /**
     * Checks controller access, the sandbox branch/workflow, and registry public-network setting.
     * @returns Resolves when all prerequisites pass; performs no remote writes.
     * @throws LiveTestPermissionError for known controller permission shortfalls. Other invalid
     * configuration, response-validation and transport errors remain failures.
     */
    preflight: async () => {
      const metadata = record(await github(repo), 'repository');
      const defaultBranch = text(metadata.default_branch, 'default branch');
      assert.notEqual(config.branch, defaultBranch, 'Never publish fixtures to the default branch');
      const permissions = record(metadata.permissions, 'repository permissions');
      if (permissions.push !== true) {
        assert.equal(permissions.push, false, 'Invalid repository Write permission');
        throw new LiveTestPermissionError(
          `GitHub controller needs Write access to ${config.repository}; repository Admin is not required.`
        );
      }
      await github(`${repo}/actions/secrets?per_page=1`);
      await github(`${repo}/git/ref/heads/${config.branch}`);
      // Dispatch discovery requires a workflow file on the default branch, installed by its owner.
      await github(`${repo}/contents/${WORKFLOW_PATH}?ref=${encodeURIComponent(defaultBranch)}`);
      const workflow = record(
        await github(`${repo}/actions/workflows/aksd-acr-e2e.yml`),
        'registered workflow'
      );
      assert.equal(workflow.state, 'active', 'The sandbox dispatch workflow must be active');
      const registry = record(
        await execute('az', [
          'acr',
          'show',
          '--name',
          config.registryName,
          '--resource-group',
          config.registryId.split('/')[4],
          '--subscription',
          config.registryId.split('/')[2],
          '--only-show-errors',
          '--output',
          'json',
        ]).then(JSON.parse),
        'registry'
      );
      assert.equal(registry.loginServer, config.loginServer, 'Registry login server mismatch');
      assert.notEqual(
        registry.publicNetworkAccess,
        'Disabled',
        'Use a registry reachable from GitHub-hosted runners'
      );
      requireAzurePermissions(
        await azure(`${arm}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`),
        registry.roleAssignmentMode === 'AbacRepositoryPermissions'
      );
    },
    /**
     * Commits fixtures and advances the existing branch without force; does not dispatch a workflow.
     * @param files Repository-relative text files, including the generated workflow.
     * @returns Published fixture commit SHA.
     * @throws If paths are unsafe, the workflow is missing, the branch changes concurrently or an API
     * call fails. Created trees/commits are not rolled back after failure.
     */
    publish: async (files: Files) => {
      const entries = Object.entries(files);
      assert.ok(
        entries.some(([file]) => file === WORKFLOW_PATH),
        'Missing generated workflow'
      );
      for (const [file] of entries) {
        assert.ok(!file.startsWith('/') && !file.split('/').includes('..'), 'Unsafe fixture path');
      }
      const ref = record(await github(`${repo}/git/ref/heads/${config.branch}`), 'fixture branch');
      const parent = text(record(ref.object, 'branch object').sha, 'parent SHA');
      const commit = record(await github(`${repo}/git/commits/${parent}`), 'parent commit');
      const tree = record(
        await github(`${repo}/git/trees`, 'POST', {
          base_tree: text(record(commit.tree, 'base tree').sha, 'base tree SHA'),
          tree: entries.map(([file, content]) => ({
            path: file,
            mode: '100644',
            type: 'blob',
            content,
          })),
        }),
        'new tree'
      );
      const created = record(
        await github(`${repo}/git/commits`, 'POST', {
          message: 'test: Generated ACR Tasks E2E fixture',
          tree: text(tree.sha, 'new tree SHA'),
          parents: [parent],
        }),
        'fixture commit'
      );
      const sha = text(created.sha, 'fixture SHA');
      const current = record(
        await github(`${repo}/git/ref/heads/${config.branch}`),
        'current branch'
      );
      assert.equal(
        record(current.object, 'current branch object').sha,
        parent,
        'Sandbox branch changed concurrently'
      );
      await github(`${repo}/${branchPath}`, 'PATCH', { sha, force: false });
      return sha;
    },
    /**
     * Requests workflow dispatch on the configured branch; acceptance may precede run visibility.
     * @returns Resolves when the dispatch request succeeds, not when the workflow finishes.
     */
    dispatch: async () => {
      await github(`${repo}/actions/workflows/aksd-acr-e2e.yml/dispatches`, 'POST', {
        ref: config.branch,
      });
    },
    /**
     * Finds a dispatch run by fixture SHA on the configured branch.
     * @param sha Published fixture commit SHA.
     * @returns The sole matching run among the first 100 results, or undefined if not yet visible.
     * @throws If multiple matching runs make correlation ambiguous, or the API read fails.
     */
    findWorkflow: async (sha: string): Promise<WorkflowRun | undefined> => {
      const response = record(
        await github(
          `${repo}/actions/workflows/aksd-acr-e2e.yml/runs?event=workflow_dispatch&head_sha=${sha}&branch=${encodeURIComponent(
            config.branch
          )}&per_page=100`
        ),
        'workflow runs'
      );
      const runs = list(response.workflow_runs, 'workflow runs')
        .map(parseWorkflowRun)
        .filter(run => run.sha === sha);
      assert.ok(runs.length <= 1, 'Multiple workflows found for the fixture SHA');
      return runs[0];
    },
    /**
     * Reads a GitHub workflow run snapshot.
     * @param id GitHub Actions run ID.
     * @returns Current status, conclusion and fixture-correlation metadata.
     */
    workflow: async (id: number) => {
      const run = parseWorkflowRun(await github(`${repo}/actions/runs/${id}`));
      assert.equal(run.id, id, 'GitHub run identity mismatch');
      return run;
    },
    /**
     * Reads job outcomes for the build/deployment gate checks.
     * @param id GitHub Actions run ID.
     * @returns Job display names and nullable conclusions.
     * @throws If the workflow has more than 100 jobs or the response cannot be read/validated.
     */
    jobs: async (id: number) => {
      const response = record(await github(`${repo}/actions/runs/${id}/jobs?per_page=100`), 'jobs');
      assert.ok(number(response.total_count, 'job count') <= 100, 'Too many jobs for this fixture');
      return list(response.jobs, 'jobs').map(value => {
        const job = record(value, 'job');
        return {
          name: text(job.name, 'job name'),
          conclusion: nullableText(job.conclusion, 'job conclusion'),
          steps: list(job.steps, 'job steps').map(value =>
            text(record(value, 'job step').name, 'step name')
          ),
        };
      });
    },
    /**
     * Reads the configured registry's paginated run history for exclusive-registry correlation.
     * @returns All run snapshots in up to 20 pages.
     * @throws If pagination exceeds the limit, leaves the registry's ARM scope or a read fails.
     */
    runs: async () => {
      const runs: AcrRun[] = [];
      let url: string | undefined = armUrl('runs');
      for (let page = 0; url; page++) {
        assert.ok(page < 20, 'Too many run-history pages; use a dedicated test registry');
        const response = record(await azure(url), 'ACR run list');
        runs.push(...list(response.value, 'ACR runs').map(parseAcrRun));
        url = response.nextLink ? text(response.nextLink, 'ACR nextLink') : undefined;
      }
      return runs;
    },
    /**
     * Reads a single ACR run snapshot.
     * @param id Registry-local ACR run ID.
     * @returns Current run status and reported output images.
     */
    run: async (id: string) => {
      assert.match(id, runIdPattern, 'Invalid ACR run ID');
      const run = parseAcrRun(await azure(armUrl(`runs/${encodeURIComponent(id)}`)));
      assert.equal(run.id, id, 'ACR run identity mismatch');
      return run;
    },
    /**
     * Requests GitHub cancellation without waiting for completion or deleting cloud resources.
     * @param id GitHub Actions run ID.
     * @param fixtureSha Exact fixture commit owned by this scenario.
     * @returns Resolves after cancellation is requested or the verified run is already completed.
     */
    cancelWorkflow: async (id: number, fixtureSha: string) => {
      assert.ok(Number.isSafeInteger(id) && id > 0, 'Invalid GitHub run ID');
      assert.match(fixtureSha, /^[0-9a-f]{40}$/, 'Invalid fixture SHA');
      const run = record(
        await github(`${repo}/actions/runs/${id}`),
        'workflow cancellation target'
      );
      assert.equal(run.id, id, 'Refusing cancellation of another run ID');
      assert.equal(run.head_sha, fixtureSha, 'Refusing cancellation of another fixture');
      assert.equal(run.head_branch, config.branch, 'Refusing cancellation on another branch');
      assert.equal(run.path, WORKFLOW_PATH, 'Refusing cancellation of another workflow');
      assert.equal(run.event, 'workflow_dispatch', 'Refusing cancellation of a non-test event');
      if (text(run.status, 'workflow status') === 'completed') {
        console.log(`[ACR cleanup] Workflow ${id} already completed; no cancellation requested`);
        return;
      }
      await github(`${repo}/actions/runs/${id}/cancel`, 'POST');
    },
    /**
     * Requests ACR cancellation without waiting for a terminal status or deleting images.
     * @param id Registry-local ACR run ID.
     * @returns Resolves when the cancellation request succeeds.
     */
    cancelAcr: async (id: string) => {
      assert.match(id, runIdPattern, 'Invalid ACR run ID');
      await azure(armUrl(`runs/${encodeURIComponent(id)}/cancel`), 'POST');
    },
    /**
     * Downloads a build log through an ACR-issued HTTPS Blob SAS URL without redirects.
     * @param id Registry-local ACR run ID.
     * @returns Raw log text; callers must redact it before persisting or displaying it.
     * @throws If the URL is invalid, the download fails/times out or the log reaches its size limit.
     */
    logs: async (id: string) => {
      assert.match(id, runIdPattern, 'Invalid ACR run ID');
      const response = record(
        await azure(armUrl(`runs/${encodeURIComponent(id)}/listLogSasUrl`), 'POST'),
        'log URL response'
      );
      const url = new URL(text(response.logLink, 'log link'));
      assert.ok(
        url.protocol === 'https:' && url.hostname.endsWith('.blob.core.windows.net'),
        'Unexpected ACR log host'
      );
      const result = await fetch(url, {
        signal: AbortSignal.timeout(30_000),
        redirect: 'error',
      });
      assert.ok(result.ok, `ACR log download returned HTTP ${result.status}`);
      const logs = await result.text();
      assert.ok(logs.length < 5 * 1024 * 1024, 'Unexpectedly large fixture log');
      return logs;
    },
    /**
     * Verifies that an E2E image has a SHA-256 digest in the configured registry.
     * @param image Scenario-owned `rest29-...:<40-character fixture SHA>` image reference.
     * @param expectedDigest Optional immutable digest reported by the scenario's ACR run.
     * @returns Resolves when registry metadata contains a valid digest; does not pull the image.
     * @throws If the image is not an E2E reference or the metadata lookup/digest check fails.
     */
    verifyImage: async (image: string, expectedDigest?: string) => {
      assertImage(image);
      const metadata = await imageMetadata(image);
      assert.ok(metadata, 'Expected fixture image is missing');
      assert.match(text(metadata.digest, 'image digest'), digestPattern, 'Invalid image digest');
      if (expectedDigest !== undefined) {
        assert.match(expectedDigest, digestPattern, 'Invalid expected image digest');
        assert.equal(metadata.digest, expectedDigest, 'Fixture image tag changed');
      }
    },
    /**
     * Deletes only the run-reported digest, refusing shared aliases and verifying its absence.
     * @param image Scenario-owned `rest29-...:<40-character fixture SHA>` image reference.
     * @param expectedDigest Immutable digest reported by the scenario's ACR run.
     * @returns Resolves after the owned digest and tag are verified absent; the registry remains.
     * @throws If ownership is ambiguous, other tags share the digest, or verification fails.
     */
    deleteImage: async (image: string, expectedDigest: string) => {
      assertImage(image);
      assert.match(expectedDigest, digestPattern, 'Invalid owned image digest');
      const [repository, tag] = image.split(':');
      const target = `${repository}@${expectedDigest}`;
      const metadata = await imageMetadata(target);
      if (metadata) {
        assert.equal(metadata.digest, expectedDigest, 'Owned image digest mismatch');
        const tags = list(metadata.tags, 'image tags').map(value => text(value, 'image tag'));
        assert.ok(
          tags.every(value => value === tag),
          'Refusing deletion of a manifest with other tags'
        );
        const tagged = await imageMetadata(image);
        assert.ok(
          !tagged || tagged.digest === expectedDigest,
          'Fixture tag changed; refusing deletion'
        );
        try {
          await execute('az', [
            'acr',
            'repository',
            'delete',
            '--name',
            config.registryName,
            '--subscription',
            config.registryId.split('/')[2],
            '--image',
            target,
            '--yes',
            '--only-show-errors',
          ]);
        } catch (error) {
          if (!(error instanceof RegistryArtifactNotFoundError)) throw error;
        }
      }
      assert.equal(
        await imageMetadata(target),
        undefined,
        'Owned image digest remains after cleanup'
      );
      assert.equal(await imageMetadata(image), undefined, 'Fixture image tag remains or changed');
      console.log(`[ACR cleanup] Verified owned image absent: ${image}`);
    },
    /**
     * Writes local evidence and, when supplied, a redacted log; performs no cloud cleanup.
     * @param evidence Snapshot serialized as supplied; error fields must already be redacted.
     * @param logs Optional raw log text to redact and write as acr.log.
     * @returns Resolves after evidence.json and any supplied log have been written.
     */
    save: async (evidence: Evidence, logs?: string) => {
      await fs.mkdir(outputDir, { recursive: true });
      await fs.writeFile(
        path.join(outputDir, 'evidence.json'),
        JSON.stringify(evidence, null, 2) + '\n'
      );
      if (logs !== undefined) await fs.writeFile(path.join(outputDir, 'acr.log'), redact(logs));
    },
  };
}

/**
 * Runs local actionlint against the generated fixture workflow with shellcheck disabled.
 * @param files Fixture map containing `WORKFLOW_PATH`.
 * @param execute Injectable CLI runner; defaults to the bounded real-command implementation.
 * @returns Resolves when actionlint accepts the workflow.
 * @throws If actionlint is unavailable, rejects the workflow or command execution fails.
 */
export async function validateWorkflow(files: Files, execute: Command = command): Promise<void> {
  await execute('actionlint', ['-shellcheck=', '-'], files[WORKFLOW_PATH]);
}
