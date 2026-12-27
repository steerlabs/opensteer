import { processStopTimeoutMs } from "@opensteer/shared/processControl";
import type { HostRuntime } from "./runtime.js";

/** Often enough that a hung step is named well before the supervisor kills the Host. */
const slowStopLogIntervalMs = 1_000;

function exitHost(code: number, signal?: string): void {
  if (
    code === 0 &&
    process.exitCode === undefined &&
    (signal === "SIGTERM" || signal === "SIGINT") &&
    (process.platform === "darwin" || process.platform === "linux")
  ) {
    // Even process.exit() joins native workers, including DNS lookups that
    // outlive an aborted request. Only after close has released the database
    // and its lock, let the original signal finish a process that lingers.
    setTimeout(() => process.kill(process.pid, signal), 100).unref();
    return;
  }
  process.exit(code || process.exitCode || 0);
}

/** Exits once closed, so a handle left open can't hold the process until it is killed. */
export async function stopHost(
  runtime: Pick<HostRuntime, "app" | "close" | "closingStep"> & { drain?: () => Promise<void> },
  signal: string,
  exit: (code: number) => void = (code) => exitHost(code, signal),
): Promise<void> {
  const { log } = runtime.app;
  const started = performance.now();
  log.info({ signal }, "Opensteer Host shutting down");
  const slow = setInterval(
    () => log.warn({ step: runtime.closingStep() }, "Opensteer Host still shutting down"),
    slowStopLogIntervalMs,
  );
  slow.unref();
  let code = 0;
  try {
    if (runtime.drain) await runtime.drain();
    await runtime.close();
  } catch (error) {
    code = 1;
    log.error({ err: error, step: runtime.closingStep() }, "Opensteer Host did not close cleanly");
  } finally {
    clearInterval(slow);
  }
  log.info({ elapsedMs: Math.round(performance.now() - started) }, "Opensteer Host stopped");
  exit(code);
}

/**
 * Without its session lock this Host no longer fences its Deployment database
 * against a second Host, so it stops and exits non-zero, even if a close step
 * hangs on the same lost database.
 */
export async function stopHostOnAuthorityLoss(
  runtime: Pick<HostRuntime, "app" | "close" | "closingStep">,
  error: Error,
  exit: (code: number) => void = (code) => process.exit(code),
): Promise<void> {
  runtime.app.log.fatal({ err: error }, "Opensteer Host lost its Deployment database lock");
  let exited = false;
  const fail = () => {
    if (exited) return;
    exited = true;
    clearTimeout(deadline);
    exit(1);
  };
  const deadline = setTimeout(fail, processStopTimeoutMs);
  await stopHost(runtime, "deployment authority lost", fail);
}

/**
 * Starts at most one stop. Losing the lock during a stop that is already under way still
 * bounds it and fails the exit, since the Host may no longer do that work unfenced.
 */
export function hostStopper(
  runtime: Pick<HostRuntime, "app" | "close" | "closingStep"> & { drain?: () => Promise<void> },
  exit?: (code: number) => void,
): { signal(name: string): void; authorityLost(error: Error): void } {
  let stopping = false;
  let lost = false;
  let exited = false;
  const once = (code: number, signal?: string) => {
    if (exited) return;
    exited = true;
    const status = lost ? 1 : code;
    if (exit) exit(status);
    else exitHost(status, signal);
  };
  return {
    signal(name) {
      if (stopping) return;
      stopping = true;
      void stopHost(runtime, name, (code) => once(code, name));
    },
    authorityLost(error) {
      lost = true;
      if (!stopping) {
        stopping = true;
        void stopHostOnAuthorityLoss(runtime, error, once);
        return;
      }
      runtime.app.log.fatal({ err: error }, "Opensteer Host lost its Deployment database lock");
      setTimeout(() => once(1), processStopTimeoutMs);
    },
  };
}
