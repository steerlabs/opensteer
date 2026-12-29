import { createId } from "@opensteer/core";
import type { DesktopUpdateState } from "@opensteer/protocol/desktop";
import {
  ExecutionContainment,
  holdDesktopRunnerIdle,
  ReconnectingHostConnection,
  RunnerRuntime,
  runRunnerDaemon,
  type DesktopRunnerReady,
} from "@opensteer/runner";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backgroundUpdateWaitMs, DesktopBackgroundUpdate } from "./background-update.js";

type HoldBackground = NonNullable<Parameters<typeof holdDesktopRunnerIdle>[1]>;

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((d) => rm(d, { force: true, recursive: true })));
});

const updateState = (change: Partial<DesktopUpdateState> = {}): DesktopUpdateState => ({
  status: "downloaded",
  channel: "stable",
  currentVersion: "1.0.0",
  latestVersion: "2.0.0",
  availableVersion: "2.0.0",
  downloadPercent: null,
  failed: null,
  ...change,
});

/** Date.now stands still until moved; fake timers would move it with every poll of vi.waitFor. */
function holdClock(start: number): (next: number) => void {
  let now = start;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  return (next) => {
    now = next;
  };
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "opensteer-bg-update-wait-"));
  directories.push(directory);
  return directory;
}

async function withRunnerDaemon(body: (ready: DesktopRunnerReady) => Promise<void>): Promise<void> {
  const directory = await temporaryDirectory();
  let ready: DesktopRunnerReady | undefined;
  vi.spyOn(ExecutionContainment.prototype, "reapEarlierBoots").mockResolvedValue("proven");
  vi.spyOn(ReconnectingHostConnection.prototype, "run").mockImplementationOnce(async () => {
    if (!ready) throw new Error("Expected desktop Runner control endpoint to start first.");
    await body(ready);
  });
  await runRunnerDaemon(
    {
      OPENSTEER_COMPUTER_USE_BRIDGE_URL: undefined,
      OPENSTEER_HOST_URL: "http://127.0.0.1:4400",
      OPENSTEER_LOCAL_WORKSPACE_REGISTRY_PATH: path.join(directory, "registry.json"),
      OPENSTEER_LOCAL_WORKSPACE_ROOT: path.join(directory, "workspaces"),
      OPENSTEER_NODE_EXECUTABLE: process.execPath,
      OPENSTEER_RUNNER_DATA_DIR: directory,
      OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
      OPENSTEER_RUNNER_KIND: "local",
      OPENSTEER_RUNNER_MODULES: "agents",
      OPENSTEER_RUNNER_NAME: "Cupboard Mac mini",
    },
    undefined,
    {
      onStarted: (control) => {
        ready = control;
      },
    },
  );
}

function startBackground(input: {
  readonly state?: Partial<DesktopUpdateState>;
  readonly urgent?: () => boolean;
  readonly readySincePath?: string;
  readonly hold: (mode: HoldBackground) => Promise<boolean> | boolean;
}) {
  let current = updateState(input.state);
  const listeners = new Set<(value: DesktopUpdateState) => void>();
  const attempts: { readonly at: number; readonly mode: HoldBackground }[] = [];
  const installed = vi.fn();
  const controller = new AbortController();
  const background = new DesktopBackgroundUpdate({
    updater: {
      state: () => current,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      restart: async (run) => {
        await run();
      },
    },
    install: async (stillDue, allowBackground = "none") => {
      attempts.push({ at: Date.now(), mode: allowBackground });
      if (!(await input.hold(allowBackground))) throw new Error("Runner busy");
      if (!(await stillDue())) throw new Error("deferred");
      installed();
    },
    windowVisible: () => false,
    ...(input.urgent ? { urgent: input.urgent } : {}),
    personAway: () => true,
    idle: async () => true,
    stopping: () => false,
    log: vi.fn(),
    recheckMs: 15,
    ...(input.readySincePath ? { readySincePath: input.readySincePath } : {}),
  });
  background.start(controller.signal);
  return {
    attempts,
    installed,
    publish: (change: Partial<DesktopUpdateState>) => {
      current = { ...current, ...change };
      for (const listener of listeners) listener(current);
    },
    stop: () => controller.abort(),
  };
}

const runnerHold =
  (ready: DesktopRunnerReady) =>
  async (mode: HoldBackground): Promise<boolean> => {
    const held = await holdDesktopRunnerIdle(ready, mode);
    if (!held) return false;
    await held.release();
    return true;
  };

describe("desktop background update wait rules", () => {
  it("holds a server that never ends before three days and updates after", async () => {
    const t0 = Date.now();
    const setNow = holdClock(t0);
    vi.spyOn(RunnerRuntime.prototype, "canRestart").mockReturnValue(false);
    vi.spyOn(RunnerRuntime.prototype, "idleForUpdate").mockImplementation(
      (allow = "none") => allow !== "none",
    );

    await withRunnerDaemon(async (ready) => {
      const bg = startBackground({ hold: runnerHold(ready) });
      try {
        await vi.waitFor(() => expect(bg.attempts.some((a) => a.at === t0)).toBe(true));
        expect(bg.installed).not.toHaveBeenCalled();

        const justBefore = t0 + backgroundUpdateWaitMs - 1_000;
        setNow(justBefore);
        await vi.waitFor(() => expect(bg.attempts.some((a) => a.at === justBefore)).toBe(true));
        expect(bg.installed).not.toHaveBeenCalled();
        expect(bg.attempts.find((a) => a.at === justBefore)?.mode).toBe("none");

        setNow(t0 + backgroundUpdateWaitMs);
        await vi.waitFor(() => expect(bg.installed).toHaveBeenCalledOnce());
        expect(bg.attempts.at(-1)?.mode).toBe("quiet");
      } finally {
        bg.stop();
      }
    });
  });

  it("does not hold a background update for a watching automation", async () => {
    vi.spyOn(RunnerRuntime.prototype, "activeWatchActivationIds").mockReturnValue([
      createId("triggerWatchActivation"),
    ]);

    await withRunnerDaemon(async (ready) => {
      const bg = startBackground({ hold: runnerHold(ready) });
      try {
        await vi.waitFor(() => expect(bg.installed).toHaveBeenCalledOnce());
        expect(bg.attempts.at(-1)?.mode).toBe("none");
      } finally {
        bg.stop();
      }
    });
  });

  it("does not hold an update when the Home refuses this version", async () => {
    vi.spyOn(RunnerRuntime.prototype, "canRestart").mockReturnValue(false);
    vi.spyOn(RunnerRuntime.prototype, "idleForUpdate").mockImplementation(
      (allow = "none") => allow === "any",
    );

    await withRunnerDaemon(async (ready) => {
      const bg = startBackground({ urgent: () => true, hold: runnerHold(ready) });
      try {
        await vi.waitFor(() => expect(bg.installed).toHaveBeenCalledOnce());
        expect(bg.attempts.at(-1)?.mode).toBe("refused");
      } finally {
        bg.stop();
      }
    });
  });

  it("waits after three days while a job is running and updates once only the server remains", async () => {
    const t0 = Date.now();
    const setNow = holdClock(t0);
    let jobRunning = true;
    vi.spyOn(RunnerRuntime.prototype, "canRestart").mockReturnValue(false);
    vi.spyOn(RunnerRuntime.prototype, "idleForUpdate").mockImplementation((allow = "none") => {
      if (allow === "any") return true;
      if (allow === "quiet") return !jobRunning;
      return false;
    });

    await withRunnerDaemon(async (ready) => {
      const bg = startBackground({ hold: runnerHold(ready) });
      try {
        await vi.waitFor(() => expect(bg.attempts.some((a) => a.at === t0)).toBe(true));
        expect(bg.installed).not.toHaveBeenCalled();

        const pastThreeDays = t0 + backgroundUpdateWaitMs;
        setNow(pastThreeDays);
        await vi.waitFor(() =>
          expect(bg.attempts.some((a) => a.at === pastThreeDays && a.mode === "quiet")).toBe(true),
        );
        expect(bg.installed).not.toHaveBeenCalled();

        jobRunning = false;
        await vi.waitFor(() => expect(bg.installed).toHaveBeenCalledOnce());
        expect(bg.attempts.at(-1)?.mode).toBe("quiet");
      } finally {
        bg.stop();
      }
    });
  });

  it("keeps the ready-since moment across restarts and newer versions, and resets once installed or none waits", async () => {
    const t0 = Date.now();
    const setNow = holdClock(t0);
    const directory = await temporaryDirectory();
    const readySincePath = path.join(directory, "update-ready-since.json");

    // 1. Version 2.0.0 downloads on 1.0.0 while a server holds it back.
    const first = startBackground({
      readySincePath,
      state: { currentVersion: "1.0.0", availableVersion: "2.0.0", status: "downloaded" },
      hold: () => false,
    });
    await vi.waitFor(() => expect(first.attempts.some((a) => a.at === t0)).toBe(true));
    expect(first.attempts.at(-1)?.mode).toBe("none");
    expect(JSON.parse(await readFile(readySincePath, "utf8"))).toEqual({
      at: t0,
      fromVersion: "1.0.0",
    });
    first.stop();

    // 2. Restart Opensteer two days later on 1.0.0 (starts idle) and download a newer 2.1.0:
    //    the original moment stays through both the restart and the newer version.
    const dayTwo = t0 + 2 * 24 * 60 * 60_000;
    setNow(dayTwo);
    const second = startBackground({
      readySincePath,
      state: { currentVersion: "1.0.0", availableVersion: null, status: "idle" },
      hold: (mode) => mode !== "none",
    });
    second.publish({ status: "downloading", availableVersion: "2.1.0" });
    second.publish({ status: "downloaded", availableVersion: "2.1.0" });
    await vi.waitFor(() => expect(second.attempts.some((a) => a.at === dayTwo)).toBe(true));
    expect(second.installed).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(readySincePath, "utf8"))).toEqual({
      at: t0,
      fromVersion: "1.0.0",
    });

    setNow(t0 + backgroundUpdateWaitMs);
    await vi.waitFor(() => expect(second.installed).toHaveBeenCalledOnce());
    expect(second.attempts.at(-1)?.mode).toBe("quiet");
    second.stop();

    // 3. Once the update is installed (now running 2.1.0), the old moment is forgotten
    //    so a later update gets its own three days.
    const afterInstall = t0 + backgroundUpdateWaitMs + 60_000;
    setNow(afterInstall);
    const third = startBackground({
      readySincePath,
      state: { currentVersion: "2.1.0", availableVersion: null, status: "idle" },
      hold: (mode) => mode !== "none",
    });
    await vi.waitFor(() => expect(existsSync(readySincePath)).toBe(false));
    third.publish({ status: "downloaded", availableVersion: "2.2.0" });
    await vi.waitFor(() => expect(third.attempts.some((a) => a.at === afterInstall)).toBe(true));
    expect(third.installed).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(readySincePath, "utf8"))).toEqual({
      at: afterInstall,
      fromVersion: "2.1.0",
    });
    third.stop();

    // 4. Once no update is waiting any more, the moment is also forgotten.
    const fourth = startBackground({
      readySincePath,
      state: { currentVersion: "2.1.0", availableVersion: null, status: "up-to-date" },
      hold: (mode) => mode !== "none",
    });
    await vi.waitFor(() => expect(existsSync(readySincePath)).toBe(false));
    const daysLater = afterInstall + backgroundUpdateWaitMs + 60_000;
    setNow(daysLater);
    fourth.publish({ status: "downloaded", availableVersion: "2.3.0" });
    await vi.waitFor(() => expect(fourth.attempts.some((a) => a.at === daysLater)).toBe(true));
    expect(fourth.installed).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(readySincePath, "utf8"))).toEqual({
      at: daysLater,
      fromVersion: "2.1.0",
    });
    fourth.stop();
  });
});
