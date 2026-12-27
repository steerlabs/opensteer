import { processStopTimeoutMs } from "@opensteer/shared/processControl";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hostStopper, stopHost, stopHostOnAuthorityLoss } from "./host-stop.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function fixture(close: () => Promise<void>) {
  const log = { error: vi.fn(), fatal: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const exit = vi.fn();
  const runtime = { app: { log }, close, closingStep: () => "HTTP server" };
  const host = runtime as unknown as Parameters<typeof stopHost>[0];
  return {
    exit,
    log,
    stop: () => stopHost(host, "SIGTERM", exit),
    lose: () => stopHostOnAuthorityLoss(host, new Error("session ended"), exit),
  };
}

it("exits once closed, so a leftover handle cannot hold the process until it is killed", async () => {
  const { exit, stop } = fixture(() => Promise.resolve());
  await stop();
  expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.runIf(process.platform === "darwin" || process.platform === "linux")(
  "finishes closing and exits even when a native lookup cannot finish",
  async () => {
    vi.useRealTimers();
    // Hold the sole worker in a native read, so lookup can't finish and even
    // process.exit() would wait for the pool. No external network required.
    const script = `
      import { lookup } from "node:dns";
      import { read } from "node:fs";
      import { hostStopper } from "${new URL("./host-stop.ts", import.meta.url).href}";
      read(0, Buffer.alloc(1), 0, 1, null, () => {});
      lookup("localhost", () => console.log("lookup finished"));
      const stopper = hostStopper({
        app: { log: { info: (_, message) => console.log(message) } },
        drain: async () => console.log("drained"),
        close: async () => console.log("closed"),
      });
      process.once("SIGTERM", () => stopper.signal("SIGTERM"));
      process.kill(process.pid, "SIGTERM");
    `;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        env: { ...process.env, UV_THREADPOOL_SIZE: "1" },
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    const closed = once(child, "close");
    try {
      const result = await withTimeout(closed, 3_000, {
        timeoutError: () => new Error(`Host still running after ${output}`),
      });
      expect(output.trim().split("\n")).toEqual([
        "Opensteer Host shutting down",
        "drained",
        "closed",
        "Opensteer Host stopped",
      ]);
      expect(result).toEqual([null, "SIGTERM"]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    }
  },
);

it("names the stuck step before the supervisor's kill", async () => {
  const { exit, log, stop } = fixture(() => new Promise(() => undefined));
  void stop();
  await vi.advanceTimersByTimeAsync(processStopTimeoutMs - 1);
  expect(log.warn).toHaveBeenCalledWith(
    { step: "HTTP server" },
    "Opensteer Host still shutting down",
  );
  expect(exit).not.toHaveBeenCalled();
});

it("reports a failed close and exits non-zero", async () => {
  const failure = new Error("database refused");
  const { exit, log, stop } = fixture(() => Promise.reject(failure));
  await stop();
  expect(log.error).toHaveBeenCalledWith(
    { err: failure, step: "HTTP server" },
    "Opensteer Host did not close cleanly",
  );
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
});

it("exits non-zero after losing the Deployment lock, even when it closes cleanly", async () => {
  const { exit, lose } = fixture(() => Promise.resolve());
  await lose();
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not let a close step hung on the lost database keep an unfenced Host alive", async () => {
  const { exit, lose } = fixture(() => new Promise(() => undefined));
  void lose();
  await vi.advanceTimersByTimeAsync(processStopTimeoutMs);
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
});

it("still exits non-zero when the lock is lost during a shutdown that hangs", async () => {
  const { exit, log } = fixture(() => new Promise(() => undefined));
  const runtime = {
    app: { log },
    close: () => new Promise<void>(() => undefined),
    closingStep: () => "HTTP server",
  };
  const stopper = hostStopper(runtime as unknown as Parameters<typeof stopHost>[0], exit);
  stopper.signal("SIGTERM");
  stopper.authorityLost(new Error("session ended"));
  await vi.advanceTimersByTimeAsync(processStopTimeoutMs);
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(log.fatal).toHaveBeenCalledOnce();
});

it("fails the exit when the lock is lost during a shutdown that then finishes", async () => {
  let finish!: () => void;
  const { exit, log } = fixture(() => Promise.resolve());
  const runtime = {
    app: { log },
    close: () => new Promise<void>((resolve) => (finish = resolve)),
    closingStep: () => "HTTP server",
  };
  const stopper = hostStopper(runtime as unknown as Parameters<typeof stopHost>[0], exit);
  stopper.signal("SIGTERM");
  stopper.authorityLost(new Error("session ended"));
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
});
