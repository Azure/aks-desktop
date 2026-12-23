#!/usr/bin/env node

// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "path";
import { runTimedStep } from "./build-timing";
import {
  clearDependencyTarget,
  dependencyTargetFromEnvironment,
  writeDependencyTarget,
} from "./dependency-target";

const {
  npmInvocation,
  spawnSync,
} = require("../packages/headlamp-source/src/lib/npm-command.ts");
const {
  resolveInstalledHeadlampPaths,
  resolveWithin,
} = require("../packages/headlamp-source/src/lib/paths.ts");
const {
  reusePluginDependencies,
  writePluginDependencyMarker,
} = require("../packages/headlamp-source/src/lib/bundle-plugins.ts");

const ROOT_DIR = path.dirname(__dirname);
const CLEAN_INSTALL_ARGS = [
  "ci",
  "--prefer-offline",
  "--no-audit",
  "--no-fund",
] as const;
const APP_CLEAN_INSTALL_ARGS = [
  ...CLEAN_INSTALL_ARGS,
  "--workspaces=false",
  "--install-links=false",
] as const;
const PRODUCTION_INSTALL_ARGS = [...CLEAN_INSTALL_ARGS, "--omit=dev"] as const;
const DEPENDENCY_CONTEXT = ".aks-desktop-headlamp-context";

interface InstallHeadlampDesktopOptions {
  /** Skip the Headlamp backend build while still installing selected dependency groups. */
  skipBackendBuild?: boolean;
  /** Skip the frontend clean install and reuse any separately prepared frontend tree. */
  skipFrontendInstall?: boolean;
  /** Consumer project root; defaults to the AKS Desktop repository root. */
  rootDir?: string;
  /** Reuse dependency groups only after marker, manifest, lock, and runtime verification. */
  reuseDependencies?: boolean;
  /** Environment passed to npm and cache identity resolution. */
  env?: NodeJS.ProcessEnv;
}

/** One dependency tree owned by a Headlamp desktop install step. */
export interface HeadlampDependencyCacheGroup {
  /** Path relative to the materialized Headlamp source root. */
  relativeDirectory: string;
  /** Exact npm arguments whose output is represented by this cache entry. */
  args: readonly string[];
}

/** Install command and dependency trees participating in the verified cache. */
export interface HeadlampDesktopInstallStep {
  /** Human-readable timing and diagnostic label. */
  name: string;
  /** Working directory, relative to the materialized Headlamp source root. */
  relativeDirectory: string;
  /** Exact npm arguments executed for this step. */
  args: readonly string[];
  /** Dependency trees installed or produced by this step. */
  cacheGroups: readonly HeadlampDependencyCacheGroup[];
}

/** Ordered Headlamp install steps and the dependency trees each step owns. */
export const HEADLAMP_DESKTOP_INSTALL_STEPS: readonly HeadlampDesktopInstallStep[] =
  [
    {
      name: "install Headlamp frontend dependencies",
      relativeDirectory: "frontend",
      args: PRODUCTION_INSTALL_ARGS,
      cacheGroups: [
        {
          relativeDirectory: "frontend",
          args: PRODUCTION_INSTALL_ARGS,
        },
      ],
    },
    {
      name: "build Headlamp backend",
      relativeDirectory: ".",
      args: ["run", "backend:build"],
      cacheGroups: [],
    },
    {
      name: "install Headlamp app dependencies",
      relativeDirectory: "app",
      args: APP_CLEAN_INSTALL_ARGS,
      cacheGroups: [
        {
          relativeDirectory: "app",
          args: APP_CLEAN_INSTALL_ARGS,
        },
        {
          relativeDirectory: "plugins/pluginctl",
          args: ["ci", "--include=dev", "--ignore-scripts"],
        },
      ],
    },
  ];

function readOptionalFile(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return null;
    throw error;
  }
}

function activeNpmVersion(env: NodeJS.ProcessEnv): string {
  if (!env.npm_execpath) {
    throw new Error(
      "Verified Headlamp dependency caching requires an npm lifecycle.",
    );
  }
  const npm = JSON.parse(
    fs.readFileSync(
      path.resolve(
        path.dirname(fs.realpathSync(env.npm_execpath)),
        "..",
        "package.json",
      ),
      "utf8",
    ),
  );
  if (
    npm.name !== "npm" ||
    typeof npm.version !== "string" ||
    !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(npm.version)
  ) {
    throw new Error(
      "Cannot identify the npm version used for Headlamp dependencies.",
    );
  }
  return npm.version;
}

function dependencyPaths(
  sourceDir: string,
  rootDir: string,
  relativeDirectory: string,
): { directory: string; modules: string } {
  const directory: string = resolveWithin(
    rootDir,
    path.relative(rootDir, path.resolve(sourceDir, relativeDirectory)),
    `Headlamp ${relativeDirectory}`,
  );
  const modules: string = resolveWithin(
    rootDir,
    path.relative(rootDir, path.join(directory, "node_modules")),
    `Headlamp ${relativeDirectory} dependencies`,
  );
  return { directory, modules };
}

function dependencyInputIdentity(
  sourceDir: string,
  rootDir: string,
  step: { relativeDirectory: string; args: readonly string[] },
  env: NodeJS.ProcessEnv,
): string {
  const project = JSON.parse(
    fs.readFileSync(path.join(rootDir, "package.json"), "utf8"),
  );
  if (
    typeof project.headlampSource?.revision !== "string" ||
    typeof project.headlampPatch?.integrity !== "string"
  ) {
    throw new Error(
      "Headlamp caching requires a source pin and verified patch integrity.",
    );
  }
  const { directory } = dependencyPaths(
    sourceDir,
    rootDir,
    step.relativeDirectory,
  );
  const settings = [
    "NODE_ENV",
    "npm_config_omit",
    "npm_config_include",
    "npm_config_production",
    "npm_config_ignore_scripts",
    "npm_config_legacy_peer_deps",
    "npm_config_install_strategy",
    "npm_config_os",
    "npm_config_cpu",
    "npm_config_libc",
    "npm_config_runtime",
    "npm_config_target",
    "npm_config_disturl",
    "npm_config_build_from_source",
    "npm_config_debug",
    "ELECTRON_SKIP_BINARY_DOWNLOAD",
    "ELECTRON_MIRROR",
    "ELECTRON_CUSTOM_VERSION",
    "ELECTRON_CUSTOM_DIR",
    "ELECTRON_CUSTOM_FILENAME",
    "ELECTRON_OVERRIDE_DIST_PATH",
  ];
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        source: project.headlampSource,
        patch: project.headlampPatch,
        scripts: project.scripts ?? {},
        node: process.version,
        abi: process.versions.modules,
        npm: activeNpmVersion(env),
        target: dependencyTargetFromEnvironment(env),
        image: env.ImageOS ?? null,
        args: step.args,
        settings: settings.map(
          (name) => env[name] ?? env[name.toUpperCase()] ?? null,
        ),
        configuration: [
          path.join(rootDir, ".npmrc"),
          path.join(sourceDir, ".npmrc"),
          path.join(directory, ".npmrc"),
        ].map(readOptionalFile),
        manifest: fs.readFileSync(path.join(directory, "package.json"), "utf8"),
        lock: fs.readFileSync(
          path.join(directory, "package-lock.json"),
          "utf8",
        ),
      }),
    )
    .digest("hex");
}

function dependenciesMatch(
  directory: string,
  name: string,
  identity: string,
): boolean {
  return (
    readOptionalFile(
      path.join(directory, "node_modules", DEPENDENCY_CONTEXT),
    )?.trim() === identity &&
    reusePluginDependencies(directory, name, {
      HEADLAMP_REUSE_PLUGIN_DEPENDENCIES: name,
    }) === true
  );
}

/** Resolves cache inputs without depending on unrelated consumer product metadata. */
export function headlampDependencyCacheInputs(
  sourceDir: string,
  rootDir: string,
  env: NodeJS.ProcessEnv = process.env,
): { key: string; paths: string[] } {
  const source: string = resolveWithin(
    rootDir,
    path.relative(rootDir, sourceDir),
    "Headlamp source",
  );
  const groups = HEADLAMP_DESKTOP_INSTALL_STEPS.flatMap(
    (step) => step.cacheGroups,
  );
  return {
    key: createHash("sha256")
      .update(
        groups
          .map((group) => dependencyInputIdentity(source, rootDir, group, env))
          .join("\n"),
      )
      .digest("hex"),
    paths: groups.map((group) =>
      path
        .relative(
          rootDir,
          dependencyPaths(source, rootDir, group.relativeDirectory).modules,
        )
        .split(path.sep)
        .join("/"),
    ),
  };
}

/** Publishes the exact cache key and dependency paths consumed by GitHub Actions. */
export function writeHeadlampDependencyCacheInputs(
  sourceDir: string,
  rootDir: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const output = env.GITHUB_OUTPUT;
  if (!output) throw new Error("Cache inputs require GITHUB_OUTPUT.");
  const policy = env.HEADLAMP_CACHE_POLICY;
  if (!policy || !/^[a-f0-9]{64}$/i.test(policy)) {
    throw new Error(
      "Cache inputs require a HEADLAMP_CACHE_POLICY fingerprint.",
    );
  }
  const { key, paths } = headlampDependencyCacheInputs(sourceDir, rootDir, env);
  const primaryKey = `headlamp-desktop-deps-v1-${process.platform}-${process.arch}-${process.version}-npm-${activeNpmVersion(env)}-${policy}-${key}`;
  fs.appendFileSync(
    output,
    `key=${primaryKey}\npaths<<HEADLAMP_DEPENDENCIES\n${paths.join("\n")}\nHEADLAMP_DEPENDENCIES\n`,
  );
}

/** Discards restored dependency trees without touching source files or other dependency groups. */
export function discardHeadlampDependencyCache(
  sourceDir: string,
  rootDir: string,
): void {
  const source: string = resolveWithin(
    rootDir,
    path.relative(rootDir, sourceDir),
    "Headlamp source",
  );
  clearDependencyTarget(rootDir);
  const directories = HEADLAMP_DESKTOP_INSTALL_STEPS.flatMap(
    (step) => step.cacheGroups,
  ).map(
    (group) =>
      dependencyPaths(source, rootDir, group.relativeDirectory).modules,
  );
  for (const directory of directories) {
    fs.rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 3,
    });
  }
}

/** Refuses to publish incomplete or stale installed-dependency snapshots. */
export function verifyHeadlampDependencyCache(
  sourceDir: string,
  rootDir: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const source: string = resolveWithin(
    rootDir,
    path.relative(rootDir, sourceDir),
    "Headlamp source",
  );
  for (const group of HEADLAMP_DESKTOP_INSTALL_STEPS.flatMap(
    (step) => step.cacheGroups,
  )) {
    const { directory } = dependencyPaths(
      source,
      rootDir,
      group.relativeDirectory,
    );
    const identity = dependencyInputIdentity(source, rootDir, group, env);
    if (!dependenciesMatch(directory, group.relativeDirectory, identity)) {
      throw new Error(
        `Headlamp ${group.relativeDirectory} dependency cache is missing or stale.`,
      );
    }
  }
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
      import { createRequire } from 'node:module';
      import path from 'node:path';
      import { pathToFileURL } from 'node:url';
      const frontend = createRequire(process.argv[1]);
      const rsbuild = createRequire(frontend.resolve('@rsbuild/core'));
      const rspack = rsbuild.resolve('@rspack/core');
      const pluginctl = createRequire(process.argv[3]);
      const typescript = pluginctl.resolve('typescript/bin/tsc');
      const typescriptRoot = path.resolve(path.dirname(process.argv[3]), 'node_modules/typescript');
      if (
        typescript !== typescriptRoot + path.sep + 'bin' + path.sep + 'tsc' &&
        typescript !== typescriptRoot + path.sep + 'bin' + path.sep + 'tsc.js'
      ) {
        throw new Error('pluginctl did not resolve its local TypeScript compiler');
      }
      await import(pathToFileURL(rspack).href);
      await import(pathToFileURL(createRequire(rspack).resolve('@rspack/binding')).href);
      createRequire(process.argv[2])('esbuild').transformSync('const verified = true;', { loader: 'js' });
    `,
      path.join(source, "frontend/package.json"),
      path.join(source, "app/package.json"),
      path.join(source, "plugins/pluginctl/package.json"),
    ],
    {
      cwd: source,
      env,
      encoding: "utf8",
      windowsHide: true,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `Headlamp native build dependencies failed to load (exit ${result.status}): ${result.stderr}`,
    );
  }
}

/** Runs npm in one Headlamp source directory and propagates failures. */
function runNpm(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): void {
  const invocation = npmInvocation(
    [...args],
    process.platform,
    env,
    process.execPath,
  );
  const result = spawnSync(invocation.command, invocation.args, {
    cwd,
    env,
    stdio: "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `npm ${args.join(" ")} failed with exit code ${result.status}`,
    );
  }
}

/** Installs only the Headlamp dependencies needed to build the desktop application. */
export function installHeadlampDesktopDependencies(
  sourceDir: string,
  runStep: (
    args: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) => void = runNpm,
  options: InstallHeadlampDesktopOptions = {},
): void {
  const env = options.env ?? process.env;
  const skipBackendBuild =
    options.skipBackendBuild ??
    env.HEADLAMP_SKIP_INSTALL_BACKEND_BUILD === "true";
  const skipFrontendInstall =
    options.skipFrontendInstall ??
    env.HEADLAMP_SKIP_INSTALL_FRONTEND === "true";
  const rootDir = options.rootDir ?? ROOT_DIR;
  const source: string = resolveWithin(
    rootDir,
    path.relative(rootDir, sourceDir),
    "Headlamp source",
  );
  if (options.rootDir) clearDependencyTarget(options.rootDir);
  const steps = HEADLAMP_DESKTOP_INSTALL_STEPS.filter(
    (step) =>
      !(skipBackendBuild && step.name === "build Headlamp backend") &&
      !(
        skipFrontendInstall &&
        step.name === "install Headlamp frontend dependencies"
      ),
  );
  for (const step of steps) {
    for (const group of step.cacheGroups.length
      ? step.cacheGroups
      : [{ relativeDirectory: step.relativeDirectory }]) {
      dependencyPaths(source, rootDir, group.relativeDirectory);
    }
  }
  runTimedStep("install Headlamp desktop dependencies", () => {
    for (const step of steps) {
      runTimedStep(step.name, () => {
        const { directory } = dependencyPaths(
          source,
          rootDir,
          step.relativeDirectory,
        );
        const cached =
          options.reuseDependencies && step.relativeDirectory !== ".";
        if (cached) {
          const reusable = step.cacheGroups.every((group) => {
            const groupDirectory = dependencyPaths(
              source,
              rootDir,
              group.relativeDirectory,
            ).directory;
            return dependenciesMatch(
              groupDirectory,
              group.relativeDirectory,
              dependencyInputIdentity(source, rootDir, group, env),
            );
          });
          if (reusable) {
            console.log(
              `Reusing verified Headlamp dependencies: ${step.relativeDirectory}`,
            );
            return;
          }
          console.log(
            `Installing Headlamp ${step.relativeDirectory}: cache missing or stale.`,
          );
        }
        for (const group of step.cacheGroups) {
          dependencyPaths(source, rootDir, group.relativeDirectory);
        }
        runStep(step.args, directory, env);
        for (const group of step.cacheGroups) {
          dependencyPaths(source, rootDir, group.relativeDirectory);
        }
        if (cached) {
          for (const group of step.cacheGroups) {
            const groupDirectory = dependencyPaths(
              source,
              rootDir,
              group.relativeDirectory,
            ).directory;
            writePluginDependencyMarker(groupDirectory);
            fs.writeFileSync(
              path.join(groupDirectory, "node_modules", DEPENDENCY_CONTEXT),
              `${dependencyInputIdentity(source, rootDir, group, env)}\n`,
            );
          }
        }
      });
    }
  });
  if (options.rootDir) {
    writeDependencyTarget(
      options.rootDir,
      dependencyTargetFromEnvironment(env),
    );
  }
}

if (require.main === module) {
  const { sourceDir } = resolveInstalledHeadlampPaths(ROOT_DIR);
  if (process.argv.includes("--cache-inputs")) {
    writeHeadlampDependencyCacheInputs(sourceDir, ROOT_DIR);
  } else if (process.argv.includes("--discard-cache")) {
    discardHeadlampDependencyCache(sourceDir, ROOT_DIR);
  } else if (process.argv.includes("--verify-cache")) {
    verifyHeadlampDependencyCache(sourceDir, ROOT_DIR);
  } else {
    installHeadlampDesktopDependencies(sourceDir, runNpm, {
      rootDir: ROOT_DIR,
      reuseDependencies:
        process.env.HEADLAMP_REUSE_DESKTOP_DEPENDENCIES === "true",
    });
  }
}
