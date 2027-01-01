// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { EventEmitter } from "node:events";
import { afterEach, expect, test, vi } from "vitest";
import { getLoginStatus } from "../../plugins/aks-desktop/src/utils/azure/az-auth";
import { azRequest } from "../../plugins/aks-desktop/src/utils/azure/az-http";
import { getSubscriptionCredential } from "../../plugins/aks-desktop/src/utils/azure/az-token";
import { queryPrometheus } from "../../plugins/aks-desktop/src/utils/prometheus/queryPrometheus";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("an existing CLI session can read ARM and metrics without interactive login", async () => {
  const subscription = "11111111-2222-3333-4444-555555555555";
  const tenant = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  const commands: string[][] = [];
  vi.stubGlobal("pluginRunCommand", (command: string, args: string[]) => {
    commands.push([command, ...args]);
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    const operation = args.slice(0, 2).join(" ");
    let result: unknown;
    if (operation === "account show") {
      result = {
        id: subscription,
        tenantId: tenant,
        user: { name: "reader@example.test" },
        cloudName: "AzureCloud",
      };
    } else if (operation === "cloud show") {
      result = {
        name: "AzureCloud",
        endpoints: {
          resourceManager: "https://management.azure.com/",
          activeDirectoryResourceId: "https://management.core.windows.net/",
        },
      };
    } else if (operation === "account get-access-token") {
      result = {
        accessToken: args[args.indexOf("--scope") + 1],
        expires_on: Math.floor(Date.now() / 1000) + 3600,
        tenant,
      };
    } else {
      throw new Error(`Unexpected command: ${operation}`);
    }
    queueMicrotask(() => {
      child.stdout.emit("data", JSON.stringify(result));
      child.emit("exit", 0);
    });
    return child;
  });
  const requests: Array<[string, string | null]> = [];
  vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
    const path = new URL(url).pathname;
    requests.push([path, new Headers(init.headers).get("authorization")]);
    return Response.json(
      path === "/api/v1/query_range"
        ? { status: "success", data: { result: [{ metric: { pod: "demo" } }] } }
        : { id: subscription },
    );
  });

  await expect(getLoginStatus(subscription)).resolves.toMatchObject({
    isLoggedIn: true,
    subscriptionId: subscription,
    tenantId: tenant,
  });
  await expect(
    azRequest({
      url: `/subscriptions/${subscription}`,
      credential: getSubscriptionCredential(subscription),
      tenantId: tenant,
    }),
  ).resolves.toEqual({ id: subscription });
  await expect(
    queryPrometheus("https://metrics.example.test", "up", 1, 2, 60, subscription),
  ).resolves.toEqual([{ metric: { pod: "demo" } }]);

  expect(requests).toEqual([
    [`/subscriptions/${subscription}`, "Bearer https://management.azure.com/.default"],
    ["/api/v1/query_range", "Bearer https://prometheus.monitor.azure.com/.default"],
  ]);
  expect(commands.some(([, operation]) => operation === "login")).toBe(false);
  const tokens = commands.filter(args => args[2] === "get-access-token");
  expect(tokens).toHaveLength(2);
  for (const args of tokens) {
    expect(args[args.indexOf("--subscription") + 1]).toBe(subscription);
    expect(args).not.toContain("--tenant");
  }
});
