import type { Serializable } from "node:child_process";

interface IpcEndpoint {
  readonly connected?: boolean;
  send?: (message: Serializable, callback?: (error: Error | null) => void) => boolean;
}

function isClosedIpcError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? String(error.code) : "";
  return (
    code === "EPIPE" ||
    code === "ECONNRESET" ||
    code === "ERR_IPC_CHANNEL_CLOSED" ||
    code === "ERR_IPC_DISCONNECTED"
  );
}

/**
 * Matches Electron's `UtilityProcess.postMessage` / `parentPort.postMessage` on
 * a forked Node test child: posting after the peer closes is a no-op instead of
 * an unhandled `write EPIPE` or `ERR_IPC_CHANNEL_CLOSED` crash.
 */
export function sendUtilityProcessMessage(target: IpcEndpoint, value: Serializable): void {
  if (!target.send || target.connected === false) return;
  try {
    target.send(value, (error) => {
      if (error && !isClosedIpcError(error)) throw error;
    });
  } catch (error) {
    if (!isClosedIpcError(error)) throw error;
  }
}
