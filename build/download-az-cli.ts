#!/usr/bin/env node

// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

/**
 * Download and install Azure CLI with bundled Python for the current platform
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as https from 'https';
import * as http from 'http';
import { execFileSync, execSync } from 'child_process';
import { createHash } from 'crypto';
import { createWriteStream, createReadStream } from 'fs';
import {
  canInvokePackagedRuntime,
  invalidInstalledAzureCliExtensions,
  missingInstalledWheelDistributions,
  missingInstalledWheelFiles,
  normalizedRequirementLines,
  unexpectedInstalledWheelFiles,
} from './azure-cli-verification';
import { HttpDownloadError, withDownloadRetry } from './download-retry';
import {
  generateUnixAzWrapperScript,
  generateUnixPythonWrapperScript,
  UNIX_AZ_CLI_EXTENSIONS_DIRNAME,
  writeWindowsAzWrapperScript,
  WINDOWS_AZ_CLI_EXTENSIONS_DIRNAME,
  WINDOWS_AZ_CLI_ORIGINAL_FILENAME,
} from './az-cli-config';

const SCRIPT_DIR = __dirname;
const ROOT_DIR = path.dirname(SCRIPT_DIR);
const { appDir: HEADLAMP_APP_DIR } = require(
  '../packages/headlamp-source/src/lib/paths.ts'
).resolveInstalledHeadlampPaths(ROOT_DIR);
const { copyDirectoryContents } = require(
  '../packages/headlamp-source/src/lib/file-operations.ts'
);
const { parseTargetArgs } = require('./build-target.ts');
const {
  azureCliCacheIdentity,
  azureCliCacheKey,
  azureCliRuntimeFilesExist,
  azureCliExtensionsToInstall,
  azureCliExtensionsToRemove,
  azureCliVersionDataMatchesTarget,
  installRequiredExtensions,
  extensionWheelDownloadArguments,
  macOSCrossExtensionInstallArguments,
  resolveAzureCliTarget,
  verifyRequiredArtifact,
  windowsExtensionInstallArguments,
} = require('./azure-cli-config.ts');
const {
  longPathsEnabledFromRegQuery,
  windowsLongPathsQuery,
  windowsPathLimitMessage,
  windowsPathLimitViolations,
  windowsZipExtraction,
  windowsZipListing,
} = require('./windows-zip-extraction.ts');
const { runWindowsBatch } = require('./windows-batch.ts');
const EXTERNAL_TOOLS_DIR = path.join(HEADLAMP_APP_DIR, 'resources', 'external-tools');
const AZ_CLI_DIR = path.join(EXTERNAL_TOOLS_DIR, 'az-cli');
const TEMP_DIR = path.join(os.tmpdir(), `az-cli-download-${process.pid}`);

// Detect current platform
const CURRENT_PLATFORM = process.platform;
if (!['linux', 'darwin', 'win32'].includes(CURRENT_PLATFORM)) {
  console.error(`❌ Unknown platform: ${CURRENT_PLATFORM}`);
  process.exit(1);
}

const args = parseTargetArgs(process.argv.slice(2));
const TARGET_PLATFORM = args.platform || CURRENT_PLATFORM;
if (TARGET_PLATFORM !== CURRENT_PLATFORM) {
  throw new Error(`Cannot stage ${TARGET_PLATFORM} tools from ${CURRENT_PLATFORM}`);
}
const target = resolveAzureCliTarget(ROOT_DIR, TARGET_PLATFORM, args.arch);
const PYTHON_URL = target.python?.url;
const PYTHON_CHECKSUM = target.python?.checksum;
const AZ_CLI_VERSION = target.version;
const AZ_CLI_URL = target.cliPackage?.url;
const AZ_CLI_CHECKSUM = target.cliPackage?.checksum;
const AZ_CLI_EXTENSIONS = target.extensions;
const AZ_CLI_EXTENSION_VERSIONS = target.extensionVersions;
const AZ_CLI_EXTENSION_PACKAGES = target.extensionPackages;
const AZ_CLI_EXTENSION_CACHE_DIR = process.env.AZ_CLI_EXTENSION_CACHE_DIR;
const DEFAULT_EXTENSION_CACHE_ROOT = process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'AKS desktop', 'Cache')
  : path.join(os.homedir(), '.cache', 'aks-desktop');
const EXTENSION_CACHE_DIR = AZ_CLI_EXTENSION_CACHE_DIR
  ? path.resolve(AZ_CLI_EXTENSION_CACHE_DIR)
  : path.join(
      DEFAULT_EXTENSION_CACHE_ROOT,
      'azure-cli-extensions',
      azureCliCacheKey(target)
    );

console.log('==========================================');
console.log(`Preparing Azure CLI v${AZ_CLI_VERSION}`);
console.log(`Target: ${target.platform}/${target.arch}`);
if (PYTHON_URL) {
  const pythonFilename = path.basename(PYTHON_URL);
  console.log(`Bundling Python from: ${pythonFilename}`);
}
console.log('==========================================');

const TARGET_DIR = path.join(AZ_CLI_DIR, CURRENT_PLATFORM);
const STAGED_TARGET_PATH = path.join(TARGET_DIR, '.target.json');
const stagedTarget = azureCliCacheIdentity(target);

fs.mkdirSync(TEMP_DIR, { recursive: true });

// Cleanup function
const cleanup = () => {
  console.log('Cleaning up temporary files...');
  fs.rmSync(TEMP_DIR, { recursive: true, force: true });
};

process.on('exit', cleanup);
process.on('SIGINT', () => {
  cleanup();
  process.exit(1);
});

// Check if already installed
const azWrapperPath = path.join(TARGET_DIR, 'bin', CURRENT_PLATFORM === 'win32' ? 'az.cmd' : 'az-wrapper');
const pythonPath = CURRENT_PLATFORM === 'win32'
  ? undefined
  : path.join(TARGET_DIR, 'python', 'bin', 'python3');
let existingTarget;
try {
  existingTarget = JSON.parse(fs.readFileSync(STAGED_TARGET_PATH, 'utf8'));
} catch {
  existingTarget = undefined;
}
if (
  azureCliRuntimeFilesExist(TARGET_DIR, CURRENT_PLATFORM) &&
  JSON.stringify(existingTarget) === JSON.stringify(stagedTarget)
) {
  try {
    if (target.platform === 'win32') {
      writeWindowsAzWrapperScript(TARGET_DIR);
    }
    const runtimeArch = target.cliPackage?.runtimeArch ?? target.arch;
    if (!canInvokePackagedRuntime(target.platform, runtimeArch)) {
      if (target.platform !== 'darwin' || target.arch !== 'arm64' || !pythonPath) {
        throw new Error(`Cannot structurally verify ${target.platform}/${runtimeArch}`);
      }
      verifyExtensionCache(
        path.join(TARGET_DIR, UNIX_AZ_CLI_EXTENSIONS_DIRNAME),
        EXTENSION_CACHE_DIR,
        process.env.AZ_CLI_EXTENSION_INSTALL_PYTHON || 'python3',
        true
      );
      execFileSync('lipo', [pythonPath, '-verify_arch', 'arm64']);
      verifyDarwinArm64Libraries(TARGET_DIR);
      console.log(`✅ Azure CLI cache structurally verified for ${target.platform}/${target.arch}`);
      console.log(`   Location: ${TARGET_DIR}`);
      process.exit(0);
    }

    const extensionDirName = target.platform === 'win32'
      ? WINDOWS_AZ_CLI_EXTENSIONS_DIRNAME
      : UNIX_AZ_CLI_EXTENSIONS_DIRNAME;
    const installedExtensionDir = path.join(TARGET_DIR, extensionDirName);
    const cachedWheelhouseDir = EXTENSION_CACHE_DIR;
    const wheelPython = target.platform === 'win32'
      ? path.join(TARGET_DIR, 'python.exe')
      : pythonPath;
    verifyExtensionCache(
      installedExtensionDir,
      cachedWheelhouseDir,
      wheelPython!,
      target.platform === 'darwin' && target.arch === 'arm64'
    );

    const versionData = JSON.parse(
      CURRENT_PLATFORM === 'win32'
        ? runWindowsBatch(azWrapperPath, ['version', '--output', 'json'], { timeout: 120000 })
        : execFileSync(azWrapperPath, ['version', '--output', 'json'], {
            encoding: 'utf8',
            timeout: 120000,
          })
    );
    if (azureCliVersionDataMatchesTarget(target, versionData)) {
      verifyExtensionCache(
        installedExtensionDir,
        cachedWheelhouseDir,
        wheelPython!,
        target.platform === 'darwin' && target.arch === 'arm64'
      );
      console.log(`✅ Azure CLI cache verified for ${target.platform}/${target.arch}`);
      console.log(`   Location: ${TARGET_DIR}`);
      process.exit(0);
    }
    console.log('Azure CLI cache versions do not match the pinned target; rebuilding.');
  } catch (error) {
    console.log(`Azure CLI cache verification failed; rebuilding: ${error}`);
  }
}
fs.rmSync(TARGET_DIR, { recursive: true, force: true });
fs.mkdirSync(TARGET_DIR, { recursive: true });

/**
 * Download a file from a URL
 */
async function downloadFileOnce(url: string, outputPath: string): Promise<void> {
  console.log(`Downloading from ${url}...`);

  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    const file = createWriteStream(outputPath);

    const request = client.get(url, (response) => {
      // Handle redirects
      if (response.statusCode === 301 || response.statusCode === 302) {
        const redirectUrl = response.headers.location;
        if (!redirectUrl) {
          reject(new Error('Redirect without location header'));
          return;
        }
        file.close();
        fs.rmSync(outputPath, { force: true });
        downloadFileOnce(redirectUrl, outputPath).then(resolve).catch(reject);
        return;
      }

      if (response.statusCode !== 200) {
        response.resume();
        file.destroy();
        fs.rmSync(outputPath, { force: true });
        reject(
          new HttpDownloadError(
            `Failed to download: HTTP ${response.statusCode}`,
            response.statusCode
          )
        );
        return;
      }

      response.pipe(file);

      file.on('finish', () => {
        file.close();
        resolve();
      });
    });

    request.on('error', (err) => {
      file.destroy();
      fs.rmSync(outputPath, { force: true });
      reject(err);
    });

    file.on('error', (err) => {
      fs.rmSync(outputPath, { force: true });
      reject(err);
    });
  });
}

async function downloadFile(url: string, outputPath: string): Promise<void> {
  await withDownloadRetry(
    () => downloadFileOnce(url, outputPath),
    {
      onRetry: (error, attempt, delayMs) => {
        console.warn(
          `Download attempt ${attempt} failed; retrying in ${delayMs / 1000}s: ${error}`
        );
      },
    }
  );
}

/**
 * Calculate SHA256 checksum of a file
 */
async function calculateChecksum(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);

  for await (const chunk of stream) {
    hash.update(chunk);
  }

  return hash.digest('hex');
}

/**
 * Verify file checksum
 */
async function verifyChecksum(filePath: string, expectedChecksum: string, typeName: string): Promise<boolean> {
  if (!expectedChecksum) {
    console.log(`⚠️  WARNING: No checksum configured for ${typeName}`);
    console.log('   Skipping verification (not recommended for production)');
    return true;
  }

  console.log(`Verifying checksum for ${typeName}...`);

  const actualChecksum = await calculateChecksum(filePath);

  if (actualChecksum === expectedChecksum) {
    console.log(`✅ Checksum verified: ${typeName}`);
    return true;
  } else {
    console.error(`❌ ERROR: Checksum mismatch for ${typeName}`);
    console.error(`   Expected: ${expectedChecksum}`);
    console.error(`   Actual:   ${actualChecksum}`);
    console.error('');
    console.error('   This could indicate:');
    console.error('   - Downloaded file is corrupted');
    console.error('   - File has been tampered with');
    console.error('   - package.json checksums are outdated');
    console.error('');
    console.error('   For security, the installation will not proceed.');
    console.error('   To update checksums, run: sha256sum <file>');
    console.error(`   Then update package.json config.externalTools.*.${CURRENT_PLATFORM}.checksum`);
    return false;
  }
}

async function downloadVerifiedExtensionWheels(
  extensions: string[],
  outputDir: string
): Promise<Map<string, string>> {
  fs.mkdirSync(outputDir, { recursive: true });
  const wheels = new Map<string, string>();
  for (const extension of extensions) {
    const extensionPackage = AZ_CLI_EXTENSION_PACKAGES[extension];
    const wheelPath = path.join(
      outputDir,
      path.basename(new URL(extensionPackage.url).pathname)
    );
    await downloadFile(extensionPackage.url, wheelPath);
    await verifyRequiredArtifact(
      verifyChecksum(wheelPath, extensionPackage.checksum, `${extension} extension`),
      `${extension} extension`
    );
    wheels.set(extension, wheelPath);
  }
  return wheels;
}

function copyInstalledExtensions(extensionDir: string, targetExtensionDir: string): void {
  fs.rmSync(targetExtensionDir, { recursive: true, force: true });
  fs.mkdirSync(targetExtensionDir, { recursive: true });
  for (const extension of AZ_CLI_EXTENSIONS) {
    const sourceDir = path.join(extensionDir, extension);
    if (!fs.existsSync(sourceDir)) {
      throw new Error(`Installed Azure CLI extension not found: ${extension}`);
    }
    copyDirectoryContents(sourceDir, path.join(targetExtensionDir, extension), true);
  }
}

/**
 * Extract tar.gz file
 */
function extractTarGz(archivePath: string, outputDir: string): void {
  console.log('Extracting...');
  fs.mkdirSync(outputDir, { recursive: true });
  execSync(`tar -xzf "${archivePath}" -C "${outputDir}"`, { stdio: 'inherit' });
}

/**
 * Extract zip file
 */
function windowsLongPathsEnabled(): boolean {
  const query = windowsLongPathsQuery();
  try {
    return longPathsEnabledFromRegQuery(
      execFileSync(query.command, query.args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    );
  } catch {
    // reg.exe exits non-zero when the value is absent, which Windows treats as disabled.
    return false;
  }
}

/** Fails before extraction when Python could not load the extracted files. */
function assertWindowsPathsFit(archivePath: string, outputDir: string): void {
  if (windowsLongPathsEnabled()) {
    return;
  }
  const listing = windowsZipListing(archivePath);
  const entries = execFileSync(listing.command, listing.args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).split(/\r?\n/);
  const violations = windowsPathLimitViolations(entries, outputDir);
  if (violations.length > 0) {
    throw new Error(windowsPathLimitMessage(violations, outputDir, `Azure CLI ${AZ_CLI_VERSION}`));
  }
}

function extractZip(archivePath: string, outputDir: string): void {
  console.log('Extracting...');

  if (process.platform === 'win32') {
    const extraction = windowsZipExtraction(archivePath, path.resolve(outputDir));
    if (!fs.existsSync(extraction.command)) {
      throw new Error(
        `Windows tar was not found at ${extraction.command}; Windows 10 version 1803 or later is required`
      );
    }
    assertWindowsPathsFit(archivePath, path.resolve(outputDir));
    fs.mkdirSync(outputDir, { recursive: true });
    try {
      execFileSync(extraction.command, extraction.args, { stdio: 'inherit' });
    } catch (err) {
      console.error('Failed to extract ZIP.');
      throw err;
    }
  } else {
    fs.mkdirSync(outputDir, { recursive: true });
    execSync(`unzip -q "${archivePath}" -d "${outputDir}"`, { stdio: 'inherit' });
  }
}

function targetMarkerMatches(markerPath: string): boolean {
  try {
    return JSON.stringify(JSON.parse(fs.readFileSync(markerPath, 'utf8'))) ===
      JSON.stringify(stagedTarget);
  } catch {
    return false;
  }
}

function verifyDarwinArm64Libraries(rootDir: string): void {
  const pending = [rootDir];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(entryPath);
      } else if (entry.name.endsWith('.so') || entry.name.endsWith('.dylib')) {
        execFileSync('lipo', [entryPath, '-verify_arch', 'arm64']);
      }
    }
  }
}

interface LockedWheel {
  version: string;
  checksum: string;
  extensions: string[];
}

function expectedConfiguredExtensionWheels(): Map<string, LockedWheel> {
  return new Map(
    AZ_CLI_EXTENSIONS.map(extension => [
      normalizedPackageName(extension),
      {
        version: AZ_CLI_EXTENSION_VERSIONS[extension],
        checksum: AZ_CLI_EXTENSION_PACKAGES[extension].checksum,
        extensions: [extension],
      },
    ])
  );
}

function normalizedPackageName(name: string): string {
  return name.toLowerCase().replaceAll('_', '-');
}

function expectedExtensionWheels(): Map<string, LockedWheel> {
  if (!target.extensionLockPath) {
    throw new Error('Azure CLI extension lock is not configured');
  }
  const expected = new Map<string, LockedWheel>();
  let lockRoots: string[] = [];
  for (const line of normalizedRequirementLines(
    fs.readFileSync(target.extensionLockPath, 'utf8')
  )) {
    if (line.startsWith('# roots: ')) {
      lockRoots = line.slice('# roots: '.length).split(',').map(root => root.trim());
      continue;
    }
    if (!line || line.startsWith('#')) continue;
    if (lockRoots.length === 0) {
      throw new Error('Azure CLI extension lock must declare its roots');
    }
    const match = line.match(/^([^=]+)==([^ ]+) --hash=sha256:([0-9a-f]{64})$/);
    if (!match) {
      throw new Error(`Invalid Azure CLI extension lock entry: ${line}`);
    }
    expected.set(normalizedPackageName(match[1]), {
      version: match[2],
      checksum: match[3],
      extensions: lockRoots,
    });
  }
  for (const [name, wheel] of expectedConfiguredExtensionWheels()) {
    expected.set(name, wheel);
  }
  return expected;
}

function wheelMembers(wheelPath: string, pythonExecutable: string): string[] {
  return execFileSync(pythonExecutable, [
    '-c',
    'import sys, zipfile; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))',
    wheelPath,
  ], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
}

function readWheelFile(
  wheelPath: string,
  memberPath: string,
  pythonExecutable: string
): string {
  return execFileSync(pythonExecutable, [
    '-c',
    'import sys, zipfile; sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]))',
    wheelPath,
    memberPath,
  ], { encoding: 'utf8' });
}

function removeGeneratedExtensionBytecode(extensionDir: string): void {
  if (!fs.existsSync(extensionDir)) return;
  const pending = [extensionDir];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory() && entry.name === '__pycache__') {
        fs.rmSync(entryPath, { recursive: true, force: true });
      } else if (entry.isDirectory()) {
        pending.push(entryPath);
      } else if (entry.name.endsWith('.pyc')) {
        fs.rmSync(entryPath, { force: true });
      }
    }
  }
}

function authenticatedWheelRecords(
  wheelhouseDir: string,
  pythonExecutable: string,
  expected: Map<string, LockedWheel> = expectedExtensionWheels()
): Map<string, string> {
  const records = new Map<string, string>();
  for (const entry of fs.readdirSync(wheelhouseDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.whl')) continue;
    const wheelPath = path.join(wheelhouseDir, entry.name);
    const members = wheelMembers(wheelPath, pythonExecutable);
    const metadataPath = members.find(member => /^[^/]+\.dist-info\/METADATA$/.test(member));
    const recordPath = members.find(member => /^[^/]+\.dist-info\/RECORD$/.test(member));
    if (!metadataPath || !recordPath) {
      throw new Error(`Wheel metadata is incomplete: ${entry.name}`);
    }
    const metadata = readWheelFile(wheelPath, metadataPath, pythonExecutable);
    const name = metadata.match(/^Name:\s*(.+)$/m)?.[1]?.trim();
    const version = metadata.match(/^Version:\s*(.+)$/m)?.[1]?.trim();
    if (!name || !version) {
      throw new Error(`Wheel identity is missing: ${entry.name}`);
    }
    const normalizedName = normalizedPackageName(name);
    const locked = expected.get(normalizedName);
    if (!locked || locked.version !== version) {
      throw new Error(`Unexpected wheel identity: ${name}==${version}`);
    }
    const checksum = createHash('sha256').update(fs.readFileSync(wheelPath)).digest('hex');
    if (checksum !== locked.checksum) {
      throw new Error(`Pinned wheel checksum mismatch: ${entry.name}`);
    }
    if (records.has(normalizedName)) {
      throw new Error(`Duplicate wheel distribution: ${name}`);
    }
    records.set(normalizedName, readWheelFile(wheelPath, recordPath, pythonExecutable));
  }
  const missingWheels = [...expected.keys()].filter(name => !records.has(name));
  if (missingWheels.length > 0) {
    throw new Error(`Pinned wheels not found: ${missingWheels.join(', ')}`);
  }
  return records;
}

function verifyExtensionCache(
  extensionDir: string,
  wheelhouseDir: string,
  pythonExecutable: string,
  verifyArm64Libraries: boolean = false
): void {
  removeGeneratedExtensionBytecode(extensionDir);
  const invalidExtensions = invalidInstalledAzureCliExtensions(
    extensionDir,
    AZ_CLI_EXTENSION_VERSIONS
  );
  if (invalidExtensions.length > 0) {
    throw new Error(
      `Missing or stale Azure CLI extension metadata: ${invalidExtensions.join(', ')}`
    );
  }
  const wheelRecords = authenticatedWheelRecords(
    wheelhouseDir,
    pythonExecutable,
    expectedExtensionWheels()
  );
  const expectedWheels = expectedExtensionWheels();
  for (const extension of AZ_CLI_EXTENSIONS) {
    const installDir = path.join(extensionDir, extension);
    fs.rmSync(path.join(installDir, 'bin'), { recursive: true, force: true });
    fs.rmSync(path.join(installDir, 'Scripts'), { recursive: true, force: true });
    const wheelName = path.basename(
      new URL(AZ_CLI_EXTENSION_PACKAGES[extension].url).pathname
    );
    fs.rmSync(path.join(installDir, wheelName), { force: true });
    const installedRecords: string[] = [];
    const installedDistributions: string[] = [];
    for (const entry of fs.readdirSync(installDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.endsWith('.dist-info')) continue;
      const metadataPath = path.join(installDir, entry.name, 'METADATA');
      const metadata = fs.readFileSync(metadataPath, 'utf8');
      const name = metadata.match(/^Name:\s*(.+)$/m)?.[1]?.trim();
      const version = metadata.match(/^Version:\s*(.+)$/m)?.[1]?.trim();
      const locked = name ? expectedWheels.get(normalizedPackageName(name)) : undefined;
      if (!name || !version || !locked || locked.version !== version) {
        throw new Error(`Unexpected installed wheel metadata: ${entry.name}`);
      }
      installedDistributions.push(name);
      const authenticatedRecord = wheelRecords.get(normalizedPackageName(name));
      if (authenticatedRecord) installedRecords.push(authenticatedRecord);
      const invalidFiles = authenticatedRecord
        ? missingInstalledWheelFiles(installDir, authenticatedRecord)
        : [`${name} wheel RECORD`];
      if (invalidFiles.length > 0) {
        throw new Error(
          `Incomplete or modified Azure CLI extension ${extension}: ${invalidFiles.slice(0, 5).join(', ')}`
        );
      }
    }
    const expectedDistributions = [...expectedWheels.entries()]
      .filter(([, wheel]) => wheel.extensions.includes(extension))
      .map(([name]) => name);
    const missingDistributions = missingInstalledWheelDistributions(
      installedDistributions,
      expectedDistributions
    );
    if (missingDistributions.length > 0) {
      throw new Error(
        `Missing Azure CLI extension distributions in ${extension}: ${missingDistributions.join(', ')}`
      );
    }
    const unexpectedFiles = unexpectedInstalledWheelFiles(installDir, installedRecords);
    if (unexpectedFiles.length > 0) {
      throw new Error(
        `Unexpected Azure CLI extension files in ${extension}: ${unexpectedFiles.slice(0, 5).join(', ')}`
      );
    }
  }
  if (verifyArm64Libraries) {
    verifyDarwinArm64Libraries(extensionDir);
  }
}

async function installDarwinArm64Extensions(extensionDir: string): Promise<void> {
  const markerPath = path.join(extensionDir, '.target.json');
  if (targetMarkerMatches(markerPath)) {
    try {
      verifyExtensionCache(
        extensionDir,
        extensionDir,
        process.env.AZ_CLI_EXTENSION_INSTALL_PYTHON || 'python3',
        true
      );
      console.log('✅ Reusing verified macOS ARM64 Azure CLI extensions');
      return;
    } catch (error) {
      console.log(`Azure CLI ARM64 extension cache verification failed; rebuilding: ${error}`);
    }
  }

  fs.rmSync(extensionDir, { recursive: true, force: true });
  fs.mkdirSync(extensionDir, { recursive: true });
  const hostPython = process.env.AZ_CLI_EXTENSION_INSTALL_PYTHON || 'python3';
  if (!target.extensionLockPath) {
    throw new Error('Azure CLI ARM64 extension lock is not configured');
  }
  execFileSync(
    hostPython,
    extensionWheelDownloadArguments(
      target,
      target.extensionLockPath,
      extensionDir
    ),
    { stdio: 'inherit' }
  );
  const extensionWheels = await downloadVerifiedExtensionWheels(
    AZ_CLI_EXTENSIONS,
    extensionDir
  );
  for (const extension of AZ_CLI_EXTENSIONS) {
    const wheelPath = extensionWheels.get(extension)!;
    const installDir = path.join(extensionDir, extension);
    execFileSync(
      hostPython,
      macOSCrossExtensionInstallArguments(target, wheelPath, installDir, extensionDir),
      { stdio: 'inherit' }
    );
    fs.rmSync(path.join(installDir, 'bin'), { recursive: true, force: true });
    const distributionName = extension.replaceAll('-', '_');
    const metadataPath = path.join(
      installDir,
      `${distributionName}-${AZ_CLI_EXTENSION_VERSIONS[extension]}.dist-info`,
      'METADATA'
    );
    if (!fs.existsSync(metadataPath)) {
      throw new Error(`Cross-installed extension metadata not found: ${metadataPath}`);
    }
  }
  verifyExtensionCache(extensionDir, extensionDir, hostPython, true);
  fs.writeFileSync(markerPath, `${JSON.stringify(stagedTarget, null, 2)}\n`);
}

/** Install official Unix Azure CLI and Python archives without pip resolution. */
async function installPrebuiltAzCliWithPython(platform: string): Promise<string[]> {
  if (!PYTHON_URL || !AZ_CLI_URL) {
    throw new Error(`Prebuilt Azure CLI or Python URL not configured for ${platform}/${target.arch}`);
  }

  const pythonArchive = path.join(TEMP_DIR, `python-${platform}.tar.gz`);
  const cliArchive = path.join(TEMP_DIR, `azure-cli-${platform}.tar.gz`);
  await Promise.all([
    downloadFile(PYTHON_URL, pythonArchive),
    downloadFile(AZ_CLI_URL, cliArchive),
  ]);
  await Promise.all([
    verifyRequiredArtifact(verifyChecksum(pythonArchive, PYTHON_CHECKSUM, 'Python'), 'Python'),
    verifyRequiredArtifact(
      verifyChecksum(cliArchive, AZ_CLI_CHECKSUM, `Azure CLI ${AZ_CLI_VERSION}`),
      `Azure CLI ${AZ_CLI_VERSION}`
    ),
  ]);

  const pythonExtractDir = path.join(TEMP_DIR, `python-${platform}`);
  extractTarGz(pythonArchive, pythonExtractDir);
  extractTarGz(cliArchive, TARGET_DIR);
  const pythonRoot = path.join(pythonExtractDir, 'python');
  if (!fs.existsSync(path.join(pythonRoot, 'bin', 'python3'))) {
    throw new Error('Python extraction failed - executable not found');
  }
  copyDirectoryContents(pythonRoot, path.join(TARGET_DIR, 'python'), true);

  const targetExtensionDir = path.join(TARGET_DIR, UNIX_AZ_CLI_EXTENSIONS_DIRNAME);
  const extensionDir = EXTENSION_CACHE_DIR;
  fs.mkdirSync(extensionDir, { recursive: true });
  const stockAz = path.join(TARGET_DIR, 'bin', 'az');
  const bundledPython = path.join(TARGET_DIR, 'python', 'bin', 'python3');
  const extensionEnvironment = {
    ...process.env,
    AZ_PYTHON: bundledPython,
    AZURE_EXTENSION_DIR: extensionDir,
  };
  if (platform === 'darwin' && target.arch === 'arm64' && process.arch !== 'arm64') {
    execFileSync('lipo', [bundledPython, '-verify_arch', 'arm64']);
    await installDarwinArm64Extensions(extensionDir);
  } else {
    const prepareExtensionWheelhouse = async () => {
      if (!target.extensionLockPath) {
        throw new Error('Azure CLI extension lock is not configured');
      }
      execFileSync(
        bundledPython,
        extensionWheelDownloadArguments(
          target,
          target.extensionLockPath,
          extensionDir
        ),
        { stdio: 'inherit' }
      );
      return downloadVerifiedExtensionWheels(AZ_CLI_EXTENSIONS, extensionDir);
    };
    let extensionWheels = await prepareExtensionWheelhouse();
    let cacheVerified = AZ_CLI_EXTENSIONS.every(extension =>
      fs.existsSync(path.join(extensionDir, extension))
    );
    if (cacheVerified) {
      try {
        verifyExtensionCache(
          extensionDir,
          extensionDir,
          bundledPython,
          platform === 'darwin' && target.arch === 'arm64'
        );
      } catch (error) {
        console.log(`Azure CLI extension cache payload verification failed; rebuilding: ${error}`);
        fs.rmSync(extensionDir, { recursive: true, force: true });
        fs.mkdirSync(extensionDir, { recursive: true });
        extensionWheels = await prepareExtensionWheelhouse();
        cacheVerified = false;
      }
    }
    let versionData: Record<string, any> = { extensions: {} };
    if (cacheVerified) {
      try {
        versionData = JSON.parse(
          execFileSync(stockAz, ['version', '--output', 'json'], {
            encoding: 'utf8',
            env: extensionEnvironment,
          })
        );
      } catch (error) {
        console.log(`Azure CLI extension cache version verification failed; rebuilding: ${error}`);
        fs.rmSync(extensionDir, { recursive: true, force: true });
        fs.mkdirSync(extensionDir, { recursive: true });
        extensionWheels = await prepareExtensionWheelhouse();
      }
    }
    const installEnvironment = {
      ...extensionEnvironment,
      PIP_NO_INDEX: '1',
      PIP_FIND_LINKS: extensionDir,
    };
    const extensionsToInstall = azureCliExtensionsToInstall(target, versionData.extensions);
    for (const extension of azureCliExtensionsToRemove(target, versionData.extensions)) {
      execFileSync(stockAz, ['extension', 'remove', '-n', extension], {
        stdio: 'inherit',
        env: extensionEnvironment,
      });
    }
    installRequiredExtensions(extensionsToInstall, (extension: string) => {
      if (versionData.extensions?.[extension]) {
        execFileSync(stockAz, ['extension', 'remove', '-n', extension], {
          stdio: 'inherit',
          env: extensionEnvironment,
        });
      }
      execFileSync(stockAz, [
        'extension', 'add', '--source', extensionWheels.get(extension)!, '--yes',
      ], {
        stdio: 'inherit',
        env: installEnvironment,
      });
    });
    const finalVersionData = JSON.parse(
      execFileSync(stockAz, ['version', '--output', 'json'], {
        encoding: 'utf8',
        env: extensionEnvironment,
      })
    );
    if (!azureCliVersionDataMatchesTarget(target, finalVersionData)) {
      throw new Error('Azure CLI or extension versions do not match the pinned target');
    }
    verifyExtensionCache(
      extensionDir,
      extensionDir,
      bundledPython,
      platform === 'darwin' && target.arch === 'arm64'
    );
  }
  copyInstalledExtensions(extensionDir, targetExtensionDir);

  const binDir = path.join(TARGET_DIR, 'bin');
  const azWrapper = path.join(binDir, 'az-wrapper');
  const pythonWrapper = path.join(binDir, 'python-wrapper');
  fs.writeFileSync(azWrapper, generateUnixAzWrapperScript(), { mode: 0o755 });
  fs.writeFileSync(pythonWrapper, generateUnixPythonWrapperScript(), { mode: 0o755 });
  fs.rmSync(stockAz, { force: true });
  fs.symlinkSync('az-wrapper', stockAz);
  console.log(`✅ Prebuilt Azure CLI installed for ${platform}`);
  return [...AZ_CLI_EXTENSIONS];
}

/**
 * Install Azure CLI for Windows
 */
async function installAzCliWindows(): Promise<string[]> {
  console.log('📦 Downloading Windows Azure CLI (ZIP)...');
  if (!AZ_CLI_URL) {
    throw new Error(`Azure CLI URL not configured for win32/${target.arch}`);
  }
  const winZip = path.join(TEMP_DIR, `azure-cli-${AZ_CLI_VERSION}-x64.zip`);

  try {
    await downloadFile(AZ_CLI_URL, winZip);
  } catch (error) {
    console.error('❌ ERROR: Could not download Windows Azure CLI');
    throw error;
  }

  await verifyRequiredArtifact(
    verifyChecksum(winZip, AZ_CLI_CHECKSUM, `Azure CLI ${AZ_CLI_VERSION}`),
    `Azure CLI ${AZ_CLI_VERSION}`
  );

  extractZip(winZip, TARGET_DIR);

  // The zip's stock bin/az.cmd never sets AZURE_EXTENSION_DIR, so it would
  // load whatever a user (or an older version of this app) previously
  // installed under %USERPROFILE%\.azure\cliextensions - including a stale
  // aks-preview that shadows core commands this bundled version added.
  // Rename the stock script and put our own wrapper at bin/az.cmd so
  // azCliBinaryPath() keeps resolving to the same path.
  const binDir = path.join(TARGET_DIR, 'bin');
  const stockAzCmd = path.join(binDir, 'az.cmd');
  const originalAzCmd = path.join(binDir, WINDOWS_AZ_CLI_ORIGINAL_FILENAME);
  if (!fs.existsSync(stockAzCmd)) {
    throw new Error(
      `Expected ${stockAzCmd} from the extracted Windows Azure CLI zip, but it was not found`
    );
  }
  fs.renameSync(stockAzCmd, originalAzCmd);
  writeWindowsAzWrapperScript(TARGET_DIR);
  const targetExtensionDir = path.join(TARGET_DIR, WINDOWS_AZ_CLI_EXTENSIONS_DIRNAME);
  const extensionDir = EXTENSION_CACHE_DIR;
  fs.mkdirSync(extensionDir, { recursive: true });

  console.log('✅ Windows Azure CLI ready');

  // Install the configured extensions into the same app-owned directory the
  // wrapper points AZURE_EXTENSION_DIR at, using the CLI's own bundled
  // python.exe (extracted at the top level of TARGET_DIR by the zip). A
  // Failed installs abort before the staged target marker is written, so an
  // incomplete bundle cannot pass as staged.
  const installedExtensions: string[] = [];
  if (AZ_CLI_EXTENSIONS && AZ_CLI_EXTENSIONS.length > 0) {
    const winPython = path.join(TARGET_DIR, 'python.exe');
    const extensionEnvironment = {
      ...process.env,
      AZURE_EXTENSION_DIR: extensionDir,
    };
    const prepareExtensionWheelhouse = async () => {
      if (!target.extensionLockPath) {
        throw new Error('Azure CLI extension lock is not configured');
      }
      execFileSync(
        winPython,
        extensionWheelDownloadArguments(
          target,
          target.extensionLockPath,
          extensionDir
        ),
        { stdio: 'inherit' }
      );
      return downloadVerifiedExtensionWheels(AZ_CLI_EXTENSIONS, extensionDir);
    };
    let extensionWheels = await prepareExtensionWheelhouse();
    let cacheVerified = AZ_CLI_EXTENSIONS.every(extension =>
      fs.existsSync(path.join(extensionDir, extension))
    );
    if (cacheVerified) {
      try {
        verifyExtensionCache(extensionDir, extensionDir, winPython);
      } catch (error) {
        console.log(`Azure CLI extension cache payload verification failed; rebuilding: ${error}`);
        fs.rmSync(extensionDir, { recursive: true, force: true });
        fs.mkdirSync(extensionDir, { recursive: true });
        extensionWheels = await prepareExtensionWheelhouse();
        cacheVerified = false;
      }
    }
    let versionData: Record<string, any> = { extensions: {} };
    if (cacheVerified) {
      try {
        versionData = JSON.parse(
          execFileSync(winPython, ['-m', 'azure.cli', 'version', '--output', 'json'], {
            encoding: 'utf8',
            env: extensionEnvironment,
          })
        );
      } catch (error) {
        console.log(`Azure CLI extension cache version verification failed; rebuilding: ${error}`);
        fs.rmSync(extensionDir, { recursive: true, force: true });
        fs.mkdirSync(extensionDir, { recursive: true });
        extensionWheels = await prepareExtensionWheelhouse();
      }
    }
    const extensionsToInstall = azureCliExtensionsToInstall(target, versionData.extensions);
    for (const extension of azureCliExtensionsToRemove(target, versionData.extensions)) {
      execFileSync(winPython, ['-m', 'azure.cli', 'extension', 'remove', '-n', extension], {
        stdio: 'inherit',
        env: extensionEnvironment,
      });
    }
    console.log(`Installing Azure CLI extensions: ${AZ_CLI_EXTENSIONS.join(', ')}`);
    for (const extension of extensionsToInstall) {
      console.log(`  → Installing extension: ${extension}`);
      try {
        if (versionData.extensions?.[extension]) {
          execFileSync(winPython, ['-m', 'azure.cli', 'extension', 'remove', '-n', extension], {
            stdio: 'inherit',
            env: extensionEnvironment,
          });
        }
        execFileSync(winPython, windowsExtensionInstallArguments(
          target,
          extensionWheels.get(extension)!,
          path.join(extensionDir, extension),
          extensionDir
        ), {
          stdio: 'inherit',
          env: extensionEnvironment,
        });
      } catch (error) {
        console.error(`  ❌ ERROR: Failed to install extension ${extension}`);
        console.error(`     Error: ${error}`);
        throw error;
      }
      installedExtensions.push(extension);
    }
    const finalVersionData = JSON.parse(
      execFileSync(winPython, ['-m', 'azure.cli', 'version', '--output', 'json'], {
        encoding: 'utf8',
        env: extensionEnvironment,
      })
    );
    if (!azureCliVersionDataMatchesTarget(target, finalVersionData)) {
      throw new Error('Azure CLI or extension versions do not match the pinned target');
    }
    verifyExtensionCache(extensionDir, extensionDir, winPython);
    copyInstalledExtensions(extensionDir, targetExtensionDir);
    console.log('✅ Extensions installation complete');
  }

  return [...AZ_CLI_EXTENSIONS];
}

/**
 * Main installation flow
 */
async function main() {
  try {
    switch (CURRENT_PLATFORM) {
      case 'win32':
        await installAzCliWindows();
        break;
      case 'darwin':
        console.log('🍎 Installing prebuilt macOS Azure CLI with bundled Python...');
        await installPrebuiltAzCliWithPython('darwin');
        break;
      case 'linux':
        console.log('🐧 Installing prebuilt Linux Azure CLI with bundled Python...');
        await installPrebuiltAzCliWithPython('linux');
        break;
    }

    fs.writeFileSync(STAGED_TARGET_PATH, `${JSON.stringify(stagedTarget, null, 2)}\n`);

    // Create platform-specific README
    const readmePath = path.join(TARGET_DIR, 'README.md');
    // todo: fix this on windows
    // const dirSize = execSync(`du -sh "${TARGET_DIR}" 2>/dev/null | cut -f1`, { encoding: 'utf-8' }).trim();
    const dirSize = 0;

    fs.writeFileSync(readmePath, `# Azure CLI for ${CURRENT_PLATFORM}

This directory contains the Azure CLI bundled with AKS desktop for ${CURRENT_PLATFORM}.

## Version

- Azure CLI version: ${AZ_CLI_VERSION}

## Platform

Current platform: **${CURRENT_PLATFORM}**

## Size

${dirSize}

## Usage

AKS desktop automatically uses this bundled Azure CLI with embedded Python.
**No system dependencies required!**

## Update

To update the bundled Azure CLI:
\`\`\`bash
rm -rf ${TARGET_DIR}
npm run build
\`\`\`
`);

    console.log('');
    console.log('==========================================');
    console.log('✅ Installation Complete');
    console.log('==========================================');
    console.log('');
    console.log(`Platform: ${CURRENT_PLATFORM}`);
    console.log(`Location: ${TARGET_DIR}`);
    console.log(`Size: ${dirSize}`);
    console.log('');
    console.log('✅ Fully standalone - No Python installation required!');
    console.log('');
  } catch (error) {
    console.error('❌ Installation failed:', error);
    process.exit(1);
  }
}

if (require.main === module) {
  main().then(() => process.exit(0));
}
