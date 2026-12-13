/**
 * Starts one `workerd serve` for the plugin host and waits until it answers. workerd binds an
 * ephemeral loopback port and announces it on its control descriptor (stdout); the host counts as
 * ready only once its own health route answers the Home's bearer, since this workerd prints no
 * listening line and a bound socket says nothing about the worker behind it.
 */
import { existsSync } from "node:fs";
import { constants } from "node:os";
import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { spawnSupervised } from "@opensteer/harness/process-supervisor";
import { headers, routes } from "@opensteer/plugin-host/protocol";
import { processSupervisorExecutableVariable } from "@opensteer/shared/processControl";
import { stopProcessGroup } from "@opensteer/shared/processGroup";
import { hostFetch } from "./host-transport.js";

export interface HostExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** A running host process the supervisor watches. */
export interface HostChild {
  readonly pid: number;
  readonly url: string;
  readonly exited: Promise<HostExit>;
  /** Signals the host's whole process tree. */
  kill(signal: NodeJS.Signals): void;
}

export interface HostLaunchInput {
  readonly binary: string;
  readonly config: string;
  /** The directory holding the worker's modules, embedded by absolute name. */
  readonly artifact: string;
  readonly cwd: string;
  /** workerd's entire environment: the secrets it binds, and nothing else of the Home's. */
  readonly env: NodeJS.ProcessEnv;
  /** The bearer the host requires. */
  readonly token: string;
  /** Called once the process exists, before it is ready. */
  readonly onSpawn: (pid: number) => Promise<void> | void;
  readonly readyWithinMs?: number;
}

/** A launch that never became ready. The process is gone by the time this is thrown. */
export class HostLaunchError extends Error {
  readonly exit: HostExit | undefined;
  constructor(message: string, exit: HostExit | undefined) {
    super(message);
    this.exit = exit;
  }
}

export type HostLauncher = (input: HostLaunchInput) => Promise<HostChild>;

const pollMs = 100;
const logBytes = 4_000;

/** Ends a host's process tree: its own process group, or its tree on Windows. */
export async function stopHostTree(pid: number): Promise<void> {
  if (process.platform !== "win32") await stopProcessGroup(pid, { graceMs: 250 });
  else {
    const { execFile } = await import("node:child_process");
    await new Promise<void>((resolve) =>
      execFile("taskkill", ["/pid", String(pid), "/t", "/f"], () => resolve()),
    );
  }
}

function announcedPort(control: Readable, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    let text = "";
    const done = () => {
      control.off("data", data);
      signal.removeEventListener("abort", aborted);
    };
    const aborted = () => {
      done();
      reject(signal.reason);
    };
    const data = (chunk: Buffer) => {
      text += chunk.toString("utf8");
      for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
        const line = text.slice(0, end);
        text = text.slice(end + 1);
        try {
          const message = JSON.parse(line) as { event?: unknown; socket?: unknown; port?: unknown };
          if (
            message.event === "listen" &&
            message.socket === "http" &&
            Number.isInteger(message.port)
          ) {
            done();
            resolve(message.port as number);
            return;
          }
        } catch {
          // Other control messages are not for the Home.
        }
      }
    };
    control.on("data", data);
    signal.addEventListener("abort", aborted, { once: true });
  });
}

/** Resolves once the host answers its health check: true when it says plugin code may run on in
 * it outside any request (`headers.lingering`). */
export async function waitForHost(url: string, token: string, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    // A probe often connects while the child is exiting. Use the same dedicated
    // socket as a request so its errors and cancellation stay with this probe.
    const lingering = await hostFetch(
      `${url}/__host/health`,
      { method: "GET", headers: { authorization: `Bearer ${token}` } },
      signal,
    )
      .then(async (response) => {
        if (!response.ok) {
          await response.body?.cancel();
          return undefined;
        }
        const healthy = routes["/__host/health"].output.safeParse(await response.json()).success;
        return healthy ? response.headers.has(headers.lingering) : undefined;
      })
      .catch(() => undefined);
    if (lingering !== undefined) return lingering;
    await delay(pollMs, undefined, { signal });
  }
}

const installationError =
  "The plugin host needs Opensteer's process supervisor. Reinstall Opensteer or set " +
  processSupervisorExecutableVariable +
  " to the supervisor's absolute path and restart the Home.";

/** workerd's PID belongs in the directory record, and its unexpected signal
 * determines whether automatic restart is safe. Neither is the supervisor's. */
function spawnWorkerd(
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

export const launchWorkerd: HostLauncher = async (input) => {
  const ready = AbortSignal.timeout(input.readyWithinMs ?? 15_000);
  const child = spawnWorkerd(
    input.binary,
    ["serve", input.config, "--experimental", "--control-fd=1", "--import-path=" + input.artifact],
    input.cwd,
    input.env,
    ready,
  );
  let log = "";
  const keep = (chunk: Buffer) => {
    log = (log + chunk.toString("utf8")).slice(-logBytes);
  };
  child.stderr.on("data", keep);
  const { exited } = child;
  const failed = exited.then((exit): never => {
    throw new HostLaunchError(("The plugin host exited while starting. " + log).trim(), exit);
  });
  try {
    const pid = await Promise.race([failed, child.pid]);
    await Promise.race([failed, input.onSpawn(pid)]);
    const control = child.stdout;
    const port = await Promise.race([failed, announcedPort(control, ready)]);
    const url = `http://127.0.0.1:${port}`;
    await Promise.race([failed, waitForHost(url, input.token, ready)]);
    child.stderr.off("data", keep);
    // Plugin output is not the Home's to keep; it is still read so workerd never blocks on it.
    child.stderr.resume();
    control.resume();
    return {
      pid,
      url,
      exited,
      kill: child.kill,
    };
  } catch (error) {
    if (error instanceof HostLaunchError) throw error;
    child.kill("SIGKILL");
    const exit = await exited;
    const reason = ready.aborted ? "did not become ready in time" : "could not start";
    throw new HostLaunchError(`The plugin host ${reason}. ${log}`.trim(), exit);
  }
};
