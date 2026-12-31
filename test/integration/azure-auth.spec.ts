// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { EventEmitter } from "node:events";
import { afterEach, expect, test, vi } from "vitest";
import {
  AZURE_OAUTH_REQUEST,
  AZURE_OAUTH_REQUEST_CANCEL,
  AZURE_OAUTH_START,
  AZURE_OAUTH_STATUS,
  setupAzureOAuth,
} from "../../node_modules/@headlamp-k8s/headlamp-source/source/app/electron/azureOAuth";

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock("electron", () => ({
  dialog: { showMessageBox: async () => ({ response: 0 }) },
  ipcMain: {
    handle: (name: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(name, handler),
    removeHandler: (name: string) => handlers.delete(name),
  },
  shell: { openExternal: async () => undefined },
}));

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("the packaged OAuth IPC boundary rejects untrusted and malformed resource requests", async () => {
  vi.useFakeTimers();
  const capability = "a".repeat(64);
  const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const scope = "https://management.core.windows.net//.default";
  const metricsScope = "https://prometheus.monitor.azure.com/.default";
  const startUrl = "http://localhost:4466/";
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: startUrl },
  });
  const mainWindow = { webContents, isDestroyed: () => false };
  const authorizedEvent = {
    sender: webContents,
    senderFrame: webContents.mainFrame,
  };
  const resourceFetch = vi.fn();
  let blockedSignal: AbortSignal | undefined;
  cleanup = setupAzureOAuth({
    mainWindow: mainWindow as Parameters<
      typeof setupAzureOAuth
    >[0]["mainWindow"],
    trustedStartUrl: startUrl,
    config: {
      clientId: "offline-client",
      clouds: [
        {
          name: "AzureCloud",
          authority: "https://login.microsoftonline.com",
          scopes: [scope, metricsScope],
        },
      ],
    },
    authorizeAzureOAuth: (_event, value) => value === capability,
    isAzureOAuthCapabilityLive: (value) => value === capability,
    fetchAzure: vi.fn(async (url, init) => {
      if (String(url).endsWith("/devicecode")) {
        return new Response(
          JSON.stringify({
            device_code: "offline-code",
            user_code: "CODE",
            verification_uri: "https://microsoft.com/devicelogin",
            expires_in: 900,
            interval: 1,
          }),
        );
      }
      if (String(url).endsWith("/token")) {
        return new Response(
          JSON.stringify({
            access_token: "offline-token",
            refresh_token: "offline-refresh",
            expires_in: 3600,
            id_token: `header.${Buffer.from(
              JSON.stringify({
                tid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
                preferred_username: "offline@example.test",
              }),
            ).toString("base64url")}.signature`,
          }),
        );
      }
      if (String(url).endsWith("/pending-write")) {
        blockedSignal = init?.signal;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error("request cancelled")),
            { once: true },
          );
        });
      }
      resourceFetch(url);
      return new Response(JSON.stringify({ ok: true }));
    }),
  });
  const invoke = (
    channel: string,
    event: unknown = authorizedEvent,
    extra: Record<string, unknown> = {},
  ) => handlers.get(channel)!(event, { capability, sessionId, ...extra });

  expect(
    await invoke(AZURE_OAUTH_START, authorizedEvent, {
      cloud: "AzureCloud",
      scope,
    }),
  ).toMatchObject({ success: true, pending: true });
  await vi.advanceTimersByTimeAsync(1000);
  expect(await invoke(AZURE_OAUTH_STATUS)).toMatchObject({
    success: true,
    pending: false,
  });

  const request = {
    scope,
    tenantId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    url: "https://management.azure.com/subscriptions",
    method: "GET",
  };
  expect(
    await invoke(AZURE_OAUTH_REQUEST, { sender: {}, senderFrame: {} }, request),
  ).toMatchObject({ success: false, error: "Unauthorized request" });
  expect(
    await invoke(AZURE_OAUTH_REQUEST, authorizedEvent, {
      ...request,
      url: "https://attacker.example.test/steal",
    }),
  ).toMatchObject({
    success: false,
    error: "Azure request destination is not allowed",
  });
  expect(
    await invoke(AZURE_OAUTH_REQUEST, authorizedEvent, {
      ...request,
      method: "CONNECT",
    }),
  ).toMatchObject({ success: false, error: "Invalid Azure request method" });
  expect(
    await invoke(AZURE_OAUTH_REQUEST, authorizedEvent, {
      ...request,
      method: "POST",
      contentType: "application/json",
      bodyText: "x".repeat(1_000_001),
    }),
  ).toMatchObject({ success: false, error: "Azure request body is too large" });
  expect(
    await invoke(AZURE_OAUTH_REQUEST, authorizedEvent, {
      scope: metricsScope,
      tenantId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      url: "https://workspace-123.eastus.prometheus.monitor.azure.com/api/v1/query",
      method: "GET",
    }),
  ).toMatchObject({ success: true, response: { status: 200 } });
  expect(resourceFetch).toHaveBeenCalledOnce();

  const requestId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const pendingWrite = invoke(AZURE_OAUTH_REQUEST, authorizedEvent, {
    requestId,
    scope,
    tenantId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    url: "https://management.azure.com/pending-write",
    method: "PUT",
    bodyText: "{}",
    contentType: "application/json",
  });
  await vi.waitFor(() => expect(blockedSignal).toBeDefined());
  await invoke(AZURE_OAUTH_REQUEST_CANCEL, authorizedEvent, { requestId });
  expect(blockedSignal?.aborted).toBe(true);
  await expect(pendingWrite).resolves.toMatchObject({
    success: false,
    error: "Azure sign-in was cancelled",
  });
});
