// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

export class HttpDownloadError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "HttpDownloadError";
  }
}

export function isTransientDownloadError(error: unknown): boolean {
  if (!(error instanceof HttpDownloadError)) return true;
  const status = error.statusCode;
  return (
    status === 408 || status === 429 || (status !== undefined && status >= 500)
  );
}

export async function withDownloadRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: {
    attempts?: number;
    delay?: (milliseconds: number) => Promise<void>;
    onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
  } = {},
): Promise<T> {
  const attempts = options.attempts ?? 3;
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
