import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
      setFeedURL: vi.fn(),
      logger: null,
    }),
    native: new EventEmitter(),
    // The update feed's transport (electron-updater's own session); Electron's `net` is absent
    // from the electron mock below, so a default-session request fails here as it does in the app.
    feed: {
      fetch: vi.fn(async (url: string) => {
        if (url.includes("/releases.atom")) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><link href="https://github.com/steerlabs/opensteer/releases/tag/v9.9.9-insider"/></entry></feed>',
          };
        }
        return { ok: true, status: 200, text: async () => "version: 9.9.9-insider\n" };
      }),
    },
    power: new EventEmitter(),
    AppImageUpdater: class {},
    DebUpdater: class {},
  };
});
vi.mock("electron", () => ({
  app: mocks.app,
  autoUpdater: mocks.native,
  powerMonitor: mocks.power,
}));
vi.mock("./electron-update-network.js", () => ({ updateFeedFetch: mocks.feed.fetch }));
vi.mock("./electron-update-transfer.js", () => ({ installUpdateTransfer: vi.fn() }));
vi.mock("electron-updater", () => ({
  autoUpdater: mocks.updater,
  AppImageUpdater: mocks.AppImageUpdater,
  DebUpdater: mocks.DebUpdater,
}));
import { AppUpdater } from "electron-updater/out/AppUpdater.js";
import {
  DesktopUpdater,
  desktopFollowRelation,
  desktopReleaseFeedUrl,
  desktopUpdateCheckIntervalMs,
  desktopFollowRetryMs,
  desktopUpdateFirstCheckMs,
  desktopUpdateResumeCooldownMs,
  desktopUpdateResumeDelayMs,
  desktopUpdateUnavailableReason,
  handOffDesktopUpdate,
  updateFailureCode,
  isDebVersionInstalled,
  rawDebInstallerPath,
  shouldRepairDebDependencies,
  withCLocaleCommand,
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
  mocks.updater.setFeedURL.mockReset();
  mocks.updater.removeAllListeners();
  mocks.native.removeAllListeners();
  mocks.power.removeAllListeners();
});

it("checks every hour and checks after wake once the resume cooldown has passed", async () => {
  vi.useFakeTimers();
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  const controller = new AbortController();
  mocks.updater.checkForUpdates.mockResolvedValue(current);
  updater.start(controller.signal);
  try {
    await vi.advanceTimersByTimeAsync(desktopUpdateFirstCheckMs);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(1);

    // Waking inside the cooldown window does not trigger an extra check.
    await vi.advanceTimersByTimeAsync(desktopUpdateResumeCooldownMs - 1);
    mocks.power.emit("resume");
    await vi.advanceTimersByTimeAsync(desktopUpdateResumeDelayMs);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(1);

    // Reaching the hourly poll interval triggers the next check.
    await vi.advanceTimersByTimeAsync(
      desktopUpdateCheckIntervalMs - desktopUpdateResumeCooldownMs + 1 - desktopUpdateResumeDelayMs,
    );
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(2);

    await updater.check();
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(3);

    // Wall time advances while suspended; wake waits briefly for network recovery and coalesces bursts.
    vi.setSystemTime(Date.now() + desktopUpdateResumeCooldownMs - 1);
    mocks.power.emit("resume");
    await vi.advanceTimersByTimeAsync(desktopUpdateResumeDelayMs);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(3);

    vi.setSystemTime(Date.now() + desktopUpdateResumeCooldownMs);
    mocks.power.emit("resume");
    mocks.power.emit("resume");
    await vi.advanceTimersByTimeAsync(desktopUpdateResumeDelayMs - 1);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(4);

    // A manual check during the wake delay satisfies the pending wake check.
    vi.setSystemTime(Date.now() + desktopUpdateResumeCooldownMs);
    mocks.power.emit("resume");
    await updater.check();
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(desktopUpdateResumeDelayMs);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(5);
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
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.updater.downloadUpdate).toHaveBeenCalledOnce();
      vi.setSystemTime(Date.now() + desktopUpdateCheckIntervalMs + 60_000);
      mocks.power.emit("resume");
      mocks.power.emit("resume");
      expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(2);
      const manual = manualCheck ? updater.check() : undefined;
      transfer.reject(new Error("offline"));
      await download;
      await manual;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(3);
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
  mocks.updater.checkForUpdates.mockResolvedValue(current);
  updater.start(controller.signal);
  try {
    await vi.advanceTimersByTimeAsync(desktopUpdateFirstCheckMs);
    vi.setSystemTime(Date.now() - 4_000_000_000);
    schedule.mockClear();
    await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);
    expect(
      schedule.mock.calls.some(([, delay]) => (delay ?? 0) > desktopUpdateCheckIntervalMs),
    ).toBe(false);
    await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);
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
  expect(updater.state()).toMatchObject({ status: "downloading", downloadPercent: 0 });
  await vi.advanceTimersByTimeAsync(0);
  expect(updater.state()).toMatchObject({ status: "downloading", downloadPercent: 41 });
  // Checks wait while the download runs (download ran one pre-transfer refresh).
  await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);
  expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(6);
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
  expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(7);
  expect(updater.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.398" });

  // A newer release supersedes a stale downloaded build instead of pinning the user to it.
  mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.399"));
  await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);
  expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(8);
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

// "Couldn't check for updates" once logged only `reason: "other"`; the code names the cause.
it("logs the failure's code, never its message", () => {
  const log = vi.fn();
  new DesktopUpdater({ updates: insider, log });
  mocks.updater.emit(
    "error",
    Object.assign(
      new Error(
        "Cannot find insider-mac.yml in the latest release artifacts (https://github.com/steerlabs/opensteer/releases/download/v1/insider-mac.yml)",
      ),
      { code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" },
    ),
  );
  mocks.updater.emit("error", new Error("net::ERR_INTERNET_DISCONNECTED"));
  mocks.updater.emit(
    "error",
    Object.assign(new Error("HttpError: 403 https://objects.example/private-token"), {
      statusCode: 403,
    }),
  );
  const failures = log.mock.calls.filter(([event]) => event === "desktop.update.failed");
  expect(failures).toEqual([
    ["desktop.update.failed", { reason: "other", code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" }],
    ["desktop.update.failed", { reason: "other", code: "net::ERR_INTERNET_DISCONNECTED" }],
    ["desktop.update.failed", { reason: "other", code: "http-403" }],
  ]);
  expect(JSON.stringify(failures)).not.toMatch(/https?:|private-token/u);
});

it("names a code only when the failure carries one", () => {
  expect(updateFailureCode(new Error("net::ERR_BLOCKED_BY_CLIENT"))).toBe(
    "net::ERR_BLOCKED_BY_CLIENT",
  );
  expect(updateFailureCode(new Error("Failed to read releases.atom (HTTP 429)."))).toBe("http-429");
  expect(updateFailureCode(new Error("Timed out resolving Insider release after 15000ms."))).toBe(
    "timeout",
  );
  // Squirrel's numeric codes and plain messages name nothing worth keeping.
  expect(updateFailureCode(Object.assign(new Error("Update failed"), { code: 2 }))).toBeNull();
  expect(updateFailureCode(new Error("https://example.test/private"))).toBeNull();
  expect(updateFailureCode("net::ERR_FAILED")).toBeNull();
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
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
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

describe("preparing a Mac install", () => {
  const ready = async (macInstall: { prepare: () => Promise<void>; cancel: () => void }) => {
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const directory = await mkdtemp(path.join(tmpdir(), "opensteer-updater-prepare-"));
    const archive = path.join(directory, "update.zip");
    const installRecordPath = path.join(directory, "update-install.json");
    await writeFile(archive, "zip");
    const log = vi.fn();
    const updater = new DesktopUpdater({ updates: insider, installRecordPath, macInstall, log });
    mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.397"));
    await updater.check();
    mocks.updater.downloadUpdate.mockImplementationOnce(async () => {
      mocks.updater.emit("update-downloaded", { version: "0.1.397", downloadedFile: archive });
      return [archive];
    });
    await updater.download();
    return { archive, directory, installRecordPath, log, updater };
  };

  it("records the install before the installer can be armed, and says it is preparing", async () => {
    const { existsSync } = await import("node:fs");
    let recorded = false;
    let shown: boolean | undefined;
    const cancel = vi.fn();
    const fixture = await ready({
      prepare: async () => {
        recorded = existsSync(fixture.installRecordPath);
        shown = fixture.updater.state().preparing;
      },
      cancel,
    });
    await fixture.updater.prepareInstall();
    expect({ recorded, shown }).toEqual({ recorded: true, shown: true });
    expect(fixture.updater.state()).toMatchObject({ status: "downloaded", preparing: true });
    expect(cancel).not.toHaveBeenCalled();

    // Called off with the app open: nothing waits for its exit, and nothing is reported later.
    fixture.updater.cancelInstall();
    expect(cancel).toHaveBeenCalledOnce();
    expect(existsSync(fixture.installRecordPath)).toBe(false);
    expect(fixture.updater.state()).toMatchObject({ status: "downloaded", preparing: false });
    expect(fixture.updater.state().notAppliedVersion).toBeUndefined();
  });

  it("leaves the app as it was when preparing fails, and does not try again on its own", async () => {
    const { existsSync } = await import("node:fs");
    const cancel = vi.fn();
    const fixture = await ready({
      prepare: () => Promise.reject(new Error("SQRLCodeSignatureErrorDomain")),
      cancel,
    });
    await expect(fixture.updater.prepareInstall()).rejects.toThrow("SQRLCodeSignature");
    expect(cancel).toHaveBeenCalledOnce();
    expect(existsSync(fixture.installRecordPath)).toBe(false);
    // `backgroundUpdateDue` skips a version that did not install; a click still offers it.
    expect(fixture.updater.state()).toMatchObject({
      status: "downloaded",
      preparing: false,
      notAppliedVersion: "0.1.397",
    });
  });

  it("arms nothing it could not record, since an old copy opened meanwhile would not know", async () => {
    const { rm } = await import("node:fs/promises");
    const { mkdirSync } = await import("node:fs");
    const prepare = vi.fn(async () => undefined);
    const fixture = await ready({ prepare, cancel: () => undefined });
    await rm(fixture.installRecordPath, { force: true });
    mkdirSync(fixture.installRecordPath);
    await expect(fixture.updater.prepareInstall()).rejects.toThrow();
    expect(prepare).not.toHaveBeenCalled();
    expect(fixture.updater.state().preparing).toBe(false);
  });

  it("no longer wants a release the main computer moved away from while it was prepared", async () => {
    const fixture = await ready({ prepare: async () => undefined, cancel: () => undefined });
    await fixture.updater.prepareInstall();
    expect(fixture.updater.installStillWanted()).toBe(true);
    // The feed changes only once the restart lets go of the updater; the answer changes at once.
    await fixture.updater.restart(async () => {
      fixture.updater.follow({
        name: "Studio Mac",
        version: "0.1.398",
        channel: "stable",
        reachable: true,
      });
      expect(fixture.updater.installStillWanted()).toBe(false);
    });
  });

  it("prepares nothing without its archive", async () => {
    const { rm } = await import("node:fs/promises");
    const prepare = vi.fn(async () => undefined);
    const fixture = await ready({ prepare, cancel: () => undefined });
    await rm(fixture.archive);
    await expect(fixture.updater.prepareInstall()).rejects.toThrow("no longer available");
    expect(prepare).not.toHaveBeenCalled();
    expect(fixture.updater.state().preparing).toBeUndefined();
  });

  it("reports an update that did not install at once: a launch meanwhile never gets this far", async () => {
    const { recordUpdateInstall } = await import("./update-install-record.js");
    const fixture = await ready({ prepare: async () => undefined, cancel: () => undefined });
    await recordUpdateInstall(fixture.installRecordPath, {
      fromVersion: "0.1.396",
      targetVersion: "0.1.397",
      startedAt: Date.now(),
    });
    const next = new DesktopUpdater({
      updates: insider,
      installRecordPath: fixture.installRecordPath,
      macInstall: { prepare: async () => undefined, cancel: () => undefined },
      log: vi.fn(),
    });
    const controller = new AbortController();
    next.start(controller.signal);
    await vi.waitFor(() => expect(next.state().notAppliedVersion).toBe("0.1.397"));
    controller.abort();
  });
});

it("hands a prepared Mac update to Squirrel's own quit, and reports a late native error", async () => {
  const destroyWindows = vi.fn();
  const handoff = handOffDesktopUpdate({
    isReady: () => true,
    destroyWindows,
    controls: { markArmed: vi.fn() },
  });
  const rejected = expect(handoff).rejects.toThrow("SQRLShipItErrorDomain");
  expect(destroyWindows).toHaveBeenCalledOnce();
  expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce();
  mocks.native.emit("error", new Error("SQRLShipItErrorDomain"));
  await rejected;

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
});

it("refreshes a stale offer to the latest release before downloading without UI status flicker", async () => {
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
  await updater.check();
  expect(updater.state()).toMatchObject({ status: "available", availableVersion: "0.1.397" });

  const order: string[] = [];
  const statuses: string[] = [];
  updater.subscribe((state) => statuses.push(state.status));
  mocks.updater.checkForUpdates.mockImplementationOnce(async () => {
    order.push("check");
    return offer("0.1.400");
  });
  mocks.updater.downloadUpdate.mockImplementationOnce(async () => {
    order.push(`download:${updater.state().availableVersion}`);
    return [];
  });

  await updater.download();
  expect(order).toEqual(["check", "download:0.1.400"]);
  expect(statuses).toEqual(["downloading", "downloading", "downloaded"]);
  expect(updater.state()).toMatchObject({
    status: "downloaded",
    availableVersion: "0.1.400",
    latestVersion: "0.1.400",
    downloadPercent: null,
  });
});

it("falls back to the cached offer when pre-download refresh fails and reports a check failure", async () => {
  const failures: Array<{ reason: string; phase: string }> = [];
  const updater = new DesktopUpdater({
    updates: insider,
    log: vi.fn(),
    onFailure: (failure) => failures.push(failure),
  });
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
  await updater.check();

  mocks.updater.checkForUpdates.mockImplementationOnce(async () => {
    const error = new Error("rate limited");
    mocks.updater.emit("error", error);
    throw error;
  });
  mocks.updater.downloadUpdate.mockResolvedValueOnce([]);

  await updater.download();
  expect(failures).toEqual([{ reason: "other", phase: "check" }]);
  expect(mocks.updater.downloadUpdate).toHaveBeenCalledOnce();
  expect(updater.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.397" });
});

it.each([
  ["up-to-date", "0.1.396"],
  ["ahead", "0.1.390"],
] as const)(
  "cancels local download cleanly when pre-download refresh reports %s",
  async (expectedStatus, latestVersion) => {
    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
    await updater.check();

    mocks.updater.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: false,
      updateInfo: { version: latestVersion },
    });
    await updater.download();

    expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(updater.state()).toMatchObject({
      status: expectedStatus,
      availableVersion: null,
      latestVersion,
      downloadPercent: null,
      failed: null,
    });
  },
);

it("refreshes to a newer release when retrying a failed download", async () => {
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
  await updater.check();

  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
  mocks.updater.downloadUpdate.mockRejectedValueOnce(new Error("connection reset"));
  await updater.download();
  expect(updater.state()).toMatchObject({
    status: "error",
    failed: "download",
    availableVersion: "0.1.397",
  });

  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.399"));
  mocks.updater.downloadUpdate.mockResolvedValueOnce([]);
  await updater.download();
  expect(updater.state()).toMatchObject({
    status: "downloaded",
    availableVersion: "0.1.399",
    latestVersion: "0.1.399",
  });
});

it("refreshes before local restart and upgrades to a newer release before installing", async () => {
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
  await updater.check();
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
  mocks.updater.downloadUpdate.mockResolvedValueOnce([]);
  await updater.download();
  expect(updater.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.398" });

  const statuses: string[] = [];
  updater.subscribe((state) => statuses.push(state.status));
  const install = vi.fn(async () => {});
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.400"));
  mocks.updater.downloadUpdate.mockResolvedValueOnce([]);

  await updater.restart(install);
  expect(statuses).toEqual(["downloading", "downloaded"]);
  expect(mocks.updater.downloadUpdate).toHaveBeenCalledTimes(2);
  expect(install).toHaveBeenCalledOnce();
  expect(updater.state()).toMatchObject({
    status: "downloaded",
    availableVersion: "0.1.400",
    latestVersion: "0.1.400",
  });
});

it("keeps an already-downloaded build on restart when feed is same, stale/older, or offline", async () => {
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
  await updater.check();
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
  mocks.updater.downloadUpdate.mockResolvedValueOnce([]);
  await updater.download();

  // Stale feed returning an older version (0.1.397) must never downgrade a downloaded 0.1.398.
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
  const installStale = vi.fn(async () => {});
  await updater.restart(installStale);
  expect(installStale).toHaveBeenCalledOnce();
  expect(mocks.updater.downloadUpdate).toHaveBeenCalledTimes(1);
  expect(updater.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.398" });

  // Offline check failure during restart still installs the already-downloaded build.
  mocks.updater.checkForUpdates.mockRejectedValueOnce(new Error("offline"));
  const installOffline = vi.fn(async () => {});
  await updater.restart(installOffline);
  expect(installOffline).toHaveBeenCalledOnce();
  expect(mocks.updater.downloadUpdate).toHaveBeenCalledTimes(1);

  // Background check returning an older stale feed entry also preserves downloaded 0.1.398.
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
  expect(await updater.check()).toMatchObject({
    status: "downloaded",
    availableVersion: "0.1.398",
  });
});

it("preserves the offline-ready archive and handoff when a replacement transfer wipes pending/ and fails", async () => {
  const { mkdtemp, mkdir, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const rootDir = await mkdtemp(path.join(tmpdir(), "opensteer-updater-preserve-"));
  try {
    const pendingDir = path.join(rootDir, "pending");
    await mkdir(pendingDir, { recursive: true });
    const firstZip = path.join(pendingDir, "Opensteer-0.1.398.zip");
    await writeFile(firstZip, "valid-0.1.398-archive");

    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
    await updater.check();
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
    mocks.updater.downloadUpdate.mockImplementationOnce(async () => {
      mocks.updater.emit("update-downloaded", { version: "0.1.398", downloadedFile: firstZip });
      return [firstZip];
    });
    await updater.download();

    // Refresh discovers 0.1.400, then electron-updater wipes pending/ on transfer failure.
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.400"));
    mocks.updater.downloadUpdate.mockImplementationOnce(async () => {
      await rm(pendingDir, { recursive: true, force: true });
      throw new Error("checksum mismatch");
    });

    const install = vi.fn(async () => {
      expect(await readFile(firstZip, "utf8")).toBe("valid-0.1.398-archive");
    });
    await updater.restart(install);
    expect(install).toHaveBeenCalledOnce();
    expect(updater.state()).toMatchObject({
      status: "downloaded",
      availableVersion: "0.1.398",
    });
  } finally {
    await rm(rootDir, { force: true, recursive: true });
  }
});

it("refuses cache recovery when feed returns an older version, errors offline, or emits a mismatched download", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(tmpdir(), "opensteer-updater-recovery-"));
  try {
    const firstZip = path.join(dir, "0.1.398.zip");
    const setupMissing = async () => {
      await writeFile(firstZip, "zip1");
      const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
      mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
      await updater.check();
      mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
      mocks.updater.downloadUpdate.mockImplementationOnce(async () => {
        mocks.updater.emit("update-downloaded", { version: "0.1.398", downloadedFile: firstZip });
        return [firstZip];
      });
      await updater.download();
      await rm(firstZip);
      return updater;
    };

    // Case 1: recovery check returns stale older offer 0.1.397 -> refuse, and retrying Try Again
    // also keeps the minimum-version floor so 0.1.397 can never be installed.
    const u1 = await setupMissing();
    const install1 = vi.fn(async () => {});
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
    await expect(u1.restart(install1)).rejects.toThrow("no longer ready");
    expect(install1).not.toHaveBeenCalled();
    expect(u1.state()).toMatchObject({ status: "error", failed: "download" });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
    await u1.download();
    expect(mocks.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(u1.state()).toMatchObject({ status: "error", failed: "download" });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.399"));
    mocks.updater.downloadUpdate.mockImplementationOnce(async () => {
      await writeFile(firstZip, "zip-399");
      mocks.updater.emit("update-downloaded", { version: "0.1.399", downloadedFile: firstZip });
      return [firstZip];
    });
    await u1.download();
    expect(u1.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.399" });

    // Case 2: recovery check fails offline -> must not fall back to stale cached offer.
    const u2 = await setupMissing();
    const install2 = vi.fn(async () => {});
    mocks.updater.checkForUpdates.mockRejectedValueOnce(new Error("offline"));
    await expect(u2.restart(install2)).rejects.toThrow("no longer ready");
    expect(install2).not.toHaveBeenCalled();
    expect(u2.state()).toMatchObject({ status: "error", failed: "download" });

    // Case 3: download event reports wrong version 0.1.397 -> refuse handoff.
    const u3 = await setupMissing();
    const install3 = vi.fn(async () => {});
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
    mocks.updater.downloadUpdate.mockImplementationOnce(async () => {
      mocks.updater.emit("update-downloaded", { version: "0.1.397", downloadedFile: firstZip });
      return [firstZip];
    });
    await expect(u3.restart(install3)).rejects.toThrow("no longer ready");
    expect(install3).not.toHaveBeenCalled();
    expect(u3.state()).toMatchObject({ status: "error", failed: "download" });

    // Case 4: missing archive detected during a regular check also sets the floor, refusing 0.1.397,
    // and a regular check reporting no update clears the floor.
    const u4 = await setupMissing();
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
    expect(await u4.check()).toMatchObject({
      status: "error",
      failed: "download",
      availableVersion: "0.1.398",
    });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
    await u4.download();
    expect(u4.state()).toMatchObject({ status: "error", failed: "download" });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(current);
    expect(await u4.check()).toMatchObject({ status: "up-to-date", availableVersion: null });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
    expect(await u4.check()).toMatchObject({ status: "available", availableVersion: "0.1.397" });

    // Case 5: archive deleted after a newer offer (0.1.400) appeared, then Download's refresh
    // discovers the missing archive while the feed serves stale 0.1.397 -> must refuse 0.1.397.
    await writeFile(firstZip, "zip-398");
    const u5 = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
    await u5.check();
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
    mocks.updater.downloadUpdate.mockImplementationOnce(async () => {
      mocks.updater.emit("update-downloaded", { version: "0.1.398", downloadedFile: firstZip });
      return [firstZip];
    });
    await u5.download();
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.400"));
    expect(await u5.check()).toMatchObject({ status: "available", availableVersion: "0.1.400" });
    await rm(firstZip);
    const downloadsBefore = mocks.updater.downloadUpdate.mock.calls.length;
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
    await u5.download();
    expect(mocks.updater.downloadUpdate).toHaveBeenCalledTimes(downloadsBefore);
    expect(u5.state()).toMatchObject({
      status: "error",
      failed: "download",
      availableVersion: "0.1.398",
    });

    // Case 6: Settings' "Check for updates" calls setChannel(currentChannel), which must keep
    // the same-channel recovery floor instead of accepting stale 0.1.397.
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
    expect(await u5.setChannel("stable")).toMatchObject({
      status: "error",
      failed: "download",
      availableVersion: "0.1.398",
    });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
    await u5.download();
    expect(mocks.updater.downloadUpdate).toHaveBeenCalledTimes(downloadsBefore);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

it("refuses a replayed remote staged action if an in-flight poll changes the offer before download", async () => {
  const { DesktopUpdateExecutor } = await import("../connections/desktop-update-executor.js");
  vi.useFakeTimers();
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  const controller = new AbortController();
  const poll = Promise.withResolvers<ReturnType<typeof offer>>();
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
  updater.start(controller.signal);
  await vi.advanceTimersByTimeAsync(desktopUpdateFirstCheckMs);
  expect(updater.state()).toMatchObject({ status: "available", availableVersion: "0.1.398" });

  // Start an hourly poll that will publish 0.1.400 while the replayed remote action enters download().
  mocks.updater.checkForUpdates.mockReturnValueOnce(poll.promise);
  await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);

  let receive!: (
    message: import("@opensteer/protocol/desktop-supervisor").DesktopSupervisorOutput,
  ) => void;
  const phases: string[] = [];
  const install = vi.fn(async () => {});
  const incarnationId = crypto.randomUUID();
  const executor = new DesktopUpdateExecutor({
    updater,
    install,
    supervisor: {
      incarnationId,
      subscribe: (listener: typeof receive) => {
        receive = listener;
        return () => {};
      },
      state: () => {},
      acknowledge: async (
        message: import("@opensteer/protocol/desktop-supervisor").DesktopUpdateProgress,
      ) => {
        phases.push(message.state);
      },
    } as unknown as import("../connections/desktop-supervisor.js").DesktopSupervisor,
  });
  try {
    receive({
      type: "desktop-update.operation",
      operation: {
        id: crypto.randomUUID(),
        state: "staged",
        intent: { action: "update" },
        fromVersion: "0.1.396",
        targetVersion: "0.1.398",
        incarnationId,
        detail: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    poll.resolve(offer("0.1.400"));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(phases).toEqual(["failed"]);
  } finally {
    controller.abort();
    executor.stop();
  }
});

it("completes Restart by upgrading when an in-flight background poll supersedes the staged build", async () => {
  vi.useFakeTimers();
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  const controller = new AbortController();
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
  mocks.updater.downloadUpdate.mockResolvedValueOnce([]);
  updater.start(controller.signal);
  try {
    await vi.advanceTimersByTimeAsync(desktopUpdateFirstCheckMs);
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
    await updater.download();
    expect(updater.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.398" });

    // An hourly background poll is in flight when the user clicks Restart.
    const poll = Promise.withResolvers<ReturnType<typeof offer>>();
    mocks.updater.checkForUpdates.mockReturnValueOnce(poll.promise);
    await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);

    const install = vi.fn(async () => {});
    mocks.updater.downloadUpdate.mockResolvedValueOnce([]);
    const restarting = updater.restart(install);

    // Poll completes with newer 0.1.400; Restart should upgrade to 0.1.400 and install it.
    poll.resolve(offer("0.1.400"));
    await restarting;
    expect(mocks.updater.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(install).toHaveBeenCalledOnce();
    expect(updater.state()).toMatchObject({
      status: "downloaded",
      availableVersion: "0.1.400",
    });
  } finally {
    controller.abort();
  }
});

it("enforces the wake recovery delay even when resume fires while an hourly tick waits on a busy action", async () => {
  vi.useFakeTimers();
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  const controller = new AbortController();
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
  updater.start(controller.signal);
  try {
    await vi.advanceTimersByTimeAsync(desktopUpdateFirstCheckMs);
    const transfer = Promise.withResolvers<string[]>();
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
    mocks.updater.downloadUpdate.mockReturnValueOnce(transfer.promise);
    const downloading = updater.download();
    await vi.advanceTimersByTimeAsync(0);

    // Hourly tick fires while download is busy, attaching to busy.then().
    await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(2);

    // Machine resumes while download is still busy, then download finishes right away.
    mocks.power.emit("resume");
    transfer.resolve([]);
    await downloading;

    // Check must NOT fire immediately after wake; it waits the full wake recovery delay.
    await vi.advanceTimersByTimeAsync(desktopUpdateResumeDelayMs - 1);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(3);
  } finally {
    controller.abort();
  }
});

it("handles trimmed semver strings and never lets unparseable or older versions supersede a downloaded build", async () => {
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
  await updater.check();
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
  mocks.updater.downloadUpdate.mockResolvedValueOnce([]);
  await updater.download();

  // Trimmed older version (which electron-updater accepts) must NOT supersede 0.1.398.
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer(" 0.1.397 "));
  expect(await updater.check()).toMatchObject({
    status: "downloaded",
    availableVersion: "0.1.398",
  });

  // Unparseable / invalid SemVer strings must NOT supersede 0.1.398 either.
  for (const invalid of [
    "not-a-semver",
    "0.1.400-rc!",
    "0.1.400+",
    "0.1.400-01",
    "=0.1.400",
    "vv0.1.400",
  ]) {
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer(invalid));
    expect(await updater.check()).toMatchObject({
      status: "downloaded",
      availableVersion: "0.1.398",
    });
  }

  // Trimmed strictly newer version DOES supersede 0.1.398.
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer(" 0.1.399 "));
  expect(await updater.check()).toMatchObject({
    status: "available",
    availableVersion: " 0.1.399 ",
  });
});

it("refuses to invoke install if the archive vanishes during local refresh or before remote restart", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(tmpdir(), "opensteer-updater-vanish-"));
  try {
    // Local: archive deleted while restart's refresh check is in flight.
    const localZip = path.join(dir, "local.zip");
    await writeFile(localZip, "local-zip");
    const local = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
    await local.check();
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
    mocks.updater.downloadUpdate.mockImplementationOnce(async () => {
      mocks.updater.emit("update-downloaded", { version: "0.1.398", downloadedFile: localZip });
      return [localZip];
    });
    await local.download();

    mocks.updater.checkForUpdates.mockImplementationOnce(async () => {
      await rm(localZip);
      return offer("0.1.398");
    });
    const localInstall = vi.fn(async () => {});
    await expect(local.restart(localInstall)).rejects.toThrow("no longer ready");
    expect(localInstall).not.toHaveBeenCalled();
    expect(local.state()).toMatchObject({ status: "error", failed: "download" });

    // Remote: archive deleted between remote download and remote restart.
    const remoteZip = path.join(dir, "remote.zip");
    await writeFile(remoteZip, "remote-zip");
    const remote = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.450"));
    mocks.updater.downloadUpdate.mockImplementationOnce(async () => {
      mocks.updater.emit("update-downloaded", { version: "0.1.450", downloadedFile: remoteZip });
      return [remoteZip];
    });
    const remoteInstall = vi.fn(async () => {});
    await expect(
      remote.remoteAction(async (action) => {
        await action.check();
        await action.download("0.1.450");
        await rm(remoteZip);
        await action.restart(remoteInstall);
      }),
    ).rejects.toThrow("no longer ready");
    expect(remoteInstall).not.toHaveBeenCalled();

    // Windows and Linux install from the archive after the shutdown, so one deleted meanwhile is
    // caught before the installer starts. A Mac has unpacked it by then.
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.spyOn(process, "arch", "get").mockReturnValue("x64");
    const { EventEmitter } = await import("node:events");
    const { DesktopShutdown } = await import("./desktop-shutdown.js");
    const shutdownZip = path.join(dir, "shutdown.zip");
    await writeFile(shutdownZip, "shutdown-zip");
    const shutdownUpdater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
    await shutdownUpdater.check();
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
    mocks.updater.downloadUpdate.mockImplementationOnce(async () => {
      mocks.updater.emit("update-downloaded", {
        version: "0.1.398",
        downloadedFile: shutdownZip,
      });
      return [shutdownZip];
    });
    await shutdownUpdater.download();

    const appMock = Object.assign(new EventEmitter(), { exit: vi.fn() });
    const recover = vi.fn();
    const destroyWindows = vi.fn();
    const shutdown = new DesktopShutdown({
      application: appMock as unknown as Pick<import("electron").App, "on" | "once" | "exit">,
      power: new EventEmitter() as unknown as Pick<import("electron").PowerMonitor, "on">,
      log: vi.fn(),
    });
    shutdown.setUpdateRecovery(recover);
    shutdown.add({
      component: "cache-cleaner",
      step: "delete-archive",
      order: 1,
      timeoutMs: 1_000,
      stop: async () => {
        await rm(shutdownZip);
      },
    });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
    await expect(
      shutdownUpdater.restart(() =>
        shutdown.requestUpdate((controls) =>
          handOffDesktopUpdate({
            isReady: () => shutdownUpdater.state().status === "downloaded",
            verifyArchive: () => shutdownUpdater.hasReadyArchive(),
            destroyWindows,
            controls,
          }),
        ),
      ),
    ).rejects.toThrow("handoff failed");
    expect(destroyWindows).not.toHaveBeenCalled();
    expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(recover).toHaveBeenCalledOnce();
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

it("re-downloads before restarting if the cached update archive was deleted from disk", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(tmpdir(), "opensteer-updater-cache-"));
  try {
    const firstZip = path.join(dir, "0.1.398.zip");
    const secondZip = path.join(dir, "0.1.400.zip");
    await writeFile(firstZip, "zip1");
    await writeFile(secondZip, "zip2");

    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
    await updater.check();
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.398"));
    mocks.updater.downloadUpdate.mockImplementationOnce(async () => {
      mocks.updater.emit("update-downloaded", { downloadedFile: firstZip });
      return [firstZip];
    });
    await updater.download();

    // Simulate a cache cleaner removing the downloaded zip before restart.
    await rm(firstZip);
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.400"));
    mocks.updater.downloadUpdate.mockImplementationOnce(async () => {
      mocks.updater.emit("update-downloaded", { downloadedFile: secondZip });
      return [secondZip];
    });
    const install = vi.fn(async () => {});
    await updater.restart(install);

    expect(mocks.updater.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(install).toHaveBeenCalledOnce();
    expect(updater.state()).toMatchObject({
      status: "downloaded",
      availableVersion: "0.1.400",
    });
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

it("does not start transfer if shutdown arrives while pre-download refresh is in flight", async () => {
  vi.useFakeTimers();
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  const controller = new AbortController();
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.397"));
  updater.start(controller.signal);
  await vi.advanceTimersByTimeAsync(desktopUpdateFirstCheckMs);

  const refresh = Promise.withResolvers<ReturnType<typeof offer>>();
  mocks.updater.checkForUpdates.mockReturnValueOnce(refresh.promise);
  const downloading = updater.download();
  controller.abort();
  refresh.resolve(offer("0.1.399"));
  await downloading;

  expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("supersedes a stale downloaded update after wake from sleep", async () => {
  vi.useFakeTimers();
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  const controller = new AbortController();
  mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.397"));
  mocks.updater.downloadUpdate.mockResolvedValue([]);
  updater.start(controller.signal);
  try {
    await vi.advanceTimersByTimeAsync(desktopUpdateFirstCheckMs);
    await updater.download();
    expect(updater.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.397" });

    mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.400"));
    vi.setSystemTime(Date.now() + desktopUpdateResumeCooldownMs);
    mocks.power.emit("resume");
    await vi.advanceTimersByTimeAsync(desktopUpdateResumeDelayMs);
    expect(updater.state()).toMatchObject({ status: "available", availableVersion: "0.1.400" });
  } finally {
    controller.abort();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("drives check, stage, and one-click install cleanly via update(mode)", async () => {
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  const install = vi.fn(async () => undefined);

  // check mode checks only without downloading or installing.
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.400"));
  const checked = await updater.update("check", install);
  expect(checked).toMatchObject({ status: "available", availableVersion: "0.1.400" });
  expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();

  // stage mode refreshes and downloads without restarting.
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.401"));
  mocks.updater.downloadUpdate.mockResolvedValueOnce([]);
  const staged = await updater.update("stage", install);
  expect(staged).toMatchObject({ status: "downloaded", availableVersion: "0.1.401" });
  expect(install).not.toHaveBeenCalled();

  // install mode from downloaded restarts with refresh check.
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.401"));
  await updater.update("install", install);
  expect(install).toHaveBeenCalledOnce();

  // install mode from idle checks, downloads, and restarts in a single call.
  const fresh = new DesktopUpdater({ updates: insider, log: vi.fn() });
  const freshInstall = vi.fn(async () => undefined);
  mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.402"));
  mocks.updater.downloadUpdate.mockResolvedValueOnce([]);
  await fresh.update("install", freshInstall);
  expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(4);
  expect(freshInstall).toHaveBeenCalledOnce();
  expect(fresh.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.402" });

  // install mode when up-to-date resolves cleanly without downloading or throwing.
  const currentApp = new DesktopUpdater({ updates: insider, log: vi.fn() });
  const currentInstall = vi.fn(async () => undefined);
  mocks.updater.checkForUpdates.mockResolvedValueOnce(current);
  const upToDate = await currentApp.update("install", currentInstall);
  expect(upToDate).toMatchObject({ status: "up-to-date" });
  expect(currentInstall).not.toHaveBeenCalled();
});

it("reports outside-applications vs unsupported unavailableReason accurately", () => {
  vi.spyOn(mocks.app, "isInApplicationsFolder").mockReturnValueOnce(false);
  const outsideApps = new DesktopUpdater({ updates: insider, log: vi.fn() });
  expect(outsideApps.state()).toMatchObject({
    status: "unavailable",
    unavailableReason: "outside-applications",
  });

  const noPolicy = new DesktopUpdater({ updates: undefined, log: vi.fn() });
  expect(noPolicy.state()).toMatchObject({
    status: "unavailable",
    unavailableReason: "unsupported",
  });
});

describe("following the account's main computer", () => {
  const studio = (version: string, channel: "stable" | "beta" = "stable") => ({
    name: "Studio",
    version,
    channel,
    reachable: true,
  });
  const settle = async () => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  };

  it("names one exact release's download folder, as releases are tagged", () => {
    expect(desktopReleaseFeedUrl(insider, "0.1.400")).toBe(
      "https://github.com/steerlabs/opensteer/releases/download/desktop-v0.1.400/",
    );
    expect(desktopReleaseFeedUrl(insider, "0.1.400-insider")).toBe(
      "https://github.com/steerlabs/opensteer/releases/download/v0.1.400-insider/",
    );
    expect(desktopReleaseFeedUrl({ ...insider, host: "git.example:8443" }, "0.1.400")).toBe(
      "https://git.example:8443/steerlabs/opensteer/releases/download/desktop-v0.1.400/",
    );
    for (const version of ["0.1", "0.1.400-beta", "v0.1.400", "0.1.400+1", "../0.1.400"])
      expect(desktopReleaseFeedUrl(insider, version)).toBeNull();
  });

  it("compares this copy with the main computer, treating Stable and Beta of one release as one", () => {
    expect(desktopFollowRelation("0.1.396", "0.1.400")).toBe("behind");
    expect(desktopFollowRelation("0.1.400", "0.1.400")).toBe("matched");
    expect(desktopFollowRelation("0.1.401", "0.1.400")).toBe("ahead");
    expect(desktopFollowRelation("0.1.400", "0.1.400-insider")).toBe("matched");
    expect(desktopFollowRelation("0.1.400-insider", "0.1.400")).toBe("behind");
    expect(desktopFollowRelation("0.1.399", "0.1.400-insider")).toBe("behind");
    expect(desktopFollowRelation("0.1.396", "not-a-version")).toBe("unknown");
  });

  it("downloads exactly the main computer's release on its own while behind it", async () => {
    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.400"));
    mocks.updater.downloadUpdate.mockResolvedValue([]);
    updater.follow(studio("0.1.400"));
    expect(updater.state().follows).toEqual({
      name: "Studio",
      version: "0.1.400",
      relation: "behind",
      reachable: true,
    });
    await settle();
    expect(mocks.updater.setFeedURL).toHaveBeenCalledWith({
      provider: "generic",
      url: "https://github.com/steerlabs/opensteer/releases/download/desktop-v0.1.400/",
      useMultipleRangeRequest: false,
    });
    expect((mocks.updater as { channel?: unknown }).channel).toBe("latest");
    expect(mocks.updater.downloadUpdate).toHaveBeenCalledOnce();
    expect(updater.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.400" });
  });

  it("never downloads past the main computer, even if its release's feed offers more", async () => {
    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.401"));
    updater.follow(studio("0.1.400"));
    await settle();
    expect(mocks.updater.checkForUpdates).toHaveBeenCalled();
    expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(updater.state().status).not.toBe("downloaded");
  });

  it("reads no feed while it matches the main computer, or runs ahead of it", async () => {
    vi.useFakeTimers();
    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    const controller = new AbortController();
    updater.start(controller.signal);
    try {
      updater.follow(studio("0.1.396"));
      await vi.advanceTimersByTimeAsync(
        desktopUpdateFirstCheckMs + 3 * desktopUpdateCheckIntervalMs,
      );
      expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
      expect(updater.state()).toMatchObject({ status: "up-to-date", latestVersion: "0.1.396" });

      updater.follow(studio("0.1.390"));
      await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);
      expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
      expect(updater.state()).toMatchObject({ status: "ahead", latestVersion: "0.1.390" });
      expect(updater.state().follows?.relation).toBe("ahead");
    } finally {
      controller.abort();
    }
  });

  it("keeps trying hourly while behind and the release cannot be read", async () => {
    vi.useFakeTimers();
    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    const controller = new AbortController();
    mocks.updater.checkForUpdates.mockRejectedValue(new Error("offline"));
    updater.start(controller.signal);
    try {
      updater.follow(studio("0.1.400"));
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(desktopUpdateFirstCheckMs);
      await vi.advanceTimersByTimeAsync(desktopUpdateCheckIntervalMs);
      expect(mocks.updater.checkForUpdates.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
    } finally {
      controller.abort();
    }
  });

  it("takes the main computer's channel, saves it, and reads its Beta release", async () => {
    const save = vi.fn(async () => undefined);
    const updater = new DesktopUpdater({
      updates: insider,
      preference: { channel: "stable", save },
      log: vi.fn(),
    });
    mocks.updater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: "0.1.400-insider" },
    });
    updater.follow(studio("0.1.400-insider", "beta"));
    await settle();
    expect(save).toHaveBeenCalledWith("beta");
    expect(updater.state().channel).toBe("beta");
    expect(mocks.updater.setFeedURL).toHaveBeenCalledWith({
      provider: "generic",
      url: "https://github.com/steerlabs/opensteer/releases/download/v0.1.400-insider/",
      useMultipleRangeRequest: false,
    });
    expect((mocks.updater as { channel?: unknown }).channel).toBe("insider");
    await expect(updater.setChannel("stable")).rejects.toThrow(
      "Beta updates are set on Studio for all your computers.",
    );
  });

  it("does not download an offer the channel made before it began following", async () => {
    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.410"));
    await updater.check();
    expect(updater.state()).toMatchObject({ status: "available", availableVersion: "0.1.410" });
    mocks.updater.checkForUpdates.mockRejectedValue(new Error("offline"));
    updater.follow(studio("0.1.400"));
    await settle();
    expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(updater.state()).toMatchObject({ status: "idle", availableVersion: null });
    // A download the person asks for is still only the main computer's release.
    await updater.update("stage", async () => undefined).catch(() => undefined);
    expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
  });

  it("moves to the main computer's newer release when it updates again", async () => {
    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.400"));
    mocks.updater.downloadUpdate.mockResolvedValue([]);
    updater.follow(studio("0.1.400"));
    await settle();
    expect(updater.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.400" });

    mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.401"));
    mocks.updater.downloadUpdate.mockResolvedValue([]);
    updater.follow(studio("0.1.401"));
    await settle();
    expect(mocks.updater.setFeedURL).toHaveBeenLastCalledWith({
      provider: "generic",
      url: "https://github.com/steerlabs/opensteer/releases/download/desktop-v0.1.401/",
      useMultipleRangeRequest: false,
    });
    expect(updater.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.401" });
  });

  it("restarts into the main computer's release, not a newer one its feed offers", async () => {
    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.400"));
    mocks.updater.downloadUpdate.mockResolvedValue([]);
    updater.follow(studio("0.1.400"));
    await settle();
    mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.401"));
    const install = vi.fn(async () => undefined);
    await updater.restart(install);
    expect(install).toHaveBeenCalledOnce();
    expect(mocks.updater.downloadUpdate).toHaveBeenCalledOnce();
    expect(updater.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.400" });
  });

  it("returns to the channel's own feed when it stops following", async () => {
    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValue(current);
    updater.follow(studio("0.1.396"));
    await settle();
    // The person's check reads the main computer's release.
    await updater.check();
    expect(updater.state().status).toBe("up-to-date");
    expect(mocks.updater.setFeedURL).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: "generic" }),
    );
    mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.410"));
    updater.follow(null);
    await settle();
    expect(updater.state().follows).toBeNull();
    expect(mocks.updater.setFeedURL).toHaveBeenLastCalledWith({
      provider: "github",
      owner: "steerlabs",
      repo: "opensteer",
    });
    // Independent again: it shows the newer release but downloads only when asked.
    expect(updater.state()).toMatchObject({ status: "available", availableVersion: "0.1.410" });
    expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
    await expect(updater.setChannel("beta")).resolves.toMatchObject({ channel: "beta" });
  });

  it("waits, reading no feed and installing nothing, until it knows the main computer's version", async () => {
    vi.useFakeTimers();
    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    const controller = new AbortController();
    mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.410"));
    mocks.updater.downloadUpdate.mockResolvedValue([]);
    updater.start(controller.signal);
    try {
      // A download the channel offered before this copy learned it follows Studio.
      await updater.update("stage", async () => undefined);
      expect(updater.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.410" });
      mocks.updater.checkForUpdates.mockClear();
      updater.follow({ name: "Studio", version: null, channel: null, reachable: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(updater.state()).toMatchObject({
        status: "idle",
        availableVersion: null,
        follows: { name: "Studio", version: null, relation: "unknown", reachable: false },
      });
      const install = vi.fn(async () => undefined);
      await expect(updater.restart(install)).rejects.toThrow("no longer ready");
      await updater.update("stage", async () => undefined).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(
        desktopUpdateFirstCheckMs + 2 * desktopUpdateCheckIntervalMs,
      );
      expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
      expect(mocks.updater.downloadUpdate).toHaveBeenCalledOnce();
      expect(install).not.toHaveBeenCalled();
    } finally {
      controller.abort();
    }
  });

  it("does not install a release the main computer moved away from while Restart waited", async () => {
    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.400"));
    mocks.updater.downloadUpdate.mockResolvedValue([]);
    updater.follow(studio("0.1.400"));
    await settle();
    expect(updater.state().status).toBe("downloaded");
    const refresh = Promise.withResolvers<ReturnType<typeof offer>>();
    mocks.updater.checkForUpdates.mockReturnValueOnce(refresh.promise);
    const install = vi.fn(async () => undefined);
    const restart = updater.restart(install);
    await settle();
    updater.follow(studio("0.1.398"));
    mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.398"));
    refresh.resolve(offer("0.1.400"));
    await expect(restart).rejects.toThrow("no longer ready");
    expect(install).not.toHaveBeenCalled();
    await settle();
    expect(updater.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.398" });
  });

  it("reads the release again after refusing what its feed offered, once a retry is due", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
      mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.401"));
      mocks.updater.downloadUpdate.mockResolvedValue([]);
      updater.follow(studio("0.1.400"));
      await settle();
      expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
      const checks = mocks.updater.checkForUpdates.mock.calls.length;
      mocks.updater.checkForUpdates.mockResolvedValue(offer("0.1.400"));
      // The same main computer read again moments later is no reason to ask GitHub again.
      updater.follow(studio("0.1.400"));
      await settle();
      expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(checks);
      clock.mockReturnValue(1_000_000 + desktopFollowRetryMs);
      updater.follow(studio("0.1.400"));
      await settle();
      expect(mocks.updater.downloadUpdate).toHaveBeenCalledOnce();
      expect(updater.state()).toMatchObject({ status: "downloaded", availableVersion: "0.1.400" });
    } finally {
      clock.mockRestore();
    }
  });

  it("starts from the main computer it last followed, before the account is read", async () => {
    const updater = new DesktopUpdater({
      updates: insider,
      log: vi.fn(),
      following: { name: "Studio", version: "0.1.400-insider", channel: "beta" },
    });
    expect(updater.state()).toMatchObject({
      channel: "beta",
      follows: { name: "Studio", version: "0.1.400-insider", relation: "behind", reachable: false },
    });
    // Pinned from the first moment: a check reads only the main computer's release.
    expect(mocks.updater.setFeedURL).toHaveBeenLastCalledWith({
      provider: "generic",
      url: "https://github.com/steerlabs/opensteer/releases/download/v0.1.400-insider/",
      useMultipleRangeRequest: false,
    });
    await expect(updater.setChannel("stable")).rejects.toThrow("set on Studio");
  });

  it("waits with no feed when it last followed a main computer whose version it never read", async () => {
    const updater = new DesktopUpdater({
      updates: insider,
      log: vi.fn(),
      following: { name: "Studio", version: null, channel: null },
    });
    const state = await updater.check();
    expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
    expect(state).toMatchObject({ follows: { name: "Studio", version: null }, failed: null });
    expect(state.status).not.toBe("error");
  });

  it("stops following once a remote update that held the updater lets go", async () => {
    const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
    mocks.updater.checkForUpdates.mockResolvedValue(current);
    updater.follow(studio("0.1.396"));
    await settle();
    await updater.check();
    const release = Promise.withResolvers<void>();
    const remote = updater.remoteAction(async () => {
      updater.follow(null);
      await settle();
      await release.promise;
    });
    await settle();
    expect(mocks.updater.setFeedURL).not.toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: "github" }),
    );
    release.resolve();
    await remote;
    await settle();
    expect(mocks.updater.setFeedURL).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: "github" }),
    );
  });

  // Beta 0.1.981-0.1.992 read releases.atom with `net.fetch`: the window's session, whose
  // request policy refuses every request no window made, so every Beta check failed at once.
  it("reads the Beta feed through electron-updater's transport, never the window's session", async () => {
    mocks.feed.fetch.mockClear();
    const updater = new DesktopUpdater({
      updates: insider,
      preference: { channel: "beta", save: vi.fn(async () => undefined) },
      log: vi.fn(),
    });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("9.9.9-insider"));
    await updater.check();
    expect(mocks.feed.fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://github.com/steerlabs/opensteer/releases.atom",
      "https://github.com/steerlabs/opensteer/releases/download/v9.9.9-insider/insider-mac.yml",
    ]);
    expect(updater.state()).toMatchObject({
      status: "available",
      availableVersion: "9.9.9-insider",
    });
  });

  it("resolves unpinned Beta to the newest platform-compatible Insider feed and resets to GitHub on Stable", async () => {
    const save = vi.fn(async () => undefined);
    const resolveInsiderVersion = vi.fn<
      () => Promise<{
        readonly version: string | null;
        readonly latestObservedVersion: string | null;
      }>
    >(async () => ({
      version: "0.1.410-insider",
      latestObservedVersion: "0.1.411-insider",
    }));
    const updater = new DesktopUpdater({
      updates: insider,
      preference: { channel: "beta", save },
      resolveInsiderVersion,
      log: vi.fn(),
    });
    mocks.updater.checkForUpdates.mockResolvedValueOnce(offer("0.1.410-insider"));
    await updater.check();
    expect(resolveInsiderVersion).toHaveBeenCalledWith({
      updates: insider,
      currentVersion: "0.1.396",
    });
    expect(mocks.updater.setFeedURL).toHaveBeenLastCalledWith({
      provider: "generic",
      url: "https://github.com/steerlabs/opensteer/releases/download/v0.1.410-insider/",
      useMultipleRangeRequest: false,
    });
    expect(updater.state()).toMatchObject({
      channel: "beta",
      status: "available",
      availableVersion: "0.1.410-insider",
    });

    // When newer Insider releases exist only for other platforms, report up-to-date (not ahead).
    resolveInsiderVersion.mockResolvedValueOnce({
      version: null,
      latestObservedVersion: "0.1.999-insider",
    });
    mocks.updater.checkForUpdates.mockClear();
    await updater.check();
    expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
    expect(updater.state()).toMatchObject({
      channel: "beta",
      status: "up-to-date",
      availableVersion: null,
      latestVersion: "0.1.396",
    });

    // Resolver failures surface through the sanitized check-failure path.
    const onFailure = vi.fn();
    const log = vi.fn();
    const failingUpdater = new DesktopUpdater({
      updates: insider,
      preference: { channel: "beta", save },
      resolveInsiderVersion: vi.fn(async () => {
        throw new Error("net::ERR_BLOCKED_BY_CLIENT");
      }),
      onFailure,
      log,
    });
    await failingUpdater.check();
    expect(log).toHaveBeenCalledWith("desktop.update.failed", {
      reason: "other",
      code: "net::ERR_BLOCKED_BY_CLIENT",
    });
    expect(onFailure).toHaveBeenCalledWith({ reason: "other", phase: "check" });

    // Returning to Stable switches the provider back to GitHubProvider.
    mocks.updater.checkForUpdates.mockResolvedValueOnce(current);
    await updater.setChannel("stable");
    expect(mocks.updater.setFeedURL).toHaveBeenLastCalledWith({
      provider: "github",
      owner: "steerlabs",
      repo: "opensteer",
    });
  });

  it("only reports whom it follows where this copy cannot update itself", async () => {
    mocks.app.isInApplicationsFolder = () => false;
    try {
      const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
      updater.follow(studio("0.1.400"));
      await settle();
      expect(updater.state()).toMatchObject({
        status: "unavailable",
        follows: { name: "Studio", relation: "behind" },
      });
      expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
    } finally {
      mocks.app.isInApplicationsFolder = () => true;
    }
  });
});

it("updates the Mac arm64, Windows x64 and Linux AppImage and .deb releases only", () => {
  const reason = (
    platform: NodeJS.Platform,
    architecture: string,
    overrides: Partial<Parameters<typeof desktopUpdateUnavailableReason>[0]> = {},
  ) =>
    desktopUpdateUnavailableReason({
      packaged: true,
      platform,
      architecture,
      hasFeed: true,
      inApplicationsFolder: () => true,
      linuxPackage: () => "appimage",
      ...overrides,
    });
  expect(reason("darwin", "arm64")).toBeNull();
  expect(reason("win32", "x64")).toBeNull();
  expect(reason("linux", "x64")).toBeNull();
  expect(reason("linux", "x64", { linuxPackage: () => "deb" })).toBeNull();
  expect(reason("linux", "x64", { linuxPackage: () => null })).toBe("linux-package-unsupported");
  expect(reason("darwin", "arm64", { inApplicationsFolder: () => false })).toBe(
    "outside-applications",
  );
  // Only a Mac copy has an Applications folder to be outside of.
  const neverAsked = vi.fn(() => false);
  expect(reason("win32", "x64", { inApplicationsFolder: neverAsked })).toBeNull();
  expect(neverAsked).not.toHaveBeenCalled();
  for (const [platform, architecture] of [
    ["darwin", "x64"],
    ["win32", "arm64"],
    ["linux", "arm64"],
    ["freebsd", "x64"],
  ] as const)
    expect(reason(platform, architecture)).toBe("unsupported");
  expect(reason("win32", "x64", { hasFeed: false })).toBe("policy");
  expect(reason("win32", "x64", { packaged: false })).toBe("development");
  // Darwin preserves its previous unavailable-reason classifications.
  expect(reason("darwin", "arm64", { packaged: false })).toBe("unsupported");
  expect(reason("darwin", "arm64", { hasFeed: false })).toBe("unsupported");
});

it("only repairs Debian dependencies on real dpkg dependency failures and verifies installed version", () => {
  expect(
    shouldRepairDebDependencies(126, "Error executing command as another user: Request dismissed"),
  ).toBe(false);
  expect(shouldRepairDebDependencies(127, "pkexec: not authorized")).toBe(false);
  expect(shouldRepairDebDependencies(2, "dpkg: error: cannot access archive")).toBe(false);
  expect(
    shouldRepairDebDependencies(
      1,
      "dpkg: dependency problems prevent configuration of opensteer:\n opensteer depends on libpipewire-0.3-0",
    ),
  ).toBe(true);
  expect(isDebVersionInstalled("install ok installed\t0.2.0\n", "0.2.0")).toBe(true);
  expect(isDebVersionInstalled("install ok installed\t0.1.9\n", "0.2.0")).toBe(false);
  expect(isDebVersionInstalled("install ok unpacked\t0.2.0\n", "0.2.0")).toBe(false);
  expect(
    rawDebInstallerPath({
      installerPath: "/tmp/My\\ Updates/opensteer\\ 1.0.deb",
      downloadedUpdateHelper: {
        downloadedFileInfo: {},
        file: "/tmp/My Updates/opensteer 1.0.deb",
      },
    }),
  ).toBe("/tmp/My Updates/opensteer 1.0.deb");
  expect(withCLocaleCommand(["dpkg", "-i", "/tmp/a.deb"])).toEqual([
    "env",
    "LC_ALL=C",
    "LANG=C",
    "dpkg",
    "-i",
    "/tmp/a.deb",
  ]);
});

it("hands a Windows update to the silent installer and arms on before-quit-for-update", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.spyOn(process, "arch", "get").mockReturnValue("x64");
  const updater = new DesktopUpdater({ updates: insider, log: vi.fn() });
  expect(updater.state()).toMatchObject({ status: "idle", unavailableReason: null });

  const markArmed = vi.fn();
  const destroyWindows = vi.fn();
  void handOffDesktopUpdate({ isReady: () => true, destroyWindows, controls: { markArmed } });
  await vi.waitFor(() => expect(mocks.updater.quitAndInstall).toHaveBeenCalledWith(true, true));
  expect(destroyWindows).toHaveBeenCalledOnce();
  expect(mocks.native.listenerCount("update-downloaded")).toBe(0);
  mocks.native.emit("before-quit-for-update");
  expect(markArmed).toHaveBeenCalledOnce();
  expect(mocks.native.listenerCount("before-quit-for-update")).toBe(0);

  // electron-updater reports an install that could not start as its "error" event.
  const failed = handOffDesktopUpdate({
    isReady: () => true,
    destroyWindows: vi.fn(),
    controls: { markArmed: vi.fn() },
  });
  await vi.waitFor(() => expect(mocks.updater.quitAndInstall).toHaveBeenCalledTimes(2));
  mocks.updater.emit("error", new Error("No update filepath provided"));
  await expect(failed).rejects.toThrow("No update filepath provided");
  expect(mocks.native.listenerCount("before-quit-for-update")).toBe(0);
});
