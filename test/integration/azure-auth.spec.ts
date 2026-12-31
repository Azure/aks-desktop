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
import { azRequestRaw } from "../../plugins/aks-desktop/src/utils/azure/az-http";
import {
  createNamespaceRoleAssignment,
  verifyNamespaceAccess,
} from "../../plugins/aks-desktop/src/utils/azure/az-namespace-access";
import {
  ARM_SCOPE,
  getSubscriptionCredential,
} from "../../plugins/aks-desktop/src/utils/azure/az-token";
import {
  getNativeAccount,
  initiateNativeLogin,
  nativeCredential,
  synchronizeNativeLogin,
} from "../../plugins/aks-desktop/src/utils/azure/native-auth";
import { queryPrometheus } from "../../plugins/aks-desktop/src/utils/prometheus/queryPrometheus";
import { createAzureAuthLiveStorage } from "../../plugins/aks-desktop/src/utils/test/azureAuthLiveTestUtils";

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
vi.mock("../../plugins/aks-desktop/src/utils/shared/openExternalUrl", () => ({
  openExternalUrl: vi.fn(),
}));

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("a native Prometheus 401 refreshes the main-process token without touching other tenants or ARM", async () => {
  vi.useFakeTimers();
  const tenant = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const otherTenant = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
  const subscription = "11111111-2222-3333-4444-555555555555";
  const scope = "https://prometheus.monitor.azure.com/.default";
  const capability = "a".repeat(64);
  const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: "http://localhost:4466/" },
  });
  const mainWindow = { webContents, isDestroyed: () => false };
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const invoke = (channel: string, extra: Record<string, unknown> = {}) =>
    handlers.get(channel)!(event, { capability, sessionId, ...extra });
  cleanup = setupAzureOAuth({
    mainWindow: mainWindow as Parameters<
      typeof setupAzureOAuth
    >[0]["mainWindow"],
    trustedStartUrl: webContents.mainFrame.url,
    config: {
      clientId: "offline-client",
      clouds: [
        {
          name: "AzureCloud",
          authority: "https://login.microsoftonline.com",
          scopes: ["https://management.core.windows.net//.default", scope],
        },
      ],
    },
    authorizeAzureOAuth: (_event, value) => value === capability,
    isAzureOAuthCapabilityLive: (value) => value === capability,
    fetchAzure: (...args) => fetch(...args),
  });
  vi.stubGlobal("localStorage", createAzureAuthLiveStorage());
  const cli = vi.fn(() => {
    throw new Error("Native metrics must not use CLI");
  });
  vi.stubGlobal("pluginRunCommand", cli);
  vi.stubGlobal("pluginAzureOAuth", {
    startAzureLogin: (cloud: string, scope: string) =>
      invoke(AZURE_OAUTH_START, { cloud, scope }),
    getAzureLoginStatus: () => invoke(AZURE_OAUTH_STATUS),
    requestAzure: (request: Record<string, unknown>) =>
      invoke(AZURE_OAUTH_REQUEST, request),
    cancelAzureRequest: (requestId: string) =>
      invoke(AZURE_OAUTH_REQUEST_CANCEL, { requestId }),
  });
  let metricsRefreshes = 0;
  let transientResourceRequests = 0;
  const bearers: string[] = [];
  let blockedSignal: AbortSignal | undefined;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });
  const fetch = vi.fn(async (value: string, init?: RequestInit) => {
    const url = new URL(value);
    if (url.pathname.endsWith("/devicecode"))
      return json({
        device_code: "offline-code",
        user_code: "CODE",
        verification_uri: "https://microsoft.com/devicelogin",
        expires_in: 900,
        interval: 1,
      });
    if (url.pathname.endsWith("/token")) {
      const body = new URLSearchParams(String(init?.body));
      if (body.get("scope") === scope) {
        const other = url.pathname.includes(otherTenant);
        if (!other) metricsRefreshes++;
        return json({
          access_token: other
            ? "other-metrics"
            : metricsRefreshes === 1
              ? "rejected-metrics"
              : "fresh-metrics",
          expires_in: 3600,
        });
      }
      return json({
        access_token: "arm-token",
        refresh_token: "refresh-token",
        expires_in: 3600,
        id_token: `header.${Buffer.from(
          JSON.stringify({
            tid: tenant,
            preferred_username: "offline@example.test",
          }),
        ).toString("base64url")}.signature`,
      });
    }
    if (url.pathname === "/tenants")
      return json({ value: [{ tenantId: tenant }] });
    if (url.pathname === "/subscriptions")
      return json({
        value: [
          {
            subscriptionId: subscription,
            displayName: "offline",
            state: "Enabled",
          },
        ],
      });
    if (url.hostname === "management.azure.com") {
      if (url.pathname.endsWith("/transient-resource")) {
        transientResourceRequests++;
        if (transientResourceRequests === 1)
          throw new TypeError("socket reset");
        return json({ ok: true });
      }
      if (url.pathname.endsWith("/pending-write")) {
        blockedSignal = init?.signal;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error("request cancelled")),
            { once: true },
          );
        });
      }
      return json({ ok: true });
    }
    if (url.hostname === "prometheus.monitor.azure.com") {
      const bearer = (init?.headers as Record<string, string>).Authorization;
      bearers.push(bearer);
      return bearer === "Bearer rejected-metrics"
        ? json({}, 401)
        : json({
            status: "success",
            data: { result: [{ metric: { pod: "offline" } }] },
          });
    }
    throw new Error(
      `Unexpected offline HTTP route: ${url.origin}${url.pathname}`,
    );
  });
  const rendererFetch = vi.fn(() => {
    throw new Error(
      "A renderer request attempted to observe a native Azure token",
    );
  });
  vi.stubGlobal("fetch", rendererFetch);
  await initiateNativeLogin(undefined, "AzureCloud");
  await vi.advanceTimersByTimeAsync(1000);
  await synchronizeNativeLogin();
  expect(getNativeAccount()?.subscriptionId).toBe(subscription);
  const credential = getSubscriptionCredential(subscription);
  await azRequestRaw({
    url: "https://management.azure.com/subscriptions/offline",
    scope: ARM_SCOPE,
    credential,
  });
  await nativeCredential.requestAzure({
    url: "https://prometheus.monitor.azure.com/query",
    method: "GET",
    scope,
    tenantId: otherTenant,
  });
  const query = () =>
    queryPrometheus(
      "https://prometheus.monitor.azure.com",
      "up",
      1,
      2,
      60,
      subscription,
    );
  expect(await query()).toEqual([{ metric: { pod: "offline" } }]);
  expect(metricsRefreshes).toBe(2);
  expect(bearers).toContain("Bearer other-metrics");
  expect(bearers.slice(-2)).toEqual([
    "Bearer rejected-metrics",
    "Bearer fresh-metrics",
  ]);
  const transient = azRequestRaw({
    url: "https://management.azure.com/transient-resource",
    scope: ARM_SCOPE,
    credential,
    maxRetries: 1,
  });
  await vi.advanceTimersByTimeAsync(1000);
  await expect(transient).resolves.toMatchObject({ status: 200 });
  expect(transientResourceRequests).toBe(2);
  const writeController = new AbortController();
  const writeReason = new Error("Selected tenant changed");
  const pendingWrite = azRequestRaw({
    url: "https://management.azure.com/pending-write",
    method: "PUT",
    body: {},
    scope: ARM_SCOPE,
    credential,
    signal: writeController.signal,
  });
  await vi.waitFor(() => expect(blockedSignal).toBeDefined());
  writeController.abort(writeReason);
  await expect(pendingWrite).rejects.toBe(writeReason);
  await vi.waitFor(() => expect(blockedSignal?.aborted).toBe(true));
  await azRequestRaw({
    url: "https://management.azure.com/subscriptions/offline",
    scope: ARM_SCOPE,
    credential,
  });
  await nativeCredential.requestAzure({
    url: "https://prometheus.monitor.azure.com/query",
    method: "GET",
    scope,
    tenantId: otherTenant,
  });
  expect(await query()).toEqual([{ metric: { pod: "offline" } }]);
  expect(metricsRefreshes).toBe(2);
  expect(cli).not.toHaveBeenCalled();
  expect(rendererFetch).not.toHaveBeenCalled();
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

test("managed namespace grants verify least-privilege direct roles end to end", async () => {
  const subscriptionId = "11111111-2222-3333-4444-555555555555";
  const principalId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const namespaceScope =
    `/subscriptions/${subscriptionId}/resourceGroups/group/providers/` +
    "Microsoft.ContainerService/managedClusters/cluster/managedNamespaces/project";
  const roleDefinitions = new Map([
    [
      "Azure Kubernetes Service RBAC Reader",
      "10000000-0000-0000-0000-000000000001",
    ],
    [
      "Azure Kubernetes Service Namespace User",
      "20000000-0000-0000-0000-000000000002",
    ],
  ]);
  const assignments: Array<Record<string, unknown>> = [];
  const credential = {
    getToken: async () => ({
      token: "offline-token",
      expiresOnTimestamp: Date.now() + 3_600_000,
    }),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (
        url.pathname ===
        "/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/group/" +
          "providers/Microsoft.ContainerService/managedClusters/cluster/" +
          "managedNamespaces/project"
      ) {
        return new Response(JSON.stringify({ id: namespaceScope }));
      }
      if (url.pathname.endsWith("/roleDefinitions")) {
        const name = new URLSearchParams(url.search)
          .get("$filter")
          ?.match(/roleName eq '([^']+)'/)?.[1];
        const definitions = name
          ? [[name, roleDefinitions.get(name)] as [string, string | undefined]]
          : [...roleDefinitions];
        return new Response(
          JSON.stringify({
            value: definitions.flatMap(([roleName, id]) =>
              id
                ? [
                    {
                      id: `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${id}`,
                      properties: { roleName },
                    },
                  ]
                : [],
            ),
          }),
        );
      }
      if (url.pathname.includes("/roleAssignments") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        assignments.push({
          id: url.pathname,
          properties: {
            ...body.properties,
            scope: namespaceScope,
          },
        });
        return new Response(JSON.stringify(body));
      }
      if (url.pathname.includes("/roleAssignments") && init?.method !== "PUT") {
        return new Response(JSON.stringify({ value: assignments }));
      }
      throw new Error(`Unexpected ARM route: ${url.pathname}`);
    }),
  );

  const options = {
    subscriptionId,
    clusterName: "cluster",
    resourceGroup: "group",
    namespaceName: "project",
    assigneeObjectId: principalId,
    endpoint: "https://management.azure.com",
    audience: "https://management.azure.com/.default",
    credential,
  };
  for (const role of [
    "Azure Kubernetes Service RBAC Reader",
    "Azure Kubernetes Service Namespace User",
  ]) {
    expect(
      await createNamespaceRoleAssignment({ ...options, role }),
    ).toMatchObject({ success: true });
  }

  const verification = {
    ...options,
    expectedRoles: [
      "Azure Kubernetes Service RBAC Reader",
      "Azure Kubernetes Service Namespace User",
    ],
    forbiddenRoles: ["Azure Kubernetes Service Namespace Contributor"],
  };
  const verified = await verifyNamespaceAccess(verification);
  expect(verified).toMatchObject({ success: true, hasAccess: true });
  expect(assignments).toHaveLength(2);
  expect(
    assignments.map((item) =>
      (item.properties as { roleDefinitionId: string }).roleDefinitionId
        .split("/")
        .pop(),
    ),
  ).toEqual([...roleDefinitions.values()].map(String));

  assignments.pop();
  await expect(verifyNamespaceAccess(verification)).resolves.toMatchObject({
    success: true,
    hasAccess: false,
  });
});
