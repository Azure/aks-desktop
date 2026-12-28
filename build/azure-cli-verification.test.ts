// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { createServer } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, test } from "node:test";

import {
  canInvokePackagedRuntime,
  getExtensionTimeoutResult,
  invalidInstalledAzureCliExtensions,
  missingInstalledWheelDistributions,
  missingInstalledWheelFiles,
  normalizedWheelPath,
  normalizedRequirementLines,
  readInstalledAzureCliExtensionVersion,
  readRequiredAzureCliExtensionVersions,
  readRequiredAzureCliExtensions,
  unexpectedInstalledWheelFiles,
} from "./azure-cli-verification";
import {
  downloadFile,
  HttpDownloadError,
  isTransientDownloadError,
  withDownloadRetry,
} from "./download-retry";

const nodeHttps = require("node:https") as typeof import("node:https");
const nodeHttp = require("node:http") as typeof import("node:http");
const nodeFs = require("node:fs") as typeof import("node:fs");

const tempDirs: string[] = [];

afterEach(() => {
  tempDirs
    .splice(0)
    .forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

function createRoot(packageJson: string): string {
  const rootDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "aks-cli-verification-")
  );
  tempDirs.push(rootDir);
  fs.writeFileSync(path.join(rootDir, "package.json"), packageJson);
  return rootDir;
}

/** Resolves the POSIX shell needed to execute the NSIS retry helper. */
function posixShell(): string {
  const candidates = [
    "/bin/sh",
    path.join(process.env.ProgramFiles ?? String.raw`C:\Program Files`, "Git", "bin", "sh.exe")
  ];
  const shell = candidates.find((candidate) => fs.existsSync(candidate));
  assert.ok(shell, "A POSIX shell is required for the NSIS retry integration test.");
  return shell;
}

test("fails required extension verification when Azure CLI invocation times out", () => {
  assert.deepEqual(getExtensionTimeoutResult(["aks-preview", "connectedk8s"]), {
    name: "Azure CLI extensions",
    passed: false,
    message:
      "Could not verify required extensions after Azure CLI invocation timed out: aks-preview, connectedk8s",
  });
});

test("reads required Azure CLI extensions from package configuration", () => {
  const rootDir = createRoot(
    JSON.stringify({
      config: {
        externalTools: {
          azureCli: {
            extensions: ["aks-preview", "connectedk8s"],
            extensionVersions: { "aks-preview": "19.0.0", connectedk8s: "1.11.3" },
          },
        },
      },
    })
  );

  assert.deepEqual(readRequiredAzureCliExtensions(rootDir), [
    "aks-preview",
    "connectedk8s",
  ]);
  assert.deepEqual(readRequiredAzureCliExtensionVersions(rootDir), {
    "aks-preview": "19.0.0",
    connectedk8s: "1.11.3",
  });
});

test("returns no required extensions for missing or malformed configuration", () => {
  const malformedRoot = createRoot("{");
  const missingRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "aks-cli-verification-")
  );
  tempDirs.push(missingRoot);

  assert.deepEqual(readRequiredAzureCliExtensions(malformedRoot), []);
  assert.deepEqual(readRequiredAzureCliExtensions(missingRoot), []);
});

test("returns no required extensions when configuration is not a list", () => {
  const nonArrayRoot = createRoot(
    JSON.stringify({
      config: {
        externalTools: {
          azureCli: { extensions: "aks-preview" },
        },
      },
    })
  );

  assert.deepEqual(readRequiredAzureCliExtensions(nonArrayRoot), []);
});

test("validates exact installed extension names and versions from wheel metadata", () => {
  const extensionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aks-cli-extensions-"));
  tempDirs.push(extensionRoot);
  const resourceGraph = path.join(
    extensionRoot,
    "resource-graph",
    "resource_graph-2.1.1.dist-info"
  );
  fs.mkdirSync(resourceGraph, { recursive: true });
  fs.writeFileSync(
    path.join(resourceGraph, "METADATA"),
    "Name: resource-graph\nVersion: 2.1.1\n"
  );
  fs.writeFileSync(
    path.join(resourceGraph, "RECORD"),
    "resource_graph/__init__.py,sha256=test,0\n../../bin/tool,sha256=test,0\nresource_graph/__pycache__/optional.pyc,,\n"
  );
  fs.mkdirSync(path.join(extensionRoot, "resource-graph", "resource_graph"));
  fs.writeFileSync(
    path.join(extensionRoot, "resource-graph", "resource_graph", "__init__.py"),
    ""
  );

  assert.equal(
    readInstalledAzureCliExtensionVersion(
      path.join(extensionRoot, "resource-graph"),
      "resource-graph"
    ),
    "2.1.1"
  );
  assert.deepEqual(
    invalidInstalledAzureCliExtensions(extensionRoot, {
      "resource-graph": "2.1.1",
      connectedk8s: "1.11.3",
    }),
    ["connectedk8s"]
  );
  assert.deepEqual(
    invalidInstalledAzureCliExtensions(extensionRoot, { "resource-graph": "2.1.0" }),
    ["resource-graph"]
  );
  fs.mkdirSync(path.join(extensionRoot, "aks-preview"));
  assert.deepEqual(
    invalidInstalledAzureCliExtensions(extensionRoot, { "resource-graph": "2.1.1" }),
    ["aks-preview"]
  );
  assert.deepEqual(
    missingInstalledWheelFiles(path.join(extensionRoot, "resource-graph")),
    []
  );
  const authenticatedContents = "authenticated wheel payload";
  const authenticatedHash = createHash("sha256")
    .update(authenticatedContents)
    .digest("base64url");
  const authenticatedRecord =
    `resource_graph/__init__.py,sha256=${authenticatedHash},${authenticatedContents.length}\n`;
  fs.writeFileSync(
    path.join(extensionRoot, "resource-graph", "resource_graph", "__init__.py"),
    authenticatedContents
  );
  assert.deepEqual(
    missingInstalledWheelFiles(
      path.join(extensionRoot, "resource-graph"),
      authenticatedRecord
    ),
    []
  );
  fs.writeFileSync(
    path.join(extensionRoot, "resource-graph", "resource_graph", "__init__.py"),
    "modified"
  );
  assert.deepEqual(
    missingInstalledWheelFiles(
      path.join(extensionRoot, "resource-graph"),
      authenticatedRecord
    ),
    ["resource_graph/__init__.py (checksum mismatch)"]
  );
  fs.writeFileSync(
    path.join(extensionRoot, "resource-graph", "resource_graph", "injected.py"),
    "injected"
  );
  assert.deepEqual(
    unexpectedInstalledWheelFiles(
      path.join(extensionRoot, "resource-graph"),
      [authenticatedRecord]
    ),
    [
      "resource_graph-2.1.1.dist-info/METADATA",
      "resource_graph-2.1.1.dist-info/RECORD",
      "resource_graph/injected.py",
    ]
  );
  fs.rmSync(path.join(extensionRoot, "resource-graph", "resource_graph", "injected.py"));
  fs.rmSync(path.join(extensionRoot, "resource-graph", "resource_graph", "__init__.py"));
  assert.deepEqual(
    missingInstalledWheelFiles(path.join(extensionRoot, "resource-graph")),
    ["resource_graph/__init__.py"]
  );
  fs.writeFileSync(
    path.join(extensionRoot, "resource-graph", "resource_graph", "__init__.py"),
    ""
  );
  fs.rmSync(path.join(resourceGraph, "RECORD"));
  assert.deepEqual(
    missingInstalledWheelFiles(path.join(extensionRoot, "resource-graph")),
    ["resource_graph-2.1.1.dist-info/RECORD"]
  );
});

test("invokes packaged runtimes on matching hosts and rejects incompatible hosts", () => {
  assert.equal(canInvokePackagedRuntime("darwin", "x64", "darwin", "x64"), true);
  assert.equal(canInvokePackagedRuntime("darwin", "arm64", "darwin", "x64"), false);
  assert.equal(canInvokePackagedRuntime("linux", "x64", "darwin", "x64"), false);
});

test("invokes the bundled x64 runtime under Windows ARM64 emulation", () => {
  assert.equal(canInvokePackagedRuntime("win32", "x64", "win32", "arm64"), true);
  assert.equal(canInvokePackagedRuntime("win32", "arm64", "win32", "arm64"), true);
  assert.equal(canInvokePackagedRuntime("win32", "arm64", "win32", "x64"), false);
  assert.equal(canInvokePackagedRuntime("linux", "x64", "linux", "arm64"), false);
  assert.equal(canInvokePackagedRuntime("win32", "x64", "linux", "arm64"), false);
});

test("normalizes Windows paths for wheel RECORD matching", () => {
  assert.equal(
    normalizedWheelPath("package\\module-1.0.dist-info\\METADATA"),
    "package/module-1.0.dist-info/METADATA"
  );
});

test("normalizes CRLF extension lock lines", () => {
  assert.deepEqual(
    normalizedRequirementLines("# roots: connectedk8s\r\nattrs==1 --hash=sha256:abc\r\n"),
    ["# roots: connectedk8s", "attrs==1 --hash=sha256:abc", ""]
  );
});

test("rejects a wholly missing locked wheel distribution", () => {
  assert.deepEqual(
    missingInstalledWheelDistributions(
      ["connectedk8s", "kubernetes"],
      ["connectedk8s", "kubernetes", "oras"]
    ),
    ["oras"]
  );
});

test("authenticates locked wheelhouses before cache reuse", () => {
  const installer = fs.readFileSync(
    path.join(__dirname, "download-az-cli.ts"),
    "utf8"
  );
  assert.match(installer, /downloadVerifiedExtensionWheels/);
  assert.match(installer, /extensionWheelDownloadArguments/);
  assert.match(installer, /authenticatedWheelRecords/);
  assert.match(installer, /\.split\(\/\\r\?\\n\/\)\.filter\(Boolean\)/);
  assert.match(installer, /verifyExtensionCache/);
  assert.match(installer, /cache payload verification failed; rebuilding/);
  assert.match(installer, /downloadVerifiedExtensionWheels\(\s*AZ_CLI_EXTENSIONS,/);
  assert.equal(installer.match(/PIP_NO_INDEX: '1'/g)?.length, 1);
  assert.equal(installer.match(/PIP_FIND_LINKS: extensionDir/g)?.length, 1);
  assert.match(installer, /zipfile\.ZipFile/);
  assert.match(installer, /DEFAULT_EXTENSION_CACHE_ROOT/);
  assert.match(installer, /azureCliCacheKey\(target\)/);
  assert.equal(installer.match(/const extensionDir = EXTENSION_CACHE_DIR/g)?.length, 2);
  assert.doesNotMatch(
    installer,
    /const extensionDir = AZ_CLI_EXTENSION_CACHE_DIR[\s\S]*?: targetExtensionDir/
  );
  assert.match(installer, /checksum !== locked\.checksum/);
  assert.match(installer, /missingInstalledWheelFiles\([\s\S]+authenticatedRecord/);
  assert.equal(
    installer.match(/'--source', extensionWheels\.get\(extension\)!/g)?.length,
    1
  );
  assert.match(installer, /windowsExtensionInstallArguments/);
  assert.doesNotMatch(installer, /'extension', 'add', '-n'/);
});

test("retries transient download failures with bounded backoff", async () => {
  const delays: number[] = [];
  let attempts = 0;
  const result = await withDownloadRetry(
    async () => {
      attempts++;
      if (attempts === 1) throw new HttpDownloadError("gateway timeout", 504);
      if (attempts === 2) throw new Error("connection reset");
      return "downloaded";
    },
    {
      delay: async (milliseconds) => {
        delays.push(milliseconds);
      },
    }
  );

  assert.equal(result, "downloaded");
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [5_000, 10_000]);
});

test("does not retry permanent download failures", async () => {
  let attempts = 0;
  await assert.rejects(
    withDownloadRetry(async () => {
      attempts++;
      throw new HttpDownloadError("not found", 404);
    }),
    /not found/
  );
  assert.equal(attempts, 1);
});

test("validates retry bounds and transient status classification", async () => {
  for (const attempts of [0, -1, 1.5]) {
    await assert.rejects(
      withDownloadRetry(async () => undefined, { attempts }),
      /positive integer/
    );
  }
  for (const status of [408, 429, 500, 503]) {
    assert.equal(
      isTransientDownloadError(new HttpDownloadError("transient", status)),
      true
    );
  }
  assert.equal(
    isTransientDownloadError(new HttpDownloadError("permanent", 404)),
    false
  );
  assert.equal(
    isTransientDownloadError(new HttpDownloadError("missing status")),
    false
  );
  assert.equal(isTransientDownloadError(new Error("connection reset")), true);
});

test("rejects invalid, stalled, permanent, and unsupported downloads", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "aks-download-errors-"));
  tempDirs.push(tempDir);
  const outputPath = path.join(tempDir, "artifact.bin");
  await assert.rejects(
    downloadFile("http://127.0.0.1/artifact", outputPath, { timeoutMs: 0 }),
    /positive integer/
  );
  await assert.rejects(
    downloadFile("file:///artifact", outputPath, { attempts: 1 }),
    /Unsupported download protocol/
  );

  const server = createServer((request, response) => {
    if (request.url === "/stalled") return;
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await assert.rejects(
      downloadFile(`http://127.0.0.1:${address.port}/missing`, outputPath, {
        attempts: 1
      }),
      /HTTP 404/
    );
    await assert.rejects(
      downloadFile(`http://127.0.0.1:${address.port}/stalled`, outputPath, {
        attempts: 1,
        timeoutMs: 20
      }),
      /timed out/
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
  assert.equal(fs.existsSync(outputPath), false);
});

test("times out stalled connection setup before a socket is available", async (t) => {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "aks-stalled-connection-")
  );
  tempDirs.push(tempDir);
  let requestDestroyed = false;
  const request = Object.assign(new EventEmitter(), {
    setTimeout() {
      return request;
    },
    destroy(error?: Error) {
      requestDestroyed = true;
      if (error) request.emit("error", error);
      return request;
    }
  });
  t.mock.method(nodeHttp, "get", () => request);

  await assert.rejects(
    downloadFile("http://lookup.example.test/artifact", path.join(tempDir, "artifact"), {
      attempts: 1,
      timeoutMs: 20
    }),
    /connection timed out/
  );
  assert.equal(requestDestroyed, true);
});

test("rejects a redirect loop without retrying it as a permanent error", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "aks-redirect-limit-"));
  tempDirs.push(tempDir);
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(302, { location: "/loop" });
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await assert.rejects(
      downloadFile(
        `http://127.0.0.1:${address.port}/loop`,
        path.join(tempDir, "artifact"),
        { attempts: 1 }
      ),
      /redirect limit/
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
  assert.equal(requests, 11);
});

test("rejects redirects without locations", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "aks-bad-redirect-"));
  tempDirs.push(tempDir);
  const server = createServer((_request, response) => {
    response.writeHead(302);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await assert.rejects(
      downloadFile(
        `http://127.0.0.1:${address.port}/redirect`,
        path.join(tempDir, "artifact"),
        { attempts: 1 }
      ),
      /HTTP 302/
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});

test("rejects malformed redirect locations without an uncaught error", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "aks-bad-url-"));
  tempDirs.push(tempDir);
  const server = createServer((_request, response) => {
    response.writeHead(302, { location: "http://[" });
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await assert.rejects(
      downloadFile(
        `http://127.0.0.1:${address.port}/redirect`,
        path.join(tempDir, "artifact"),
        { attempts: 1 }
      ),
      /redirect URL is invalid/
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});

test("downloads HTTPS responses through the secure transport", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "aks-https-download-"));
  tempDirs.push(tempDir);
  const request = Object.assign(new EventEmitter(), {
    setTimeout() {
      return request;
    },
    destroy() {
      return request;
    }
  });
  const response = Object.assign(new PassThrough(), {
    statusCode: 200,
    headers: {}
  });
  const get = t.mock.method(nodeHttps, "get", (_url, callback) => {
    queueMicrotask(() => {
      callback(response);
      response.end("secure download");
    });
    return request;
  });
  const log = t.mock.method(console, "log", () => undefined);
  const outputPath = path.join(tempDir, "artifact.bin");

  await downloadFile(
    "https://user:secret@example.test/artifact?token=secret",
    outputPath,
    { attempts: 1 }
  );

  assert.equal(get.mock.callCount(), 1);
  assert.equal(fs.readFileSync(outputPath, "utf8"), "secure download");
  const message = String(log.mock.calls[0]?.arguments[0]);
  assert.equal(message, "Downloading from https://example.test/artifact...");
});

test("coalesces repeated stream failures while cleaning partial output", async (t) => {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "aks-repeated-download-error-")
  );
  tempDirs.push(tempDir);
  const request = Object.assign(new EventEmitter(), {
    setTimeout() {
      return request;
    },
    destroy() {
      return request;
    }
  });
  const response = Object.assign(new PassThrough(), {
    statusCode: 200,
    headers: {}
  });
  t.mock.method(nodeHttps, "get", (_url, callback) => {
    queueMicrotask(() => {
      callback(response);
      request.emit("error", new Error("first stream failure"));
      request.emit("error", new Error("second stream failure"));
    });
    return request;
  });
  const outputPath = path.join(tempDir, "partial.bin");

  await assert.rejects(
    downloadFile("https://example.test/partial", outputPath, { attempts: 1 }),
    /first stream failure/
  );
  assert.equal(fs.existsSync(outputPath), false);
});

test("forwards partial download cleanup failures", async (t) => {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "aks-download-cleanup-error-")
  );
  tempDirs.push(tempDir);
  const request = Object.assign(new EventEmitter(), {
    setTimeout() {
      return request;
    },
    destroy() {
      return request;
    }
  });
  const response = Object.assign(new PassThrough(), {
    statusCode: 200,
    headers: {}
  });
  t.mock.method(nodeHttps, "get", (_url, callback) => {
    queueMicrotask(() => {
      callback(response);
      request.emit("error", new Error("stream failure"));
    });
    return request;
  });
  const outputPath = path.join(tempDir, "partial.bin");
  const cleanupError = Object.assign(new Error("partial download is locked"), {
    code: "EPERM"
  });
  const remove = fs.rmSync;
  let removalAttempts = 0;
  t.mock.method(nodeFs, "rmSync", (target, options) => {
    if (target === outputPath && ++removalAttempts > 1) throw cleanupError;
    return remove(target, options);
  });

  await assert.rejects(
    downloadFile("https://example.test/partial", outputPath, { attempts: 1 }),
    (error) => error === cleanupError
  );
  assert.equal(removalAttempts, 2);
});

test("closes HTTP transfers after destination stream errors", async (t) => {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "aks-destination-error-")
  );
  tempDirs.push(tempDir);
  let requestDestroyed = false;
  const request = Object.assign(new EventEmitter(), {
    setTimeout() {
      return request;
    },
    destroy() {
      requestDestroyed = true;
      return request;
    }
  });
  const response = Object.assign(new PassThrough(), {
    statusCode: 200,
    headers: {}
  });
  const destination = new PassThrough();
  t.mock.method(nodeFs, "createWriteStream", () => destination);
  t.mock.method(nodeHttps, "get", (_url, callback) => {
    queueMicrotask(() => {
      callback(response);
      destination.emit("error", new Error("disk full"));
    });
    return request;
  });
  const outputPath = path.join(tempDir, "artifact.bin");

  await assert.rejects(
    downloadFile("https://example.test/artifact", outputPath, {
      attempts: 1
    }),
    /disk full/
  );
  assert.equal(requestDestroyed, true);
  assert.equal(response.destroyed, true);
  assert.equal(destination.destroyed, true);
});

test("downloads redirected content through real transient HTTP retries", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "aks-live-download-"));
  tempDirs.push(tempDir);
  let redirects = 0;
  let closedRedirects = 0;
  let artifactRequests = 0;
  let outputPath = "";
  let partialWasCleaned = false;
  const server = createServer((request, response) => {
    if (request.url === "/redirect") {
      redirects++;
      response.on("close", () => closedRedirects++);
      response.writeHead(302, { location: "/artifact" });
      response.write("redirect body that must be destroyed");
      return;
    }
    if (request.url === "/artifact") {
      artifactRequests++;
      if (artifactRequests === 1) {
        response.writeHead(200);
        response.write("partial");
        response.on("error", () => undefined);
        response.destroy(new Error("simulated connection reset"));
        return;
      }
      partialWasCleaned = !fs.existsSync(outputPath);
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end("live download");
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  outputPath = path.join(tempDir, "artifact.bin");
  const delays: number[] = [];
  const warnings = t.mock.method(console, "warn", () => undefined);
  try {
    await downloadFile(`http://127.0.0.1:${address.port}/redirect`, outputPath, {
      delay: async (milliseconds) => {
        delays.push(milliseconds);
      }
    });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }

  assert.equal(redirects, 2);
  assert.equal(closedRedirects, 2);
  assert.equal(artifactRequests, 2);
  assert.deepEqual(delays, [5_000]);
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(partialWasCleaned, true);
  assert.equal(fs.readFileSync(outputPath, "utf8"), "live download");
});

test("NSIS stub verification executes pinned image pull retries", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "aks-live-nsis-retry-"));
  tempDirs.push(tempDir);
  const attemptsFile = path.join(tempDir, "attempts.txt");
  const sleepsFile = path.join(tempDir, "sleeps.txt");
  const binDir = path.join(tempDir, "bin");
  fs.mkdirSync(binDir);
  const docker = path.join(binDir, "docker");
  const sleep = path.join(binDir, "sleep");
  fs.writeFileSync(
    docker,
    `#!/bin/sh
attempt=0
if [ -f "$ATTEMPTS_FILE" ]; then attempt=$(cat "$ATTEMPTS_FILE"); fi
attempt=$((attempt + 1))
printf "%s" "$attempt" > "$ATTEMPTS_FILE"
succeed_on=\${DOCKER_SUCCEEDS_ON:-3}
if [ "$succeed_on" -eq 0 ] || [ "$attempt" -lt "$succeed_on" ]; then exit 1; fi
exit 0
`
  );
  fs.writeFileSync(
    sleep,
    `#!/bin/sh
printf "%s\\n" "$1" >> "$SLEEPS_FILE"
`
  );
  if (process.platform !== "win32") {
    fs.chmodSync(docker, 0o755);
    fs.chmodSync(sleep, 0o755);
  }
  const helper = path.join(__dirname, "nsis-aslr", "retry-docker-pull.sh").replaceAll("\\", "/");
  const result = spawnSync(posixShell(), [helper, "pinned-image"], {
    cwd: tempDir,
    env: {
      ...process.env,
      DOCKER_COMMAND: "./bin/docker",
      SLEEP_COMMAND: "./bin/sleep",
      ATTEMPTS_FILE: attemptsFile,
      SLEEPS_FILE: sleepsFile
    },
    encoding: "utf8"
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(attemptsFile, "utf8"), "3");
  assert.equal(fs.readFileSync(sleepsFile, "utf8"), "5\n20\n");

  const failedAttemptsFile = path.join(tempDir, "failed-attempts.txt");
  const failedSleepsFile = path.join(tempDir, "failed-sleeps.txt");
  const failure = spawnSync(posixShell(), [helper, "pinned-image"], {
    cwd: tempDir,
    env: {
      ...process.env,
      DOCKER_COMMAND: "./bin/docker",
      DOCKER_SUCCEEDS_ON: "0",
      SLEEP_COMMAND: "./bin/sleep",
      ATTEMPTS_FILE: failedAttemptsFile,
      SLEEPS_FILE: failedSleepsFile
    },
    encoding: "utf8"
  });
  assert.equal(failure.status, 1, failure.stderr);
  assert.equal(fs.readFileSync(failedAttemptsFile, "utf8"), "4");
  assert.equal(fs.readFileSync(failedSleepsFile, "utf8"), "5\n20\n45\n");
  assert.match(
    fs.readFileSync(path.join(__dirname, "nsis-aslr", "build-stubs.sh"), "utf8"),
    /retry-docker-pull\.sh/
  );
});

test("loads Azure CLI staging without executing the installer", async () => {
  await import("./download-az-cli");
});
