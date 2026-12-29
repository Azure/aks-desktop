// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { finished } from "node:stream/promises";

/** Options controlling bounded retry and backoff behavior. */
export interface DownloadRetryOptions {
  /** Maximum operation attempts, including the first request. Defaults to 3. */
  attempts?: number;
  /** Delay implementation, primarily replaceable for deterministic tests. */
  delay?: (milliseconds: number) => Promise<void>;
  /** Connection and per-request inactivity timeout in milliseconds. Defaults to 120,000. */
  timeoutMs?: number;
  /**
   * Observer called before a retry delay.
   * @param error - Failure from the completed attempt.
   * @param attempt - One-based completed attempt number.
   * @param delayMs - Backoff delay before the next attempt.
   */
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
}

/**
 * Produces a diagnostic URL without userinfo or query/fragment secrets.
 *
 * @param rawUrl - Download URL to sanitize for logging.
 * @returns Stable origin-and-path URL safe for diagnostics.
 */
function downloadUrlForLog(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.toString();
}

/** Download failure carrying an HTTP response status when one was received. */
export class HttpDownloadError extends Error {
  /**
   * @param message - Human-readable failure reason.
   * @param statusCode - HTTP response status, when the request reached a server.
   */
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "HttpDownloadError";
  }
}

/**
 * Classifies failures that are safe for the download retry policy to repeat.
 *
 * HTTP 408, 429, and 5xx responses are transient. Non-HTTP failures are treated
 * as transient so request and stream errors such as connection resets retry.
 * Other HTTP responses are permanent.
 *
 * @param error - Failure thrown by a download attempt.
 * @returns Whether another download attempt should be scheduled.
 */
export function isTransientDownloadError(error: unknown): boolean {
  if (!(error instanceof HttpDownloadError)) return true;
  const status = error.statusCode;
  return (
    status === 408 || status === 429 || (status !== undefined && status >= 500)
  );
}

/**
 * Runs an asynchronous operation with bounded exponential backoff.
 *
 * @param operation - Operation to perform; receives a one-based attempt number.
 * @param options - Retry count, delay implementation, and retry observer.
 * @returns The first successful operation result.
 * @throws The final failure, a permanent HTTP failure, or invalid options.
 */
export async function withDownloadRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: DownloadRetryOptions = {},
): Promise<T> {
  const attempts = options.attempts ?? 3;
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new Error("Download attempts must be a positive integer.");
  }
  const delay =
    options.delay ??
    ((milliseconds: number) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)));
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt === attempts || !isTransientDownloadError(error)) throw error;
      const delayMs = 5_000 * 2 ** (attempt - 1);
      options.onRetry?.(error, attempt, delayMs);
      await delay(delayMs);
    }
  }
  throw new Error("Download retry loop ended unexpectedly.");
}

/**
 * Performs one HTTP(S) download attempt, following bounded redirects.
 *
 * @param url - HTTP(S) source for this attempt.
 * @param outputPath - Local file replaced by the response.
 * @param redirects - Redirects followed in the current attempt.
 * @param timeoutMs - Connection and per-request inactivity timeout.
 * @returns A promise that resolves after the file is fully written.
 */
async function downloadFileOnce(
  url: string,
  outputPath: string,
  redirects: number,
  timeoutMs: number,
): Promise<void> {
  fs.rmSync(outputPath, { force: true });
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport =
      target.protocol === "http:"
        ? http
        : target.protocol === "https:"
          ? https
          : undefined;
    if (!transport) {
      reject(
        new HttpDownloadError(
          `Unsupported download protocol: ${target.protocol}`,
        ),
      );
      return;
    }

    let connectionTimer: NodeJS.Timeout | undefined;
    const clearConnectionTimer = () => {
      clearTimeout(connectionTimer);
      connectionTimer = undefined;
    };
    let failRequest = reject;
    const request = transport.get(target, (response) => {
      clearConnectionTimer();
      const statusCode = Number(response.statusCode);
      if (statusCode >= 300 && statusCode < 400 && response.headers.location) {
        response.destroy();
        if (redirects >= 10) {
          reject(
            new HttpDownloadError(
              "Download redirect limit exceeded",
              statusCode,
            ),
          );
          return;
        }
        let redirectUrl: URL;
        try {
          redirectUrl = new URL(response.headers.location, target);
        } catch {
          reject(
            new HttpDownloadError(
              "Download redirect URL is invalid.",
              statusCode,
            ),
          );
          return;
        }
        void downloadFileOnce(
          redirectUrl.toString(),
          outputPath,
          redirects + 1,
          timeoutMs,
        ).then(resolve, reject);
        return;
      }
      if (statusCode !== 200) {
        response.destroy();
        reject(
          new HttpDownloadError(
            `Failed to download: HTTP ${statusCode}`,
            statusCode,
          ),
        );
        return;
      }

      const file = fs.createWriteStream(outputPath);
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        response.destroy();
        request.destroy();
        file.destroy();
        void finished(file, { cleanup: true })
          .catch(() => undefined)
          .then(() => {
            fs.rmSync(outputPath, { force: true });
            reject(error);
          })
          .catch(reject);
      };
      failRequest = fail;
      file.on("error", fail);
      response.on("error", fail);
      response.on("aborted", () =>
        fail(new Error("Download response was aborted.")),
      );
      file.once("finish", () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      response.pipe(file);
    });
    connectionTimer = setTimeout(() => {
      request.destroy(
        new Error(
          `Download connection timed out after ${timeoutMs} milliseconds.`,
        ),
      );
    }, timeoutMs);
    request.once("socket", (socket) => {
      if (socket.connecting) {
        socket.once("connect", clearConnectionTimer);
      } else {
        clearConnectionTimer();
      }
    });
    request.setTimeout(timeoutMs, () => {
      request.destroy(
        new Error(`Download timed out after ${timeoutMs} milliseconds.`),
      );
    });
    request.on("error", (error) => {
      clearConnectionTimer();
      failRequest(error);
    });
  });
}

/**
 * Downloads a URL to a local file, following redirects and retrying transient
 * request, stream, and server failures.
 *
 * @param url - HTTP(S) source URL.
 * @param outputPath - Local file replaced by the successful response.
 * @param options - Retry policy and optional delay/observer hooks.
 * @returns A promise that resolves after the response is fully written.
 */
export async function downloadFile(
  url: string,
  outputPath: string,
  options: DownloadRetryOptions = {},
): Promise<void> {
  console.log(`Downloading from ${downloadUrlForLog(url)}...`);
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("Download timeout must be a positive integer.");
  }
  await withDownloadRetry(
    () => downloadFileOnce(url, outputPath, 0, timeoutMs),
    {
      ...options,
      onRetry:
        options.onRetry ??
        ((error, attempt, delayMs) => {
          console.warn(
            `Download attempt ${attempt} failed; retrying in ${delayMs / 1000}s: ${error}`,
          );
        }),
    },
  );
}
