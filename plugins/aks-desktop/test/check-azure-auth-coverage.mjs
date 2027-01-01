// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import fs from 'node:fs';
import path from 'node:path';

const threshold = 90;
const summary = JSON.parse(
  fs.readFileSync(new URL('../coverage/coverage-summary.json', import.meta.url), 'utf8')
);
const modules = [
  'az-auth.ts',
  'az-cli-core.ts',
  'azure-auth-policy.ts',
  'az-http.ts',
  'az-namespace-access.ts',
  'az-token.ts',
  'native-auth.ts',
  'queryPrometheus.tsx',
  'roleAssignment.ts',
];
const failures = [];

for (const moduleName of modules) {
  const entry = Object.entries(summary).find(([file]) => path.basename(file) === moduleName);
  const percentage = entry?.[1]?.branches?.pct;
  if (typeof percentage !== 'number' || percentage < threshold) {
    failures.push(`${moduleName}: ${percentage ?? 'missing'}% branch coverage`);
  }
}

if (failures.length) {
  throw new Error(
    `Azure authentication security coverage must be at least ${threshold}% per module:\n` +
      failures.join('\n')
  );
}

console.log(
  `Azure authentication security coverage is at least ${threshold}% branches for ${modules.length} modules.`
);
