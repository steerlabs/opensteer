import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  return {
    app: {
      get isPackaged() {
        return true;
      },
      isInApplicationsFolder: (): boolean => true,
      getVersion: () => "0.1.396",
    },
    updater: Object.assign(new EventEmitter(), {
      checkForUpdates: vi.fn(),
      downloadUpdate: vi.fn(),
      quitAndInstall: vi.fn(),
      logger: null,
    }),
    native: new EventEmitter(),
    power: new EventEmitter(),
  };
});
vi.mock("electron", () => ({
  app: mocks.app,
  autoUpdater: mocks.native,
  powerMonitor: mocks.power,
}));
vi.mock("electron-updater", () => ({ autoUpdater: mocks.updater }));
import { AppUpdater } from "electron-updater/out/AppUpdater.js";
import {
  DesktopUpdater,
  desktopUpdateCheckIntervalMs,
  desktopUpdateFirstCheckMs,
  handOffDesktopUpdate,
} from "./desktop-updater.js";

const insider = { owner: "steerlabs", repo: "opensteer" } as const;
const offer = (version: string) => ({ isUpdateAvailable: true, updateInfo: { version } });
const current = { isUpdateAvailable: false, updateInfo: { version: "0.1.396" } };

beforeEach(() => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  vi.spyOn(process, "arch", "get").mockReturnValue("arm64");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  mocks.updater.checkForUpdates.mockReset();
  mocks.updater.downloadUpdate.mockReset();
  mocks.updater.quitAndInstall.mockReset();
  mocks.updater.removeAllListeners();
  mocks.native.removeAllListeners();
  mocks.power.removeAllListeners();
});

it("checks every four hours and only checks on resume when the last attempt is stale", async () => {
  vi.useFakeTimers();
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  const controller = new AbortController();
  const interval = 4 * 60 * 60_000;
  mocks.updater.checkForUpdates.mockResolvedValue(current);
  updater.start(controller.signal);
  try {
    await vi.advanceTimersByTimeAsync(desktopUpdateFirstCheckMs);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(interval - 1);
    mocks.power.emit("resume");
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    await updater.check();
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(3);

    // Wall time advances while the suspended process's timers do not.
    vi.setSystemTime(Date.now() + interval - 1);
    mocks.power.emit("resume");
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(3);
    vi.setSystemTime(Date.now() + 1);
    mocks.power.emit("resume");
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(4);
    mocks.power.emit("resume");
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(4);
  } finally {
    controller.abort();
  }
  expect(mocks.power.listenerCount("resume")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([false, true])(
  "checks after a resume during a failed download unless a queued manual check satisfies it (%s)",
  async (manualCheck) => {
    vi.useFakeTimers();
    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    const controller = new AbortController();
    const transfer = Promise.withResolvers<string[]>();
    mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.397"));
    mocks.updater.downloadUpdate.mockReturnValue(transfer.promise);
    updater.start(controller.signal);
    try {
      await vi.advanceTimersByTimeAsync(desktopUpdateFirstCheckMs);
      const download = updater.download();
      expect(updater.state().status).toBe("downloading");
      vi.setSystemTime(Date.now() + 5 * 60 * 60_000);
      mocks.power.emit("resume");
      mocks.power.emit("resume");
      expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(1);
      const manual = manualCheck ? updater.check() : undefined;
      transfer.reject(new Error("offline"));
      await download;
      await manual;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    } finally {
      controller.abort();
    }
  },
);

it("spaces checks after a large backward clock adjustment", async () => {
  vi.useFakeTimers();
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  const controller = new AbortController();
  const schedule = vi.spyOn(globalThis, "setTimeout");
  const interval = 4 * 60 * 60_000;
  mocks.updater.checkForUpdates.mockResolvedValue(current);
  updater.start(controller.signal);
  try {
    await vi.advanceTimersByTimeAsync(desktopUpdateFirstCheckMs);
    vi.setSystemTime(Date.now() - 4_000_000_000);
    schedule.mockClear();
    await vi.advanceTimersByTimeAsync(interval);
    expect(schedule.mock.calls.some(([, delay]) => (delay ?? 0) > interval)).toBe(false);
    await vi.advanceTimersByTimeAsync(interval);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(2);
  } finally {
    controller.abort();
  }
});

it("sets the channel before refusing downgrades, and leaves downloading to the person", () => {
  const order: string[] = [];
  const values: Record<string, unknown> = {};
  for (const key of [
    "channel",
    "allowDowngrade",
    "allowPrerelease",
    "autoDownload",
    "autoInstallOnAppQuit",
  ])
    Object.defineProperty(mocks.updater, key, {
      configurable: true,
      get: () => values[key],
      set: (value: unknown) => {
        order.push(key);
        values[key] = value;
        if (key === "channel")
          Object.getOwnPropertyDescriptor(AppUpdater.prototype, "channel")!.set!.call(
            mocks.updater,
            value,
          );
      },
    });
  new DesktopUpdater({ updates: insider, log: vi.fn() });
  expect(order).toEqual([
    "channel",
    "allowDowngrade",
    "allowPrerelease",
    "allowDowngrade",
    "autoDownload",
    "autoInstallOnAppQuit",
  ]);
  expect(values).toMatchObject({
    channel: "latest",
    allowDowngrade: false,
    allowPrerelease: false,
    autoDownload: false,
    // Keep Squirrel unarmed until clean shutdown succeeds inside quitAndInstall().
    autoInstallOnAppQuit: false,
  });
});

it("checks on its own, downloads when asked, keeps downloaded on same offer, and supersedes stale downloads", async () => {
  vi.useFakeTimers();
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  const statuses: string[] = [];
  updater.subscribe((state) => statuses.push(state.status));
  const controller = new AbortController();
  updater.start(controller.signal);
  mocks.updater.checkForUpdates.mockResolvedValue(current);
  await vi.advanceTimersByTimeAsync(desktopUpdateFirstCheckMs);
  expect(mocks.updater.checkForUpdates).toHaveBeenCalledOnce();
  // A background check never shows `checking`.
  expect(statuses).toEqual(["up-to-date"]);
  // A failed background check keeps the last state.
  mocks.updater.checkForUpdates.mockRejectedValueOnce(new Error("offline"));
  await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);
  expect(updater.state()).toMatchObject({ status: "up-to-date", failed: null });

  mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.397"));
  await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);
  expect(updater.state()).toMatchObject({ status: "available", availableVersion: "0.1.397" });
  // A failed background check keeps the offer.
  mocks.updater.checkForUpdates.mockRejectedValue(new Error("offline"));
  await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);
  expect(updater.state()).toMatchObject({ status: "available", availableVersion: "0.1.397" });
  // A newer release replaces an offer nobody has downloaded yet.
  mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.398"));
  await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);
  expect(updater.state().availableVersion).toBe("0.1.398");

  let finish!: () => void;
  mocks.updater.downloadUpdate.mockImplementation(() => {
    mocks.updater.emit("download-progress", { percent: 41.7 });
    return new Promise<void>((resolve) => (finish = resolve));
  });
  const downloading = updater.download();
  expect(updater.state()).toMatchObject({ status: "downloading", downloadPercent: 41 });
  // Checks wait while the download runs.
  await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);
  expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(5);
  mocks.updater.emit("update-downloaded");
  finish();
  await downloading;
  expect(updater.state()).toMatchObject({
    status: "downloaded",
    availableVersion: "0.1.398",
    downloadPercent: null,
  });

  // The check deferred while downloading runs as soon as download finishes, preserving downloaded
  // status because 0.1.398 is still the latest version.
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(6);
  expect(updater.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.398" });

  // A newer release supersedes a stale downloaded build instead of pinning the user to it.
  mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.399"));
  await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);
  expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(7);
  expect(updater.state()).toMatchObject({ status: "available", availableVersion: "0.1.399" });

  controller.abort();
  expect(vi.getTimerCount()).toBe(0);
});

it("reports the person's failed check, and runs it fresh after a background one", async () => {
  vi.useFakeTimers();
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  const controller = new AbortController();
  updater.start(controller.signal);
  let answer!: (value: typeof current) => void;
  mocks.updater.checkForUpdates.mockImplementationOnce(
    () => new Promise((resolve) => (answer = resolve)),
  );
  await vi.advanceTimersByTimeAsync(desktopUpdateFirstCheckMs);
  mocks.updater.checkForUpdates.mockRejectedValueOnce(new Error("offline"));
  const checked = updater.check();
  answer(current);
  expect(await checked).toMatchObject({ status: "error", failed: "check" });
  expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(2);

  mocks.updater.checkForUpdates.mockResolvedValueOnce(current);
  const statuses: string[] = [];
  updater.subscribe((state) => statuses.push(state.status));
  expect(await updater.check()).toMatchObject({ status: "up-to-date", failed: null });
  expect(statuses).toEqual(["checking", "up-to-date"]);
  controller.abort();
});

it("lets the person retry a failed download", async () => {
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.397"));
  await updater.check();
  mocks.updater.downloadUpdate.mockRejectedValueOnce(new Error("connection reset"));
  await updater.download();
  expect(updater.state()).toMatchObject({
    status: "error",
    failed: "download",
    availableVersion: "0.1.397",
  });

  mocks.updater.downloadUpdate.mockResolvedValue([]);
  await updater.download();
  expect(updater.state()).toMatchObject({
    status: "downloaded",
    availableVersion: "0.1.397",
    failed: null,
  });
  expect(mocks.updater.downloadUpdate).toHaveBeenCalledTimes(2);
});

it("cannot update outside Applications, and never touches the updater there", async () => {
  vi.spyOn(mocks.app, "isInApplicationsFolder").mockReturnValue(false);
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  updater.start(new AbortController().signal);
  expect(await updater.check()).toMatchObject({ status: "unavailable", currentVersion: "0.1.396" });
  await updater.download();
  expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
  expect(mocks.updater.listenerCount("error")).toBe(0);
});

// The gate's refusal journeys need the cause, but native messages carry URLs and paths.
it("logs a fixed failure reason and never the native message", () => {
  const log = vi.fn();
  new DesktopUpdater({ updates: insider, log });
  // electron-updater re-emits Squirrel's errors as its own.
  mocks.updater.emit(
    "error",
    Object.assign(
      new Error(
        "Code signature at URL file:///private/var/update/Opensteer.app did not pass validation",
      ),
      { code: -1, domain: "SQRLCodeSignatureErrorDomain" },
    ),
  );
  mocks.updater.emit(
    "error",
    Object.assign(
      new Error(
        "Update failed:The application has ElectronSquirrelPreventDowngrades enabled and is trying to update from '0.1.220' to '0.1.219' which appears to be a downgrade",
      ),
      { code: 2, domain: "SQRLUpdaterErrorDomain" },
    ),
  );
  mocks.updater.emit("error", new Error("https://objects.example/private-token"));
  expect(log.mock.calls.filter(([event]) => event === "desktop.update.failed")).toEqual([
    ["desktop.update.failed", { reason: "signature" }],
    ["desktop.update.failed", { reason: "downgrade" }],
    ["desktop.update.failed", { reason: "other" }],
  ]);
});

it("waits out an old check, clears its offer before saving, and never downloads it after an offline switch", async () => {
  let finish!: (value: ReturnType<typeof offer>) => void;
  const save = vi.fn(async () => {
    expect(updater.state()).toMatchObject({ availableVersion: null, failed: null });
  });
  const updater = new DesktopUpdater({
    updates: insider,
    log: vi.fn(),
    preference: { channel: "beta", save },
  });
  mocks.updater.checkForUpdates.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const checking = updater.check();
  const switching = updater.setChannel("stable");
  expect(save).not.toHaveBeenCalled();
  mocks.updater.checkForUpdates.mockRejectedValueOnce(new Error("offline"));
  finish(offer("0.1.430"));
  await checking;
  await switching;
  expect(save).toHaveBeenCalledWith("stable");
  expect(updater.state()).toMatchObject({
    channel: "stable",
    status: "error",
    availableVersion: null,
    latestVersion: null,
  });
  await updater.download();
  expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
});

it("serializes rapid switches and checks each selected channel with downgrade disabled", async () => {
  const saved: string[] = [];
  const updater = new DesktopUpdater({
    updates: insider,
    log: vi.fn(),
    preference: {
      channel: "stable",
      save: async (channel) => {
        saved.push(channel);
      },
    },
  });
  mocks.updater.checkForUpdates.mockImplementation(async () => {
    expect(Reflect.get(mocks.updater, "allowDowngrade")).toBe(false);
    const beta = saved.at(-1) === "beta";
    expect(Reflect.get(mocks.updater, "channel")).toBe(beta ? "insider" : "latest");
    expect(Reflect.get(mocks.updater, "allowPrerelease")).toBe(beta);
    return current;
  });
  await Promise.all([
    updater.setChannel("beta"),
    updater.setChannel("stable"),
    updater.setChannel("beta"),
  ]);
  expect(saved).toEqual(["beta", "stable", "beta"]);
  expect(updater.state().channel).toBe("beta");
});

it("reports an older channel only after success, treats equal promotion as current, and offers newer releases", async () => {
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  mocks.updater.checkForUpdates.mockResolvedValueOnce({
    isUpdateAvailable: false,
    updateInfo: { version: "0.1.390" },
  });
  expect(await updater.check()).toMatchObject({ status: "ahead", latestVersion: "0.1.390" });
  mocks.updater.checkForUpdates.mockRejectedValueOnce(new Error("HTTP 429"));
  expect(await updater.check()).toMatchObject({ status: "error", latestVersion: null });
  mocks.updater.checkForUpdates.mockResolvedValueOnce(current);
  expect(await updater.check()).toMatchObject({ status: "up-to-date", latestVersion: "0.1.396" });
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.440"));
  expect(await updater.check()).toMatchObject({ status: "available", availableVersion: "0.1.440" });
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.441"));
  expect(await updater.setChannel("beta")).toMatchObject({
    status: "available",
    availableVersion: "0.1.441",
    channel: "beta",
  });
});

it("reports a failed Stable check as an error without trying Beta", async () => {
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  mocks.updater.checkForUpdates.mockRejectedValue(
    Object.assign(new Error("private URL"), { code: "ERR_UPDATER_INVALID_RELEASE_FEED" }),
  );
  expect(await updater.check()).toMatchObject({
    status: "error",
    failed: "check",
    channel: "stable",
  });
  expect(mocks.updater.checkForUpdates).toHaveBeenCalledOnce();
  expect(mocks.updater).toMatchObject({ channel: "latest", allowPrerelease: false });
});

it("refuses switching during download, and allows switching after download since Squirrel is unarmed", async () => {
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.440"));
  await updater.check();
  const transfer = Promise.withResolvers<string[]>();
  mocks.updater.downloadUpdate.mockReturnValueOnce(transfer.promise);
  const downloading = updater.download();
  await expect(updater.setChannel("beta")).rejects.toThrow("download to finish");
  transfer.resolve([]);
  await downloading;
  expect(updater.state().status).toBe("downloaded");
  // Clicking "Check for updates" in Settings calls setChannel(currentChannel); if the same
  // version is still latest or the check fails offline, the downloaded update stays ready.
  expect(await updater.setChannel("stable")).toMatchObject({
    status: "downloaded",
    channel: "stable",
    availableVersion: "0.1.440",
  });
  mocks.updater.checkForUpdates.mockRejectedValueOnce(new Error("offline"));
  expect(await updater.check()).toMatchObject({
    status: "downloaded",
    channel: "stable",
    availableVersion: "0.1.440",
  });
  // Switching to another channel checks that channel cleanly; switching back restores ready download.
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.441-insider"));
  expect(await updater.setChannel("beta")).toMatchObject({
    status: "available",
    channel: "beta",
    availableVersion: "0.1.441-insider",
  });
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.440"));
  expect(await updater.setChannel("stable")).toMatchObject({
    status: "downloaded",
    channel: "stable",
    availableVersion: "0.1.440",
  });
});

it.each(["development", "platform", "architecture", "location", "policy"])(
  "persists selection without touching the updater when unavailable: %s",
  async (reason) => {
    if (reason === "development") vi.spyOn(mocks.app, "isPackaged", "get").mockReturnValue(false);
    if (reason === "platform") vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    if (reason === "architecture") vi.spyOn(process, "arch", "get").mockReturnValue("x64");
    if (reason === "location") vi.spyOn(mocks.app, "isInApplicationsFolder").mockReturnValue(false);
    const save = vi.fn(async () => undefined);
    const updater = new DesktopUpdater({
      updates: reason === "policy" ? undefined : insider,
      log: vi.fn(),
      preference: { channel: "stable", save },
    });
    expect(await updater.setChannel("beta")).toMatchObject({
      status: "unavailable",
      channel: "beta",
    });
    expect(save).toHaveBeenCalledWith("beta");
    expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
  },
);

it("reserves the check before notifying subscribers that may request a switch", async () => {
  const save = vi.fn(async () => undefined);
  const updater = new DesktopUpdater({
    updates: insider,
    log: vi.fn(),
    preference: { channel: "stable", save },
  });
  let switched: Promise<unknown> | undefined;
  let requested = false;
  updater.subscribe((state) => {
    if (state.status === "checking" && !requested) {
      requested = true;
      switched = updater.setChannel("beta");
    }
  });
  mocks.updater.checkForUpdates.mockResolvedValue(current);
  const checking = updater.check();
  expect(save).not.toHaveBeenCalled();
  await checking;
  await switched;
  expect(save).toHaveBeenCalledWith("beta");
  expect(updater.state().channel).toBe("beta");
});

it("offers Stable over the same Beta base and refuses the reverse through electron-updater", async () => {
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const { parse } = createRequire(require.resolve("electron-updater"))("semver") as {
    parse: (version: string) => { version: string };
  };
  const available = (
    AppUpdater.prototype as unknown as {
      isUpdateAvailable: (
        this: AppUpdater,
        value: {
          version: string;
          files: never[];
          path: string;
          sha512: string;
          releaseDate: string;
        },
      ) => Promise<boolean>;
    }
  ).isUpdateAvailable;
  const candidate = (version: string) => ({
    version,
    files: [],
    path: "",
    sha512: "",
    releaseDate: "",
  });
  const native = {
    currentVersion: parse("0.1.396-insider"),
    allowDowngrade: false,
    isUpdateSupported: () => true,
    isUserWithinRollout: () => true,
  };
  expect(await available.call(native as unknown as AppUpdater, candidate("0.1.396"))).toBe(true);
  native.currentVersion = parse("0.1.396");
  expect(await available.call(native as unknown as AppUpdater, candidate("0.1.396-insider"))).toBe(
    false,
  );
  expect(await available.call(native as unknown as AppUpdater, candidate("0.1.397-insider"))).toBe(
    true,
  );
  mocks.updater.checkForUpdates.mockResolvedValueOnce({
    isUpdateAvailable: false,
    updateInfo: { version: "0.1.396-insider" },
  });
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  expect(await updater.check()).toMatchObject({
    status: "ahead",
    latestVersion: "0.1.396-insider",
  });
});

it("reserves the full remote action and waits for journal acknowledgements before staging and shutdown", async () => {
  const { DesktopUpdateExecutor } = await import("../connections/desktop-update-executor.js");
  const { withTimeout } = await import("@opensteer/shared/withTimeout");
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.450"));
  mocks.updater.downloadUpdate.mockResolvedValue([]);
  let receive!: (
    message: import("@opensteer/protocol/desktop-supervisor").DesktopSupervisorOutput,
  ) => void;
  const staged = Promise.withResolvers<void>();
  const installing = Promise.withResolvers<void>();
  const phases: string[] = [];
  const install = vi.fn(async () => {
    throw new Error("refused handoff");
  });
  const executor = new DesktopUpdateExecutor({
    updater,
    install,
    supervisor: {
      subscribe: (listener: typeof receive) => {
        receive = listener;
        return () => {};
      },
      state: () => {},
      acknowledge: async (
        message: import("@opensteer/protocol/desktop-supervisor").DesktopUpdateProgress,
      ) => {
        phases.push(message.state);
        if (message.state === "staged") {
          expect(message.targetVersion).toBe("0.1.450");
          await withTimeout(staged.promise, 1500, {
            timeoutError: () => new Error("Test never acknowledged target persistence"),
          });
        }
        if (message.state === "installing")
          await withTimeout(installing.promise, 1500, {
            timeoutError: () => new Error("Test never acknowledged installing"),
          });
      },
    } as unknown as import("../connections/desktop-supervisor.js").DesktopSupervisor,
  });
  try {
    receive({
      type: "desktop-update.operation",
      operation: {
        id: crypto.randomUUID(),
        state: "pending",
        intent: { action: "update" },
        fromVersion: null,
        targetVersion: null,
        incarnationId: null,
        detail: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    await vi.waitFor(() => expect(phases).toEqual(["running", "staged"]), { timeout: 1000 });
    expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
    await expect(updater.setChannel("beta")).rejects.toThrow("remote desktop update");
    await expect(updater.download()).rejects.toThrow("remote desktop update");
    await expect(updater.restart(install)).rejects.toThrow("remote desktop update");
    mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.451"));
    staged.resolve();
    await vi.waitFor(() => expect(phases).toEqual(["running", "staged", "installing"]), {
      timeout: 1000,
    });
    expect(mocks.updater.downloadUpdate).toHaveBeenCalledOnce();
    expect(updater.state().availableVersion).toBe("0.1.450");
    expect(install).not.toHaveBeenCalled();
    installing.resolve();
    await vi.waitFor(() => expect(phases.at(-1)).toBe("failed"), { timeout: 1000 });
    expect(install).toHaveBeenCalledOnce();
    expect(updater.state().reservedBy).toBeNull();
  } finally {
    staged.resolve();
    installing.resolve();
    executor.stop();
  }
});

it("settles a reserved remote update when download fails", async () => {
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.450"));
  mocks.updater.downloadUpdate.mockRejectedValueOnce(new Error("network reset"));
  await expect(
    updater.remoteAction(async (reserved) => {
      await reserved.check();
      await reserved.download("0.1.450");
    }),
  ).rejects.toThrow("downloaded");
  expect(updater.state()).toMatchObject({
    status: "error",
    failed: "download",
    reservedBy: null,
  });
});

it("finishes a remote channel selection without staging when the selected track is behind", async () => {
  const { DesktopUpdateExecutor } = await import("../connections/desktop-update-executor.js");
  const save = vi.fn(async () => {});
  const updater = new DesktopUpdater({
    updates: insider,
    log: vi.fn(),
    preference: { channel: "beta", save },
  });
  mocks.updater.checkForUpdates.mockResolvedValue({
    isUpdateAvailable: false,
    updateInfo: { version: "0.1.390" },
  });
  let receive!: (
    message: import("@opensteer/protocol/desktop-supervisor").DesktopSupervisorOutput,
  ) => void;
  const acknowledge = vi.fn(async () => {});
  const install = vi.fn();
  const executor = new DesktopUpdateExecutor({
    updater,
    install,
    supervisor: {
      subscribe: (listener: typeof receive) => {
        receive = listener;
        return () => {};
      },
      state: () => {},
      acknowledge,
    } as unknown as import("../connections/desktop-supervisor.js").DesktopSupervisor,
  });
  try {
    receive({
      type: "desktop-update.operation",
      operation: {
        id: crypto.randomUUID(),
        state: "pending",
        intent: { action: "channel", channel: "stable" },
        fromVersion: null,
        targetVersion: null,
        incarnationId: null,
        detail: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    await vi.waitFor(() => expect(acknowledge).toHaveBeenCalledTimes(2), { timeout: 1000 });
    expect(save).toHaveBeenCalledExactlyOnceWith("stable");
    expect(acknowledge.mock.calls[1]).toEqual([
      expect.objectContaining({ state: "succeeded", detail: "ahead", targetVersion: null }),
    ]);
    expect(updater.state()).toMatchObject({ status: "ahead", channel: "stable" });
    expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  } finally {
    executor.stop();
  }
});

it("wires nativeUpdater update-downloaded and error events through handOffDesktopUpdate and DesktopShutdown", async () => {
  vi.useFakeTimers();
  const { EventEmitter } = await import("node:events");
  const { DesktopShutdown, desktopUpdateHandoffTimeoutMs } = await import("./desktop-shutdown.js");

  // Refuses immediately when update is not ready, without touching windows or quitAndInstall.
  const destroyUnused = vi.fn();
  await expect(
    handOffDesktopUpdate({
      isReady: () => false,
      destroyWindows: destroyUnused,
      controls: { markArmed: vi.fn() },
    }),
  ).rejects.toThrow("no longer ready");
  expect(destroyUnused).not.toHaveBeenCalled();
  expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();

  // Native error before update-downloaded rejects handoff, cleans listeners, and relaunches cleanly.
  const app1 = Object.assign(new EventEmitter(), { exit: vi.fn() });
  const recover1 = vi.fn();
  const shutdown1 = new DesktopShutdown({
    application: app1 as unknown as Pick<import("electron").App, "on" | "exit">,
    power: new EventEmitter() as unknown as Pick<import("electron").PowerMonitor, "on">,
    log: vi.fn(),
  });
  shutdown1.setUpdateRecovery(recover1);
  const destroy1 = vi.fn();
  const req1 = shutdown1.requestUpdate((controls) =>
    handOffDesktopUpdate({ isReady: () => true, destroyWindows: destroy1, controls }),
  );
  const rej1 = expect(req1).rejects.toThrow("handoff failed");
  await vi.advanceTimersByTimeAsync(0);
  expect(destroy1).toHaveBeenCalledOnce();
  expect(mocks.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  mocks.native.emit("error", new Error("SQRLCodeSignatureErrorDomain"));
  await rej1;
  expect(recover1).toHaveBeenCalledOnce();
  expect(app1.exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(mocks.native.listenerCount("update-downloaded")).toBe(0);
  expect(mocks.native.listenerCount("error")).toBe(0);

  // Native update-downloaded marks Squirrel armed before timeout, preventing relaunch.
  const app2 = Object.assign(new EventEmitter(), { exit: vi.fn() });
  const recover2 = vi.fn();
  const shutdown2 = new DesktopShutdown({
    application: app2 as unknown as Pick<import("electron").App, "on" | "exit">,
    power: new EventEmitter() as unknown as Pick<import("electron").PowerMonitor, "on">,
    log: vi.fn(),
  });
  shutdown2.setUpdateRecovery(recover2);
  const req2 = shutdown2.requestUpdate((controls) =>
    handOffDesktopUpdate({ isReady: () => true, destroyWindows: vi.fn(), controls }),
  );
  const rej2 = expect(req2).rejects.toThrow("handoff failed");
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.updater.quitAndInstall).toHaveBeenCalledTimes(2);
  mocks.native.emit("update-downloaded");
  expect(mocks.native.listenerCount("error")).toBe(0);
  expect(mocks.native.listenerCount("update-downloaded")).toBe(0);
  await vi.advanceTimersByTimeAsync(desktopUpdateHandoffTimeoutMs);
  await rej2;
  expect(recover2).not.toHaveBeenCalled();
  expect(app2.exit).toHaveBeenCalledExactlyOnceWith(1);

  // Synchronous throw from quitAndInstall cleans up both native listeners.
  mocks.updater.quitAndInstall.mockImplementationOnce(() => {
    throw new Error("sync failure");
  });
  await expect(
    handOffDesktopUpdate({
      isReady: () => true,
      destroyWindows: vi.fn(),
      controls: { markArmed: vi.fn() },
    }),
  ).rejects.toThrow("sync failure");
  expect(mocks.native.listenerCount("error")).toBe(0);
  expect(mocks.native.listenerCount("update-downloaded")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
