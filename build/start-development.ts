#!/usr/bin/env node

// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { createServer } from 'node:net';
import * as path from 'node:path';

const ROOT_DIR = path.dirname(__dirname);
const { npmInvocation, spawn } = require('../packages/headlamp-source/src/lib/npm-command.ts');

export async function findAvailablePort(startPort = 3000): Promise<number> {
  for (let port = startPort; port <= 65535; port++) {
    const available = await new Promise<boolean>((resolve, reject) => {
      const server = createServer();
      server.once('error', error => {
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
          resolve(false);
          return;
        }
        reject(error);
      });
      server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
        server.close(closeError => closeError ? reject(closeError) : resolve(true));
      });
    });
    if (available) {
      return port;
    }
  }

  throw new Error(`No available frontend port at or above ${startPort}`);
}

export function developmentEnvironment(
  frontendPort: number,
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  return {
    // The development app reports Headlamp's version, so it can't be compared
    // with AKS desktop releases.
    HEADLAMP_CHECK_FOR_UPDATES: 'false',
    ...env,
    ELECTRON_START_URL: `http://localhost:${frontendPort}`,
    HEADLAMP_FRONTEND_PORT: String(frontendPort),
  };
}

export async function startDevelopment(launch = spawn): Promise<void> {
  const frontendPort = await findAvailablePort();
  console.log(`Starting Headlamp frontend on http://localhost:${frontendPort}`);

  const env = developmentEnvironment(frontendPort);
  const invocation = npmInvocation(['run', 'dev:services'], process.platform, env);
  const child = launch(invocation.command, invocation.args, {
    cwd: ROOT_DIR,
    env,
    stdio: 'inherit',
  });

  child.once('error', error => {
    throw error;
  });
  child.once('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exitCode = code ?? 1;
  });
}

if (require.main === module) {
  void startDevelopment();
}