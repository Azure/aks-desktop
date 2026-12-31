// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const plugin = path.join(root, "plugins", "aks-desktop");

export default {
  root,
  resolve: {
    alias: {
      "@kinvolk/headlamp-plugin": path.join(
        plugin,
        "node_modules",
        "@kinvolk",
        "headlamp-plugin"
      ),
    },
  },
  test: {
    include: ["test/integration/namespace-manifest-runtime.spec.ts"],
    environment: "jsdom",
    environmentOptions: { jsdom: { url: "http://localhost/" } },
    setupFiles: [
      path.join(root, "test/integration/namespace-manifest-runtime.setup.ts"),
      path.join(
        plugin,
        "node_modules/@kinvolk/headlamp-plugin/config/setupTests.js"
      ),
    ],
  },
};
