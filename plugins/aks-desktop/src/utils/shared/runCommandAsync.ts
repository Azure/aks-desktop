// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

// Declared with `string` for the command parameter because the runtime global
// accepts any command, while the library type restricts it to a string-literal union.
declare const pluginRunCommand: (
  command: string,
  args: string[],
  options: Record<string, unknown>
) => ReturnType<typeof import('@kinvolk/headlamp-plugin/lib').runCommand>;

/**
 * Executes a shell command via Headlamp's pluginRunCommand bridge.
 *
 * **Important**: This function always resolves — it never rejects.
 * Errors are reported in the `stderr` field of the resolved value.
 * Callers should check `stderr` to detect failures rather than
 * wrapping calls in try/catch.
 *
 * @param command - The executable to run (e.g. the resolved `az` path).
 * @param args - Command-line arguments.
 * @param signal - Cancels a cancellable command while retaining the operation until it exits.
 * @returns Always resolves with `{ stdout, stderr }`. On failure, `stdout`
 *          is empty and `stderr` contains the error description.
 */
export function runCommandAsync(
  command: string,
  args: string[],
  signal?: AbortSignal
): Promise<{ stdout: string; stderr: string }> {
  return new Promise(resolve => {
    try {
      if (signal?.aborted) {
        resolve({ stdout: '', stderr: signal.reason?.toString() ?? 'Command cancelled' });
        return;
      }
      if (typeof pluginRunCommand === 'undefined') {
        resolve({
          stdout: '',
          stderr: 'pluginRunCommand is not available.',
        });
        return;
      }

      const cmd = pluginRunCommand(command, args, {});
      const cancel = () => {
        const cancellable = cmd as typeof cmd & { cancel?: () => void };
        cancellable.cancel?.();
      };
      signal?.addEventListener('abort', cancel, { once: true });

      let stdout = '';
      let stderr = '';
      let resolved = false;

      const done = (result: { stdout: string; stderr: string }) => {
        if (!resolved) {
          resolved = true;
          signal?.removeEventListener('abort', cancel);
          resolve(result);
        }
      };

      cmd.stdout.on('data', (data: string) => (stdout += data));
      cmd.stderr.on('data', (data: string) => (stderr += data));

      cmd.on('exit', (code: number) => {
        if (code !== 0) {
          stderr = `Command exited with code ${code}${stderr ? `\n${stderr}` : ''}`;
        }
        done({ stdout, stderr });
      });
      // Headlamp types the error callback param as `number`, but Node's
      // child_process emits an Error object. Use `unknown` to handle both.
      cmd.on('error', (errOrCode: unknown) => {
        const msg = errOrCode instanceof Error ? errOrCode.message : String(errOrCode);
        done({ stdout: '', stderr: `Command execution error: ${msg}` });
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      resolve({ stdout: '', stderr: `Failed to execute command: ${message}` });
    }
  });
}
