import { quitCompletelyConfirmation, type QuitConfirmation } from "./background-mode.js";
import type { ShutdownLog } from "./desktop-shutdown.js";

/** All user-initiated Quit commands, including the app menu during startup. */
export class DesktopQuitRouting {
  readonly #shutdown: {
    readonly requested: boolean;
    readonly signal: AbortSignal;
    request(reason: string): void;
  };
  readonly #log: ShutdownLog;
  readonly #confirm: (confirmation: QuitConfirmation, signal: AbortSignal) => Promise<boolean>;
  readonly #tellFailed: () => Promise<unknown>;
  #quitting: Promise<void> | null = null;
  #mode: { quitCompletely(): Promise<boolean> } | null = null;

  constructor(options: {
    readonly shutdown: {
      readonly requested: boolean;
      readonly signal: AbortSignal;
      request(reason: string): void;
    };
    readonly log: ShutdownLog;
    readonly confirm: (confirmation: QuitConfirmation, signal: AbortSignal) => Promise<boolean>;
    /** Says that Opensteer didn't quit and is still running. */
    readonly tellFailed: () => Promise<unknown>;
  }) {
    this.#shutdown = options.shutdown;
    this.#log = options.log;
    this.#confirm = options.confirm;
    this.#tellFailed = options.tellFailed;
  }

  /** For a menu item or a key. `quitSettled` logs and tells what goes wrong, and never rejects. */
  readonly quit = (): void => {
    void this.quitSettled();
  };

  /** The same for a caller that waits for the answer. A second Quit joins the first question. */
  readonly quitSettled = (): Promise<void> => {
    this.#quitting ??= this.#quit().finally(() => {
      this.#quitting = null;
    });
    return this.#quitting;
  };

  async #quit(): Promise<void> {
    if (this.#shutdown.requested) return;
    try {
      if (this.#mode) {
        await this.#mode.quitCompletely();
        return;
      }
      const confirmation = quitCompletelyConfirmation({
        known: false,
        hostsHome: false,
        deviceHomes: [],
        lines: [],
      });
      const accepted =
        confirmation === null || (await this.#confirm(confirmation, this.#shutdown.signal));
      if (accepted && !this.#shutdown.requested) this.#shutdown.request("quit-completely");
    } catch (error) {
      // A question the shutdown dismissed is answered by the shutdown.
      if (this.#shutdown.requested) return;
      this.#failed("desktop.quit-completely.failed", error);
      // Not waited for: while this message is open, the next Quit has to work.
      void this.#tellFailed().catch((untold: unknown) => {
        if (!this.#shutdown.requested)
          this.#failed("desktop.quit-completely.failure-untold", untold);
      });
    }
  }

  #failed(event: string, error: unknown): void {
    this.#log(event, { message: error instanceof Error ? error.message : "failed" });
  }

  attach(mode: { quitCompletely(): Promise<boolean> }): void {
    this.#mode = mode;
  }

  installAtReady(
    application: { once(event: "ready", listener: () => void): unknown },
    install: (quit: () => void) => void,
  ): void {
    application.once("ready", () => install(this.quit));
  }
}
