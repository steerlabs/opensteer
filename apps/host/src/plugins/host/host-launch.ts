/**
 * Starts one `workerd serve` for the plugin host and waits until it answers. workerd binds an
 * ephemeral loopback port and announces it on its control descriptor (fd 3); the host counts as
 * ready only once its own health route answers the Home's bearer, since this workerd prints no
 * listening line and a bound socket says nothing about the worker behind it.
 */
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { routes } from "@opensteer/plugin-host/protocol";
import { stopProcessGroup } from "@opensteer/shared/processGroup";
import type { Readable } from "node:stream";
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

export async function waitForHost(url: string, token: string, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    // A probe often connects while the child is exiting. Use the same dedicated
    // socket as a request so its errors and cancellation stay with this probe.
    const ok = await hostFetch(
      `${url}/__host/health`,
      { method: "GET", headers: { authorization: `Bearer ${token}` } },
      AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
    )
      .then(async (response) => {
        if (!response.ok) {
          await response.body?.cancel();
          return false;
        }
        return routes["/__host/health"].output.safeParse(await response.json()).success;
      })
      .catch(() => false);
    if (ok) return;
    await delay(pollMs, undefined, { signal });
  }
}

export const launchWorkerd: HostLauncher = async (input) => {
  const child = spawn(
    input.binary,
    ["serve", input.config, "--experimental", "--control-fd=3", `--import-path=${input.artifact}`],
    {
      cwd: input.cwd,
      env: input.env,
      // Its own process group, so stopping it ends whatever it started too.
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let log = "";
  const keep = (chunk: Buffer) => {
    log = (log + chunk.toString("utf8")).slice(-logBytes);
  };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  const exited = new Promise<HostExit>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  const failed = new Promise<never>((_, reject) => {
    child.once("error", reject);
    void exited.then((exit) =>
      reject(new HostLaunchError(`The plugin host exited while starting. ${log}`.trim(), exit)),
    );
  });
  // Unhandled once the launch is over either way; the supervisor reads `exited` itself.
  failed.catch(() => {});
  const pid = child.pid;
  const ready = AbortSignal.timeout(input.readyWithinMs ?? 15_000);
  try {
    if (pid === undefined) return await failed;
    await Promise.race([failed, input.onSpawn(pid)]);
    const control = child.stdio[3] as Readable;
    const port = await Promise.race([failed, announcedPort(control, ready)]);
    const url = `http://127.0.0.1:${port}`;
    await Promise.race([failed, waitForHost(url, input.token, ready)]);
    child.stdout?.off("data", keep);
    child.stderr?.off("data", keep);
    // Plugin output is not the Home's to keep; it is still read so workerd never blocks on it.
    child.stdout?.resume();
    child.stderr?.resume();
    control.resume();
    return {
      pid,
      url,
      exited,
      kill: (signal) => {
        try {
          if (process.platform === "win32") child.kill(signal);
          else process.kill(-pid, signal);
        } catch {
          // Already gone.
        }
      },
    };
  } catch (error) {
    if (error instanceof HostLaunchError) throw error;
    let exit: HostExit | undefined;
    if (pid !== undefined) {
      await stopHostTree(pid);
      exit = await exited;
    }
    const reason = ready.aborted ? "did not become ready in time" : "could not start";
    throw new HostLaunchError(`The plugin host ${reason}. ${log}`.trim(), exit);
  }
};
