import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  return {
    native: Object.assign(new EventEmitter(), { checkForUpdates: vi.fn() }),
    /** What launchd says about the installer's job, or null when it knows none. */
    job: { text: null as string | null },
    launchctl: vi.fn(),
    spawn: vi.fn(),
  };
});
vi.mock("electron", () => ({ autoUpdater: mocks.native }));
vi.mock("node:child_process", () => ({
  execFileSync: (_file: string, args: readonly string[]) => {
    mocks.launchctl(...args);
    if (mocks.job.text === null) throw new Error("Could not find service");
    return mocks.job.text;
  },
  spawn: mocks.spawn,
}));
import {
  MacUpdateInstall,
  macInstallLimitMs,
  macInstallMessage,
  macUpdatePrepareTimeoutMs,
  readMacAppBundle,
  yieldToMacInstall,
} from "./mac-update-install.js";
import { recordUpdateInstall, recordUpdateInstallFailed } from "./update-install-record.js";

// As launchd prints them: the job's own state, then those of its coalitions further in.
const running =
  "gui/501/com.example.app.ShipIt = {\n\tstate = running\n\tpid = 4242\n\tresource coalition = {\n\t\tstate = active\n\t}\n}";
const finished =
  "gui/501/com.example.app.ShipIt = {\n\tstate = not running\n\tresource coalition = {\n\t\tstate = active\n\t}\n}";
const retrying =
  "gui/501/com.example.app.ShipIt = {\n\tstate = spawn scheduled\n\tlast exit code = 1\n}";
let bundle: { path: string; identifier: string };
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "mac-update-install-"));
  const app = path.join(directory, "Example.app");
  mkdirSync(app);
  bundle = { path: app, identifier: "com.example.app" };
  mocks.job.text = null;
  mocks.spawn.mockReturnValue({ pid: 1, on: vi.fn(), unref: vi.fn() });
});
afterEach(() => {
  rmSync(directory, { force: true, recursive: true });
  mocks.native.removeAllListeners();
  vi.clearAllMocks();
  mocks.launchctl.mockReset();
  vi.useRealTimers();
});

it("reads the app's own bundle, whose name the installer's job carries", () => {
  const contents = path.join(directory, "Example.app", "Contents");
  mkdirSync(path.join(contents, "MacOS"), { recursive: true });
  const executable = path.join(contents, "MacOS", "Example");
  expect(readMacAppBundle(executable)).toBeNull();
  writeFileSync(
    path.join(contents, "Info.plist"),
    "<dict>\n<key>CFBundleIdentifier</key>\n\t<string>com.example.app</string>\n</dict>",
  );
  expect(readMacAppBundle(executable)).toEqual({
    path: path.join(directory, "Example.app"),
    identifier: "com.example.app",
  });
});

describe("an old copy opened during an install", () => {
  const startedAt = 1_000_000;
  const record = { fromVersion: "1.0.0", targetVersion: "2.0.0", startedAt };
  const launch = (options: { version?: string; now?: number; onlyCopy?: boolean } = {}) =>
    yieldToMacInstall({
      installRecordPath: path.join(directory, "update-install.json"),
      currentVersion: options.version ?? "1.0.0",
      onlyCopy: () => options.onlyCopy ?? true,
      bundle,
      now: options.now ?? startedAt + 1_000,
    });

  it("steps aside, and leaves behind what opens the app when the installer is done", async () => {
    await recordUpdateInstall(path.join(directory, "update-install.json"), record);
    mocks.job.text = running;
    expect(launch()).toBe(true);
    const [shell, args, options] = mocks.spawn.mock.calls[0]!;
    expect(shell).toBe("/bin/sh");
    // It waits for this process too: `open` must not find the copy that is leaving.
    expect(args.slice(3)).toEqual([
      bundle.path,
      bundle.identifier,
      `gui/${process.getuid?.() ?? 0}`,
      String(process.pid),
      "1800",
      macInstallMessage,
      "",
    ]);
    expect(options).toEqual({ detached: true, stdio: "ignore" });
  });

  it("steps aside while launchd is about to start a failed installer again", async () => {
    await recordUpdateInstall(path.join(directory, "update-install.json"), record);
    mocks.job.text = retrying;
    expect(launch()).toBe(true);
  });

  it("leaves a copy that is still open, preparing or about to exit, to be shown as ever", async () => {
    await recordUpdateInstall(path.join(directory, "update-install.json"), record);
    mocks.job.text = running;
    expect(launch({ onlyCopy: false })).toBe(false);
    // What it would leave behind opens the app even if that copy calls the update off.
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("opens after all when nothing could bring the app back later", async () => {
    await recordUpdateInstall(path.join(directory, "update-install.json"), record);
    mocks.job.text = running;
    mocks.spawn.mockReturnValue({ pid: undefined, on: vi.fn(), unref: vi.fn() });
    expect(launch()).toBe(false);
  });

  it("asks launchd nothing on a launch that no install came before", async () => {
    expect(launch()).toBe(false);
    recordUpdateInstallFailed(path.join(directory, "update-install.json"), record);
    expect(launch()).toBe(false);
    await recordUpdateInstall(path.join(directory, "update-install.json"), record);
    expect(launch({ version: "2.0.0" })).toBe(false);
    expect(mocks.launchctl).not.toHaveBeenCalled();
  });

  it("opens when the installer is gone, and never waits for a stuck one forever", async () => {
    await recordUpdateInstall(path.join(directory, "update-install.json"), record);
    expect(launch()).toBe(false);
    mocks.job.text = finished;
    expect(launch()).toBe(false);
    mocks.job.text = running;
    expect(launch({ now: startedAt + macInstallLimitMs })).toBe(false);
    // A clock set back since then says nothing about how long the installer has had.
    expect(launch({ now: startedAt - 1 })).toBe(false);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});

describe("preparing", () => {
  const install = () => {
    const log = vi.fn();
    const cachesDirectory = path.join(directory, "Caches");
    return { log, install: new MacUpdateInstall({ bundle, cachesDirectory, log }) };
  };
  /** What Squirrel leaves for its installer once an update is unpacked. */
  const staged = (name: string, within = path.join("Caches", "com.example.app.ShipIt")) => {
    const storage = path.join(directory, "Caches", "com.example.app.ShipIt");
    const update = path.join(directory, within, name, "Example.app");
    mkdirSync(update, { recursive: true });
    mkdirSync(storage, { recursive: true });
    writeFileSync(
      path.join(storage, "ShipItState.plist"),
      JSON.stringify({
        launchAfterInstallation: false,
        updateBundleURL: `${pathToFileURL(update).href}/`,
      }),
    );
    return update;
  };

  it("is done once Squirrel has handed the unpacked update to its installer", async () => {
    const { install: mac, log } = install();
    const prepared = mac.prepare();
    await vi.waitFor(() => expect(mocks.native.checkForUpdates).toHaveBeenCalledOnce());
    mocks.native.emit("update-downloaded");
    await prepared;
    expect(log).toHaveBeenCalledWith("desktop.update.prepared", expect.anything());
    expect(mocks.native.eventNames()).toEqual([]);
    expect(mocks.launchctl).not.toHaveBeenCalled();
  });

  it.each([
    ["error", new Error("SQRLCodeSignatureErrorDomain"), "SQRLCodeSignature"],
    ["update-not-available", undefined, "archive is unavailable"],
  ])("fails on Squirrel's %s and can be tried again", async (event, value, message) => {
    const { install: mac } = install();
    const failed = expect(mac.prepare()).rejects.toThrow(message);
    await vi.waitFor(() => expect(mocks.native.checkForUpdates).toHaveBeenCalledOnce());
    mocks.native.emit(event, value);
    await failed;
    expect(mocks.native.eventNames()).toEqual([]);

    const again = mac.prepare();
    await vi.waitFor(() => expect(mocks.native.checkForUpdates).toHaveBeenCalledTimes(2));
    mocks.native.emit("update-downloaded");
    await again;
  });

  it("disarms an update that is ready only after it was given up, before the next one starts", async () => {
    vi.useFakeTimers();
    const { install: mac } = install();
    const late = expect(mac.prepare()).rejects.toThrow("took too long");
    await vi.advanceTimersByTimeAsync(macUpdatePrepareTimeoutMs);
    await late;

    // Squirrel is still at the first one, and runs only one at a time.
    const next = mac.prepare();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.native.checkForUpdates).toHaveBeenCalledOnce();
    const unwanted = staged("update.first");
    mocks.native.checkForUpdates.mockImplementationOnce(() => {
      expect(existsSync(unwanted)).toBe(false);
    });
    mocks.native.emit("update-downloaded");
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.native.checkForUpdates).toHaveBeenCalledTimes(2);
    mocks.native.emit("update-downloaded");
    await next;
  });

  it("takes a prepared update back at once, and leaves everything else alone", () => {
    const { install: mac } = install();
    mac.cancel();
    const update = staged("update.first");
    mac.cancel();
    expect(existsSync(update)).toBe(false);
    mac.cancel();

    const elsewhere = staged("update.second", "Elsewhere");
    mac.cancel();
    expect(existsSync(elsewhere)).toBe(true);
    // Squirrel starts the job once per process: without it no later update could install.
    expect(mocks.launchctl).not.toHaveBeenCalled();
  });

  it("leaves one way back, which calling the install off takes away too", () => {
    const { install: mac } = install();
    const waiter = { kill: vi.fn(), on: vi.fn(), unref: vi.fn() };
    mocks.spawn.mockReturnValue(waiter);
    const update = staged("update.first");
    mac.reopen();
    mac.reopen();
    expect(mocks.spawn).toHaveBeenCalledOnce();
    // It knows the unpacked update, to have ShipIt take it up again if it gave up on it.
    expect(mocks.spawn.mock.calls[0]![1].at(-1)).toBe(update);
    mac.cancel();
    expect(waiter.kill).toHaveBeenCalledOnce();
  });
});
