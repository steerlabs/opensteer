import { app, autoUpdater as nativeUpdater, powerMonitor } from "electron";
import { autoUpdater } from "electron-updater";
import {
  DesktopUpdateChannelSchema,
  type DesktopUpdateChannel,
  type DesktopUpdateState,
} from "@opensteer/protocol/desktop";
import type { DesktopUpdates } from "../config.js";
import type { DesktopUpdateHandoffControls, ShutdownLog } from "./desktop-shutdown.js";
import { z } from "zod";

/**
 * Hands a locally downloaded update to Squirrel.Mac after clean desktop shutdown.
 * Registers `update-downloaded` before `quitAndInstall()` so `markArmed()` runs
 * before MacUpdater invokes Squirrel's quit-and-install.
 */
export function handOffDesktopUpdate(options: {
  readonly isReady: () => boolean;
  readonly destroyWindows: () => void;
  readonly controls: DesktopUpdateHandoffControls;
}): Promise<void> {
  return new Promise<void>((_resolve, reject) => {
    if (!options.isReady()) {
      reject(new Error("The desktop update is no longer ready."));
      return;
    }
    options.destroyWindows();
    const onError = (error: unknown) => {
      nativeUpdater.off("update-downloaded", onArmed);
      reject(error instanceof Error ? error : new Error("Native update handoff failed."));
    };
    const onArmed = () => {
      nativeUpdater.off("error", onError);
      options.controls.markArmed();
    };
    nativeUpdater.once("error", onError);
    nativeUpdater.once("update-downloaded", onArmed);
    try {
      autoUpdater.quitAndInstall();
    } catch (error) {
      nativeUpdater.off("error", onError);
      nativeUpdater.off("update-downloaded", onArmed);
      reject(error);
    }
  });
}

export interface DesktopUpdateAction {
  check(): Promise<DesktopUpdateState>;
  setChannel(channel: DesktopUpdateChannel): Promise<DesktopUpdateState>;
  download(targetVersion: string): Promise<void>;
  restart(install: () => Promise<void>): Promise<void>;
}

export const desktopUpdateFirstCheckMs = 15_000;
export const desktopUpdateCheckIntervalMs = 4 * 60 * 60_000;

const NativeUpdateErrorSchema = z.object({
  domain: z.string().optional(),
  message: z.string().optional(),
});

/** A fixed cause for the log; native messages carry URLs and local paths. */
function updateFailureReason(error: unknown): "downgrade" | "other" | "signature" {
  const parsed = NativeUpdateErrorSchema.safeParse(error);
  if (!parsed.success) return "other";
  // Squirrel.Mac's designated-requirement check for the downloaded bundle.
  if (parsed.data.domain === "SQRLCodeSignatureErrorDomain") return "signature";
  const message = parsed.data.message ?? "";
  // Squirrel.Mac's ElectronSquirrelPreventDowngrades refusal for an older bundle.
  if (
    message.includes("ElectronSquirrelPreventDowngrades") &&
    message.includes("appears to be a downgrade")
  )
    return "downgrade";
  return "other";
}

/**
 * Checks on its own; downloads and restarts only when the person asks.
 * Downloads stay local until an explicit restart-to-update handoff succeeds, so
 * plain quits never install, newer releases can supersede a stale download, and
 * channel switching stays available until shutdown begins.
 */
export class DesktopUpdater {
  readonly #enabled: boolean;
  readonly #log: ShutdownLog;
  readonly #listeners = new Set<(state: DesktopUpdateState) => void>();
  #state: DesktopUpdateState;
  #operation: Promise<void> | null = null;
  #stopped = false;
  #lastCheckAt: number | null = null;
  #reservation: { owner: "local" | "remote"; done: Promise<void>; release(): void } | null = null;
  /** The zip MacUpdater's loopback server currently holds ready to hand to Squirrel. */
  #downloaded: { readonly channel: DesktopUpdateChannel; readonly version: string } | null = null;
  readonly #preference: {
    channel: DesktopUpdateChannel;
    save(channel: DesktopUpdateChannel): Promise<void>;
  };

  constructor(options: {
    readonly updates: Pick<DesktopUpdates, "owner" | "repo" | "host"> | undefined;
    readonly preference?: {
      channel: DesktopUpdateChannel;
      save(channel: DesktopUpdateChannel): Promise<void>;
    };
    readonly onFailure?: (failure: {
      readonly reason: "downgrade" | "other" | "signature";
      readonly phase: "check" | "download";
    }) => void;
    readonly log: ShutdownLog;
  }) {
    this.#log = options.log;
    this.#preference = options.preference ?? { channel: "stable", save: async () => undefined };
    this.#enabled =
      app.isPackaged &&
      process.platform === "darwin" &&
      process.arch === "arm64" &&
      options.updates !== undefined &&
      app.isInApplicationsFolder();
    this.#state = {
      status: this.#enabled ? "idle" : "unavailable",
      channel: this.#preference.channel,
      latestVersion: null,
      currentVersion: app.getVersion(),
      availableVersion: null,
      downloadPercent: null,
      failed: null,
    };
    if (!this.#enabled || !options.updates) return;
    // The provider and cache name come from the staged app-update.yml.
    // Suppress library logs: they include URLs, local paths and staging identifiers.
    autoUpdater.logger = null;
    this.#applyChannel();
    autoUpdater.autoDownload = false;
    // Keep Squirrel.Mac unarmed until clean shutdown succeeds inside quitAndInstall(),
    // so ordinary quits never install and failed shutdowns can relaunch without racing ShipIt.
    autoUpdater.autoInstallOnAppQuit = false;
    // Every check, download and native failure passes through here exactly once.
    autoUpdater.on("error", (error: unknown) => {
      const reason = updateFailureReason(error);
      const phase =
        this.#state.status === "downloading" || this.#state.status === "downloaded"
          ? "download"
          : "check";
      this.#log("desktop.update.failed", { reason });
      options.onFailure?.({ reason, phase });
    });
    autoUpdater.on("download-progress", (progress: { readonly percent: number }) => {
      if (this.#state.status !== "downloading") return;
      const percent = Math.min(100, Math.max(0, Math.floor(progress.percent)));
      if (percent !== this.#state.downloadPercent) this.#set({ downloadPercent: percent });
    });
    autoUpdater.on("update-downloaded", () => {
      if (this.#state.status !== "downloading") return;
      this.#markDownloaded();
    });
  }

  state(): DesktopUpdateState {
    return this.#state;
  }

  subscribe(listener: (state: DesktopUpdateState) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Background checks omit `checking`, and a failed one keeps the last state. */
  start(signal: AbortSignal): void {
    if (!this.#enabled || signal.aborted) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waiting: Promise<void> | null = null;
    const untilStale = () => {
      if (this.#lastCheckAt === null) return 0;
      const now = Date.now();
      if (this.#lastCheckAt > now) this.#lastCheckAt = now;
      return desktopUpdateCheckIntervalMs - (now - this.#lastCheckAt);
    };
    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(tick, delay);
    };
    const tick = () => {
      if (signal.aborted) return;
      const remaining = untilStale();
      if (remaining > 0) {
        schedule(remaining);
        return;
      }
      const busy = this.#reservation?.done ?? this.#operation;
      if (busy) {
        clearTimeout(timer);
        if (waiting === busy) return;
        waiting = busy;
        void busy.then(() => {
          if (signal.aborted || waiting !== busy) return;
          waiting = null;
          // A manual check waiting on the same reservation may satisfy this one.
          schedule(0);
        });
        return;
      }
      schedule(desktopUpdateCheckIntervalMs);
      if (this.#checkable()) void this.#check(false);
    };
    schedule(desktopUpdateFirstCheckMs);
    const resume = () => {
      if (untilStale() <= 0) tick();
    };
    powerMonitor.on("resume", resume);
    signal.addEventListener(
      "abort",
      () => {
        this.#stopped = true;
        clearTimeout(timer);
        powerMonitor.off("resume", resume);
      },
      { once: true },
    );
  }

  /** The person's check: always a fresh one, after any background check finishes. */
  async #requestedCheck(): Promise<DesktopUpdateState> {
    while (this.#operation) await this.#operation;
    if (this.#enabled && this.#checkable()) await this.#check(true);
    return this.#state;
  }

  /** Downloads the version on offer, or retries its failed download. */
  async #download(): Promise<void> {
    // A check in flight may replace the offer.
    while (this.#operation) await this.#operation;
    const { status, failed } = this.#state;
    if (this.#stopped || !(status === "available" || (status === "error" && failed === "download")))
      return;
    this.#downloaded = null;
    this.#log("desktop.update.downloading", {});
    this.#set({ status: "downloading", downloadPercent: 0, failed: null });
    await this.#exclusive(async () => {
      try {
        await autoUpdater.downloadUpdate();
        if (this.#state.status === "downloading") this.#markDownloaded();
      } catch {
        if (this.#state.status === "downloading") this.#failDownload();
      }
    });
  }

  /** Wait out an active check before changing the provider or its saved offer. */
  async #setChannel(value: DesktopUpdateChannel): Promise<DesktopUpdateState> {
    const channel = DesktopUpdateChannelSchema.parse(value);
    const assertSwitchable = () => {
      if (this.#state.status === "downloading")
        throw new Error("Wait for the current download to finish before changing update channel.");
      if (this.#stopped) throw new Error("The app is shutting down.");
    };
    assertSwitchable();
    while (this.#operation) await this.#operation;
    assertSwitchable();
    await this.#exclusive(async () => {
      this.#set({
        status: this.#enabled ? "checking" : "unavailable",
        availableVersion: null,
        latestVersion: null,
        downloadPercent: null,
        failed: null,
      });
      try {
        await this.#preference.save(channel);
      } catch {
        this.#set({ status: this.#enabled ? "error" : "unavailable", failed: "check" });
        throw new Error("Couldn't save update channel.");
      }
      this.#set({ channel });
      if (this.#enabled) await this.#performCheck(true);
    });
    return this.#state;
  }

  check(): Promise<DesktopUpdateState> {
    return this.#reserve("local", () => this.#requestedCheck());
  }

  setChannel(channel: DesktopUpdateChannel): Promise<DesktopUpdateState> {
    if (this.#state.status === "downloading")
      return Promise.reject(
        new Error("Wait for the current download to finish before changing update channel."),
      );
    return this.#reserve("local", () => this.#setChannel(channel));
  }

  async download(): Promise<void> {
    await this.#reserve("local", async () => {
      if (!this.#state.availableVersion) return;
      await this.#download();
    });
  }

  restart(install: () => Promise<void>): Promise<void> {
    return this.#reserve("local", () => this.#restart(install));
  }

  remoteAction<T>(run: (action: DesktopUpdateAction) => Promise<T>): Promise<T> {
    return this.#reserve("remote", () =>
      run({
        check: () => this.#requestedCheck(),
        setChannel: (channel) => this.#setChannel(channel),
        download: async (target) => {
          if (this.#state.availableVersion !== target)
            throw new Error("The desktop update offer changed.");
          if (this.#state.status === "downloaded") return;
          await this.#download();
          if (this.state().status !== "downloaded")
            throw new Error("The desktop update could not be downloaded.");
        },
        restart: (install) => this.#restart(install),
      }),
    );
  }

  async #restart(install: () => Promise<void>): Promise<void> {
    if (this.#state.status !== "downloaded")
      throw new Error("The desktop update is no longer ready.");
    await install();
  }

  #reservedRemotely(): boolean {
    return this.#reservation?.owner === "remote";
  }

  async #reserve<T>(owner: "local" | "remote", run: () => Promise<T>): Promise<T> {
    if (this.#reservedRemotely()) throw new Error("A remote desktop update is in progress.");
    while (this.#reservation) {
      if (owner === "remote") throw new Error("A local desktop update action is in progress.");
      await this.#reservation.done;
      if (this.#reservedRemotely()) throw new Error("A remote desktop update is in progress.");
    }
    let release!: () => void;
    const reservation = {
      owner,
      done: new Promise<void>((resolve) => {
        release = resolve;
      }),
      release: () => release(),
    };
    this.#reservation = reservation;
    // Local checks retain their existing progress notifications.
    if (owner === "remote") this.#set({ reservedBy: owner });
    try {
      return await run();
    } finally {
      if (this.#reservation === reservation) {
        this.#reservation = null;
        if (owner === "remote") this.#set({ reservedBy: null });
        reservation.release();
      }
    }
  }

  #applyChannel(): void {
    autoUpdater.channel = this.#state.channel === "stable" ? "latest" : "insider";
    autoUpdater.allowPrerelease = this.#state.channel === "beta";
    // The channel setter enables downgrades; this must come last.
    autoUpdater.allowDowngrade = false;
  }

  #checkable(): boolean {
    return !this.#stopped && this.#state.status !== "downloading";
  }

  async #check(manual: boolean): Promise<void> {
    await this.#exclusive(() => this.#performCheck(manual));
  }

  async #performCheck(manual: boolean): Promise<void> {
    this.#lastCheckAt = Date.now();
    const downloadedForChannel =
      this.#downloaded?.channel === this.#state.channel ? this.#downloaded.version : null;
    if (manual)
      this.#set({ status: "checking", availableVersion: null, latestVersion: null, failed: null });
    this.#log("desktop.update.checking", {});
    this.#applyChannel();
    try {
      const result = await autoUpdater.checkForUpdates();
      const latestVersion = result?.updateInfo.version ?? null;
      if (result?.isUpdateAvailable) {
        if (downloadedForChannel && latestVersion === downloadedForChannel) {
          this.#set({
            status: "downloaded",
            availableVersion: downloadedForChannel,
            latestVersion,
            failed: null,
          });
        } else {
          this.#log("desktop.update.available", {});
          this.#set({
            status: "available",
            availableVersion: latestVersion,
            latestVersion,
            failed: null,
          });
        }
      } else {
        this.#log("desktop.update.not-available", {});
        this.#set({
          // With downgrades disabled, an unavailable unequal version is older.
          status:
            latestVersion && latestVersion !== this.#state.currentVersion ? "ahead" : "up-to-date",
          availableVersion: null,
          latestVersion,
          failed: null,
        });
      }
    } catch {
      if (manual) {
        // Keep an already-downloaded update ready on the same channel if a check fails offline.
        if (downloadedForChannel) {
          this.#set({
            status: "downloaded",
            availableVersion: downloadedForChannel,
            latestVersion: downloadedForChannel,
            failed: null,
          });
        } else {
          // A background failure keeps what the person last saw.
          this.#set({
            status: "error",
            availableVersion: null,
            latestVersion: null,
            failed: "check",
          });
        }
      }
    }
  }

  #markDownloaded(): void {
    const version = this.#state.availableVersion;
    if (version) this.#downloaded = { channel: this.#state.channel, version };
    this.#log("desktop.update.downloaded", {});
    this.#set({ status: "downloaded", downloadPercent: null, failed: null });
  }

  async #exclusive(run: () => Promise<void>): Promise<void> {
    let release!: () => void;
    // Reserve before publishing state: a subscriber may request another action.
    this.#operation = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await run();
    } finally {
      this.#operation = null;
      release();
    }
  }

  #failDownload(): void {
    this.#set({ status: "error", downloadPercent: null, failed: "download" });
  }

  #set(change: Partial<DesktopUpdateState>): void {
    this.#state = { ...this.#state, ...change };
    for (const listener of this.#listeners) listener(this.#state);
  }
}
