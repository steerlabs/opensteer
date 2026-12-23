import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DesktopUpdateState } from "@opensteer/protocol/desktop";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  backgroundUpdateDue,
  DesktopBackgroundUpdate,
  hiddenRelaunchFreshMs,
  rememberHiddenRelaunch,
  takeHiddenRelaunch,
  urgentUpdateRecheckMs,
} from "./background-update.js";

const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map((d) => rm(d, { force: true, recursive: true })));
});

const state = (change: Partial<DesktopUpdateState> = {}): DesktopUpdateState => ({
  status: "downloaded",
  reservedBy: null,
  channel: "stable",
  latestVersion: "2.0.0",
  currentVersion: "1.0.0",
  availableVersion: "2.0.0",
  downloadPercent: null,
  failed: null,
  ...change,
});

describe("background update rule", () => {
  const idle = { windowVisible: false, activeWork: false, stopping: false };
  it("installs a staged update only while the window is away and nothing uses this Mac", () => {
    expect(backgroundUpdateDue({ state: state(), ...idle })).toBe(true);
    expect(backgroundUpdateDue({ state: state(), ...idle, windowVisible: true })).toBe(false);
    expect(backgroundUpdateDue({ state: state(), ...idle, activeWork: true })).toBe(false);
    expect(backgroundUpdateDue({ state: state(), ...idle, stopping: true })).toBe(false);
    expect(backgroundUpdateDue({ state: state({ reservedBy: "remote" }), ...idle })).toBe(false);
    expect(backgroundUpdateDue({ state: state({ status: "available" }), ...idle })).toBe(false);
  });

  it("waives only visibility when the main computer refuses this version", () => {
    const urgent = {
      ...idle,
      state: state(),
      windowVisible: true,
      urgent: true,
      personAway: true,
    };
    expect(backgroundUpdateDue(urgent)).toBe(true);
    // Someone at the keyboard is never interrupted, refused or not.
    expect(backgroundUpdateDue({ ...urgent, personAway: false })).toBe(false);
    expect(backgroundUpdateDue({ ...urgent, urgent: false })).toBe(false);
    expect(backgroundUpdateDue({ ...urgent, activeWork: true })).toBe(false);
    expect(backgroundUpdateDue({ ...urgent, stopping: true })).toBe(false);
    expect(backgroundUpdateDue({ ...urgent, state: state({ reservedBy: "remote" }) })).toBe(false);
    expect(backgroundUpdateDue({ ...urgent, state: state({ status: "downloading" }) })).toBe(false);
  });

  it.each([true, false])("will not auto-retry a failed install (urgent %s)", (urgent) => {
    const due = (notAppliedVersion: string) =>
      backgroundUpdateDue({ ...idle, urgent, state: state({ notAppliedVersion }) });
    expect(due("2.0.0")).toBe(false);
    expect(due("1.5.0")).toBe(true);
  });
});

function fixture(input: {
  visible?: boolean;
  urgent?: () => boolean;
  away?: () => boolean;
  idle?: (boolean | "unknown")[];
  status?: DesktopUpdateState["status"];
}) {
  let current = state(input.status ? { status: input.status } : {});
  const listeners = new Set<(value: DesktopUpdateState) => void>();
  const answers = [...(input.idle ?? [true])];
  const installed = vi.fn();
  const restart = vi.fn(async (run: () => Promise<void>) => {
    await run();
  });
  const background = new DesktopBackgroundUpdate({
    updater: {
      state: () => current,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      restart,
    },
    // As main's install does: asks once more, right before the handoff.
    install: async (stillDue) => {
      if (!(await stillDue())) throw new Error("deferred");
      installed();
    },
    windowVisible: () => input.visible ?? false,
    ...(input.urgent ? { urgent: input.urgent } : {}),
    personAway: input.away ?? (() => true),
    idle: async () => {
      const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
      if (answer === "unknown") throw new Error("Home unreachable");
      return answer;
    },
    stopping: () => false,
    log: vi.fn(),
    recheckMs: 1_000,
  });
  const publish = (change: Partial<DesktopUpdateState>) => {
    current = { ...current, ...change };
    for (const listener of listeners) listener(current);
  };
  return { background, installed, publish, restart };
}

describe("background update", () => {
  it("installs as soon as a download stages while the app is in the menu bar", async () => {
    const { background, installed, publish } = fixture({ status: "downloading" });
    background.start(new AbortController().signal);
    publish({ status: "downloaded" });
    await vi.waitFor(() => expect(installed).toHaveBeenCalledTimes(1));
  });

  it("waits for the window to hide during an ordinary update", async () => {
    const { background, restart } = fixture({ visible: true });
    background.start(new AbortController().signal);
    background.evaluate();
    await Promise.resolve();
    expect(restart).not.toHaveBeenCalled();
  });

  it("rechecks activity at handoff even after an open window stops blocking the install", async () => {
    vi.useFakeTimers();
    let blocked = false;
    const { background, installed, restart } = fixture({
      visible: true,
      urgent: () => blocked,
      idle: [true, false, true],
    });
    background.start(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(restart).not.toHaveBeenCalled();
    blocked = true;
    background.evaluate();
    await vi.advanceTimersByTimeAsync(0);
    expect(restart).toHaveBeenCalledOnce();
    expect(installed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(installed).toHaveBeenCalledOnce();
  });

  it("waits for the person to step away before an urgent install over an open window", async () => {
    vi.useFakeTimers();
    let away = false;
    const { background, installed, restart } = fixture({
      visible: true,
      urgent: () => true,
      away: () => away,
    });
    background.start(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(urgentUpdateRecheckMs);
    expect(restart).not.toHaveBeenCalled();
    away = true;
    await vi.advanceTimersByTimeAsync(urgentUpdateRecheckMs);
    expect(installed).toHaveBeenCalledOnce();
  });

  it("defers when a failed install is reported during the idle check", async () => {
    vi.useFakeTimers();
    const { background, installed, publish } = fixture({ visible: true, urgent: () => true });
    background.start(new AbortController().signal);
    publish({ notAppliedVersion: "2.0.0" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(installed).not.toHaveBeenCalled();
    publish({ availableVersion: "2.1.0" });
    await vi.advanceTimersByTimeAsync(0);
    expect(installed).toHaveBeenCalledOnce();
  });

  it("waits while it cannot tell what is using this Mac", async () => {
    vi.useFakeTimers();
    const { background, installed, restart } = fixture({ idle: ["unknown", "unknown", true] });
    background.start(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(installed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(installed).toHaveBeenCalledTimes(1);
  });

  it("asks again at the handoff and backs off if work started meanwhile", async () => {
    vi.useFakeTimers();
    const { background, installed, restart } = fixture({ idle: [true, false, true, true] });
    background.start(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(restart).toHaveBeenCalledTimes(1);
    expect(installed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(installed).toHaveBeenCalledTimes(1);
  });

  it("does not prepare again at once when its own preparing changed the state", async () => {
    vi.useFakeTimers();
    const attempts = vi.fn();
    const { background, publish, restart } = fixture({ idle: [true, false, true, false] });
    restart.mockImplementation(async (install: () => Promise<void>) => {
      attempts();
      publish({ preparing: true });
      await install().finally(() => publish({ preparing: false }));
    });
    background.start(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(999);
    expect(attempts).toHaveBeenCalledOnce();
    // Whatever else asks for a look meanwhile: unpacking the update again is not cheap.
    background.evaluate();
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toHaveBeenCalledTimes(2);
  });

  it("stops looking once the app is shutting down", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const { background, installed } = fixture({ idle: [false] });
    background.start(controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(installed).not.toHaveBeenCalled();
  });
});

describe("hidden relaunch", () => {
  it("brings the new version back hidden once, and only soon after the install", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "hidden-relaunch-"));
    directories.push(directory);
    const marker = path.join(directory, "relaunch-hidden.json");
    await expect(takeHiddenRelaunch(marker)).resolves.toBe(false);

    await rememberHiddenRelaunch(marker, 1_000);
    await expect(takeHiddenRelaunch(marker, 2_000)).resolves.toBe(true);
    expect(existsSync(marker)).toBe(false);
    await expect(takeHiddenRelaunch(marker, 2_000)).resolves.toBe(false);

    await rememberHiddenRelaunch(marker, 1_000);
    await expect(takeHiddenRelaunch(marker, 1_001 + hiddenRelaunchFreshMs)).resolves.toBe(false);

    await writeFile(marker, "not json");
    await expect(takeHiddenRelaunch(marker)).resolves.toBe(false);
    expect(existsSync(marker)).toBe(false);
  });
});
