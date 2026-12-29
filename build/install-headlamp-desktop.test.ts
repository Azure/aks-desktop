// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { dependencyTargetMatches } from "./dependency-target";
import {
  discardHeadlampDependencyCache,
  headlampDependencyCacheInputs,
  HEADLAMP_DESKTOP_INSTALL_STEPS,
  installHeadlampDesktopDependencies,
  verifyHeadlampDependencyCache,
  writeHeadlampDependencyCacheInputs,
} from "./install-headlamp-desktop";

/** Resolves the real npm CLI needed by lifecycle integration tests. */
function realNpmCli(): string {
  const globalRoot = spawnSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["root", "-g"],
    { encoding: "utf8" },
  );
  const candidates = [
    process.env.npm_execpath,
    path.resolve(
      path.dirname(process.execPath),
      "node_modules",
      "npm",
      "bin",
      "npm-cli.js",
    ),
    globalRoot.status === 0
      ? path.join(globalRoot.stdout.trim(), "npm", "bin", "npm-cli.js")
      : undefined,
  ];
  const npmCli = candidates.find(
    (candidate): candidate is string =>
      typeof candidate === "string" && fs.existsSync(candidate),
  );
  assert.ok(
    npmCli,
    "A real npm CLI is required for the lifecycle integration test.",
  );
  return npmCli;
}

/**
 * Writes a minimal clean-installable npm package for lifecycle tests.
 *
 * @param directory - Package directory to create.
 * @param name - Package name written to its manifest and lock.
 * @param scripts - Lifecycle and utility scripts declared by the package.
 */
function writeNpmFixture(
  directory: string,
  name: string,
  scripts: Record<string, string> = {},
): void {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "package.json"),
    `${JSON.stringify({ name, version: "1.0.0", scripts })}\n`,
  );
  fs.writeFileSync(
    path.join(directory, "package-lock.json"),
    `${JSON.stringify({
      name,
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name, version: "1.0.0" },
      },
    })}\n`,
  );
}

/**
 * Renames a directory with bounded retries for Windows handle-release races.
 *
 * @param source - Existing fixture path.
 * @param destination - New fixture path.
 */
function renameFixtureDirectory(source: string, destination: string): void {
  const waitArray = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      fs.renameSync(source, destination);
      return;
    } catch (error) {
      const code =
        error instanceof Error && "code" in error
          ? String(error.code)
          : undefined;
      if (
        attempt === 6 ||
        (code !== "EACCES" && code !== "EBUSY" && code !== "EPERM")
      ) {
        throw error;
      }
      Atomics.wait(waitArray, 0, 0, attempt * 50);
    }
  }
}

function desktopCacheFixture(t: TestContext) {
  const rootDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "headlamp-dependency-cache-"),
  );
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  t.mock.method(console, "log", () => undefined);
  fs.writeFileSync(
    path.join(rootDir, "package.json"),
    JSON.stringify({
      version: "1.0.0",
      headlampSource: { revision: "source-revision" },
      headlampPatch: {
        path: "patches/source.patch",
        integrity: "sha512-source-patch",
      },
      headlamp: { product: { name: "product-a" } },
    }),
  );
  const sourceDir = path.join(
    rootDir,
    "node_modules/@headlamp-k8s/headlamp-source/source",
  );
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(
    path.join(sourceDir, "package.json"),
    '{"name":"headlamp-root"}',
  );
  for (const directory of ["frontend", "app", "plugins/pluginctl"]) {
    fs.mkdirSync(path.join(sourceDir, directory), { recursive: true });
    fs.writeFileSync(
      path.join(sourceDir, directory, "package.json"),
      '{"name":"fixture"}',
    );
    fs.writeFileSync(
      path.join(sourceDir, directory, "package-lock.json"),
      '{"lockfileVersion":3}',
    );
  }
  const npmRoot = path.join(rootDir, "npm");
  fs.mkdirSync(path.join(npmRoot, "bin"), { recursive: true });
  fs.writeFileSync(
    path.join(npmRoot, "package.json"),
    '{"name":"npm","version":"12.0.1"}',
  );
  const npmCli = path.join(npmRoot, "bin", "npm-cli.js");
  fs.writeFileSync(npmCli, "");
  const env: NodeJS.ProcessEnv = { ...process.env, npm_execpath: npmCli };
  const commands: string[] = [];
  const runStep = (
    args: readonly string[],
    cwd: string,
    childEnv: NodeJS.ProcessEnv,
  ) => {
    assert.equal(childEnv, env);
    commands.push(`${path.relative(sourceDir, cwd) || "."}:${args.join(" ")}`);
    if (args[0] !== "ci") return;
    const installs = [cwd];
    if (path.basename(cwd) === "app")
      installs.push(path.join(cwd, "../plugins/pluginctl"));
    for (const install of installs) {
      const installed = path.join(install, "node_modules");
      fs.rmSync(installed, { recursive: true, force: true });
      fs.mkdirSync(path.join(installed, "runtime"), { recursive: true });
      fs.writeFileSync(
        path.join(installed, ".package-lock.json"),
        JSON.stringify({
          mode: args.includes("--omit=dev") ? "production" : "all",
        }),
      );
      fs.writeFileSync(
        path.join(installed, "runtime/index.js"),
        "fixture dependency",
      );
      const binding =
        "@rsbuild/core/node_modules/@rspack/core/node_modules/@rspack/binding";
      const modules: Record<string, string> =
        path.basename(install) === "frontend"
          ? {
              "@rsbuild/core/index.js": "module.exports = {};",
              "@rsbuild/core/node_modules/@rspack/core/index.js":
                'module.exports = require("@rspack/binding");',
              [`${binding}/index.js`]:
                'module.exports = require("./platform-binding.js");',
              [`${binding}/platform-binding.js`]: "module.exports = {};",
            }
          : path.basename(install) === "app"
            ? {
                "esbuild/index.js":
                  'exports.transformSync = () => require("node:fs").readFileSync(__dirname + "/platform-binary");',
                "esbuild/platform-binary": "fixture executable",
              }
            : {
                "typescript/bin/tsc": "#!/usr/bin/env node",
                "typescript/package.json": '{"name":"typescript"}',
              };
      for (const [file, contents] of Object.entries(modules)) {
        const output = path.join(installed, file);
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.writeFileSync(output, contents);
      }
    }
  };
  return {
    rootDir,
    sourceDir,
    npmRoot,
    env,
    commands,
    runStep,
    options: { rootDir, reuseDependencies: true, env },
  };
}

test("verified Headlamp dependency caches skip frontend and app clean installs", (t) => {
  const fixture = desktopCacheFixture(t);
  installHeadlampDesktopDependencies(
    fixture.sourceDir,
    fixture.runStep,
    fixture.options,
  );
  verifyHeadlampDependencyCache(
    fixture.sourceDir,
    fixture.rootDir,
    fixture.env,
  );
  fixture.commands.length = 0;

  installHeadlampDesktopDependencies(
    fixture.sourceDir,
    fixture.runStep,
    fixture.options,
  );

  assert.deepEqual(fixture.commands, [".:run backend:build"]);
  assert.equal(
    dependencyTargetMatches(fixture.rootDir, {
      platform: process.platform,
      arch: process.arch,
    }),
    true,
  );
});

for (const state of [
  "missing",
  "manifest",
  "lock",
  "installed-lock",
  "marker",
  "context",
  "configuration",
]) {
  test(`Headlamp cache reinstalls only the frontend for ${state} state`, (t) => {
    const fixture = desktopCacheFixture(t);
    installHeadlampDesktopDependencies(
      fixture.sourceDir,
      fixture.runStep,
      fixture.options,
    );
    const frontend = path.join(fixture.sourceDir, "frontend");
    const changedFiles: Record<string, string> = {
      manifest: "package.json",
      lock: "package-lock.json",
      "installed-lock": "node_modules/.package-lock.json",
      marker: "node_modules/.headlamp-dependency-identity",
      context: "node_modules/.aks-desktop-headlamp-context",
      configuration: ".npmrc",
    };
    if (state === "missing") {
      fs.rmSync(path.join(frontend, "node_modules"), {
        recursive: true,
        force: true,
      });
    } else {
      fs.writeFileSync(
        path.join(frontend, changedFiles[state]),
        state === "configuration"
          ? "legacy-peer-deps=true\n"
          : '{"changed":true}',
      );
    }
    fixture.commands.length = 0;

    installHeadlampDesktopDependencies(
      fixture.sourceDir,
      fixture.runStep,
      fixture.options,
    );

    assert.deepEqual(fixture.commands, [
      "frontend:ci --prefer-offline --no-audit --no-fund --omit=dev",
      ".:run backend:build",
    ]);
    verifyHeadlampDependencyCache(
      fixture.sourceDir,
      fixture.rootDir,
      fixture.env,
    );
  });
}

for (const changed of [
  "architecture",
  "npm",
  "install-mode",
  "runtime",
  "electron-download",
  "source",
  "patch",
  "install-script",
  "root-config",
]) {
  test(`Headlamp cache invalidates both trees after ${changed} changes`, (t) => {
    const fixture = desktopCacheFixture(t);
    installHeadlampDesktopDependencies(
      fixture.sourceDir,
      fixture.runStep,
      fixture.options,
    );
    const oldKey = headlampDependencyCacheInputs(
      fixture.sourceDir,
      fixture.rootDir,
      fixture.env,
    ).key;
    if (changed === "architecture") {
      fixture.env.npm_config_arch = process.arch === "arm64" ? "x64" : "arm64";
    } else if (changed === "npm") {
      fs.writeFileSync(
        path.join(fixture.npmRoot, "package.json"),
        '{"name":"npm","version":"12.0.2"}',
      );
    } else if (changed === "install-mode") {
      fixture.env.npm_config_omit = "optional";
    } else if (changed === "runtime") {
      fixture.env.npm_config_runtime = "electron";
    } else if (changed === "electron-download") {
      fixture.env.ELECTRON_SKIP_BINARY_DOWNLOAD = "1";
    } else if (changed === "root-config") {
      fs.writeFileSync(
        path.join(fixture.rootDir, ".npmrc"),
        "legacy-peer-deps=true\n",
      );
    } else {
      const file = path.join(fixture.rootDir, "package.json");
      const project = JSON.parse(fs.readFileSync(file, "utf8"));
      if (changed === "source")
        project.headlampSource.revision = "new-revision";
      else if (changed === "install-script") {
        project.scripts = {
          "headlamp:install": "node changed-install-entrypoint.js",
        };
      } else project.headlampPatch.integrity = "sha512-new-patch";
      fs.writeFileSync(file, JSON.stringify(project));
    }
    assert.notEqual(
      headlampDependencyCacheInputs(
        fixture.sourceDir,
        fixture.rootDir,
        fixture.env,
      ).key,
      oldKey,
    );
    fixture.commands.length = 0;

    installHeadlampDesktopDependencies(
      fixture.sourceDir,
      fixture.runStep,
      fixture.options,
    );

    assert.deepEqual(fixture.commands, [
      "frontend:ci --prefer-offline --no-audit --no-fund --omit=dev",
      ".:run backend:build",
      "app:ci --prefer-offline --no-audit --no-fund --workspaces=false --install-links=false",
    ]);
    verifyHeadlampDependencyCache(
      fixture.sourceDir,
      fixture.rootDir,
      fixture.env,
    );
  });
}

test("Headlamp cache keys ignore unrelated consumer product metadata", (t) => {
  const fixture = desktopCacheFixture(t);
  const initial = headlampDependencyCacheInputs(
    fixture.sourceDir,
    fixture.rootDir,
    fixture.env,
  );
  const file = path.join(fixture.rootDir, "package.json");
  const project = JSON.parse(fs.readFileSync(file, "utf8"));
  project.version = "2.0.0";
  project.headlamp.product.name = "product-b";
  fs.writeFileSync(file, JSON.stringify(project));

  assert.deepEqual(
    headlampDependencyCacheInputs(
      fixture.sourceDir,
      fixture.rootDir,
      fixture.env,
    ),
    initial,
  );
  assert.deepEqual(initial.paths, [
    "node_modules/@headlamp-k8s/headlamp-source/source/frontend/node_modules",
    "node_modules/@headlamp-k8s/headlamp-source/source/app/node_modules",
    "node_modules/@headlamp-k8s/headlamp-source/source/plugins/pluginctl/node_modules",
  ]);
});

test("Headlamp cache output requires a GitHub output path", (t) => {
  const fixture = desktopCacheFixture(t);
  for (const output of [undefined, ""]) {
    assert.throws(
      () =>
        writeHeadlampDependencyCacheInputs(fixture.sourceDir, fixture.rootDir, {
          ...fixture.env,
          GITHUB_OUTPUT: output,
          HEADLAMP_CACHE_POLICY: "a".repeat(64),
        }),
      /require GITHUB_OUTPUT/,
    );
  }
});

test("Headlamp cache output rejects invalid policies without writing output", (t) => {
  const fixture = desktopCacheFixture(t);
  const output = path.join(fixture.rootDir, "github-output");
  fs.writeFileSync(output, "existing=value\n");
  for (const policy of [
    undefined,
    "",
    "a".repeat(63),
    "a".repeat(65),
    "z".repeat(64),
    `${"a".repeat(64)}\n`,
    `${"a".repeat(64)}\nkey=injected`,
  ]) {
    assert.throws(
      () =>
        writeHeadlampDependencyCacheInputs(fixture.sourceDir, fixture.rootDir, {
          ...fixture.env,
          GITHUB_OUTPUT: output,
          HEADLAMP_CACHE_POLICY: policy,
        }),
      /HEADLAMP_CACHE_POLICY/,
    );
    assert.equal(fs.readFileSync(output, "utf8"), "existing=value\n");
  }
});

test("Headlamp cache output appends the complete key and multiline paths", (t) => {
  const fixture = desktopCacheFixture(t);
  const output = path.join(fixture.rootDir, "github-output");
  const policy = "ab".repeat(32);
  const { key } = headlampDependencyCacheInputs(
    fixture.sourceDir,
    fixture.rootDir,
    fixture.env,
  );
  fs.writeFileSync(output, "existing=value\n");

  writeHeadlampDependencyCacheInputs(fixture.sourceDir, fixture.rootDir, {
    ...fixture.env,
    GITHUB_OUTPUT: output,
    HEADLAMP_CACHE_POLICY: policy,
  });

  assert.equal(
    fs.readFileSync(output, "utf8"),
    `existing=value\nkey=headlamp-desktop-deps-v1-${process.platform}-${process.arch}-${process.version}-npm-12.0.1-${policy}-${key}\n` +
      "paths<<HEADLAMP_DEPENDENCIES\n" +
      "node_modules/@headlamp-k8s/headlamp-source/source/frontend/node_modules\n" +
      "node_modules/@headlamp-k8s/headlamp-source/source/app/node_modules\n" +
      "node_modules/@headlamp-k8s/headlamp-source/source/plugins/pluginctl/node_modules\n" +
      "HEADLAMP_DEPENDENCIES\n",
  );
});

test("Headlamp cache reuse remains opt-in even when all dependency trees are valid", (t) => {
  const fixture = desktopCacheFixture(t);
  installHeadlampDesktopDependencies(
    fixture.sourceDir,
    fixture.runStep,
    fixture.options,
  );
  fixture.commands.length = 0;

  installHeadlampDesktopDependencies(fixture.sourceDir, fixture.runStep, {
    ...fixture.options,
    reuseDependencies: false,
  });

  assert.equal(fixture.commands.length, HEADLAMP_DESKTOP_INSTALL_STEPS.length);
});

test("unconfirmed Headlamp restores discard partial trees even with valid markers", (t) => {
  const fixture = desktopCacheFixture(t);
  installHeadlampDesktopDependencies(
    fixture.sourceDir,
    fixture.runStep,
    fixture.options,
  );
  for (const name of ["frontend", "app", "plugins/pluginctl"]) {
    fs.rmSync(
      path.join(fixture.sourceDir, name, "node_modules/runtime/index.js"),
    );
  }
  verifyHeadlampDependencyCache(
    fixture.sourceDir,
    fixture.rootDir,
    fixture.env,
  );
  const unrelated = path.join(fixture.rootDir, "unrelated");
  fs.writeFileSync(unrelated, "keep");

  discardHeadlampDependencyCache(fixture.sourceDir, fixture.rootDir);

  for (const name of ["frontend", "app"]) {
    assert.equal(
      fs.existsSync(path.join(fixture.sourceDir, name, "node_modules")),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(fixture.sourceDir, name, "package.json")),
      true,
    );
  }
  assert.equal(fs.readFileSync(unrelated, "utf8"), "keep");
  assert.equal(
    dependencyTargetMatches(fixture.rootDir, {
      platform: process.platform,
      arch: process.arch,
    }),
    false,
  );
  assert.throws(
    () =>
      verifyHeadlampDependencyCache(
        fixture.sourceDir,
        fixture.rootDir,
        fixture.env,
      ),
    /missing or stale/,
  );
  discardHeadlampDependencyCache(fixture.sourceDir, fixture.rootDir);
  fixture.commands.length = 0;
  installHeadlampDesktopDependencies(
    fixture.sourceDir,
    fixture.runStep,
    fixture.options,
  );
  assert.equal(fixture.commands.length, 3);
});

for (const missing of [
  "frontend/node_modules/@rsbuild/core/node_modules/@rspack/core/node_modules/@rspack/binding/platform-binding.js",
  "app/node_modules/esbuild/platform-binary",
  "plugins/pluginctl/node_modules/typescript/bin/tsc",
]) {
  test(`Headlamp snapshot verification rejects missing build dependency ${missing}`, (t) => {
    const fixture = desktopCacheFixture(t);
    installHeadlampDesktopDependencies(
      fixture.sourceDir,
      fixture.runStep,
      fixture.options,
    );
    verifyHeadlampDependencyCache(
      fixture.sourceDir,
      fixture.rootDir,
      fixture.env,
    );
    fs.rmSync(path.join(fixture.sourceDir, missing));

    assert.throws(
      () =>
        verifyHeadlampDependencyCache(
          fixture.sourceDir,
          fixture.rootDir,
          fixture.env,
        ),
      /Headlamp native build dependencies failed to load/,
    );
  });
}

test("Headlamp cache reinstalls the app when pluginctl dependencies are missing", (t) => {
  const fixture = desktopCacheFixture(t);
  installHeadlampDesktopDependencies(
    fixture.sourceDir,
    fixture.runStep,
    fixture.options,
  );
  verifyHeadlampDependencyCache(
    fixture.sourceDir,
    fixture.rootDir,
    fixture.env,
  );
  fs.rmSync(path.join(fixture.sourceDir, "plugins/pluginctl/node_modules"), {
    recursive: true,
    force: true,
  });
  fixture.commands.length = 0;

  installHeadlampDesktopDependencies(
    fixture.sourceDir,
    fixture.runStep,
    fixture.options,
  );

  assert.deepEqual(fixture.commands, [
    ".:run backend:build",
    "app:ci --prefer-offline --no-audit --no-fund --workspaces=false --install-links=false",
  ]);
  verifyHeadlampDependencyCache(
    fixture.sourceDir,
    fixture.rootDir,
    fixture.env,
  );
});

test("Headlamp cache recovery rebuilds marker-valid trees after a native probe failure", (t) => {
  const fixture = desktopCacheFixture(t);
  installHeadlampDesktopDependencies(
    fixture.sourceDir,
    fixture.runStep,
    fixture.options,
  );
  verifyHeadlampDependencyCache(
    fixture.sourceDir,
    fixture.rootDir,
    fixture.env,
  );
  fs.rmSync(
    path.join(fixture.sourceDir, "app/node_modules/esbuild/platform-binary"),
  );
  fixture.commands.length = 0;

  installHeadlampDesktopDependencies(
    fixture.sourceDir,
    fixture.runStep,
    fixture.options,
  );
  assert.deepEqual(fixture.commands, [".:run backend:build"]);
  assert.throws(
    () =>
      verifyHeadlampDependencyCache(
        fixture.sourceDir,
        fixture.rootDir,
        fixture.env,
      ),
    /Headlamp native build dependencies failed to load/,
  );

  discardHeadlampDependencyCache(fixture.sourceDir, fixture.rootDir);
  fixture.commands.length = 0;
  installHeadlampDesktopDependencies(fixture.sourceDir, fixture.runStep, {
    ...fixture.options,
    reuseDependencies: true,
  });
  verifyHeadlampDependencyCache(
    fixture.sourceDir,
    fixture.rootDir,
    fixture.env,
  );

  assert.deepEqual(fixture.commands, [
    "frontend:ci --prefer-offline --no-audit --no-fund --omit=dev",
    ".:run backend:build",
    "app:ci --prefer-offline --no-audit --no-fund --workspaces=false --install-links=false",
  ]);
});

test("real app lifecycle restores a missing pluginctl cache after a cache hit", (t) => {
  const rootDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "headlamp-live-cache-"),
  );
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const sourceDir = path.join(
    rootDir,
    "node_modules",
    "@headlamp-k8s",
    "headlamp-source",
    "source",
  );
  const eventFile = path.join(rootDir, "lifecycle-events.txt");
  const npmCli = realNpmCli();
  fs.writeFileSync(
    path.join(rootDir, "package.json"),
    `${JSON.stringify({
      version: "1.0.0",
      headlampSource: { revision: "live-source-revision" },
      headlampPatch: {
        path: "patches/live-source.patch",
        integrity: "sha512-live-source-patch",
      },
      headlamp: { product: { name: "live-product" } },
    })}\n`,
  );
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(
    path.join(sourceDir, "package.json"),
    '{"name":"live-headlamp-root"}\n',
  );
  writeNpmFixture(path.join(sourceDir, "frontend"), "live-frontend", {
    postinstall: "node prepare.cjs",
  });
  fs.writeFileSync(
    path.join(sourceDir, "frontend", "prepare.cjs"),
    `const fs = require("node:fs");
const path = require("node:path");
fs.appendFileSync(process.env.LIVE_HEADLAMP_EVENTS, "frontend-postinstall\\n");
const binding = path.join("node_modules", "@rsbuild", "core", "node_modules", "@rspack", "core", "node_modules", "@rspack", "binding");
for (const [file, contents] of Object.entries({
  "node_modules/@rsbuild/core/index.js": "module.exports = {};",
  "node_modules/@rsbuild/core/node_modules/@rspack/core/index.js": "module.exports = require('@rspack/binding');",
  [path.join(binding, "index.js")]: "module.exports = require('./platform-binding.js');",
  [path.join(binding, "platform-binding.js")]: "module.exports = {};",
})) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}
fs.writeFileSync("node_modules/.package-lock.json", "{}");
`,
  );
  const pluginctlDir = path.join(sourceDir, "plugins", "pluginctl");
  writeNpmFixture(pluginctlDir, "live-pluginctl");
  writeNpmFixture(path.join(sourceDir, "app"), "live-app", {
    postinstall: "node prepare.cjs",
  });
  fs.writeFileSync(
    path.join(sourceDir, "app", "prepare.cjs"),
    `const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
fs.appendFileSync(process.env.LIVE_HEADLAMP_EVENTS, "app-postinstall\\n");
const pluginctl = path.resolve(__dirname, "../plugins/pluginctl");
const install = spawnSync(process.execPath, [
  process.env.npm_execpath,
  "--prefix", pluginctl,
  "ci",
  "--include=dev",
  "--ignore-scripts",
  "--workspaces=false",
  "--no-audit",
  "--no-fund",
], { stdio: "inherit" });
if (install.status !== 0) process.exit(install.status ?? 1);
const modules = [
  ["node_modules/esbuild/index.js", "exports.transformSync = () => require('node:fs').readFileSync(__dirname + '/platform-binary');"],
  ["node_modules/esbuild/platform-binary", "fixture executable"],
  [path.join(pluginctl, "node_modules/typescript/bin/tsc"), "#!/usr/bin/env node"],
  [path.join(pluginctl, "node_modules/typescript/package.json"), '{"name":"typescript"}'],
];
for (const [file, contents] of modules) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}
fs.writeFileSync("node_modules/.package-lock.json", "{}");
fs.writeFileSync(path.join(pluginctl, "node_modules/.package-lock.json"), "{}");
`,
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    npm_execpath: npmCli,
    npm_config_cache: path.join(rootDir, "npm-cache"),
    npm_config_loglevel: "error",
    LIVE_HEADLAMP_EVENTS: eventFile,
  };
  const options = {
    rootDir,
    env,
    reuseDependencies: true,
    skipBackendBuild: true,
  };

  installHeadlampDesktopDependencies(sourceDir, undefined, options);
  verifyHeadlampDependencyCache(sourceDir, rootDir, env);
  fs.rmSync(path.join(pluginctlDir, "node_modules"), {
    recursive: true,
    force: true,
  });

  installHeadlampDesktopDependencies(sourceDir, undefined, options);
  verifyHeadlampDependencyCache(sourceDir, rootDir, env);
  assert.deepEqual(fs.readFileSync(eventFile, "utf8").trim().split(/\r?\n/), [
    "frontend-postinstall",
    "app-postinstall",
    "app-postinstall",
  ]);
});

test("failed cache replacement invalidates the previously completed install target", (t) => {
  const fixture = desktopCacheFixture(t);
  installHeadlampDesktopDependencies(
    fixture.sourceDir,
    fixture.runStep,
    fixture.options,
  );
  fs.rmSync(
    path.join(fixture.sourceDir, "frontend/node_modules/.package-lock.json"),
  );

  assert.throws(
    () =>
      installHeadlampDesktopDependencies(
        fixture.sourceDir,
        () => {
          throw new Error("clean reinstall failed");
        },
        fixture.options,
      ),
    /clean reinstall failed/,
  );
  assert.equal(
    dependencyTargetMatches(fixture.rootDir, {
      platform: process.platform,
      arch: process.arch,
    }),
    false,
  );
});

test("Headlamp cache requires an npm lifecycle and refuses paths outside the consumer", (t) => {
  const fixture = desktopCacheFixture(t);
  const outside = fs.mkdtempSync(
    path.join(os.tmpdir(), "outside-headlamp-cache-"),
  );
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const sentinel = path.join(outside, "frontend/node_modules/keep");
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, "keep");
  assert.throws(
    () => headlampDependencyCacheInputs(fixture.sourceDir, fixture.rootDir, {}),
    /requires an npm lifecycle/,
  );
  assert.throws(
    () => discardHeadlampDependencyCache(outside, fixture.rootDir),
    /must stay within/,
  );
  assert.equal(fs.readFileSync(sentinel, "utf8"), "keep");
  for (const npmPackage of [
    '{"name":"not-npm","version":"12.0.1"}',
    '{"name":"npm"}',
    '{"name":"npm","version":"12.0.1\\ninvalid-output=true"}',
  ]) {
    fs.writeFileSync(path.join(fixture.npmRoot, "package.json"), npmPackage);
    assert.throws(
      () =>
        headlampDependencyCacheInputs(
          fixture.sourceDir,
          fixture.rootDir,
          fixture.env,
        ),
      /Cannot identify the npm version/,
    );
  }
});

test("Headlamp cache surfaces configuration read failures", (t) => {
  const fixture = desktopCacheFixture(t);
  fs.mkdirSync(path.join(fixture.rootDir, ".npmrc"));
  assert.throws(() =>
    headlampDependencyCacheInputs(
      fixture.sourceDir,
      fixture.rootDir,
      fixture.env,
    ),
  );
});

for (const relative of [
  "frontend",
  "app",
  "plugins/pluginctl",
  "frontend/node_modules",
  "plugins/pluginctl/node_modules",
]) {
  test(`Headlamp cache rejects an escaping ${relative} link before modifying dependencies`, (t) => {
    const fixture = desktopCacheFixture(t);
    installHeadlampDesktopDependencies(
      fixture.sourceDir,
      fixture.runStep,
      fixture.options,
    );
    const outside = fs.mkdtempSync(
      path.join(os.tmpdir(), "outside-headlamp-dependencies-"),
    );
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const linked = path.join(fixture.sourceDir, relative);
    const destination = path.join(outside, "dependencies");
    renameFixtureDirectory(linked, destination);
    fs.symlinkSync(destination, linked, "junction");
    const sentinel = path.join(
      destination,
      ...(relative.endsWith("node_modules") ? [] : ["node_modules"]),
      "runtime/index.js",
    );
    fixture.commands.length = 0;

    for (const operation of [
      () => discardHeadlampDependencyCache(fixture.sourceDir, fixture.rootDir),
      () =>
        headlampDependencyCacheInputs(
          fixture.sourceDir,
          fixture.rootDir,
          fixture.env,
        ),
      () =>
        verifyHeadlampDependencyCache(
          fixture.sourceDir,
          fixture.rootDir,
          fixture.env,
        ),
      ...[true, false].map(
        (reuseDependencies) => () =>
          installHeadlampDesktopDependencies(
            fixture.sourceDir,
            fixture.runStep,
            {
              ...fixture.options,
              reuseDependencies,
            },
          ),
      ),
    ]) {
      assert.throws(operation, /must stay within/);
      assert.equal(fs.readFileSync(sentinel, "utf8"), "fixture dependency");
    }
    assert.deepEqual(fixture.commands, []);
  });
}

for (const after of ["frontend", "."]) {
  for (const relative of [
    "app",
    "app/node_modules",
    "plugins/pluginctl",
    "plugins/pluginctl/node_modules",
  ]) {
    test(`revalidates ${relative} after the ${after} lifecycle callback`, (t) => {
      const fixture = desktopCacheFixture(t);
      installHeadlampDesktopDependencies(
        fixture.sourceDir,
        fixture.runStep,
        fixture.options,
      );
      const outside = fs.mkdtempSync(
        path.join(os.tmpdir(), "redirected-headlamp-install-"),
      );
      t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
      const projectRelative = relative.replace(/[\\/]node_modules$/, "");
      const externalProject = path.join(
        outside,
        path.basename(projectRelative),
      );
      fs.cpSync(
        path.join(fixture.sourceDir, projectRelative),
        externalProject,
        {
          recursive: true,
        },
      );
      const sentinel = path.join(
        externalProject,
        "node_modules",
        "outside-sentinel",
      );
      fs.writeFileSync(sentinel, "external dependencies");
      fixture.commands.length = 0;
      let redirected = false;

      assert.throws(
        () =>
          installHeadlampDesktopDependencies(
            fixture.sourceDir,
            (args, cwd, env) => {
              fixture.runStep(args, cwd, env);
              if ((path.relative(fixture.sourceDir, cwd) || ".") !== after)
                return;
              const linked = path.join(fixture.sourceDir, relative);
              renameFixtureDirectory(linked, `${linked}-original`);
              fs.symlinkSync(
                !relative.endsWith("node_modules")
                  ? externalProject
                  : path.join(externalProject, "node_modules"),
                linked,
                "junction",
              );
              redirected = true;
            },
            { ...fixture.options, reuseDependencies: false },
          ),
        /must stay within/,
      );

      assert.equal(redirected, true);
      assert.equal(fs.readFileSync(sentinel, "utf8"), "external dependencies");
      assert.deepEqual(fixture.commands, [
        "frontend:ci --prefer-offline --no-audit --no-fund --omit=dev",
        ".:run backend:build",
      ]);
      assert.equal(
        dependencyTargetMatches(fixture.rootDir, {
          platform: process.platform,
          arch: process.arch,
        }),
        false,
      );
    });
  }
}

test("installs only the Headlamp dependencies required by desktop packaging", (t) => {
  const fixture = desktopCacheFixture(t);
  installHeadlampDesktopDependencies(fixture.sourceDir, fixture.runStep, {
    ...fixture.options,
    reuseDependencies: false,
  });

  assert.deepEqual(fixture.commands, [
    "frontend:ci --prefer-offline --no-audit --no-fund --omit=dev",
    ".:run backend:build",
    "app:ci --prefer-offline --no-audit --no-fund --workspaces=false --install-links=false",
  ]);
  assert.equal(fixture.commands.length, HEADLAMP_DESKTOP_INSTALL_STEPS.length);
});

test("can defer backend compilation to the architecture-aware package hook", (t) => {
  const fixture = desktopCacheFixture(t);
  installHeadlampDesktopDependencies(fixture.sourceDir, fixture.runStep, {
    ...fixture.options,
    reuseDependencies: false,
    skipBackendBuild: true,
  });

  assert.deepEqual(fixture.commands, [
    "frontend:ci --prefer-offline --no-audit --no-fund --omit=dev",
    "app:ci --prefer-offline --no-audit --no-fund --workspaces=false --install-links=false",
  ]);
});

test("reads install deferrals from the npm lifecycle environment", (t) => {
  const fixture = desktopCacheFixture(t);
  const env = {
    ...fixture.env,
    HEADLAMP_SKIP_INSTALL_BACKEND_BUILD: "true",
    HEADLAMP_SKIP_INSTALL_FRONTEND: "true",
  };
  installHeadlampDesktopDependencies(
    fixture.sourceDir,
    (args, cwd, childEnv) => {
      assert.equal(childEnv, env);
      fixture.commands.push(
        `${path.relative(fixture.sourceDir, cwd) || "."}:${args.join(" ")}`,
      );
    },
    { rootDir: fixture.rootDir, reuseDependencies: false, env },
  );

  assert.deepEqual(fixture.commands, [
    "app:ci --prefer-offline --no-audit --no-fund --workspaces=false --install-links=false",
  ]);
});

test("defaults Headlamp installation to the consumer repository root", (t) => {
  const rootDir = path.resolve(__dirname, "..");
  const sourceDir = path.join(
    rootDir,
    "node_modules",
    "@headlamp-k8s",
    "headlamp-source",
    "source",
  );
  assert.equal(fs.existsSync(sourceDir), true);
  installHeadlampDesktopDependencies(
    sourceDir,
    (args, cwd, env) => {
      assert.equal(env, process.env);
      assert.deepEqual(args, HEADLAMP_DESKTOP_INSTALL_STEPS[2].args);
      assert.equal(cwd, path.join(sourceDir, "app"));
    },
    {
      skipBackendBuild: true,
      skipFrontendInstall: true,
      reuseDependencies: false,
    },
  );
});

test("installs only app dependencies when reusing prepared frontend assets", (t) => {
  const fixture = desktopCacheFixture(t);
  installHeadlampDesktopDependencies(fixture.sourceDir, fixture.runStep, {
    ...fixture.options,
    reuseDependencies: false,
    skipBackendBuild: true,
    skipFrontendInstall: true,
  });

  assert.deepEqual(fixture.commands, [
    "app:ci --prefer-offline --no-audit --no-fund --workspaces=false --install-links=false",
  ]);
});

test("stops the Headlamp desktop install at the first failed step", (t) => {
  const rootDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "failed desktop install-"),
  );
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const commands: string[] = [];
  t.mock.method(console, "log", () => undefined);
  assert.throws(
    () =>
      installHeadlampDesktopDependencies(
        path.join(rootDir, "source"),
        (args, cwd) => {
          commands.push(`${path.basename(cwd)}:${args.join(" ")}`);
          if (cwd.endsWith("frontend")) {
            throw new Error("clean install failed");
          }
        },
        { rootDir },
      ),
    /clean install failed/,
  );
  assert.deepEqual(commands, [
    "frontend:ci --prefer-offline --no-audit --no-fund --omit=dev",
  ]);
  assert.equal(
    dependencyTargetMatches(rootDir, {
      platform: process.platform,
      arch: process.arch,
    }),
    false,
  );
});

test("records the target only after a successful desktop install", (t) => {
  const rootDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "desktop install target-"),
  );
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  installHeadlampDesktopDependencies(
    path.join(rootDir, "source"),
    () => undefined,
    { rootDir },
  );

  assert.equal(
    dependencyTargetMatches(rootDir, {
      platform: process.platform,
      arch: process.arch,
    }),
    true,
  );
});

test("invalidates installed dependencies when a Headlamp lockfile changes", (t) => {
  const rootDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "desktop lock target-"),
  );
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const sourceDir = path.join(
    rootDir,
    "node_modules",
    "@headlamp-k8s",
    "headlamp-source",
    "source",
  );
  for (const directory of ["frontend", "app"]) {
    fs.mkdirSync(path.join(sourceDir, directory), { recursive: true });
    fs.writeFileSync(
      path.join(sourceDir, directory, "package-lock.json"),
      '{"version":1}\n',
    );
  }
  const target = { platform: process.platform, arch: process.arch };
  installHeadlampDesktopDependencies(sourceDir, () => undefined, { rootDir });
  assert.equal(dependencyTargetMatches(rootDir, target), true);

  fs.writeFileSync(
    path.join(sourceDir, "app", "package-lock.json"),
    '{"version":2}\n',
  );
  assert.equal(dependencyTargetMatches(rootDir, target), false);
});
