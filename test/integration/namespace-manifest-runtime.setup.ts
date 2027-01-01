// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

if (!globalThis.localStorage) {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      clear: () => {},
      getItem: () => null,
      key: () => null,
      length: 0,
      removeItem: () => {},
      setItem: () => {},
    },
  });
}
