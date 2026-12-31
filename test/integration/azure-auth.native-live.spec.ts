// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  AZURE_OAUTH_LOGOUT,
  AZURE_OAUTH_REQUEST,
  AZURE_OAUTH_START,
  AZURE_OAUTH_STATUS,
  setupAzureOAuth,
  type AzureOAuthResult,
} from "../../node_modules/@headlamp-k8s/headlamp-source/source/app/electron/azureOAuth";

type Handler = (
  event: IpcMainInvokeEvent,
  payload: unknown,
) => AzureOAuthResult | Promise<AzureOAuthResult>;

const handlers = vi.hoisted(() => new Map<string, Handler>());

vi.mock("electron", () => ({
  dialog: { showMessageBox: async () => ({ response: 0 }) },
  ipcMain: {
    handle: (name: string, handler: Handler) => handlers.set(name, handler),
    removeHandler: (name: string) => handlers.delete(name),
  },
  shell: { openExternal: async () => undefined },
}));

const ARM_SCOPE = "https://management.core.windows.net//.default";
let cleanup: (() => void) | undefined;

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  handlers.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.runIf(process.env.AZ_NATIVE_LIVE_TESTS === "1")(
  "Azure native authentication (human-approved live)",
  () => {
    test(
      "completes login, performs ARM requests, refreshes, and signs out",
      async () => {
        const startUrl = "http://localhost:4466/";
        const webContents = Object.assign(new EventEmitter(), {
          mainFrame: { url: startUrl },
        });
        const mainWindow = {
          webContents,
          isDestroyed: () => false,
        } as BrowserWindow;
        const event = {
          sender: webContents,
          senderFrame: webContents.mainFrame,
        } as IpcMainInvokeEvent;
        const capability = randomUUID();
        const sessionId = randomUUID();
        const realFetch = globalThis.fetch;
        let refreshGrants = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(
          async (input, init) => {
            if (
              String(input).endsWith("/oauth2/v2.0/token") &&
              new URLSearchParams(String(init?.body)).get("grant_type") ===
                "refresh_token"
            ) {
              refreshGrants++;
            }
            return realFetch(input, init);
          },
        );
        cleanup = setupAzureOAuth({
          mainWindow,
          trustedStartUrl: startUrl,
          config: {
            clientId: "04b07795-8ddb-461a-bbee-02f9e1bf7b46",
            clouds: [
              {
                name: "AzureCloud",
                authority: "https://login.microsoftonline.com",
                scopes: [ARM_SCOPE],
              },
            ],
          },
          authorizeAzureOAuth: (_event, value) => value === capability,
          isAzureOAuthCapabilityLive: (value) => value === capability,
        });
        const invoke = async (
          channel: string,
          payload: Record<string, unknown> = {},
        ) => {
          const handler = handlers.get(channel);
          if (!handler)
            throw new Error(
              `Azure OAuth live-test handler ${channel} is missing`,
            );
          return handler(event, { capability, sessionId, ...payload });
        };

        const started = await invoke(AZURE_OAUTH_START, {
          cloud: "AzureCloud",
          scope: ARM_SCOPE,
        });
        expect(started.success, started.error).toBe(true);
        expect(started.prompt?.verificationUri.startsWith("https://")).toBe(
          true,
        );
        console.warn(
          `Approve this live native sign-in within 10 minutes: ${started.prompt?.verificationUri} ` +
            `(code ${started.prompt?.userCode})`,
        );

        const deadline = Date.now() + 10 * 60_000;
        let completed: AzureOAuthResult | undefined;
        while (Date.now() < deadline) {
          completed = await invoke(AZURE_OAUTH_STATUS);
          if (!completed.pending) break;
          await new Promise((resolve) => setTimeout(resolve, 5_000));
        }
        expect(completed?.success, completed?.error).toBe(true);
        expect(completed?.pending).toBe(false);
        expect(completed?.account?.tenantId).toMatch(
          /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i,
        );

        const request = {
          scope: ARM_SCOPE,
          tenantId: completed?.account?.tenantId,
          url: "https://management.azure.com/subscriptions?api-version=2022-12-01",
          method: "GET",
        };
        const first = await invoke(AZURE_OAUTH_REQUEST, request);
        expect(first.success, first.error).toBe(true);
        expect(first.response?.status).toBe(200);
        const refreshGrantsBeforeExpiry = refreshGrants;

        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));
        const refreshed = await invoke(AZURE_OAUTH_REQUEST, request);
        expect(refreshed.success, refreshed.error).toBe(true);
        expect(refreshed.response?.status).toBe(200);
        expect(refreshGrants).toBeGreaterThan(refreshGrantsBeforeExpiry);
        expect((await invoke(AZURE_OAUTH_LOGOUT)).success).toBe(true);
      },
      12 * 60_000,
    );
  },
);
