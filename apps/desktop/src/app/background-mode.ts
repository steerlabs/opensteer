import { readFile } from "node:fs/promises";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { menuBarWords } from "@opensteer/client/computers";
import type { ActivitySnapshot } from "./desktop-activity.js";
import type { ShutdownLog } from "./desktop-shutdown.js";

export const backgroundNoticeTitle = "Opensteer is still running";
export const backgroundNoticeBody = "Use Quit to stop Opensteer.";
/** Electron ignores a Dock hide this soon after a show. */
export const dockHideRetryMs = 1_100;

export interface QuitConfirmation {
  readonly message: string;
  readonly detail: string;
}

/**
 * Quit Opensteer's question, or null when this Mac works for no Home and
 * nothing could be using it: then there is nothing a quit would stop.
 */
export function quitCompletelyConfirmation(work: ActivitySnapshot): QuitConfirmation | null {
  if (!work.hostsHome && !work.deviceHomes.length && work.known && !work.lines.length) return null;
  return {
    message: menuBarWords("menubar.quit.title"),
    detail: menuBarWords(
      work.hostsHome
        ? "menubar.quit.bodyHome"
        : work.known
          ? "menubar.quit.body"
          : "menubar.quit.bodyUnknown",
    ),
  };
}

export interface DesktopBackgroundModeOptions {
  readonly shutdown: {
    readonly requested: boolean;
    readonly signal: AbortSignal;
    request(reason: string): void;
  };
  /** macOS only: the app leaves the Dock and the app switcher while no window shows. */
  readonly dock?: { hide(): void; show(): Promise<void> | void; isVisible(): boolean };
  readonly notice: {
    seen(): Promise<boolean>;
    markSeen(): Promise<void>;
    show(): void;
  };
  readonly work: () => Promise<ActivitySnapshot>;
  /** Closes the question unanswered when `signal` aborts. */
  readonly confirm: (confirmation: QuitConfirmation, signal: AbortSignal) => Promise<boolean>;
  readonly log: ShutdownLog;
  readonly schedule?: (run: () => void, delayMs: number) => () => void;
}

/** Closing the window leaves the app running. System shutdown bypasses the Quit question. */
export class DesktopBackgroundMode {
  readonly #options: DesktopBackgroundModeOptions;
  readonly #schedule: NonNullable<DesktopBackgroundModeOptions["schedule"]>;
  #confirming: Promise<boolean> | null = null;
  #explained: Promise<void> | null = null;
  #outOfSight = false;
  #cancelDockRetry: () => void = () => undefined;

  constructor(options: DesktopBackgroundModeOptions) {
    this.#options = options;
    this.#schedule =
      options.schedule ??
      ((run, delayMs) => {
        const timer = setTimeout(run, delayMs);
        timer.unref?.();
        return () => clearTimeout(timer);
      });
  }

  windowClosed(): void {
    if (this.#options.shutdown.requested) return;
    this.windowVisibility(false);
    this.#options.log("desktop.background.entered", {});
    if (this.#explained) return;
    this.#explained = this.#explainOnce().catch((error: unknown) => {
      this.#explained = null;
      this.#options.log("desktop.background.notice-failed", {
        message: error instanceof Error ? error.message : "failed",
      });
    });
  }

  /**
   * The one Dock path: shown, hidden, minimised and restored all come here. A
   * hide Electron ignored because it followed a show too closely is tried
   * again while the window is still out of sight.
   */
  windowVisibility(visible: boolean): void {
    const dock = this.#options.dock;
    this.#outOfSight = !visible;
    this.#cancelDockRetry();
    if (!dock || this.#options.shutdown.requested) return;
    if (visible) {
      void Promise.resolve(dock.show()).catch(() => undefined);
      return;
    }
    dock.hide();
    this.#cancelDockRetry = this.#schedule(() => {
      if (this.#outOfSight && !this.#options.shutdown.requested && dock.isVisible()) dock.hide();
    }, dockHideRetryMs);
  }

  /** Resolves true when the full shutdown was asked for. Rejects when it couldn't ask the person. */
  quitCompletely(): Promise<boolean> {
    this.#confirming ??= this.#quitCompletely().finally(() => {
      this.#confirming = null;
    });
    return this.#confirming;
  }

  async #quitCompletely(): Promise<boolean> {
    const { shutdown } = this.#options;
    if (shutdown.requested) return true;
    // An inventory that cannot be read is unknown, and the question still asks.
    const work = await this.#options.work().catch((): ActivitySnapshot => ({
      known: false,
      hostsHome: false,
      deviceHomes: [],
      lines: [],
    }));
    if (shutdown.requested) return true;
    const confirmation = quitCompletelyConfirmation(work);
    if (confirmation) {
      const confirmed = await this.#options
        .confirm(confirmation, shutdown.signal)
        .catch((error: unknown) => {
          // A question the shutdown dismissed is answered by the shutdown.
          if (shutdown.requested) return true;
          throw error;
        });
      if (shutdown.requested) return true;
      if (!confirmed) {
        this.#options.log("desktop.background.quit-cancelled", {});
        return false;
      }
    }
    shutdown.request("quit-completely");
    return true;
  }

  async #explainOnce(): Promise<void> {
    if ((await this.#options.notice.seen()) || this.#options.shutdown.requested) return;
    this.#options.notice.show();
    await this.#options.notice.markSeen();
  }
}

export function backgroundNoticeFileStore(
  filePath: string,
): Pick<DesktopBackgroundModeOptions["notice"], "markSeen" | "seen"> {
  return {
    seen: async () => (await readFile(filePath, "utf8").catch(() => null)) !== null,
    markSeen: () => replacePrivateFileAtomically(filePath, `${JSON.stringify({ seen: true })}\n`),
  };
}
