import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

const ROOT_DIR = path.resolve(__dirname, "..", "..");
const PACKAGE_DIR = path.join(ROOT_DIR, "packages", "headlamp-source");
const { packageDir: HEADLAMP_PACKAGE_DIR, sourceDir: HEADLAMP_SOURCE_DIR } =
  require(
    path.join(PACKAGE_DIR, "src", "lib", "paths.ts"),
  ).resolveInstalledHeadlampPaths(ROOT_DIR);

const { composePatchSeries } = require(
  path.join(PACKAGE_DIR, "src", "lib", "compose-patches.ts"),
);
const packageManifest = JSON.parse(
  fs.readFileSync(path.join(HEADLAMP_PACKAGE_DIR, "package.json"), "utf8"),
);
const rootManifest = JSON.parse(
  fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"),
);
const sourceManifest = JSON.parse(
  fs.readFileSync(path.join(HEADLAMP_SOURCE_DIR, "package.json"), "utf8"),
);
const appManifest = JSON.parse(
  fs.readFileSync(
    path.join(HEADLAMP_SOURCE_DIR, "app", "package.json"),
    "utf8",
  ),
);
const aksDesktopManifest = JSON.parse(
  fs.readFileSync(
    path.join(ROOT_DIR, "plugins", "aks-desktop", "package.json"),
    "utf8",
  ),
);
const packageLock = JSON.parse(
  fs.readFileSync(path.join(ROOT_DIR, "package-lock.json"), "utf8"),
);
const VERSION = `0.0.0-main.${rootManifest.headlampSource.revision.slice(0, 8)}`;
const { packagedExecutableCandidates } = require(
  path.join(HEADLAMP_PACKAGE_DIR, "src", "lib", "smoke-app.ts"),
);

test("the installed package is a complete pinned source distribution", () => {
  assert.equal(fs.lstatSync(HEADLAMP_PACKAGE_DIR).isSymbolicLink(), false);
  assert.equal(packageManifest.name, "@headlamp-k8s/headlamp-source");
  assert.equal(packageManifest.version, VERSION);
  assert.deepEqual(packageManifest.files, ["source", "src"]);
  assert.equal(
    packageManifest.repository.url,
    "https://github.com/kubernetes-sigs/headlamp.git",
  );
  assert.deepEqual(rootManifest.headlampSource, {
    revision: "fe28ef0da8e58a89d9f91e9b9389ad13c1e532f2",
  });
  assert.deepEqual(packageManifest.headlampSource, {
    ...rootManifest.headlampSource,
    goVersion: "1.26.12",
  });
  for (const file of [
    "package.json",
    "Dockerfile",
    "Dockerfile.plugins",
    "backend/go.mod",
    "frontend/package-lock.json",
    "app/package-lock.json",
  ]) {
    assert.equal(
      fs.statSync(path.join(HEADLAMP_SOURCE_DIR, file)).isFile(),
      true,
    );
  }
});

test("installed activity resize callbacks tolerate a torn-down window", () => {
  const activityModule = path.join(
    HEADLAMP_SOURCE_DIR,
    "frontend/src/components/activity/activitySlice.tsx",
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--eval",
      `
    const assert = require('node:assert/strict');
    const { mock } = require('node:test');
    const { activitySlice } = require(${JSON.stringify(activityModule)});
    const callbacks = [];
    mock.method(globalThis, 'setTimeout', callback => callbacks.push(callback));
    const flush = () => callbacks.splice(0).forEach(callback => callback());
    const browserWindow = new EventTarget();
    Object.defineProperty(browserWindow, 'innerWidth', { value: 1920 });
    globalThis.window = browserWindow;
    let resized = 0;
    browserWindow.addEventListener('resize', () => resized++);
    const activity = { id: 'resize', content: null, location: 'split-right' };
    const { actions, reducer } = activitySlice;
    let state = reducer(undefined, actions.launchActivity(activity));
    flush();
    assert.equal(resized, 1);
    state = reducer(state, actions.update({ id: activity.id, title: 'Updated' }));
    flush();
    assert.equal(resized, 2);
    state = reducer(state, actions.launchActivity(activity));
    reducer(state, actions.update({ id: activity.id, minimized: true }));
    delete globalThis.window;
    assert.doesNotThrow(flush);
    assert.equal(resized, 2);
  `,
    ],
    { cwd: ROOT_DIR, encoding: "utf8" },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test("upstream Headlamp source is materialized instead of tracked", () => {
  const result = spawnSync(
    "git",
    ["ls-files", "packages/headlamp-source/source"],
    { cwd: ROOT_DIR, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "");
});

test("the install workflow owns and verifies the Headlamp patch", () => {
  const patchPath = `patches/headlamp-source@${VERSION}.patch`;
  assert.equal(rootManifest.headlampPatch.path, patchPath);
  assert.match(rootManifest.headlampPatch.integrity, /^sha512-/);
  const trackedPatch = spawnSync(
    "git",
    ["ls-files", "--error-unmatch", patchPath],
    { cwd: ROOT_DIR, encoding: "utf8" },
  );
  assert.equal(trackedPatch.status, 0, trackedPatch.stderr);
  const lockEntry =
    packageLock.packages["node_modules/@headlamp-k8s/headlamp-source"];
  assert.equal(lockEntry.version, VERSION);
  assert.equal(lockEntry.resolved, "file:packages/headlamp-source");
  const patch = fs.readFileSync(path.join(ROOT_DIR, patchPath));
  const composedPatch = composePatchSeries(ROOT_DIR);
  assert.equal(
    patch.equals(composedPatch),
    true,
    `stored patch length ${patch.length}, composed patch length ${composedPatch.length}`,
  );
  assert.doesNotMatch(
    patch.toString("utf8"),
    /^\+\s+"resolved": "https:\/\/[^\n"]*pkgs\.visualstudio\.com/m,
  );
  assert.equal(
    fs
      .statSync(
        path.join(HEADLAMP_SOURCE_DIR, "app", "scripts", "build-manifest.ts"),
      )
      .isFile(),
    true,
  );
});

test("the source package exports app and container build scripts", () => {
  assert.equal(packageManifest.dependencies.tsx, "4.23.1");
  for (const script of [
    "build",
    "build:app",
    "build:app:linux",
    "build:app:mac",
    "build:app:win",
    "build:container",
    "build:plugins-container",
    "bundle:plugins",
    "manifest:generate",
    "manifest:check",
    "smoke:app",
  ]) {
    assert.equal(typeof packageManifest.scripts[script], "string");
  }
  assert.match(
    appManifest.scripts.package,
    /copy-icons.+copy-plugins.+compile-electron/,
  );
  assert.equal(
    appManifest.scripts["package:prepared"],
    "electron-builder build --config electron-builder.config.ts --publish never",
  );
  assert.match(
    rootManifest.scripts["test:distribution"],
    /npm run headlamp:smoke --$/,
  );
});

test("the Headlamp loader gates development plugins through the hardened preload API", () => {
  const pluginLoader = fs.readFileSync(
    path.join(HEADLAMP_SOURCE_DIR, "frontend", "src", "plugin", "index.ts"),
    "utf8",
  );
  const preload = fs.readFileSync(
    path.join(HEADLAMP_SOURCE_DIR, "app", "electron", "preload.ts"),
    "utf8",
  );

  assert.match(pluginLoader, /await filterDisabledDevelopmentPlugins\(/);
  assert.match(
    preload,
    /getDevelopmentPluginsEnabled: \(\) => ipcRenderer\.invoke\('get-development-plugins'\)/,
  );
});

test("the patched Headlamp source exposes provider-scoped cluster registration", () => {
  const preload = fs.readFileSync(
    path.join(HEADLAMP_SOURCE_DIR, "app", "electron", "preload.ts"),
    "utf8",
  );
  const main = fs.readFileSync(
    path.join(HEADLAMP_SOURCE_DIR, "app", "electron", "main.ts"),
    "utf8",
  );
  const registration = fs.readFileSync(
    path.join(
      HEADLAMP_SOURCE_DIR,
      "app",
      "electron",
      "cluster-registration.ts",
    ),
    "utf8",
  );
  const pluginLoader = fs.readFileSync(
    path.join(HEADLAMP_SOURCE_DIR, "frontend", "src", "plugin", "index.ts"),
    "utf8",
  );
  const commandCapabilities = fs.readFileSync(
    path.join(
      HEADLAMP_SOURCE_DIR,
      "frontend",
      "src",
      "plugin",
      "commandCapabilities.ts",
    ),
    "utf8",
  );
  const registrationE2E = fs.readFileSync(
    path.join(
      HEADLAMP_SOURCE_DIR,
      "app",
      "e2e-tests",
      "tests",
      "clusterRegistration.spec.ts",
    ),
    "utf8",
  );
  const appWorkflow = fs.readFileSync(
    path.join(HEADLAMP_SOURCE_DIR, ".github", "workflows", "app.yml"),
    "utf8",
  );

  assert.match(
    preload,
    /registerCluster:[\s\S]*?ipcRenderer\.invoke\('register-cluster'/,
  );
  assert.match(main, /setupClusterRegistrationHandler\(/);
  assert.match(registration, /ipcMain\.handle\([\s\S]*?'register-cluster'/);
  assert.match(registration, /export interface ClusterRegistrationProvider/);
  assert.match(registration, /export async function registerCluster\(/);
  assert.match(pluginLoader, /getPluginClusterRegistrationArgValues\(/);
  assert.match(commandCapabilities, /capability\.source === plugin\.source/);
  assert.match(registrationE2E, /commandCapabilities\.register/);
  assert.match(registrationE2E, /failed integrity verification/);
  assert.match(registrationE2E, /persists provider credentials/);
  assert.match(appWorkflow, /tests\/clusterRegistration\.spec\.ts/);
  const policies = rootManifest.headlamp.runCommands.filter((policy) =>
    policy.plugins?.some((plugin) => plugin.packageName === "aks-desktop"),
  );
  assert.ok(policies.length >= 2);
  assert.ok(
    policies.every((policy) =>
      policy.clusterRegistrationProviders?.some(
        (provider) => provider.id === "azure",
      ),
    ),
  );
  assert.deepEqual(
    new Set(rootManifest.headlamp.build.externalTools.map((tool) => tool.id)),
    new Set(["az", "az-kubelogin", "az-python"]),
  );
  const pythonTool = rootManifest.headlamp.build.externalTools.find(
    (tool) => tool.id === "az-python",
  );
  assert.equal(
    pythonTool.platforms.darwin.path,
    "external-tools/az-cli/darwin/bin/python-wrapper",
  );
  assert.equal(
    pythonTool.platforms.linux.path,
    "external-tools/az-cli/linux/python/bin/python3",
  );
});

test("AKS supplies GitHub OAuth identity through its generated product manifest", () => {
  const { createProductTemplate } = require(
    path.join(PACKAGE_DIR, "src", "lib", "product-manifest.ts"),
  );
  const { validateBuildManifest } = require(
    path.join(HEADLAMP_SOURCE_DIR, "app", "scripts", "build-manifest.ts"),
  );
  const configuration = rootManifest.headlamp.githubOAuth;
  assert.equal(configuration?.clientId, "Iv23liWWbvrfIrA6WWj5");
  assert.equal(typeof configuration?.clientSecret, "string");
  assert.ok(configuration.clientSecret.length > 0);
  const oauthPolicies = rootManifest.headlamp.runCommands.filter(
    (policy) => policy.githubOAuth,
  );
  assert.equal(oauthPolicies.length, 2);
  assert.deepEqual(
    new Set(oauthPolicies.map((policy) => policy.pluginLocation)),
    new Set(["development", "shipped"]),
  );
  for (const policy of oauthPolicies) {
    assert.deepEqual(policy.plugins, [
      { bundleName: "aks-desktop", packageName: "aks-desktop" },
    ]);
  }
  for (const platform of ["linux", "darwin", "win32"]) {
    const manifest = validateBuildManifest(
      createProductTemplate(rootManifest, platform),
    );
    assert.deepEqual(manifest.githubOAuth, configuration);
    assert.equal(manifest.product.protocols.schemes[0], "aks-desktop");
  }
});

test("AKS desktop checks its own releases unless the environment disables it", (context) => {
  const { createProductTemplate } = require(
    path.join(PACKAGE_DIR, "src", "lib", "product-manifest.ts"),
  );
  const { readProductMetadata } = require(
    path.join(HEADLAMP_SOURCE_DIR, "app", "scripts", "product-metadata.ts"),
  );
  const { shouldCheckForAppUpdates } = require(
    path.join(
      HEADLAMP_SOURCE_DIR,
      "app",
      "electron",
      "shouldCheckForAppUpdates.ts",
    ),
  );
  const manifest = createProductTemplate(rootManifest, "linux");
  assert.equal(
    readProductMetadata(manifest).releaseRepository,
    "Azure/aks-desktop",
  );
  // The installed host must validate this field; otherwise it ignores it and
  // offers Headlamp releases to AKS desktop users.
  assert.throws(
    () => readProductMetadata({ product: { releaseRepository: "Azure" } }),
    /product\.releaseRepository/,
  );

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aks-update-check-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const manifestPath = path.join(directory, "app-build-manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.equal(shouldCheckForAppUpdates(manifestPath, {}), true);
  assert.equal(
    shouldCheckForAppUpdates(manifestPath, {
      HEADLAMP_CHECK_FOR_UPDATES: "false",
    }),
    false,
  );
});

test("AKS supplies its Azure OAuth scopes through the generated product manifest", () => {
  const { createProductTemplate } = require(
    path.join(PACKAGE_DIR, "src", "lib", "product-manifest.ts"),
  );
  const { validateBuildManifest } = require(
    path.join(HEADLAMP_SOURCE_DIR, "app", "scripts", "build-manifest.ts"),
  );
  const configuration = rootManifest.headlamp.azureOAuth;
  const publicCloud = configuration.clouds.find(
    (cloud) => cloud.name === "AzureCloud",
  );
  const chinaCloud = configuration.clouds.find(
    (cloud) => cloud.name === "AzureChinaCloud",
  );
  const oauthPolicies = rootManifest.headlamp.runCommands.filter((policy) =>
    policy.privateCapabilities?.includes("azureOAuth"),
  );
  assert.equal(oauthPolicies.length, 2);
  assert.deepEqual(
    new Set(oauthPolicies.map((policy) => policy.environment)),
    new Set(["development", "production"]),
  );
  for (const policy of oauthPolicies) {
    assert.deepEqual(policy.plugins, [
      { bundleName: "aks-desktop", packageName: "aks-desktop" },
    ]);
    assert.equal(
      policy.pluginLocation,
      policy.environment === "development" ? "development" : "shipped",
    );
  }
  assert.ok(publicCloud);
  assert.ok(chinaCloud);
  assert.ok(
    publicCloud.scopes.includes(
      "https://prometheus.monitor.azure.com/.default",
    ),
  );
  assert.ok(
    chinaCloud.scopes.includes("https://prometheus.monitor.azure.cn/.default"),
  );
  for (const platform of ["linux", "darwin", "win32"]) {
    const manifest = validateBuildManifest(
      createProductTemplate(rootManifest, platform),
    );
    assert.deepEqual(manifest.azureOAuth, configuration);
  }
});

test("the installed host provides the GitHub sign-in, callback and refresh bridge", () => {
  const electronFile = (name: string) =>
    fs.readFileSync(
      path.join(HEADLAMP_SOURCE_DIR, "app", "electron", name),
      "utf8",
    );
  const preload = electronFile("preload.ts");
  assert.match(preload, /githubOAuth:/);
  assert.doesNotMatch(
    preload,
    /\n  (?:startGitHubOAuth|onGitHubOAuthCallback|refreshGitHubOAuth):/,
  );
  const loader = fs.readFileSync(
    path.join(HEADLAMP_SOURCE_DIR, "frontend", "src", "plugin", "index.ts"),
    "utf8",
  );
  assert.match(loader, /pluginGitHubOAuth/);
  assert.match(electronFile("main.ts"), /setupGitHubOAuth/);
  const provider = electronFile("githubOAuth.ts");
  assert.match(provider, /registerOAuthProvider/);
  assert.match(provider, /code_challenge_method: 'S256'/);
  assert.match(provider, /code_verifier:/);
  assert.doesNotMatch(provider, /GITHUB_OAUTH_CALLBACK|webContents\.send/);
  assert.doesNotMatch(provider, /Iv23liWWbvrfIrA6WWj5|aks-desktop/);
  assert.doesNotMatch(provider, /secure-storage\.json|safeStorage/);
});

test("the installed host brokers Azure requests without exposing bearer tokens", () => {
  const preload = fs.readFileSync(
    path.join(HEADLAMP_SOURCE_DIR, "app", "electron", "preload.ts"),
    "utf8",
  );
  const provider = fs.readFileSync(
    path.join(HEADLAMP_SOURCE_DIR, "app", "electron", "azureOAuth.ts"),
    "utf8",
  );
  const facade = fs.readFileSync(
    path.join(
      HEADLAMP_SOURCE_DIR,
      "frontend",
      "src",
      "plugin",
      "azureOAuth.ts",
    ),
    "utf8",
  );
  assert.match(preload, /azureOAuth:[\s\S]*?request:/);
  assert.doesNotMatch(preload, /azureOAuth:[\s\S]*?getToken:/);
  assert.match(provider, /AZURE_OAUTH_REQUEST/);
  assert.match(provider, /allowedRequestDestination/);
  assert.doesNotMatch(provider, /accessToken: token\.token/);
  assert.match(facade, /requestAzure/);
  assert.doesNotMatch(facade, /getAzureToken/);
});

test("source builds use explicit, reviewed install scripts", () => {
  for (const lifecycle of ["preinstall", "install", "postinstall"]) {
    assert.equal(packageManifest.scripts[lifecycle], undefined);
  }
  assert.equal(
    packageManifest.scripts.prepare,
    "node --experimental-strip-types src/bin/update-source.ts --prepare",
  );
  assert.equal(
    packageManifest.scripts["install:all"],
    "npm --prefix source run install:all",
  );

  const appManifest = JSON.parse(
    fs.readFileSync(
      path.join(HEADLAMP_SOURCE_DIR, "app", "package.json"),
      "utf8",
    ),
  );
  const appLock = JSON.parse(
    fs.readFileSync(
      path.join(HEADLAMP_SOURCE_DIR, "app", "package-lock.json"),
      "utf8",
    ),
  );
  const electronVersion = appLock.packages["node_modules/electron"].version;
  assert.deepEqual(appManifest.allowScripts, {
    electron: true,
  });
  assert.equal(appManifest.devDependencies.electron, `^${electronVersion}`);
  for (const script of ["dev-only-app", "dev-only-app:debug"]) {
    assert.match(
      appManifest.scripts[script],
      /HEADLAMP_BACKEND_TOKEN=headlamp/,
    );
  }
  assert.doesNotMatch(appManifest.scripts.package, /npm run build/);
  assert.match(appManifest.scripts.package, /npm run copy-icons/);
  assert.match(appManifest.scripts.package, /npm run copy-plugins/);
  assert.match(appManifest.scripts.package, /npm run compile-electron/);
  assert.equal(
    (
      appManifest.scripts.package.match(/(?:^|&& )electron-builder build/g) ??
      []
    ).length,
    1,
  );

  const frontendManifest = JSON.parse(
    fs.readFileSync(
      path.join(HEADLAMP_SOURCE_DIR, "frontend", "package.json"),
      "utf8",
    ),
  );
  assert.equal(frontendManifest.dependencies.tsx, "4.23.1");
  assert.equal(frontendManifest.allowScripts, undefined);
  assert.match(
    frontendManifest.scripts.start,
    /REACT_APP_HEADLAMP_BACKEND_TOKEN=headlamp/,
  );
  assert.match(
    sourceManifest.scripts["backend:start"],
    /HEADLAMP_BACKEND_TOKEN=headlamp/,
  );
  assert.equal(
    frontendManifest.scripts.postbuild,
    "tsx ./scripts/precompress-build.ts build",
  );
  assert.equal(frontendManifest.scripts["build:rsbuild"], undefined);
  assert.equal(frontendManifest.scripts["postbuild:rsbuild"], undefined);
  assert.equal(sourceManifest.devDependencies.tsx, "4.23.1");
  assert.match(
    sourceManifest.scripts["app:prepare"],
    /tsx \.\/scripts\/setup-plugins\.ts/,
  );
  assert.match(sourceManifest.scripts["app:build"], /npm run app:prepare/);
  assert.match(sourceManifest.scripts["app:build:dir"], /npm run app:prepare/);
  assert.match(
    sourceManifest.scripts["app:start"],
    /tsx \.\/scripts\/setup-plugins\.ts/,
  );
  assert.match(
    fs.readFileSync(
      path.join(
        HEADLAMP_SOURCE_DIR,
        "plugins",
        "headlamp-plugin",
        "dependencies-sync.js",
      ),
      "utf8",
    ),
    /dependenciesToNotCopy = \[[\s\S]*?'tsx'/,
  );
  for (const lockPath of [
    "package-lock.json",
    "app/package-lock.json",
    "frontend/package-lock.json",
  ]) {
    assert.doesNotMatch(
      fs.readFileSync(path.join(HEADLAMP_SOURCE_DIR, lockPath), "utf8"),
      /\.pkgs\.visualstudio\.com/,
    );
  }
});

test("packaged source file filtering ignores nested node_modules", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "headlamp-files-filter-"),
  );
  try {
    fs.writeFileSync(path.join(directory, "included.tsx"), "");
    fs.mkdirSync(path.join(directory, "node_modules"));
    fs.writeFileSync(path.join(directory, "node_modules", "ignored.tsx"), "");
    const { sync } = require(
      path.join(
        HEADLAMP_SOURCE_DIR,
        "frontend",
        "src",
        "filesFilter",
        "filesFilter.ts",
      ),
    );

    assert.deepEqual(
      sync("^.*\\.tsx$", { ignore: /node_modules/, baseDir: directory }),
      [path.join(directory, "included.tsx")],
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("the root package supports the standard npm start command", () => {
  assert.equal(rootManifest.scripts.start, "npm run dev");
  assert.equal(
    rootManifest.scripts.postinstall,
    "npm run headlamp:patch-installed && npm run install:all",
  );
  assert.equal(
    rootManifest.devDependencies["@headlamp-k8s/headlamp-source"],
    "file:packages/headlamp-source",
  );
  assert.equal(
    rootManifest.scripts["headlamp:prepare"],
    "node --experimental-strip-types packages/headlamp-source/src/bin/update-source.ts --prepare --root .",
  );
  assert.equal(typeof rootManifest.scripts.dev, "string");
});

test("root builds package supported host targets independently", () => {
  assert.equal(
    rootManifest.scripts.build,
    "tsx ./build/build-host-platform.ts",
  );
  for (const target of [
    "linux:x64",
    "linux:arm64",
    "mac:x64",
    "mac:arm64",
    "win:x64",
    "win:arm64",
  ]) {
    assert.match(
      rootManifest.scripts[`build:${target}`],
      /build\/package-target\.ts/,
    );
  }
  assert.equal(rootManifest.scripts["build:linux:armv7l"], undefined);
  assert.equal(
    rootManifest.scripts["headlamp:translations"],
    "node Localize/translation-manager.mjs distribute-packaged",
  );
  assert.match(
    rootManifest.scripts["headlamp:assemble"],
    /headlamp:translations/,
  );
});

test("explicit Linux targets do not inherit a foreign architecture from consumer configuration", () => {
  const fromApp = require("node:module").createRequire(
    path.join(HEADLAMP_SOURCE_DIR, "app", "package.json"),
  );
  const { computeArchToTargetNamesMap } = fromApp(
    "app-builder-lib/out/targets/targetFactory",
  );
  const { Platform } = fromApp("app-builder-lib/out/core");
  const { Arch } = fromApp("builder-util");
  const { packageArguments } = require(
    path.join(ROOT_DIR, "build", "package-target.ts"),
  );
  for (const arch of ["x64", "arm64"]) {
    const targets = packageArguments("linux", arch).slice(1, -1);
    const result = computeArchToTargetNamesMap(
      new Map([[Arch[arch], targets]]),
      {
        platformSpecificBuildOptions: {
          target: rootManifest.headlamp.targets.linux,
        },
      },
      Platform.LINUX,
    );
    assert.deepEqual(
      [...result.keys()],
      [Arch[arch]],
      `Only ${arch} packages may be produced`,
    );
    assert.deepEqual(result.get(Arch[arch]), targets);
  }
});

test("consumer Linux targets enable native ARM64 DEB without changing other platforms", async () => {
  const { createProductTemplate } = require(
    path.join(PACKAGE_DIR, "src/lib/product-manifest.ts"),
  );
  const { applyBuildTargets } = await import(
    pathToFileURL(
      path.join(HEADLAMP_SOURCE_DIR, "app/scripts/build-manifest.ts"),
    ).href
  );
  const configured = applyBuildTargets(
    appManifest.build,
    createProductTemplate(rootManifest, "linux"),
  );
  assert.deepEqual(configured.linux.target, [
    { target: "AppImage", arch: ["x64"] },
    { target: "deb", arch: ["x64", "arm64"] },
    { target: "tar.gz", arch: ["x64", "arm64"] },
  ]);
  assert.deepEqual(configured.mac, appManifest.build.mac);
  assert.deepEqual(configured.win, appManifest.build.win);
});

test("the combined macOS build reports shared and per-target timings", () => {
  const workflow = fs.readFileSync(
    path.join(ROOT_DIR, ".github", "workflows", "1es-pipeline-mac.yml"),
    "utf8",
  );
  for (const phase of ["npm bootstrap", "root npm ci"]) {
    assert.equal(
      workflow.match(new RegExp(`\\[build-timing\\] ${phase} started at`, "g"))
        ?.length,
      1,
    );
    assert.equal(
      workflow.match(
        new RegExp(`\\[build-timing\\] ${phase} completed in`, "g"),
      )?.length,
      1,
    );
  }
  for (const phase of [
    "build attempt",
    "distribution verification",
    "artifact collection",
  ]) {
    assert.match(workflow, new RegExp(`\\[build-timing\\] ${phase} \\$arch`));
  }
});

test("one Intel-hosted macOS job packages x64 and native ARM64 tools", () => {
  const workflow = fs.readFileSync(
    path.join(ROOT_DIR, ".github", "workflows", "1es-pipeline-mac.yml"),
    "utf8",
  );
  const buildStage = workflow.slice(
    workflow.indexOf("- stage: Build_macOS"),
    workflow.indexOf("- stage: Sign_arm64"),
  );

  assert.doesNotMatch(workflow, /stage: Build_(?:arm64|x64)/);
  assert.equal(workflow.match(/job: BuildJob_macOS/g)?.length, 1);
  assert.doesNotMatch(buildStage, /macos-15-arm64|hostArchitecture: arm64/);
  assert.match(buildStage, /task: UsePythonVersion@0/);
  assert.match(buildStage, /versionSpec: '3\.13'/);
  assert.match(buildStage, /for arch in x64 arm64/);
  assert.doesNotMatch(buildStage, /HEADLAMP_SKIP_INSTALL_BACKEND_BUILD/);
  assert.match(buildStage, /build:mac:\$arch" -- --reuse-prepared-assets/);
  assert.match(buildStage, /verification_command='test:distribution'/);
  assert.match(buildStage, /verification_command='test:post-build'/);
  assert.match(
    buildStage,
    /targetPath: \$\(Build\.ArtifactStagingDirectory\)\/arm64/,
  );
  assert.match(
    buildStage,
    /targetPath: \$\(Build\.ArtifactStagingDirectory\)\/x64/,
  );
  assert.match(buildStage, /artifactName: unsigned-dmg-arm64/);
  assert.match(buildStage, /artifactName: unsigned-dmg-x64/);
  assert.match(buildStage, /-name "aks-desktop\*-\$arch\.dmg"/);
  assert.match(workflow, /dependsOn: Build_macOS/g);
  assert.equal(workflow.match(/dependsOn: Build_macOS/g)?.length, 2);
});

test("cross-built ARM tools use structural verification on the Intel host", () => {
  const verifier = fs.readFileSync(
    path.join(ROOT_DIR, "build", "verify-bundled-tools.ts"),
    "utf8",
  );
  assert.match(verifier, /canInvokePackagedRuntime/);
  assert.match(
    verifier,
    /Skipped \$\{AZURE_CLI_RUNTIME_ARCH\} runtime invocation/,
  );
  assert.match(verifier, /Cross-built runtime architecture/);
  assert.match(verifier, /invalidInstalledAzureCliExtensions/);

  const installer = fs.readFileSync(
    path.join(ROOT_DIR, "build", "download-az-cli.ts"),
    "utf8",
  );
  assert.match(
    installer,
    /verifyExtensionCache\(extensionDir, extensionDir, hostPython, true\)/,
  );
  assert.match(installer, /cache verification failed; rebuilding/);
  assert.match(
    installer,
    /cache structurally verified for \$\{target\.platform\}\/\$\{target\.arch\}/,
  );
  assert.ok(
    installer.indexOf(
      "canInvokePackagedRuntime(target.platform, runtimeArch)",
    ) < installer.indexOf("fs.rmSync(TARGET_DIR"),
  );
});

test("Linux post-build requires ELF inspection and native offline CLI proof without timeout skips", () => {
  const verifier = fs
    .readFileSync(path.join(ROOT_DIR, "build/verify-bundled-tools.ts"), "utf8")
    .replace(/\r\n/g, "\n");
  assert.match(
    verifier,
    /verifyLinuxApp\(BUILD_DIST_DIR, TARGET_ARCH, PRODUCT_CONFIG\.product\.version\)/,
  );
  assert.ok(
    verifier.indexOf("verifyLinuxApp(BUILD_DIST_DIR") <
      verifier.lastIndexOf("testAzureCliInvocation();"),
  );
  assert.match(verifier, /verifyLinuxProxyHelp\(azExecutable, TARGET_ARCH\)/);
  assert.match(verifier, /withLinuxAzureConfig\(azExecutable/);
  assert.equal(
    verifier.match(
      /CURRENT_PLATFORM !== 'linux' && errorMessage\.includes\('ETIMEDOUT'\)/g,
    )?.length,
    2,
  );
  assert.equal(
    verifier.match(/CURRENT_PLATFORM !== 'linux',\n\s+`Skipped/g)?.length,
    2,
  );
});
test("macOS builds cache verified Azure CLI extensions after npm ci", () => {
  const workflow = fs.readFileSync(
    path.join(ROOT_DIR, ".github", "workflows", "1es-pipeline-mac.yml"),
    "utf8",
  );
  assert.equal(
    workflow.match(/Resolve Azure CLI extension caches/g)?.length,
    1,
  );
  assert.equal(workflow.match(/Cache Azure CLI extensions/g)?.length, 1);
  assert.equal(workflow.match(/Report Azure CLI cache result/g)?.length, 1);
  assert.equal(
    workflow.match(
      /azure-cli-cache-key\.ts --platform=darwin --arch=(?:arm64|x64)/g,
    )?.length,
    2,
  );
  assert.equal(
    workflow.match(/cacheHitVar: AZ_CLI_EXTENSION_CACHE_HIT/g)?.length,
    1,
  );
  assert.equal(workflow.match(/azure-cli-extensions-v2/g)?.length, 1);
  assert.equal(
    workflow.match(/path: '\$\(AZ_CLI_EXTENSION_CACHE_ROOT\)'/g)?.length,
    1,
  );
  assert.doesNotMatch(workflow, /azure-cli-extensions-v2[^\n]+restoreKeys/);
  assert.ok(
    workflow.indexOf("npm ci --prefer-offline") <
      workflow.indexOf("Cache Azure CLI extensions"),
  );
  assert.ok(
    workflow.indexOf("Cache Azure CLI extensions") <
      workflow.indexOf("Build AKS desktop"),
  );
});

test("Linux 1ES collects two native unsigned producers before its single DEB signing pass", () => {
  const workflow = fs.readFileSync(
    path.join(ROOT_DIR, ".github/workflows/1es-pipeline-linux.yml"),
    "utf8",
  );
  const arm = workflow.slice(
    workflow.indexOf("- job: Arm64Job"),
    workflow.indexOf("- job: HostJob"),
  );
  const host = workflow.slice(workflow.indexOf("- job: HostJob"));
  function assertExplicitArmPool(job: string): void {
    for (const field of ["name", "image"]) {
      const value = new RegExp(`^\\s+${field}:([^#\\n]*)`, "m")
        .exec(job)?.[1]
        .trim()
        .replace(/^(['"])(.*)\1$/, "$2")
        .trim();
      assert.ok(
        value && value.toLowerCase() !== "default",
        `ARM pool requires explicit ${field}, not a pool default`,
      );
    }
  }
  assertExplicitArmPool(arm);
  // Filling the approved infrastructure gap must not require changing this contract.
  assertExplicitArmPool(
    arm
      .replace("staging-pool-arm64-mariner-2", "user-verified-arm64-pool")
      .replace("TODO_VERIFIED_ARM64_IMAGE_ALIAS", "user-verified-arm64-image"),
  );
  assert.throws(
    () =>
      assertExplicitArmPool(arm.replace(/image:[^\n]+/, "image: # no alias")),
    /explicit image/,
  );
  assert.throws(
    () => assertExplicitArmPool(arm.replace(/image:[^\n]+/, "image: default")),
    /explicit image/,
  );
  assert.throws(
    () => assertExplicitArmPool(arm.replace(/image:[^\n]+/, "image: ''")),
    /explicit image/,
  );
  assert.match(arm, /hostArchitecture: arm64/);
  assert.match(arm, /ARCH: arm64/);
  assert.match(arm, /artifactName: aks-desktop-linux-arm64-unsigned/);
  assert.match(arm, /npm run build:linux:arm64/);
  assert.match(arm, /npm run test:post-build/);
  assert.match(
    arm,
    /--stage-from="\$dist" --dir="\$stage" --version="\$version" --arches=arm64/,
  );
  assert.doesNotMatch(arm, /EsrpCodeSigning|UseDotNet|AppImage/);
  assert.match(host, /dependsOn: Arm64Job/);
  assert.match(
    host,
    /task: DownloadPipelineArtifact@2[\s\S]*artifactName: aks-desktop-linux-arm64-unsigned[\s\S]*targetPath: \$\(Pipeline.Workspace\)\/arm64-download/,
  );
  assert.match(host, /--dir="\$arm" --version="\$version" --arches=arm64/);
  assert.match(
    host,
    /--stage-from="\$dist" --dir="\$stage" --version="\$version" --arches=x64/,
  );
  assert.match(host, /aks-desktop_\$\{version\}-1_arm64\.deb/);
  assert.match(host, /aks-desktop-\$\{version\}-linux-arm64\.tar\.gz/);
  assert.match(
    host,
    /--dir="\$stage" --version="\$version" --arches=x64,arm64/,
  );
  assert.ok(
    host.indexOf("--arches=x64,arm64") <
      host.indexOf("- task: EsrpCodeSigning@6"),
  );
  assert.equal(workflow.match(/task: EsrpCodeSigning@6/g)?.length, 1);
  assert.match(host, /Pattern: "\*\.deb"/);
  assert.doesNotMatch(workflow, /DEB_PATH=|TARGZ_FILES=|-print -quit/);
  assert.equal(
    workflow.match(/BUILD_BUILDNUMBER: \$\(Build.BuildNumber\)/g)?.length,
    4,
  );
  assert.match(workflow, /artifactName: aks-desktop-signed/);
});
test("GitHub Linux captures native proof even on failure and uploads only validated DEB/tar packages", () => {
  const workflow = fs
    .readFileSync(
      path.join(ROOT_DIR, ".github/workflows/build-app-linux.yml"),
      "utf8",
    )
    .replace(/\r\n/g, "\n");
  assert.match(workflow, /arch: x64\n\s+runner: ubuntu-24\.04\n/);
  assert.match(workflow, /arch: arm64\n\s+runner: ubuntu-24\.04-arm/);
  assert.match(
    workflow,
    /ref: \$\{\{ github.event.inputs.aks_plugin_branch \}\}/,
  );
  assert.match(workflow, /uname -m/);
  assert.match(workflow, /process.arch/);
  assert.match(workflow, /git rev-parse HEAD/);
  const capture = workflow.slice(
    workflow.indexOf("- name: Capture package diagnostics"),
    workflow.indexOf("- name: Validate the packaged application"),
  );
  assert.match(capture, /if: always\(\)/);
  assert.match(capture, /dpkg-deb -I "\$file"/);
  assert.match(capture, /sha256sum "\$file"/);
  assert.match(capture, /tar -tf "\$file"/);
  assert.match(capture, /--elf-tree="\$unpacked"/);
  assert.ok(
    workflow.indexOf("Capture package diagnostics") >
      workflow.indexOf("npm run build:linux:"),
  );
  assert.match(
    workflow,
    /set -euo pipefail[\s\S]+npm run test:distribution -- --no-sandbox 2>&1 \| tee/,
  );
  assert.match(
    workflow,
    /--stage-from="\$dist" --dir=linux-packages --version="\$version" --arches=\$\{\{ matrix.arch \}\}/,
  );
  assert.doesNotMatch(workflow, /continue-on-error|dist\/aks-desktop\*/);
  const upload = workflow.slice(
    workflow.indexOf("- name: Upload Linux build artifact"),
    workflow.indexOf("- name: Upload Linux proof"),
  );
  assert.match(upload, /if-no-files-found: error/);
  assert.match(
    upload,
    /path: \|\n\s+linux-packages\/aks-desktop_\*-1_\*\.deb\n\s+linux-packages\/aks-desktop-\*-linux-\*\.tar\.gz/,
  );
  assert.doesNotMatch(upload, /AppImage/);
  const proof = workflow.slice(workflow.indexOf("- name: Upload Linux proof"));
  assert.match(proof, /if: always\(\)/);
  assert.match(proof, /name: aks-desktop-linux-\$\{\{ matrix.arch \}\}-proof/);
  assert.match(proof, /if-no-files-found: error/);
});
test("build workflows derive Go and cache modules plus compiled outputs", () => {
  for (const [file, expectedCacheCount] of [
    ["1es-pipeline.yml", 1],
    ["1es-pipeline-linux.yml", 2],
    ["1es-pipeline-mac.yml", 1],
  ] as const) {
    const workflow = fs.readFileSync(
      path.join(ROOT_DIR, ".github", "workflows", file),
      "utf8",
    );
    assert.doesNotMatch(workflow, /parameters\.goVersion|default: 1\.26\./);
    assert.match(
      workflow,
      /node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --experimental-strip-types build\/go-version\.ts/,
    );
    assert.equal(
      workflow.match(/Resolve Headlamp Go version/g)?.length,
      expectedCacheCount,
    );
    assert.equal(
      workflow.match(/Cache Go module downloads/g)?.length,
      expectedCacheCount,
    );
    assert.equal(
      workflow.match(/Cache Go build outputs/g)?.length,
      expectedCacheCount,
    );
    assert.equal(
      workflow.match(/cacheHitVar: GO_MODULE_CACHE_HIT/g)?.length,
      expectedCacheCount,
    );
    assert.equal(
      workflow.match(/cacheHitVar: GO_BUILD_CACHE_HIT/g)?.length,
      expectedCacheCount,
    );
    assert.equal(
      workflow.match(/Report Go cache results/g)?.length,
      expectedCacheCount,
    );
    assert.equal(
      workflow.match(/path: '\$\(GOMODCACHE\)'/g)?.length,
      expectedCacheCount,
    );
    assert.equal(
      workflow.match(/path: '\$\(GOCACHE\)'/g)?.length,
      expectedCacheCount,
    );
    for (const key of workflow.match(/^\s+key: 'go-.+$/gm) ?? []) {
      assert.match(key, /\$\(Build\.SourceVersion\)/);
      assert.doesNotMatch(key, /backend\/go\.(?:mod|sum)/);
      if (key.includes("go-mod-v3")) {
        assert.doesNotMatch(key, /\$\(ARCH\)/);
      }
      if (key.includes("go-build-v3")) {
        if (file === "1es-pipeline-mac.yml") {
          assert.match(key, /macos-all/);
          assert.doesNotMatch(key, /\$\(ARCH\)/);
        } else {
          assert.match(key, /\$\(ARCH\)/);
        }
      }
    }
  }

  for (const file of [
    "build-app-linux.yml",
    "build-app-mac.yml",
    "build-app-win.yml",
  ]) {
    const workflow = fs.readFileSync(
      path.join(ROOT_DIR, ".github", "workflows", file),
      "utf8",
    );
    assert.match(
      workflow,
      /node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --experimental-strip-types build\/go-version\.ts/,
    );
    assert.ok(
      workflow.indexOf("Checkout this repository") <
        workflow.indexOf("Install golang"),
    );
    assert.ok(
      workflow.indexOf("Setup nodejs") <
        workflow.indexOf("Resolve Headlamp Go version"),
    );
    assert.ok(
      workflow.indexOf("Resolve Headlamp Go version") <
        workflow.indexOf("Install golang"),
    );
    assert.match(
      workflow,
      /go-version: \$\{\{ steps\.go-version\.outputs\.version \}\}/,
    );
    assert.match(
      workflow,
      /cache-dependency-path:[\s\S]+packages\/headlamp-source\/package\.json/,
    );
    assert.match(workflow, /cache-dependency-path:[\s\S]+patches\/\*\.patch/);
    assert.doesNotMatch(workflow, /go-version: '1\.26\./);
  }

  const ciWorkflow = fs.readFileSync(
    path.join(ROOT_DIR, ".github", "workflows", "ci.yml"),
    "utf8",
  );
  assert.ok(
    ciWorkflow.indexOf("Checkout code") < ciWorkflow.indexOf("Setup Node.js"),
  );
  assert.ok(
    ciWorkflow.indexOf("Setup Node.js") <
      ciWorkflow.indexOf("Resolve Headlamp Go version"),
  );
  assert.ok(
    ciWorkflow.indexOf("Resolve Headlamp Go version") <
      ciWorkflow.indexOf("Setup Go"),
  );
  assert.match(
    ciWorkflow,
    /go-version: \$\{\{ steps\.go-version\.outputs\.version \}\}/,
  );
  assert.match(
    ciWorkflow,
    /cache-dependency-path:[\s\S]+packages\/headlamp-source\/package\.json/,
  );
  assert.match(ciWorkflow, /cache-dependency-path:[\s\S]+patches\/\*\.patch/);
  assert.ok(
    ciWorkflow.indexOf("run frontend:install:ci") <
      ciWorkflow.indexOf("run frontend:test"),
  );
});

test("package targets have verified external tool runtimes", () => {
  const azureCli = rootManifest.config.externalTools.azureCli;
  assert.equal(azureCli.version, "2.90.0");
  assert.deepEqual(azureCli.extensionVersions, {
    connectedk8s: "1.11.3",
  });
  assert.deepEqual(azureCli.extensions, ["connectedk8s"]);
  assert.equal(rootManifest.config.externalTools.python.version, "3.14");
  for (const [extension, version] of Object.entries(
    azureCli.extensionVersions,
  ) as [string, string][]) {
    const extensionPackage = azureCli.extensionPackages[extension];
    assert.match(
      extensionPackage.url,
      /^https:\/\/azcliprod\.blob\.core\.windows\.net\//,
    );
    assert.match(
      extensionPackage.url,
      new RegExp(`${version.replaceAll(".", "\\.")}.*\\.whl$`),
    );
    assert.match(extensionPackage.checksum, /^[0-9a-f]{64}$/);
  }
  for (const platform of ["linux", "darwin"]) {
    for (const arch of ["x64", "arm64"]) {
      const python = rootManifest.config.externalTools.python[platform][arch];
      assert.match(python.url, /^https:\/\//);
      assert.match(python.checksum, /^[0-9a-f]{64}$/);

      const cliPackage = azureCli[platform][arch];
      assert.match(
        cliPackage.url,
        new RegExp(`/azure-cli-${azureCli.version}/`),
      );
      assert.match(cliPackage.url, /\.tar\.gz$/);
      assert.match(cliPackage.checksum, /^[0-9a-f]{64}$/);
    }
  }
  const windowsArm = azureCli.win32.arm64;
  const darwinArm = azureCli.darwin.arm64;
  const darwinPythonArm = rootManifest.config.externalTools.python.darwin.arm64;
  assert.equal(
    new URL(darwinArm.url).pathname.split("/").at(-1),
    `azure-cli-${azureCli.version}-macos-arm64.tar.gz`,
  );
  assert.match(
    new URL(darwinPythonArm.url).pathname.split("/").at(-1)!,
    /aarch64-apple-darwin/,
  );
  assert.equal(darwinArm.runtimeArch, undefined);
  assert.equal(darwinPythonArm.runtimeArch, undefined);
  assert.equal(
    new URL(windowsArm.url).pathname.split("/").at(-1),
    `azure-cli-${azureCli.version}-x64.zip`,
  );
  assert.equal(windowsArm.url, azureCli.win32.x64.url);
  assert.equal(windowsArm.checksum, azureCli.win32.x64.checksum);
  assert.match(windowsArm.checksum, /^[0-9a-f]{64}$/);
  assert.equal(windowsArm.runtimeArch, "x64");
});

test("shipped plugins use verified workspace and release sources", () => {
  const aiAssistant = (rootManifest.headlamp.plugins as any[]).find(
    (plugin) => plugin.name === "ai-assistant",
  );
  assert.deepEqual(aiAssistant, {
    name: "ai-assistant",
    packageName: "@headlamp-k8s/ai-assistant",
    archive:
      "https://github.com/headlamp-k8s/plugins/releases/download/ai-assistant-0.5.0-alpha/headlamp-k8s-ai-assistant-0.5.0-alpha.tar.gz",
    sha256: "efe29409e91e51240d312c0819a0a4b058c3d99bd08af39c6b3a8d04aea06ad8",
    enabledByDefault: true,
  });
  const catalog = (rootManifest.headlamp.plugins as any[]).find(
    (plugin) => plugin.name === "plugin-catalog",
  );
  assert.deepEqual(catalog, {
    name: "plugin-catalog",
    packageName: "@headlamp-k8s/plugin-catalog",
    archive:
      "https://github.com/headlamp-k8s/plugins/releases/download/plugin-catalog-0.5.0/headlamp-k8s-plugin-catalog-0.5.0.tar.gz",
    sha256: "0b9888d6d83fa0db2f2cb1fc6d998c1b67bfdde37ef1b46ca82bb372f21119e7",
    enabledByDefault: true,
  });
  assert.equal(
    rootManifest.scripts["install:all"],
    "tsx ./build/install-dependencies.ts",
  );
  assert.equal(
    rootManifest.scripts["headlamp:install"],
    "tsx ./build/install-headlamp-desktop.ts",
  );
  assert.match(rootManifest.scripts["plugin:install"], /^npm ci --prefix /);
  assert.match(
    rootManifest.scripts["plugin:install"],
    /--prefer-offline --no-audit --no-fund$/,
  );
  assert.equal(rootManifest.scripts["ai-assistant:install"], undefined);
  assert.equal(rootManifest.scripts["ai-assistant:build"], undefined);
  assert.match(rootManifest.scripts["i18n:collect"], /plugin:install-releases/);
  assert.match(
    rootManifest.scripts["headlamp:translations"],
    /distribute-packaged/,
  );
});

test("aks-mcp remains retired from AKS Desktop product policy and tools", () => {
  assert.doesNotMatch(
    JSON.stringify(rootManifest.config.externalTools),
    /aks-mcp/i,
  );
  assert.doesNotMatch(
    JSON.stringify(rootManifest.headlamp.runCommands),
    /aks-mcp/i,
  );
  assert.doesNotMatch(
    JSON.stringify(rootManifest.headlamp.plugins),
    /aks-mcp/i,
  );
});

test("AKS product policy owns development and production command grants", () => {
  const aksDesktop = (rootManifest.headlamp.plugins as any[]).find(
    (plugin) => plugin.name === "aks-desktop",
  );
  assert.equal(aksDesktop.capabilities, undefined);
  assert.equal(aksDesktopManifest.headlamp.runCommands, undefined);
  assert.equal(rootManifest.headlamp.runCommands.length, 6);
  const policies: any[] = rootManifest.headlamp.runCommands.slice(0, 4);
  assert.deepEqual(
    policies.map((policy) => ({
      environment: policy.environment,
      pluginLocation: policy.pluginLocation,
      plugins: policy.plugins,
    })),
    [
      {
        environment: "development",
        pluginLocation: "development",
        plugins: [{ bundleName: "aks-desktop", packageName: "aks-desktop" }],
      },
      {
        environment: "development",
        pluginLocation: "development",
        plugins: [
          {
            bundleName: "ai-assistant",
            packageName: "@headlamp-k8s/ai-assistant",
          },
        ],
      },
      {
        environment: "production",
        pluginLocation: "shipped",
        plugins: [{ bundleName: "aks-desktop", packageName: "aks-desktop" }],
      },
      {
        environment: "production",
        pluginLocation: "shipped",
        plugins: [
          {
            bundleName: "ai-assistant",
            packageName: "@headlamp-k8s/ai-assistant",
          },
        ],
      },
    ],
  );
  assert.deepEqual(policies[0].commands, policies[2].commands);
  assert.deepEqual(policies[1].commands, policies[3].commands);
  assert.equal(
    policies.every((policy) => policy.pluginExecutables === undefined),
    true,
  );
  const productGrants: any[] = policies[0].commands;
  assert.equal(
    productGrants.some((grant) => "command" in grant),
    false,
  );
  assert.equal(
    productGrants.some((grant) => "executable" in grant),
    false,
  );
  assert.ok(
    productGrants.some(
      (grant) =>
        grant.tool === "az" &&
        grant.args[0] === "version" &&
        grant.allowTrailingArgs,
    ),
    "Missing az version command grant",
  );
  for (const group of [
    "ad",
    "aks",
    "alerts-management",
    "config",
    "extension",
    "feature",
    "graph",
    "group",
    "identity",
    "monitor",
    "rest",
    "vm",
  ]) {
    assert.equal(
      productGrants.some(
        (grant) => grant.tool === "az" && grant.args[0] === group,
      ),
      false,
      `Unexpected az ${group} command grant`,
    );
  }
  assert.ok(
    productGrants.some(
      (grant) =>
        grant.tool === "kubectl" &&
        grant.args[0] === "config" &&
        grant.allowTrailingArgs,
    ),
    "Missing kubectl config command grant",
  );
  assert.deepEqual(policies[1].commands, [
    { tool: "gh", args: ["auth", "token"] },
    {
      tool: "az",
      args: [
        "account",
        "get-access-token",
        "--resource",
        "https://management.azure.com/",
        "--query",
        "accessToken",
        "-o",
        "tsv",
      ],
    },
  ]);
});

test("standalone local plugin owns its CLI without adding a shipped plugin or public catalog grant", () => {
  const policies: any[] = rootManifest.headlamp.runCommands.slice(4);
  assert.deepEqual(
    policies.map((policy) => policy.environment),
    ["development", "production"],
  );
  assert.deepEqual(policies[0].commands, policies[1].commands);
  for (const policy of policies) {
    assert.deepEqual(policy.targets, ["win32-x64"]);
    assert.equal(policy.pluginLocation, "development");
    assert.deepEqual(policy.plugins, [
      {
        bundleName: "developer-cluster",
        packageName: "@headlamp-k8s/developer-cluster",
      },
    ]);
    assert.deepEqual(policy.approvedCommands, policy.commands);
    assert.equal(policy.artifactHub, undefined);
    assert.deepEqual(policy.pluginExecutables, [{ tool: "aks-devctl" }]);
    // The plugin checks the platform itself; AKS Desktop registers no local provider.
    assert.equal(policy.clusterRegistrationProviders, undefined);
    assert.deepEqual(
      policy.commands.map((grant: any) => [
        grant.tool,
        grant.args.slice(0, 2).join(" "),
        !!grant.allowTrailingArgs,
      ]),
      [
        ["aks-devctl", "cluster get-versions", false],
        ["aks-devctl", "cluster show", false],
        ["aks-devctl", "cluster create", true],
        ["aks-devctl", "cluster delete", true],
        ["wsl", "--status", false],
        [
          "reg",
          "query HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss",
          false,
        ],
      ],
    );
  }
  assert.doesNotMatch(
    JSON.stringify(rootManifest.headlamp.plugins),
    /developer-cluster/,
  );
  assert.doesNotMatch(
    JSON.stringify(rootManifest.headlamp.build.externalTools),
    /developer-cluster/,
  );
  assert.doesNotMatch(
    JSON.stringify(rootManifest.config.externalTools),
    /developer-cluster/,
  );
  assert.doesNotMatch(
    JSON.stringify(rootManifest.headlamp.runCommands.slice(0, 4)),
    /developer-cluster/,
  );
  // The local CLI `aks-devctl` is granted only to the Developer Cluster plugin.
  assert.ok(
    !rootManifest.headlamp.build.externalTools.some(
      (tool: any) => tool.id === "aks-devctl",
    ),
  );
  assert.equal(rootManifest.config.externalTools["aks-devctl"], undefined);
  assert.ok(
    !rootManifest.headlamp.runCommands
      .slice(0, 4)
      .flatMap((policy: any) => [
        ...(policy.commands ?? []),
        ...(policy.approvedCommands ?? []),
      ])
      .some((grant: any) => grant.tool === "aks-devctl"),
  );
});

test("container builds do not require repository metadata", () => {
  const dockerfile = fs.readFileSync(
    path.join(HEADLAMP_SOURCE_DIR, "Dockerfile"),
    "utf8",
  );
  assert.doesNotMatch(dockerfile, /COPY \.git/);
  assert.match(dockerfile, /ARG HEADLAMP_SOURCE_COMMIT/);
  assert.match(dockerfile, /ARG HEADLAMP_BUILD_MANIFEST/);
  assert.match(
    packageManifest.scripts["build:container"],
    new RegExp(
      `--build-arg HEADLAMP_SOURCE_COMMIT=${rootManifest.headlampSource.revision}`,
    ),
  );
  assert.match(
    packageManifest.scripts["build:container"],
    /--build-arg HEADLAMP_BUILD_MANIFEST/,
  );
});

test("frontend identity comes from package and product metadata", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "headlamp-identity-"),
  );
  try {
    const manifestPath = path.join(directory, "product.json");
    const outputPath = path.join(directory, ".env");
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        product: {
          version: "1.2.3",
          productName: "Example Desktop",
          errorReporting: {
            githubIssueUrl:
              "https://github.com/example/product/issues/new?labels=bug",
            buttonLabel: "Contact support",
          },
        },
      }),
    );
    const result = spawnSync(
      process.execPath,
      [path.join(HEADLAMP_SOURCE_DIR, "frontend", "make-env.js"), outputPath],
      {
        cwd: path.join(HEADLAMP_SOURCE_DIR, "frontend"),
        env: {
          ...process.env,
          HEADLAMP_BUILD_MANIFEST: manifestPath,
          HEADLAMP_SOURCE_COMMIT: "0123456789abcdef",
        },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const environment = fs.readFileSync(outputPath, "utf8");
    assert.match(environment, /^REACT_APP_HEADLAMP_VERSION='0\.47\.0'$/m);
    assert.match(
      environment,
      /^REACT_APP_HEADLAMP_GIT_VERSION='0123456789abcdef'$/m,
    );
    assert.match(
      environment,
      /^REACT_APP_HEADLAMP_PRODUCT_NAME='Example Desktop'$/m,
    );
    assert.match(
      environment,
      /^REACT_APP_HEADLAMP_PRODUCT_VERSION='1\.2\.3'$/m,
    );
    assert.match(
      environment,
      /^REACT_APP_HEADLAMP_ERROR_REPORT_GITHUB_URL='https:\/\/github\.com\/example\/product\/issues\/new\?labels=bug'$/m,
    );
    assert.match(
      environment,
      /^REACT_APP_HEADLAMP_ERROR_REPORT_BUTTON_LABEL='Contact support'$/m,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("AKS desktop packaging rejects an empty backend application name", (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aks-backend-name-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { createManifest } = require(
    path.join(PACKAGE_DIR, "src", "lib", "generate-product-manifest.ts"),
  );
  const project = structuredClone(rootManifest);
  project.headlamp.build = {
    productNames: rootManifest.headlamp.build.productNames,
    resources: [],
    externalTools: [],
  };
  fs.writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify(project),
  );
  const { manifest } = createManifest({
    rootDir: directory,
    packageDir: HEADLAMP_PACKAGE_DIR,
    platform: "linux",
  });
  const manifestPath = path.join(directory, "product.json");
  manifest.product.backendAppName = "";
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const result = spawnSync(
    process.execPath,
    [
      "--eval",
      `
    require('app-builder-lib/out/util/config/config')
      .getConfig(process.cwd(), 'electron-builder.config.ts', {})
      .catch(error => { console.error(error.message); process.exit(1); });
  `,
    ],
    {
      cwd: path.join(HEADLAMP_SOURCE_DIR, "app"),
      env: { ...process.env, HEADLAMP_BUILD_MANIFEST: manifestPath },
      encoding: "utf8",
    },
  );
  assert.equal(
    result.status,
    1,
    result.stderr || "Empty backend name was accepted",
  );
  assert.match(result.stderr, /Build manifest product\.backendAppName/);
});

test("AKS desktop packages identify Microsoft as the product company", () => {
  assert.equal(rootManifest.headlamp.product.companyName, "Microsoft");
});

test("AKS desktop crash reports target the AKS Desktop issue form", () => {
  assert.deepEqual(rootManifest.headlamp.product.errorReporting, {
    githubIssueUrl:
      "https://github.com/Azure/aks-desktop/issues/new?labels=bug",
    buttonLabel: "Contact us",
  });
});

for (const [platform, platformKey] of [
  ["win32", "win"],
  ["darwin", "mac"],
  ["linux", "linux"],
]) {
  test(`${platform} packaging preserves AKS product metadata`, (context) => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "aks package version-"),
    );
    context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const { createManifest } = require(
      path.join(PACKAGE_DIR, "src", "lib", "generate-product-manifest.ts"),
    );
    const project = structuredClone(rootManifest);
    project.headlamp.build = {
      productNames: rootManifest.headlamp.build.productNames,
      resources: [],
      externalTools: [],
    };
    const manifestPath = path.join(directory, "product.json");
    for (const version of [rootManifest.version, "9.8.7"]) {
      project.version = version;
      project.headlamp.product.version = "0.0.0";
      fs.writeFileSync(
        path.join(directory, "package.json"),
        JSON.stringify(project),
      );
      const { manifest } = createManifest({
        rootDir: directory,
        packageDir: HEADLAMP_PACKAGE_DIR,
        platform,
      });
      assert.equal(manifest.product.version, version);
      assert.equal(manifest.product.backendAppName, "AKS desktop");
      assert.equal(manifest.product.appId, "com.microsoft.aksdesktop");
      assert.deepEqual(
        manifest.product.errorReporting,
        rootManifest.headlamp.product.errorReporting,
      );
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          pathToFileURL(require.resolve("tsx")).href,
          "--eval",
          `
            const config = require('./electron-builder.config.ts').default;
            const { AppInfo } = require('app-builder-lib/out/appInfo');
            const appPackage = require('./package.json');
            const metadata = { ...appPackage, ...config.extraMetadata };
            const options = config[process.argv[1]];
            const appInfo = new AppInfo({ metadata, config }, undefined, options);
            console.log(JSON.stringify({
              companyName: appInfo.companyName,
              appId: config.appId,
              copyright: appInfo.copyright,
              productName: appInfo.productName,
              productFilename: appInfo.productFilename,
              executableName: options.executableName,
              maintainer: options.maintainer,
              vendor: options.vendor,
              version: appInfo.version,
              buildVersion: appInfo.buildVersion,
              fileVersion: appInfo.shortVersion || appInfo.buildVersion,
              windowsProductVersion:
                appInfo.shortVersionWindows || appInfo.getVersionInWeirdWindowsForm(false),
              bundleVersion: options.bundleVersion || appInfo.buildVersion,
              bundleShortVersion: options.bundleShortVersion || appInfo.version,
            }));
          `,
          platformKey,
        ],
        {
          cwd: path.join(HEADLAMP_SOURCE_DIR, "app"),
          env: { ...process.env, HEADLAMP_BUILD_MANIFEST: manifestPath },
          encoding: "utf8",
        },
      );
      assert.equal(
        result.status,
        0,
        result.stderr || result.error?.message || "Version probe failed",
      );
      const effective = JSON.parse(result.stdout);
      assert.equal(effective.companyName, "Microsoft");
      assert.equal(effective.appId, "com.microsoft.aksdesktop");
      assert.match(effective.copyright, /Microsoft/);
      assert.doesNotMatch(effective.copyright, /Kinvolk/i);
      assert.equal(effective.version, version);
      assert.equal(effective.buildVersion, version);
      const executableName =
        platformKey === "linux" ? "aks-desktop" : "AKS desktop";
      assert.equal(effective.executableName, executableName);
      assert.equal(
        effective.productName,
        platformKey === "linux" ? "AKS-Desktop" : "AKS desktop",
      );
      assert.equal(effective.productFilename, executableName);
      if (platformKey === "linux") {
        assert.equal(
          effective.maintainer,
          "Microsoft <opencode@microsoft.com>",
        );
        assert.equal(effective.vendor, "Microsoft");
      }
      for (const arch of ["x64", "arm64"]) {
        const executable =
          platformKey === "mac"
            ? path.join("AKS desktop.app", "Contents", "MacOS", "AKS desktop")
            : platformKey === "win"
              ? "AKS desktop.exe"
              : "aks-desktop";
        const candidates = packagedExecutableCandidates(
          "/dist",
          manifest,
          platform,
          arch,
        );
        assert.ok(candidates.length > 0);
        assert.ok(
          candidates.every((candidate: string) =>
            candidate.endsWith(path.sep + executable),
          ),
        );
      }
      if (platformKey === "win") {
        assert.equal(effective.fileVersion, version);
        assert.equal(
          effective.windowsProductVersion,
          `${version.split("-")[0]}.0`,
        );
      } else if (platformKey === "mac") {
        assert.equal(effective.bundleVersion, version);
        assert.equal(effective.bundleShortVersion, version);
      }
    }
  });
}

test("error and not-found graphics use the product-owned artwork", (context) => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "aks error graphics-"),
  );
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { generateFrontendEnvironment } = require(
    path.join(ROOT_DIR, "build", "generate-frontend-environment.ts"),
  );
  const { sourceDir } = require(
    path.join(PACKAGE_DIR, "src", "lib", "paths.ts"),
  ).resolveInstalledHeadlampPaths(directory);
  fs.mkdirSync(path.join(sourceDir, "frontend"), { recursive: true });
  fs.mkdirSync(path.join(directory, "build", "icons"), { recursive: true });
  fs.writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify(rootManifest),
  );
  const graphics = [
    ["ERROR", "aks-desktop-error.svg"],
    ["NOT_FOUND", "aks-desktop-not-found.svg"],
  ];
  for (const [, graphic] of graphics) {
    fs.copyFileSync(
      path.join(ROOT_DIR, "build", "icons", graphic),
      path.join(directory, "build", "icons", graphic),
    );
  }
  const environment = parseEnv(
    fs.readFileSync(generateFrontendEnvironment(directory), "utf8"),
  );
  for (const [page, graphic] of graphics) {
    const key = `REACT_APP_HEADLAMP_${page}_PAGE_GRAPHIC`;
    const asset = fs.readFileSync(
      path.join(ROOT_DIR, "build", "icons", graphic),
    );
    assert.deepEqual(rootManifest.headlamp.build.frontendEnvironment[key], {
      file: `build/icons/${graphic}`,
    });
    assert.equal(
      environment[key],
      `data:image/svg+xml;base64,${asset.toString("base64")}`,
    );
    assert.match(
      environment[`REACT_APP_HEADLAMP_${page}_PAGE_TITLE`] ?? "",
      /AKS Desktop/,
    );
  }
  assert.notEqual(
    environment.REACT_APP_HEADLAMP_ERROR_PAGE_GRAPHIC,
    environment.REACT_APP_HEADLAMP_NOT_FOUND_PAGE_GRAPHIC,
  );
});

test("AKS product metadata packages its high-resolution tray icon on every desktop platform", (context) => {
  const trayIcon = "assets/aks-desktop-tray.png";
  assert.equal(rootManifest.headlamp.product.trayIcon, trayIcon);
  const configuredResource = rootManifest.headlamp.build.resources.find(
    (resource: { base: string; from: string; to: string }) =>
      resource.base === "project" &&
      resource.from === "build/icons/aks-desktop-tray.png" &&
      resource.to === trayIcon,
  );
  assert.ok(configuredResource);
  const icon = fs.readFileSync(path.join(ROOT_DIR, configuredResource.from));
  assert.equal(icon.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(icon.readUInt32BE(16), 704);
  assert.equal(icon.readUInt32BE(20), 704);
  assert.equal(icon[25], 6);

  const { createManifest } = require(
    path.join(PACKAGE_DIR, "src", "lib", "generate-product-manifest.ts"),
  );
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aks tray icon-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const iconPath = path.join(directory, configuredResource.from);
  fs.mkdirSync(path.dirname(iconPath), { recursive: true });
  fs.copyFileSync(path.join(ROOT_DIR, configuredResource.from), iconPath);
  const project = structuredClone(rootManifest);
  project.headlamp.build.externalTools = [];
  project.headlamp.build.icons = {};
  project.headlamp.build.resources = [configuredResource];
  fs.writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify(project),
  );

  for (const platform of ["darwin", "linux", "win32"]) {
    const { manifest, manifestPath } = createManifest({
      rootDir: directory,
      packageDir: HEADLAMP_PACKAGE_DIR,
      platform,
    });
    assert.equal(manifest.product.trayIcon, trayIcon);
    const trayResources = manifest.resources.common.filter(
      (resource: { to: string }) => resource.to === trayIcon,
    );
    assert.equal(trayResources.length, 1);
    assert.equal(
      path.resolve(path.dirname(manifestPath), trayResources[0].from),
      iconPath,
    );
    assert.deepEqual(fs.readFileSync(iconPath), icon);
  }
});

test("product packaging declares valid AKS icons for every desktop platform", () => {
  const icons = rootManifest.headlamp.build.icons;
  assert.deepEqual(icons, {
    mac: "build/icons/aks-desktop.icns",
    win: "build/icons/aks-desktop.ico",
    linux: "build/icons/aks-desktop.png",
  });
  const mac = fs.readFileSync(path.join(ROOT_DIR, icons.mac));
  assert.equal(mac.subarray(0, 4).toString("ascii"), "icns");
  assert.equal(mac.readUInt32BE(4), mac.length);
  const linux = fs.readFileSync(path.join(ROOT_DIR, icons.linux));
  assert.equal(linux.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(linux.readUInt32BE(16), 512);
  assert.equal(linux.readUInt32BE(20), 512);
  const windows = fs.readFileSync(path.join(ROOT_DIR, icons.win));
  assert.equal(windows.readUInt16LE(0), 0);
  assert.equal(windows.readUInt16LE(2), 1);
  const sizes = Array.from({ length: windows.readUInt16LE(4) }, (_, index) => ({
    width: windows[6 + index * 16] || 256,
    height: windows[7 + index * 16] || 256,
  }));
  assert.ok(sizes.some((size) => size.width >= 256 && size.height >= 256));
});

test("packaged executable paths come from product metadata", () => {
  const manifest = {
    product: { name: "fallback", productName: "Example Desktop" },
    platforms: {
      linux: { executableName: "example" },
      mac: { executableName: "example" },
      win: { executableName: "example" },
    },
  };
  assert.ok(
    packagedExecutableCandidates("/dist", manifest, "linux", "x64").includes(
      path.resolve("/dist/linux-unpacked/example"),
    ),
  );
  assert.ok(
    packagedExecutableCandidates("/dist", manifest, "win32", "x64").includes(
      path.resolve("/dist/win-unpacked/example.exe"),
    ),
  );
  assert.ok(
    packagedExecutableCandidates("/dist", manifest, "darwin").every(
      (candidate: string) =>
        candidate.endsWith(
          path.join("example.app", "Contents", "MacOS", "example"),
        ),
    ),
  );
});
