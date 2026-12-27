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
  #earlyQuestion: Promise<void> | null = null;
  #mode: { quitCompletely(): Promise<boolean> } | null = null;

  constructor(options: {
    readonly shutdown: {
      readonly requested: boolean;
      readonly signal: AbortSignal;
      request(reason: string): void;
    };
    readonly log: ShutdownLog;
    readonly confirm: (confirmation: QuitConfirmation, signal: AbortSignal) => Promise<boolean>;
  }) {
    this.#shutdown = options.shutdown;
    this.#log = options.log;
    this.#confirm = options.confirm;
  }

  readonly quit = async (): Promise<void> => {
    if (this.#shutdown.requested) return;
    // The menu bar can become ready while the first question is still open.
    if (this.#earlyQuestion) return this.#earlyQuestion;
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
      if (confirmation) {
        this.#earlyQuestion = this.#confirm(confirmation, this.#shutdown.signal)
          .then((accepted) => {
            if (accepted && !this.#shutdown.requested) this.#shutdown.request("quit-completely");
          })
          .catch(() => undefined)
          .finally(() => {
            this.#earlyQuestion = null;
          });
        return this.#earlyQuestion;
      }
    } catch (error) {
      this.#log("desktop.quit-completely.failed", {
        message: error instanceof Error ? error.message : "failed",
      });
    }
  };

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
