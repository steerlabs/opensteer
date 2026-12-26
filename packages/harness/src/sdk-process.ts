import { supervisedExitCode } from "@opensteer/shared/processControl";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type { SupervisedProcess } from "./process-supervisor.js";

type SdkProcess = EventEmitter &
  Pick<ChildProcess, "exitCode" | "kill" | "killed" | "signalCode"> & {
    readonly stderr: null;
    readonly stdin: SupervisedProcess["child"]["stdin"];
    readonly stdout: SupervisedProcess["child"]["stdout"];
  };

/**
 * A supervised engine process as the child a vendor's SDK would have spawned
 * itself. The SDK stops its child with `kill`, which must reach the whole
 * supervised tree: it becomes the supervisor's graceful stop (`SIGKILL` its
 * forced stop) instead of a signal to the supervisor process alone. The exit
 * the SDK sees is the supervisor's, which comes only once the tree is gone,
 * with the target's status. The driver drains stderr itself.
 */
export function supervisedSdkProcess(supervised: SupervisedProcess): SdkProcess {
  const { child } = supervised;
  const events = new EventEmitter();
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.once("error", (error) => {
    if (events.listenerCount("error") > 0) events.emit("error", error);
  });
  void supervised.exited.then(
    async ({ code, signal }) => {
      events.emit("exit", code, signal);
      await closed;
      events.emit("close", code, signal);
    },
    () => undefined,
  );
  let killed = false;
  return Object.defineProperties(
    Object.assign(events, {
      kill(signal?: NodeJS.Signals | number) {
        killed = true;
        // A failed control write means the supervisor is already gone, and its
        // closed control pipe has already ended the tree.
        void supervised.terminate(signal === "SIGKILL" ? 0 : undefined).catch(() => undefined);
        return true;
      },
      stderr: null,
      stdin: child.stdin,
      stdout: child.stdout,
    }),
    {
      exitCode: { get: () => supervisedExitCode(child.exitCode, process.platform) },
      killed: { get: () => killed },
      signalCode: { get: () => child.signalCode },
    },
  ) as SdkProcess;
}
