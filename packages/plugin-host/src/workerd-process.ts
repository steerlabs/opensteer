import { spawn } from "node:child_process";
import { constants } from "node:os";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import {
  processSupervisorExecutableVariable,
  supervisedExitCode,
  writeProcessControl,
} from "@opensteer/shared/processControl";

/** The native supervisor owns the group (on Windows, the Job) and reaps it
 * on control EOF, including when the Home or a test runner is killed. */
export function spawnWorkerd(
  binary: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  deadline: AbortSignal,
) {
  const executable = process.env[processSupervisorExecutableVariable];
  if (!executable) throw new Error("Missing process supervisor for the plugin host");
  const child = spawn(executable, ["--report-pid", "--", binary, ...args], {
    cwd,
    env,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  const control = child.stdio[3] as Duplex;
  const started = Promise.withResolvers<number>();
  const timedOut = () => started.reject(deadline.reason);
  if (deadline.aborted) timedOut();
  else deadline.addEventListener("abort", timedOut, { once: true });
  let signal: NodeJS.Signals | undefined;
  const lines = createInterface({ input: control });
  lines.on("line", (line) => {
    const pid = /^target-started ([1-9][0-9]*)$/u.exec(line);
    if (pid) started.resolve(Number(pid[1]));
    const stopped = /^target-signalled (\d+)$/u.exec(line);
    if (stopped)
      signal = (Object.keys(constants.signals) as NodeJS.Signals[]).find(
        (name) => constants.signals[name] === Number(stopped[1]),
      );
  });
  lines.on("error", started.reject);
  control.on("error", started.reject);
  child.on("error", started.reject);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    // close follows the signal report, including when it and exit arrive in one turn.
    child.once("close", (code, killed) => {
      started.reject(new Error("The supervisor could not start workerd"));
      resolve({
        code: signal ? null : supervisedExitCode(code, process.platform),
        signal: signal ?? killed,
      });
    });
  });
  const kill = (signal: NodeJS.Signals = "SIGTERM") => {
    void writeProcessControl(control, signal === "SIGTERM" ? "graceful" : "force").catch(() =>
      control.destroy(),
    );
  };
  return {
    pid: started.promise.finally(() => deadline.removeEventListener("abort", timedOut)),
    stdout: child.stdout!,
    stderr: child.stderr!,
    exited,
    kill,
  };
}
