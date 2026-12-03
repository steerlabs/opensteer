import { execFile, spawn } from "node:child_process";
import { currentStepSignal } from "../step-signal.js";

export interface RunOptions {
  readonly timeoutMs?: number;
  readonly input?: string;
  /** Exit codes that are not failures (such as "already exists"). */
  readonly allow?: readonly number[];
  /** Ends the tool when it aborts; by default the signal of the step this runs for. */
  readonly signal?: AbortSignal;
}

/**
 * Runs a host tool without a shell; arguments are never interpreted. Round E, E2: it takes the
 * signal of the step it runs for, so a step that was given up on starts no further tool and its
 * running one is ended. Round F: it settles only once the tool has exited, so a step that is
 * drained has no tool still acting; one that ignores SIGTERM is killed 10 s later.
 */
export function run(
  file: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<string> {
  const signal = options.signal ?? currentStepSignal();
  if (signal?.aborted)
    return Promise.reject(new Error(`${file} was not started: its step was given up on.`));
  const timeoutMs = options.timeoutMs ?? 10_000;
  return new Promise((resolve, reject) => {
    let outcome: (() => void) | undefined;
    let exited = false;
    const finish = () => {
      if (outcome && exited) outcome();
    };
    const child = execFile(
      file,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        env: { PATH: hostPath },
        ...(signal ? { signal } : {}),
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as { code?: unknown }).code === "number"
            ? (error as { code: number }).code
            : 0;
        outcome =
          error && !(options.allow ?? []).includes(code)
            ? () =>
                reject(
                  new Error(`${file} ${args.join(" ")} failed: ${stderr.trim() || error.message}`),
                )
            : () => resolve(stdout);
        // A tool that never started has nothing to wait for.
        if (child.pid === undefined) exited = true;
        finish();
      },
    );
    const kill = () => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      timer.unref?.();
      child.once("close", () => clearTimeout(timer));
    };
    signal?.addEventListener("abort", kill, { once: true });
    const late = setTimeout(kill, timeoutMs);
    late.unref?.();
    child.once("close", () => {
      clearTimeout(late);
      signal?.removeEventListener("abort", kill);
      exited = true;
      finish();
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
  });
}

/**
 * Starts a child and resolves once it exited cleanly or `ready` holds, whichever is first; a
 * failed exit rejects with the start of its error output (the jailer's, never a guest's).
 * On timeout or step abort, the child is terminated (SIGTERM, then SIGKILL) and awaited until
 * it exits so a late starter cannot outlive a failed boot step.
 */
export function runUntil(
  file: string,
  args: readonly string[],
  ready: () => Promise<boolean>,
  timeoutMs: number,
  signal: AbortSignal | undefined = currentStepSignal(),
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error(`${file} was not started: its step was given up on.`));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      stdio: ["ignore", "ignore", "pipe"],
      env: { PATH: hostPath },
    });
    let errors = "";
    let settled = false;
    let exited = false;
    let pendingReject: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(poll);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      child.stderr?.destroy();
    };

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };

    const terminateAndReject = (error: Error) => {
      if (settled || pendingReject) return;
      clearTimeout(timer);
      clearInterval(poll);
      signal?.removeEventListener("abort", onAbort);
      if (exited || child.pid === undefined) {
        finish(error);
        return;
      }
      pendingReject = error;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (!exited) child.kill("SIGKILL");
      }, 2_000);
      killTimer.unref?.();
    };

    const onAbort = () => terminateAndReject(new Error(`${file} was aborted before it started.`));
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (errors.length < 4096) errors += chunk.toString("utf8");
    });
    const timer = setTimeout(
      () => terminateAndReject(new Error(`${file} did not start within ${timeoutMs} ms.`)),
      timeoutMs,
    );
    const poll = setInterval(() => {
      if (settled || pendingReject) return;
      void ready().then(
        (done) => done && !pendingReject && finish(),
        () => undefined,
      );
    }, 5);
    child.once("error", (error) => {
      exited = true;
      finish(pendingReject ?? error);
    });
    child.once("close", (code) => {
      exited = true;
      if (pendingReject) {
        finish(pendingReject);
      } else if (code === 0) {
        finish();
      } else {
        finish(new Error(`${file} exited with ${code}: ${errors.trim().slice(0, 1000)}`));
      }
    });
  });
}

const hostPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** A helper that ended other than well: its exit code, or the signal that ended it. */
export class HelperExited extends Error {
  override readonly name = "HelperExited";
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  constructor(file: string, code: number | null, signal: NodeJS.Signals | null, errors: string) {
    super(
      signal === "SIGSYS"
        ? `${file} was killed by its seccomp filter (SIGSYS: a system call it does not allow): ${errors}`
        : `${file} exited with ${code ?? signal}: ${errors}`,
    );
    this.code = code;
    this.signal = signal;
  }
}

/** A running host helper that answered it is ready: tell it to go on, its last JSON line once it
 * ends, or kill it. */
export interface Helper {
  readonly done: Promise<Record<string, unknown>>;
  go(): void;
  cancel(): void;
}

/**
 * Starts a helper that prints `{"listening":true}` once it is ready and one JSON line of results
 * when it ends. Resolves when it is ready; `done` resolves with its results on a clean exit and
 * rejects on any other (with the start of its error output), on the signal, or after `limitMs`.
 */
export function spawnHelper(
  file: string,
  args: readonly string[],
  signal: AbortSignal,
  limitMs = 120_000,
): Promise<Helper> {
  const child = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"], env: { PATH: hostPath } });
  child.stdin.on("error", () => undefined);
  const go = () => child.stdin.end("go\n");
  let out = "";
  let errors = "";
  child.stderr.on("data", (chunk: Buffer) => {
    if (errors.length < 4096) errors += chunk.toString("utf8");
  });
  const cancel = () => child.kill("SIGKILL");
  const limit = setTimeout(cancel, limitMs);
  signal.addEventListener("abort", cancel, { once: true });
  // A helper that failed fails the restore at once; one that ended well is read on close, not
  // on exit: by then its output has been read to the end.
  const done = new Promise<Record<string, unknown>>((resolve, reject) => {
    const settle = () => {
      clearTimeout(limit);
      signal.removeEventListener("abort", cancel);
    };
    child.once("error", (error) => {
      settle();
      reject(error);
    });
    child.once("exit", (code, killed) => {
      if (code === 0) return;
      settle();
      reject(new HelperExited(file, code, killed, errors.trim().slice(0, 1000)));
    });
    child.once("close", (code) => {
      if (code !== 0) return;
      settle();
      try {
        const result: unknown = JSON.parse(out.trim().split("\n").at(-1) ?? "");
        if (typeof result !== "object" || result === null || "listening" in result)
          throw new Error("no result line");
        resolve(result as Record<string, unknown>);
      } catch (error) {
        reject(new Error(`${file} ended without its result: ${String(error)}`));
      }
    });
  });
  done.catch(() => undefined);
  return new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.includes('{"listening":true}')) resolve({ done, go, cancel });
    });
    done.then(
      () => reject(new Error(`${file} ended before it was ready.`)),
      (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))),
    );
  });
}
