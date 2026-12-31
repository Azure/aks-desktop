// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const script = path.join(__dirname, 'windows-ci.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "windows npm space & quote'-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const temp = path.join(root, "agent temp & quote'");
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ packageManager: 'npm@12.2.3' }));
  const toolDir = path.join(root, '.config', 'npm');
  fs.mkdirSync(toolDir, { recursive: true });
  for (const file of ['package.json', 'package-lock.json']) {
    fs.copyFileSync(path.join(__dirname, '..', '.config', 'npm', file), path.join(toolDir, file));
  }
  const trace = path.join(root, 'calls.jsonl');
  const cli = path.join(root, 'bundled npm-cli.cjs');
  // External npm boundary only: use real child processes, paths and files, but
  // never download packages or build an installer during these tests.
  const pinned = `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    fs.appendFileSync(process.env.TRACE, JSON.stringify({
      phase: 'pinned',
      args,
      cli: process.argv[1],
      lifecycleCli: process.env.npm_execpath,
      jobToken: Object.keys(process.env).find(name => process.env[name].includes('job-secret')),
      broker: process.env.AKSD_ESRP_BROKER_URL,
      brokerToken: process.env.AKSD_ESRP_BROKER_TOKEN,
      signingCli: process.env.AKSD_ESRP_CLI_DLL_PATH,
    }) + '\\n');
    if (process.env.FAIL_AT === (args[1] || args[0])) process.exit(23);
    if (args[0] === '--version') console.log(process.env.FAKE_VERSION || '12.2.3');
    if (process.env.NESTED_NPM && args[0] === 'run') {
      const nested = require('node:child_process').spawnSync('npm --version', { shell: true, encoding: 'utf8' });
      if (nested.status !== 0) process.exit(nested.status || 1);
      require('node:assert/strict').equal(nested.stdout.trim(), '12.2.3');
    }
  `;
  fs.writeFileSync(cli, `
    const fs = require('node:fs'), path = require('node:path');
    const args = process.argv.slice(2);
    const root = args[args.indexOf('--prefix') + 1];
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    fs.appendFileSync(process.env.TRACE, JSON.stringify({
      phase: 'bootstrap',
      args,
      manifest,
      lock,
      jobToken: Object.keys(process.env).find(name => process.env[name].includes('job-secret')),
      signingCli: process.env.AKSD_ESRP_CLI_DLL_PATH,
    }) + '\\n');
    if (process.env.FAIL_AT === 'bootstrap') process.exit(23);
    const target = path.join(args[args.indexOf('--prefix') + 1], 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (!process.env.MISSING_CLI) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, ${JSON.stringify(pinned)});
      const bin = path.join(args[args.indexOf('--prefix') + 1], 'node_modules', '.bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\\nexec "' + process.execPath + '" "' + target + '" "$@"\\n', { mode: 0o755 });
      fs.writeFileSync(path.join(bin, 'npm.cmd'), '@"' + process.execPath + '" "' + target + '" %*\\r\\n');
    }
  `);
  // Any accidental dispatch through a PATH-resolved npm shim must fail.
  const poison = path.join(root, 'poison-bin');
  fs.mkdirSync(poison);
  fs.writeFileSync(path.join(poison, 'npm'), '#!/bin/sh\nexit 77\n', { mode: 0o755 });
  fs.writeFileSync(path.join(poison, 'npm.cmd'), '@exit /b 77\r\n');
  function run(overrides = {}, preload) {
    const result = spawnSync(process.execPath, [...(preload ? ['--require', preload] : []), script], { cwd: root, encoding: 'utf8', env: {
      ...process.env, PATH: poison, npm_execpath: cli, AGENT_TEMPDIRECTORY: temp, TRACE: trace, ...overrides,
    } });
    const calls = fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) : [];
    return { ...result, calls };
  }
  return { root, temp, run };
}

test('uses native paths and the verified CLI for install, build and distribution checks without PATH shims', t => {
  const { run, temp } = fixture(t);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const [install, version, ...commands] = result.calls;
  assert.equal(install.phase, 'bootstrap');
  assert.deepEqual(install.args.slice(0, 2), ['ci', '--prefix']);
  assert.equal(path.dirname(install.args[2]), temp);
  assert.deepEqual(install.args.slice(3), ['--ignore-scripts', '--no-audit', '--no-fund']);
  for (const [file, contents] of [['package.json', install.manifest], ['package-lock.json', install.lock]]) {
    assert.deepEqual(contents, JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.config', 'npm', file), 'utf8')));
  }
  assert.deepEqual(version.args, ['--version']);
  assert.deepEqual(commands.map(c => c.args), [
    ['ci'],
    ['run', 'build:win-ci'],
    ['run', 'test:distribution'],
    ['run', 'build:win:arm64', '--', '--reuse-prepared-assets'],
    ['run', 'test:post-build'],
  ]);
  const installedCli = path.join(install.args[2], 'node_modules', 'npm', 'bin', 'npm-cli.js');
  for (const call of [version, ...commands]) {
    assert.equal(call.cli, installedCli);
    assert.equal(call.lifecycleCli, installedCli);
  }
  assert.deepEqual(fs.readdirSync(temp), []);
});

for (const phase of ['bootstrap', 'ci', 'build:win-ci', 'test:distribution', 'build:win:arm64', 'test:post-build']) {
  test(`preserves failure status and stops subsequent commands when ${phase} fails`, t => {
    const { run, temp } = fixture(t);
    const result = run({ FAIL_AT: phase });
    assert.equal(result.status, 23, result.stderr);
    const last = result.calls.at(-1);
    assert.equal(phase === 'bootstrap' ? last.phase : (last.args[1] || last.args[0]), phase);
    assert.deepEqual(fs.readdirSync(temp), []);
  });
}

for (const [name, env, error] of [
  ['missing installed CLI', { MISSING_CLI: '1' }, /npm-cli\.js/],
  ['wrong installed version', { FAKE_VERSION: '0.0.0' }, /12\.2\.3/],
]) {
  test(`rejects ${name} before npm ci`, t => {
    const { run, temp } = fixture(t);
    const result = run(env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
    assert.ok(result.calls.every(call => call.phase !== 'pinned' || !call.args.includes('ci')));
    assert.deepEqual(fs.readdirSync(temp), []);
  });
}

test('nested bare npm commands resolve the pinned CLI rather than the original PATH', t => {
  const { run } = fixture(t);
  const result = run({ NESTED_NPM: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.filter(c => c.args[0] === '--version').length, 5);
});

// Every variable that can hold the job token. Names are case-insensitive on Windows.
const jobToken = {
  SYSTEM_ACCESSTOKEN: 'job-secret',
  Endpoint_Auth_SystemVssConnection: '{"parameters":{"AccessToken":"job-secret"}}',
  ENDPOINT_AUTH_PARAMETER_SYSTEMVSSCONNECTION_ACCESSTOKEN: 'job-secret',
};

// A complete signing setup, in which only the Azure DevOps response is simulated.
function signingSetup(root, response = { status: 200, body: { value: [{ id: 'connection' }] } }) {
  const tools = {
    AKSD_ESRP_DOTNET_PATH: path.join(root, 'dotnet.exe'),
    AKSD_ESRP_CLI_DLL_PATH: path.join(root, 'esrpcli.dll'),
  };
  for (const file of Object.values(tools)) fs.writeFileSync(file, 'fixture');
  const preload = path.join(root, 'azure-devops.cjs');
  fs.writeFileSync(preload, `
    const response = ${JSON.stringify(response)};
    globalThis.fetch = async () => ({ ...response, json: async () => response.body });
  `);
  return {
    preload,
    env: {
      ...tools,
      ...jobToken,
      AKSD_ESRP_REQUIRED: 'true',
      AKSD_ESRP_SERVICE_CONNECTION: 'ESRP',
      AKSD_ESRP_APP_REGISTRATION_CLIENT_ID: 'app-client',
      AKSD_ESRP_TENANT_ID: 'tenant',
      AKSD_ESRP_CLIENT_ID: 'esrp-client',
      AKSD_ESRP_AKV_NAME: 'vault',
      AKSD_ESRP_CERT_NAME: 'certificate',
      AKSD_ESRP_DOTNET_VERSION: '6.0.428',
      SYSTEM_COLLECTIONURI: 'https://dev.azure.com/example/',
      SYSTEM_TEAMPROJECTID: 'project',
      SYSTEM_JOBID: 'job',
      SYSTEM_PLANID: 'plan',
      SYSTEM_HOSTTYPE: 'build',
    },
  };
}

for (const [name, response, change, error] of [
  ['the service connection is not accessible', { status: 403, statusText: 'Forbidden' }, {},
    /Unable to resolve ESRP service connection \(403 Forbidden\)/],
  ['a setting is missing', undefined, { AKSD_ESRP_CERT_NAME: '' }, /Missing AKSD_ESRP_CERT_NAME/],
  ['the ESRP CLI is missing', undefined, { AKSD_ESRP_CLI_DLL_PATH: path.resolve('missing.dll') },
    /AKSD_ESRP_CLI_DLL_PATH does not exist: .*missing\.dll/],
]) {
  test(`stops before installing anything when ${name}`, t => {
    const { root, temp, run } = fixture(t);
    const { env, preload } = signingSetup(root, response);
    const result = run({ ...env, ...change }, preload);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.deepEqual(result.calls, []);
    assert.deepEqual(fs.readdirSync(temp), []);
  });
}

test('keeps the Azure job token out of bootstrap and build child environments', t => {
  const { root, run } = fixture(t);
  const { env, preload } = signingSetup(root);
  const result = run(env, preload);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.some(call => call.jobToken !== undefined), false);
  assert.equal(result.calls.some(call => call.signingCli !== undefined), false);
  const commands = result.calls.filter(call => call.phase === 'pinned');
  assert.ok(commands.length > 0);
  const packageCommands = commands.filter(
    call => call.args[0] === 'run' && call.args[1]?.startsWith('build:win')
  );
  assert.equal(packageCommands.length, 2);
  assert.equal(packageCommands.every(call => Boolean(call.brokerToken)), true);
  assert.equal(
    packageCommands.every(call => /^http:\/\/127\.0\.0\.1:\d+$/.test(call.broker)),
    true
  );
  assert.equal(
    commands
      .filter(call => !packageCommands.includes(call))
      .every(call => call.brokerToken === undefined),
    true
  );
});

test('keeps the Azure job token out of build children when signing is not required', t => {
  const { run } = fixture(t);
  const result = run({ ...jobToken, AKSD_ESRP_CLI_DLL_PATH: 'C:\\agent\\esrpcli.dll' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.some(call => call.jobToken !== undefined), false);
  assert.equal(result.calls.some(call => call.signingCli !== undefined), false);
});

test('a broker that dies after starting cannot turn a failed build into a success', t => {
  const { root, run } = fixture(t);
  const preload = path.join(root, 'dead-broker.cjs');
  fs.writeFileSync(preload, `
    const threads = require('node:worker_threads');
    threads.Worker = class extends threads.Worker {
      constructor() {
        super("require('node:worker_threads').parentPort.postMessage('http://127.0.0.1:1'); process.exit(1)", { eval: true });
        // Stay busy until the worker is gone, so that its URL and its exit arrive together.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      }
    };
  `);
  const result = run({
    AKSD_ESRP_REQUIRED: 'true',
    SYSTEM_ACCESSTOKEN: 'job-secret',
    FAIL_AT: 'build:win-ci',
  }, preload);
  assert.equal(result.status, 23, result.stderr);
});

for (const [failAt, expected] of [['ci', 23], ['', 0]]) {
  test(`cleanup failure is reported without replacing exit status ${expected}`, t => {
    const { root, run } = fixture(t);
    const preload = path.join(root, 'cleanup-denied.cjs');
    fs.writeFileSync(preload, "require('node:fs').rmSync = () => { throw Object.assign(new Error('fixture cleanup denied'), { code: 'EPERM' }); };");
    const result = run({ FAIL_AT: failAt }, preload);
    assert.equal(result.status, expected, result.stderr);
    assert.match(result.stderr, /cleanup denied/);
  });
}

test('requires an npm lifecycle CLI before creating temporary files', t => {
  const { run, temp } = fixture(t);
  const result = run({ npm_execpath: '' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /npm_execpath/);
  assert.deepEqual(result.calls, []);
  assert.deepEqual(fs.readdirSync(temp), []);
});

test('the bootstrap lock pins the root package manager by version and integrity', () => {
  const root = path.join(__dirname, '..');
  const { packageManager } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.config', 'npm', 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(root, '.config', 'npm', 'package-lock.json'), 'utf8'));
  assert.equal(`npm@${manifest.dependencies.npm}`, packageManager);
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  assert.equal(lock.packages['node_modules/npm'].version, manifest.dependencies.npm);
  assert.match(lock.packages['node_modules/npm'].integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/);
});

test('rejects a bootstrap version that differs from packageManager before installing', t => {
  const { root, run, temp } = fixture(t);
  fs.writeFileSync(path.join(root, '.config', 'npm', 'package.json'), JSON.stringify({
    dependencies: { npm: '0.0.0' },
  }));
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must match packageManager/);
  assert.deepEqual(result.calls, []);
  assert.deepEqual(fs.readdirSync(temp), []);
});

test('a missing bootstrap lockfile fails before installing and cleans up temporary files', t => {
  const { root, run, temp } = fixture(t);
  fs.unlinkSync(path.join(root, '.config', 'npm', 'package-lock.json'));
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /package-lock\.json/);
  assert.deepEqual(result.calls, []);
  assert.deepEqual(fs.readdirSync(temp), []);
});
