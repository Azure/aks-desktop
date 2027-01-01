// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("@kinvolk/headlamp-plugin/lib", () => ({
  K8s: {
    ResourceClasses: {
      Namespace: {
        apiEndpoint: {
          post: vi.fn(),
        },
      },
    },
  },
}));

import { applyNamespaceManifest } from "../../plugins/aks-desktop/src/utils/kubernetes/namespaceUtils";

function emptyIndexedDb() {
  return {
    open: () => {
      const db = {
        close: vi.fn(),
        transaction: () => {
          const transaction = {
            oncomplete: null as (() => void) | null,
            objectStore: () => ({
              openCursor: () => {
                const cursor = {
                  result: null,
                  onsuccess: null as ((event: unknown) => void) | null,
                };
                queueMicrotask(() => {
                  cursor.onsuccess?.({ target: cursor });
                  transaction.oncomplete?.();
                });
                return cursor;
              },
            }),
          };
          return transaction;
        },
      };
      const request = {
        result: db,
        onsuccess: null as ((event: unknown) => void) | null,
      };
      queueMicrotask(() => request.onsuccess?.({ target: request }));
      return request;
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("indexedDB", emptyIndexedDb());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test("the real packaged ApiProxy routes Arc manifest children at runtime", async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({ metadata: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    })
  );

  await expect(
    applyNamespaceManifest("arc-runtime-cluster", {
      namespaceName: "runtime-project",
      cpuRequest: 1000,
      cpuLimit: 2000,
      memoryRequest: 1024,
      memoryLimit: 2048,
      ingressPolicy: "AllowSameNamespace",
      egressPolicy: "AllowAll",
      labels: {},
      userAssignments: [
        {
          objectId: "11111111-2222-3333-4444-555555555555",
          upn: "runtime@example.com",
          role: "Reader",
        },
      ],
    })
  ).resolves.toEqual({ success: true });

  expect(requests.map(({ url }) => new URL(url).pathname)).toEqual([
    "/clusters/arc-runtime-cluster/api/v1/namespaces",
    "/clusters/arc-runtime-cluster/api/v1/namespaces/runtime-project/resourcequotas",
    "/clusters/arc-runtime-cluster/apis/networking.k8s.io/v1/namespaces/runtime-project/networkpolicies",
    "/clusters/arc-runtime-cluster/apis/rbac.authorization.k8s.io/v1/namespaces/runtime-project/rolebindings",
  ]);
  expect(requests.every(({ init }) => init.method === "POST")).toBe(true);
});
