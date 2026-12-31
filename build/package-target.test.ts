// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { dependencyTargetMatches, writeDependencyTarget } from './dependency-target';

const { withAksToolPaths, stageAksToolEnvironment } = require('./aks-tool-environment.cjs');

for (const platform of ['darwin', 'linux', 'win32']) {
  test(`stages AKS runtime tooling and prefers verified bundled tools on ${platform}`, context => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aks runtime-')));
    context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    stageAksToolEnvironment(directory);
    const staged = path.join(directory, 'external-tools', 'aks-tool-environment.cjs');
    assert.ok(fs.readFileSync(staged).equals(fs.readFileSync(path.join(__dirname, 'aks-tool-environment.cjs'))));
    const runtime = require(staged);
    const name = platform === 'win32' ? 'az.cmd' : 'az';
    fs.writeFileSync(path.join(directory, 'external-tools', name), 'bundled CLI');
    const entry = { path: `external-tools/${name}`, sha256: createHash('sha256').update('bundled CLI').digest('hex') };
    const manifest = { 'external-tools': [{ id: 'az', platforms: { [platform]: entry } }] };
    const key = platform === 'win32' ? 'Path' : 'PATH';
    const environment = { [key]: '/shell/bin', HOME: '/home' };
    assert.deepEqual(runtime.withAksToolPaths(environment, manifest, directory, platform), {
      [key]: `${path.join(directory, 'external-tools')}${platform === 'win32' ? ';' : ':'}/shell/bin`, HOME: '/home',
    });
    assert.equal(environment[key], '/shell/bin');
    fs.writeFileSync(path.join(directory, 'external-tools', name), 'changed');
    assert.throws(() => runtime.withAksToolPaths(environment, manifest, directory, platform), /integrity mismatch/);
    entry.path = '../outside';
    assert.throws(() => runtime.withAksToolPaths(environment, manifest, directory, platform), /escapes resources/);
    entry.path = 'missing';
    assert.throws(() => runtime.withAksToolPaths(environment, manifest, directory, platform), /ENOENT/);
  });
}

test('AKS runtime accepts confined wrapper links but rejects escaped tools', { skip: process.platform === 'win32' }, context => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aks wrapper-')));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const resources = path.join(directory, 'resources');
  fs.mkdirSync(resources);
  fs.writeFileSync(path.join(resources, 'wrapper'), 'wrapper');
  fs.symlinkSync('wrapper', path.join(resources, 'az'));
  const entry = { path: 'az', sha256: createHash('sha256').update('wrapper').digest('hex') };
  const manifest = { 'external-tools': [{ id: 'az', platforms: { [process.platform]: entry } }] };
  assert.equal(withAksToolPaths({ PATH: '/shell' }, manifest, resources).PATH, `${resources}${path.delimiter}/shell`);
  fs.writeFileSync(path.join(directory, 'outside'), 'wrapper');
  fs.unlinkSync(path.join(resources, 'az'));
  fs.symlinkSync('../outside', path.join(resources, 'az'));
  assert.throws(() => withAksToolPaths({}, manifest, resources), /escapes resources/);
});

import {
  npmExecutable,
  npmInvocation,
  packageArguments,
  packageEnvironment,
  packageTarget,
  stageBackendExecutable,
  targetDependencyEnvironment,
  unpackedArguments,
  validatePackageHost,
} from './package-target';

function writeWindowsInstallerFixture(distDir: string): void {
  if (process.platform === 'win32') {
    fs.copyFileSync(path.join(__dirname, 'nsis-aslr/stubs/zlib-x86-unicode'),
      path.join(distDir, `aks-desktop-9.8.7-win-${process.arch}.exe`));
  }
}

for (const failPackaging of [false, true]) {
  test(`reports build output only after successful packaging (failure: ${failPackaging})`, t => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'build output-'));
    fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ version: '9.8.7' }));
    const previousVersion = process.env.APP_VERSION;
    process.env.APP_VERSION = 'ambient';
    t.after(() => {
      if (previousVersion === undefined) delete process.env.APP_VERSION;
      else process.env.APP_VERSION = previousVersion;
      fs.rmSync(rootDir, { recursive: true, force: true });
    });
    const sourceDir = path.join(rootDir, 'node_modules', '@headlamp-k8s', 'headlamp-source', 'source');
    const distDir = path.join(sourceDir, 'app', 'dist');
    const targetRecord = path.join(distDir, '.package-target.json');
    const target = { platform: process.platform, arch: process.arch };
    fs.mkdirSync(path.join(sourceDir, 'backend'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'backend', 'headlamp-server'), 'fixture');
    writeDependencyTarget(rootDir, target);
    let packaged = false;
    const messages: string[] = [];
    t.mock.method(console, 'log', (message: string) => {
      if (message.startsWith('\nBuild complete')) {
        assert.ok(packaged);
        assert.deepEqual(JSON.parse(fs.readFileSync(targetRecord, 'utf8')), target);
        messages.push(message);
      }
    });
    const runStep = (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => {
      assert.equal(messages.length, 0);
      if (args[1] === 'package:prepared') {
        assert.equal(env?.APP_VERSION, '9.8.7');
        assert.equal(cwd, path.join(sourceDir, 'app'));
        if (failPackaging) throw new Error('packaging failed');
        fs.mkdirSync(distDir, { recursive: true });
        writeWindowsInstallerFixture(distDir);
        packaged = true;
      }
    };
    if (failPackaging) {
      assert.throws(() => packageTarget(target, rootDir, runStep), /packaging failed/);
      assert.deepEqual(messages, []);
      assert.equal(fs.existsSync(targetRecord), false);
    } else {
      packageTarget(target, rootDir, runStep);
      assert.deepEqual(messages, [
        `\nBuild complete (${target.platform}/${target.arch}).\nOutput directory: ${path.resolve(distDir)}`,
      ]);
    }
  });
}

// Keep the generic orchestration fixtures on the host. Native Windows fixtures
// below also exercise the real post-package PE gate.
test('stages the newly built backend under the Windows packaging filename', t => {
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-backend-'));
  t.after(() => fs.rmSync(sourceDir, { recursive: true, force: true }));
  const backend = path.join(sourceDir, 'backend');
  fs.mkdirSync(backend);
  fs.writeFileSync(path.join(backend, 'headlamp-server'), 'new backend');
  fs.writeFileSync(path.join(backend, 'headlamp-server.exe'), 'stale backend');
  stageBackendExecutable(sourceDir, 'win32');
  assert.equal(fs.readFileSync(path.join(backend, 'headlamp-server.exe'), 'utf8'), 'new backend');
  fs.rmSync(path.join(backend, 'headlamp-server'));
  assert.throws(() => stageBackendExecutable(sourceDir, 'win32'), /ENOENT/);
  assert.doesNotThrow(() => stageBackendExecutable(sourceDir, 'linux'));
});

test('packages installed dependencies once and reports timestamped phase timings', t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'package timing-'));
  fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ version: '9.8.7' }));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const sourceDir = path.join(rootDir, 'node_modules', '@headlamp-k8s', 'headlamp-source', 'source');
  const appDir = path.join(sourceDir, 'app');
  fs.mkdirSync(path.join(sourceDir, 'backend'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'backend', 'headlamp-server'), 'fixture');
  writeDependencyTarget(rootDir, { platform: process.platform, arch: process.arch });

  const commands: string[] = [];
  const messages: string[] = [];
  t.mock.method(console, 'log', (message: string) => messages.push(message));
  packageTarget({ platform: process.platform, arch: process.arch }, rootDir, (args, cwd) => {
    if (args[1] === 'nsis:toolset') return; // Windows routing has its own focused matrix.
    commands.push(`${cwd === rootDir ? 'root' : cwd === sourceDir ? 'source' : 'app'}:${args.join(' ')}`);
    if (cwd === appDir && args[1] === 'package:prepared') {
      fs.mkdirSync(path.join(appDir, 'dist'), { recursive: true });
      writeWindowsInstallerFixture(path.join(appDir, 'dist'));
    }
  });

  assert.equal(commands.includes('root:run headlamp:install'), false);
  assert.deepEqual(commands, [
    'root:run headlamp:tools -- --platform=' + process.platform + ' --arch=' + process.arch,
    'root:run headlamp:manifest',
    'root:run plugin:install-releases',
    'root:run headlamp:translations',
    'root:run plugin:setup',
    'root:run headlamp:frontend-env',
    'source:run frontend:build',
    'app:run copy-icons',
    'app:run copy-plugins',
    'app:run compile-electron',
    'app:run electron:install',
    `app:run package:prepared --ignore-scripts -- ${packageArguments(process.platform, process.arch).join(' ')}`,
  ]);
  assert.match(messages.join('\n'), /\[build-timing\].+started at \d{4}-\d{2}-\d{2}T/);
  assert.match(messages.join('\n'), /\[build-timing\].+completed in \d+\.\d{3}s/);
});

test('reuses architecture-independent assets for a second package target', t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prepared package-'));
  fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ version: '9.8.7' }));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const sourceDir = path.join(rootDir, 'node_modules', '@headlamp-k8s', 'headlamp-source', 'source');
  const appDir = path.join(sourceDir, 'app');
  fs.mkdirSync(path.join(sourceDir, 'backend'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'backend', 'headlamp-server'), 'fixture');
  writeDependencyTarget(rootDir, { platform: process.platform, arch: process.arch });
  const commands: string[] = [];
  t.mock.method(console, 'log', () => undefined);

  packageTarget(
    { platform: process.platform, arch: process.arch },
    rootDir,
    (args, cwd, env) => {
      if (args[1] === 'nsis:toolset') return;
      commands.push(`${cwd === rootDir ? 'root' : cwd === sourceDir ? 'source' : 'app'}:${args.join(' ')}`);
      if (cwd === appDir && args[1] === 'package:prepared') {
        assert.equal(env?.APP_VERSION, '9.8.7');
        fs.mkdirSync(path.join(appDir, 'dist'), { recursive: true });
        writeWindowsInstallerFixture(path.join(appDir, 'dist'));
      }
    },
    { reusePreparedAssets: true }
  );

  assert.deepEqual(commands, [
    'root:run headlamp:tools -- --platform=' + process.platform + ' --arch=' + process.arch,
    'root:run headlamp:manifest',
    'app:run electron:install',
    `app:run package:prepared --ignore-scripts -- ${packageArguments(process.platform, process.arch).join(' ')}`,
  ]);
});

test('generates the product manifest for the package target architecture', t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest target-'));
  fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ version: '9.8.7' }));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const sourceDir = path.join(rootDir, 'node_modules', '@headlamp-k8s', 'headlamp-source', 'source');
  const appDir = path.join(sourceDir, 'app');
  fs.mkdirSync(path.join(sourceDir, 'backend'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'backend', 'headlamp-server'), 'fixture');
  writeDependencyTarget(rootDir, { platform: process.platform, arch: process.arch });
  t.mock.method(console, 'log', () => undefined);
  let manifestEnv: NodeJS.ProcessEnv | undefined;

  packageTarget(
    { platform: process.platform, arch: process.arch },
    rootDir,
    (args, cwd, env) => {
      if (args[1] === 'headlamp:manifest') manifestEnv = env;
      if (cwd === appDir && args[1] === 'package:prepared') {
        fs.mkdirSync(path.join(appDir, 'dist'), { recursive: true });
        writeWindowsInstallerFixture(path.join(appDir, 'dist'));
      }
    },
    { reusePreparedAssets: true }
  );

  assert.equal(manifestEnv?.npm_config_target_arch, process.arch);
  assert.equal(manifestEnv?.npm_config_arch, process.arch);
});

test('marks prepared target installs to reuse frontend dependencies', () => {
  const environment = { PATH: '/tools' };
  assert.equal(targetDependencyEnvironment(environment), environment);
  assert.deepEqual(targetDependencyEnvironment(environment, true), {
    PATH: '/tools',
    HEADLAMP_SKIP_INSTALL_FRONTEND: 'true',
  });
});

test('assembles an unpacked app without running distributable packaging', t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unpacked app-'));
  fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ version: '9.8.7' }));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const sourceDir = path.join(rootDir, 'node_modules', '@headlamp-k8s', 'headlamp-source', 'source');
  const appDir = path.join(sourceDir, 'app');
  fs.mkdirSync(path.join(sourceDir, 'backend'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'backend', 'headlamp-server'), 'fixture');
  writeDependencyTarget(rootDir, { platform: process.platform, arch: process.arch });
  const commands: string[] = [];
  t.mock.method(console, 'log', () => undefined);

  packageTarget(
    { platform: process.platform, arch: process.arch },
    rootDir,
    (args, cwd, env) => {
      commands.push(`${cwd === appDir ? 'app' : 'other'}:${args.join(' ')}`);
      if (cwd === appDir && args[1] === 'package:prepared') {
        assert.equal(env?.APP_VERSION, '9.8.7');
        fs.mkdirSync(path.join(appDir, 'dist'), { recursive: true });
      }
    },
    { unpacked: true }
  );

  assert.ok(commands.includes(
    `app:run package:prepared --ignore-scripts -- --dir ${unpackedArguments(process.platform, process.arch).join(' ')}`
  ));
  assert.equal(commands.filter(command => /^app:run (package|build)/.test(command)).length, 1);
});

test('maps each supported target to one Electron Builder architecture', () => {
  assert.deepEqual(packageArguments('linux', 'x64'), ['--linux', 'AppImage', 'deb', 'tar.gz', '--x64']);
  assert.deepEqual(packageArguments('linux', 'arm64'), [
    '--linux',
    'deb',
    'tar.gz',
    '--arm64',
  ]);
  assert.deepEqual(packageArguments('darwin', 'x64'), ['--mac', 'dmg', '--x64']);
  assert.deepEqual(packageArguments('darwin', 'arm64'), ['--mac', 'dmg', '--arm64']);
  assert.deepEqual(packageArguments('win32', 'x64'), ['--win', '--x64']);
  assert.deepEqual(packageArguments('win32', 'arm64'), ['--win', '--arm64']);
  assert.deepEqual(unpackedArguments('darwin', 'arm64'), ['--mac', '--arm64']);
  assert.deepEqual(unpackedArguments('linux', 'arm64'), ['--linux', '--arm64']);
  assert.deepEqual(unpackedArguments('win32', 'x64'), ['--win', '--x64']);
});

test('rejects unsupported platform and architecture pairs', () => {
  assert.throws(() => packageArguments('linux', 'armv7l'), /Unsupported package target/);
  assert.throws(() => packageArguments('aix', 'x64'), /Unsupported package target/);
});

test('requires native Linux builds but supports macOS ARM64 cross-packaging', () => {
  assert.doesNotThrow(() => validatePackageHost({ platform: 'linux', arch: 'arm64' }, 'linux', 'arm64'));
  assert.throws(
    () => validatePackageHost({ platform: 'linux', arch: 'arm64' }, 'linux', 'x64'),
    /native arm64 build host/
  );
  assert.doesNotThrow(() =>
    validatePackageHost({ platform: 'darwin', arch: 'arm64' }, 'darwin', 'arm64')
  );
  assert.doesNotThrow(() =>
    validatePackageHost({ platform: 'darwin', arch: 'arm64' }, 'darwin', 'x64')
  );
  assert.throws(
    () => validatePackageHost({ platform: 'darwin', arch: 'x64' }, 'darwin', 'arm64'),
    /native x64 build host/
  );
  assert.doesNotThrow(() => validatePackageHost({ platform: 'win32', arch: 'arm64' }, 'win32', 'x64'));
});

test('reinstalls dependencies whenever the recorded package target changes', t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dependency target-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const x64 = { platform: 'win32' as const, arch: 'x64' };
  const arm64 = { platform: 'win32' as const, arch: 'arm64' };

  assert.equal(dependencyTargetMatches(rootDir, x64), false);
  writeDependencyTarget(rootDir, x64);
  assert.equal(dependencyTargetMatches(rootDir, x64), true);
  assert.equal(dependencyTargetMatches(rootDir, arm64), false);
  writeDependencyTarget(rootDir, arm64);
  assert.equal(dependencyTargetMatches(rootDir, x64), false);
  assert.equal(dependencyTargetMatches(rootDir, arm64), true);
});

test('uses the Windows npm command shim', () => {
  assert.equal(npmExecutable('win32'), 'npm.cmd');
  assert.equal(npmExecutable('linux'), 'npm');
  assert.equal(npmExecutable('darwin'), 'npm');
});

test('runs the npm JavaScript CLI through Node when available', () => {
  assert.deepEqual(
    npmInvocation(['run', 'build'], 'win32', { npm_execpath: 'C:\\npm\\npm-cli.js' }, 'node.exe'),
    {
      command: 'node.exe',
      args: ['C:\\npm\\npm-cli.js', 'run', 'build'],
    }
  );
  assert.deepEqual(npmInvocation(['run', 'build'], 'win32', {}, 'node.exe'), {
    command: 'npm.cmd',
    args: ['run', 'build'],
  });
});

test('sets the consumer version for every target instead of an ambient version', t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'consumer version-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ version: '9.8.7' }));
  const ambient = { APP_VERSION: 'ambient', PATH: '/tools' };

  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    for (const arch of ['x64', 'arm64']) {
      assert.equal(packageEnvironment({ platform, arch }, rootDir, ambient).APP_VERSION, '9.8.7');
    }
  }
  assert.deepEqual(ambient, { APP_VERSION: 'ambient', PATH: '/tools' });
});

test('wires the consumer ESRP signer only for required Windows signing', t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'consumer signer-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ version: '9.8.7' }));
  const unsigned = packageEnvironment({ platform: 'win32', arch: 'x64' }, rootDir, {});
  assert.equal(unsigned.HEADLAMP_WINDOWS_SIGNER, undefined);
  const signed = packageEnvironment(
    { platform: 'win32', arch: 'x64' },
    rootDir,
    { AKSD_ESRP_REQUIRED: 'true' }
  );
  assert.equal(
    signed.HEADLAMP_WINDOWS_SIGNER,
    path.join(rootDir, 'build', 'esrp-sign.cjs')
  );
});

test('gives signing credentials only to Electron Builder', t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker scope-'));
  fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ version: '9.8.7' }));
  const sourceDir = path.join(rootDir, 'node_modules', '@headlamp-k8s', 'headlamp-source', 'source');
  const distDir = path.join(sourceDir, 'app', 'dist');
  fs.mkdirSync(path.join(sourceDir, 'backend'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'backend', 'headlamp-server'), 'fixture');
  const credentials = {
    AKSD_ESRP_REQUIRED: 'true',
    AKSD_ESRP_BROKER_URL: 'http://127.0.0.1:1234',
    AKSD_ESRP_BROKER_TOKEN: 'broker-secret',
  };
  Object.assign(process.env, credentials);
  t.after(() => {
    for (const name of Object.keys(credentials)) delete process.env[name];
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  t.mock.method(console, 'log', () => undefined);

  const steps: string[] = [];
  const credentialed: string[][] = [];
  packageTarget({ platform: process.platform, arch: process.arch }, rootDir, (args, _cwd, env) => {
    steps.push(args[1]);
    // A step without its own environment would inherit this process's credentials.
    assert.ok(env, args[1]);
    if (env.AKSD_ESRP_BROKER_URL || env.AKSD_ESRP_BROKER_TOKEN) credentialed.push(args);
    if (args[1] === 'package:prepared') {
      fs.mkdirSync(distDir, { recursive: true });
      writeWindowsInstallerFixture(distDir);
    }
  });

  assert.ok(steps.includes('headlamp:install') && steps.includes('electron:install'));
  assert.equal(credentialed.length, 1);
  // npm hooks inherit the environment too, so this step must not run them.
  assert.deepEqual(credentialed[0].slice(0, 3), ['run', 'package:prepared', '--ignore-scripts']);
});

test('uses the managed Mac dmgbuild launcher unless the caller overrides it', t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg launcher-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ version: '9.8.7' }));
  const generated = packageEnvironment(
    { platform: 'darwin', arch: 'arm64' },
    rootDir,
    {}
  );
  assert.equal(
    generated.CUSTOM_DMGBUILD_PATH,
    path.join(rootDir, 'build', 'dmgbuild-managed-mac.cjs')
  );
  assert.equal(
    generated.HEADLAMP_REUSE_PLUGIN_DEPENDENCIES,
    'aks-desktop,aks-desktop-theme'
  );

  const overridden = packageEnvironment(
    { platform: 'darwin', arch: 'arm64' },
    rootDir,
    { CUSTOM_DMGBUILD_PATH: '/custom/dmgbuild' }
  );
  assert.equal(overridden.CUSTOM_DMGBUILD_PATH, '/custom/dmgbuild');
  assert.equal(
    packageEnvironment({ platform: 'linux', arch: 'arm64' }, rootDir, {})
      .CUSTOM_DMGBUILD_PATH,
    undefined
  );
});