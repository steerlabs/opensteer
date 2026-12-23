import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopWaitingInstaller } from "./desktop-shutdown.js";

const handOff = vi.hoisted(() => vi.fn(async (_options: object) => undefined));
vi.mock("./desktop-updater.js", () => ({ handOffDesktopUpdate: handOff }));
import { updateInstallRequest } from "./update-install-request.js";

let directory: string;
let exitListeners: ReturnType<typeof process.listeners>;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "update-install-request-"));
  exitListeners = process.listeners("exit") as typeof exitListeners;
});
afterEach(() => {
  for (const listener of process.listeners("exit"))
    if (!exitListeners.includes(listener as never)) process.off("exit", listener);
  rmSync(directory, { force: true, recursive: true });
  vi.clearAllMocks();
});
/** Runs what an exit would, beyond what was there before the test. */
const exit = () => {
  for (const listener of process.listeners("exit"))
    if (!exitListeners.includes(listener as never)) (listener as () => void)();
};

function fixture(
  options: { visible?: boolean; mac?: boolean; prepare?: () => Promise<void> } = {},
) {
  const calls: string[] = [];
  const hiddenRelaunchPath = path.join(directory, "relaunch-hidden.json");
  const wanted = { current: true };
  const shutdown = {
    requested: false,
    requestUpdate: vi.fn(
      async (
        install: (controls: { markArmed(): void }) => unknown,
        _waiting?: DesktopWaitingInstaller,
      ) => {
        calls.push("shutdown");
        await install({ markArmed: () => undefined });
      },
    ),
  };
  const macInstall = { reopen: vi.fn() };
  const request = updateInstallRequest({
    updater: {
      prepareInstall: async () => {
        calls.push("prepare");
        await options.prepare?.();
      },
      cancelInstall: () => void calls.push("cancel"),
      installStillWanted: () => wanted.current,
      recordInstallStart: async () => void calls.push("record"),
      hasReadyArchive: async () => true,
      state: () => ({ status: "downloaded" }) as never,
    },
    shutdown,
    macInstall: options.mac === false ? undefined : macInstall,
    windowVisible: () => options.visible ?? true,
    destroyWindows: vi.fn(),
    hiddenRelaunchPath,
    reportNonFatal: vi.fn(),
  });
  return { calls, hiddenRelaunchPath, macInstall, request, shutdown, wanted };
}

it("prepares with the app open, then hands the waiting installer to the shutdown", async () => {
  const { calls, hiddenRelaunchPath, macInstall, request, shutdown } = fixture();
  await request();
  expect(calls).toEqual(["prepare", "shutdown"]);
  expect(handOff).toHaveBeenCalledOnce();
  expect(existsSync(hiddenRelaunchPath)).toBe(false);
  // The exit that follows is the one that installs.
  exit();
  expect(calls).toEqual(["prepare", "shutdown"]);
  const waiting = shutdown.requestUpdate.mock.calls[0]![1]!;
  waiting.reopen();
  expect(macInstall.reopen).toHaveBeenCalledOnce();
  waiting.cancel();
  expect(calls).toEqual(["prepare", "shutdown", "cancel"]);
});

it("records a Windows or Linux install right before its installer starts", async () => {
  const { calls, request, shutdown } = fixture({ mac: false });
  await request();
  expect(calls).toEqual(["prepare", "shutdown", "record"]);
  expect(shutdown.requestUpdate.mock.calls[0]![1]).toBeUndefined();
});

it("looks at the window and at what is running only once the update is prepared", async () => {
  const { calls, hiddenRelaunchPath, request } = fixture({ visible: false });
  await request(async (handOver) => {
    calls.push("look");
    expect(existsSync(hiddenRelaunchPath)).toBe(true);
    await handOver();
  });
  expect(calls).toEqual(["prepare", "look", "shutdown"]);
  expect(existsSync(hiddenRelaunchPath)).toBe(true);
});

describe("an update called off", () => {
  it.each([
    [
      "preparing fails",
      { prepare: () => Promise.reject(new Error("bad archive")) },
      undefined,
      "bad archive",
    ],
    [
      "work started meanwhile",
      {},
      () => Promise.reject(new Error("Agent work started")),
      "Agent work started",
    ],
  ])("leaves nothing behind when %s", async (_name, options, lastLook, message) => {
    const { calls, hiddenRelaunchPath, request } = fixture({ visible: false, ...options });
    await expect(request(lastLook)).rejects.toThrow(message);
    expect(calls).toEqual(["prepare", "cancel"]);
    expect(existsSync(hiddenRelaunchPath)).toBe(false);
    // Squirrel may have finished with it only since then: the exit makes sure.
    exit();
    expect(calls).toEqual(["prepare", "cancel", "cancel"]);
  });

  it("can be asked for again, and then installs", async () => {
    const { calls, request } = fixture();
    await expect(request(() => Promise.reject(new Error("busy")))).rejects.toThrow("busy");
    await request();
    exit();
    expect(calls).toEqual(["prepare", "cancel", "prepare", "shutdown"]);
  });

  it("is not installed when the app is quitting, or the main computer moved on", async () => {
    const quitting = fixture();
    quitting.shutdown.requested = true;
    await expect(quitting.request()).rejects.toThrow("already shutting down");
    expect(quitting.calls).toEqual(["prepare", "cancel"]);

    const moved = fixture();
    moved.wanted.current = false;
    await expect(moved.request()).rejects.toThrow("no longer the one to install");
    expect(moved.calls).toEqual(["prepare", "cancel"]);
  });

  it.each(["while it is prepared", "during the last look"])(
    "is taken back by an exit %s",
    async (when) => {
      const pending = new Promise<void>(() => undefined);
      const { calls, hiddenRelaunchPath, request } = fixture({
        visible: false,
        ...(when === "while it is prepared" ? { prepare: () => pending } : {}),
      });
      let looking = when === "while it is prepared";
      void request(() => {
        looking = true;
        return pending;
      });
      await vi.waitFor(() => expect(looking).toBe(true));
      exit();
      expect(calls).toEqual(["prepare", "cancel"]);
      expect(existsSync(hiddenRelaunchPath)).toBe(false);
    },
  );
});
