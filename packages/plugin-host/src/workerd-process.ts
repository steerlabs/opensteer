import { existsSync } from "node:fs";
import { constants } from "node:os";
import { isAbsolute } from "node:path";
import { spawnSupervised } from "@opensteer/harness/process-supervisor";
import { processSupervisorExecutableVariable } from "@opensteer/shared/processControl";

const installationError =
  "The plugin host needs Opensteer's process supervisor. Reinstall Opensteer or set " +
  processSupervisorExecutableVariable +
  " to the supervisor's absolute path and restart the Home.";

/** workerd's PID belongs in the directory record, and its unexpected signal
 * determines whether automatic restart is safe. Neither is the supervisor's. */
export function spawnWorkerd(
  binary: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  deadline: AbortSignal,
) {
  const supervisor = process.env[processSupervisorExecutableVariable];
  if (!supervisor || !isAbsolute(supervisor) || !existsSync(supervisor))
    throw new Error(installationError);
  const started = Promise.withResolvers<number>();
  const processTree = spawnSupervised({
    executable: binary,
    args,
    cwd,
    environment: Object.fromEntries(
      Object.entries(env).filter((pair): pair is [string, string] => pair[1] !== undefined),
    ),
    privateEnvironment: true,
    onTargetStarted: started.resolve,
    stdin: "closed",
    output: "raw",
  });
  const timedOut = () => started.reject(deadline.reason);
  if (deadline.aborted) timedOut();
  else deadline.addEventListener("abort", timedOut, { once: true });
  const exited = processTree.exited.then(
    ({ code, signal, targetSignal }) => {
      started.reject(new Error(installationError));
      const killed = (Object.keys(constants.signals) as NodeJS.Signals[]).find(
        (name) => constants.signals[name] === targetSignal,
      );
      return { code: killed ? null : code, signal: killed ?? signal };
    },
    (cause: unknown) => {
      started.reject(new Error(installationError, { cause }));
      return { code: null, signal: null };
    },
  );
  return {
    pid: started.promise.finally(() => deadline.removeEventListener("abort", timedOut)),
    stdout: processTree.child.stdout,
    stderr: processTree.child.stderr,
    exited,
    kill: (signal: NodeJS.Signals = "SIGTERM") => {
      void processTree.terminate(signal === "SIGTERM" ? 5000 : 0);
    },
  };
}
