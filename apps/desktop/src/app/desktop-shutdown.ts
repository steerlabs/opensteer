import { withTimeout } from "@opensteer/shared/withTimeout";
import type { App, PowerMonitor } from "electron";

export const desktopShutdownTimeoutMs = 30_000;
/** Separate budget for the updater to start its installer and exit after clean shutdown. */
export const desktopUpdateHandoffTimeoutMs = 90_000;

export interface DesktopUpdateHandoffControls {
  /** Called once the installer has started; relaunching after this races it. */
  markArmed(): void;
  /** Extends the handoff deadline for slower system package installs (such as Linux `.deb` polkit/dpkg). */
  extendHandoff?(timeoutMs: number): void;
}
/**
 * An installer that already waits for this app to exit, as Squirrel.Mac's does once the update is
 * prepared: every exit installs it, whether or not the shutdown got as far as the handoff.
 */
export interface DesktopWaitingInstaller {
  /** Takes the update back: the system is ending the session. Runs right before the exit. */
  cancel(): void;
  /**
   * Has the app come back once this process and the installer are gone. The updater's own quit
   * asks the installer for that too, but not every exit is one and not every install succeeds.
   * Asked again, it changes nothing.
   */
  reopen(): void;
}
export type ShutdownLog = (
  event: string,
  fields: Readonly<Record<string, string | number | boolean>>,
) => void;

export interface DesktopShutdownStep {
  readonly component: string;
  readonly step: string;
  readonly order: number;
  readonly timeoutMs: number;
  stop(signal: AbortSignal): Promise<void> | void;
}

/** One irreversible quit transition, installed before startup can launch children. */
export class DesktopShutdown {
  readonly #application: Pick<App, "on" | "once" | "exit">;
  readonly #log: ShutdownLog;
  readonly #steps: DesktopShutdownStep[] = [];
  readonly #startup = new AbortController();
  #stopping = false;
  /** Until then nothing is cut short: every limit of the quit counts from here at the earliest. */
  #heldUntil = 0;
  #limitsMoved: (() => void)[] = [];
  #installing = false;
  #cancelUnarmedHandoff: (() => void) | undefined;
  #recoverUpdate: (() => void) | undefined;
  #updateRejected: ((error: Error) => void) | undefined;
  /** The system is ending this session: nothing hands off to an updater or relaunches. */
  #systemTerminating = false;
  /**
   * Every step finished, or an updater took over the exit (the app it relaunches is this
   * process's child): nothing left running is for `beforeExit` to stop.
   */
  #settled = false;

  constructor(options: {
    readonly application: Pick<App, "on" | "once" | "exit">;
    readonly power: Pick<PowerMonitor, "on">;
    readonly log: ShutdownLog;
    readonly hideWindow?: () => void;
    /**
     * Runs synchronously as the process exits, however it exits, told whether this quit settled
     * (`settled`). For what must happen while the process still exists, such as an AppImage's
     * children stopping before its mount goes away.
     */
    readonly beforeExit?: (settled: boolean) => void;
  }) {
    this.#application = options.application;
    this.#log = options.log;
    // Every other step takes away something the page needs, and a person who can
    // see it can act on it. Hidden, not destroyed: `stop-window` still owns that.
    if (options.hideWindow)
      this.#steps.push({
        component: "desktop",
        step: "hide-window",
        order: Number.NEGATIVE_INFINITY,
        timeoutMs: 1_000,
        stop: options.hideWindow,
      });
    options.application.on("before-quit", (event) => {
      if (this.#installing) return;
      event.preventDefault();
      this.request("before-quit");
    });
    options.power.on("shutdown", (event?: { preventDefault(): void }) => {
      event?.preventDefault();
      this.terminate("system-shutdown");
    });
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const end = () => this.terminate(signal);
      process.on(signal, end);
      // Electron takes both signals for itself while it starts, and then treats them as a person's
      // Quit. Listened for anew once it is ready, they are ours again.
      options.application.once("ready", () => {
        process.off(signal, end);
        process.on(signal, end);
      });
    }
    const beforeExit = options.beforeExit;
    if (beforeExit) process.once("exit", () => beforeExit(this.#settled));
  }

  get requested(): boolean {
    return this.#stopping;
  }

  /** Startup and background admission stop synchronously with the first request. */
  get signal(): AbortSignal {
    return this.#startup.signal;
  }

  add(step: DesktopShutdownStep): void {
    this.signal.throwIfAborted();
    this.#steps.push(step);
  }

  setUpdateRecovery(recover: () => void): void {
    this.#recoverUpdate = recover;
  }

  requestUpdate(
    install: (controls: DesktopUpdateHandoffControls) => void | Promise<void>,
    waiting?: DesktopWaitingInstaller,
  ): Promise<void> {
    if (this.#stopping) return Promise.reject(new Error("The desktop is already shutting down."));
    return new Promise<void>((_resolve, reject) => {
      this.#updateRejected = reject;
      this.#begin("restart-to-update", install, waiting);
    });
  }

  /** Every quit but an explicit update request: none of them installs or relaunches. */
  request(reason: string): void {
    this.#begin(reason, undefined);
  }

  /**
   * Something being stopped may need this long from now to finish what must not
   * be cut short. Called before or during a quit; a quit takes no longer than
   * what is stopped does.
   */
  allowLonger(ms: number): void {
    this.#heldUntil = Math.max(this.#heldUntil, performance.now() + ms);
    for (const moved of this.#limitsMoved) moved();
  }

  /** What is left now of a limit that began at `began`. */
  #leftOf(limitMs: number, began: number): number {
    return Math.max(began, this.#heldUntil) + limitMs - performance.now();
  }

  /** The system is ending this session: quit, and hand nothing off to an updater or relaunch. */
  terminate(reason: string): void {
    this.#systemTerminating = true;
    this.#cancelUnarmedHandoff?.();
    this.request(reason);
  }

  #begin(
    reason: string,
    install: ((controls: DesktopUpdateHandoffControls) => void | Promise<void>) | undefined,
    waiting?: DesktopWaitingInstaller,
  ): void {
    if (this.#stopping) {
      this.#log("desktop.shutdown.request-repeated", { reason });
      return;
    }
    this.#stopping = true;
    const started = performance.now();
    let armed = waiting !== undefined;
    let exited = false;
    this.#log("desktop.shutdown.started", { reason, timeoutMs: desktopShutdownTimeoutMs });
    // app.exit bypasses window beforeunload handlers, including hidden pages.
    // The watchdog also covers a cleanup implementation that fails to settle.
    const exit = (code: number) => {
      if (exited) return;
      exited = true;
      this.#application.exit(code);
    };
    const recoverUpdate = () => {
      if (exited) return;
      this.#updateRejected?.(new Error("The desktop update handoff failed."));
      this.#updateRejected = undefined;
      // Relaunch restores the stopped Personal stack only before an installer is
      // armed; relaunching after that races it, so the app opens once it is done.
      const recover = this.#systemTerminating
        ? () => waiting?.cancel()
        : armed
          ? () => waiting?.reopen()
          : this.#recoverUpdate;
      if (recover) {
        try {
          recover();
        } catch {
          this.#log("desktop.shutdown.update-recovery-failed", {});
        }
      }
      exit(1);
    };
    // Only a requested update relaunches; someone quitting the app expects it to stay closed.
    const exitFailed = () => {
      if (this.#updateRejected) recoverUpdate();
      else exit(1);
    };
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const watch = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(
        () => {
          this.#log("desktop.shutdown.deadline", { elapsedMs: performance.now() - started });
          exitFailed();
        },
        this.#leftOf(desktopShutdownTimeoutMs, started),
      );
    };
    watch();
    this.#startup.abort(new Error("The desktop is quitting."));
    void (async () => {
      let failed = false;
      for (const step of this.#steps.toSorted((a, b) => a.order - b.order)) {
        // Reserve time to dispatch every owner's cancellation and finish exit.
        const began = performance.now();
        const left = () =>
          Math.max(
            1,
            Math.min(
              this.#leftOf(step.timeoutMs, began),
              this.#leftOf(desktopShutdownTimeoutMs, started) - 500,
            ),
          );
        try {
          await runShutdownStep(
            this.#log,
            step.component,
            step.step,
            left(),
            step.stop,
            (extend) => {
              this.#limitsMoved = [watch, () => extend(left())];
              return () => (this.#limitsMoved = [watch]);
            },
          );
        } catch {
          failed = true;
        }
      }
      this.#limitsMoved = [];
      this.#log("desktop.shutdown.finished", { failed, elapsedMs: performance.now() - started });
      if (exited) return;
      this.#settled = !failed;
      if (install && this.#systemTerminating) {
        this.#log("desktop.shutdown.update-skipped", {});
        this.#updateRejected?.(new Error("macOS ended the app before the update could finish."));
        this.#updateRejected = undefined;
        waiting?.cancel();
      } else if (install) {
        clearTimeout(watchdog);
        // A step that had to be forced does not cancel the update: the person asked
        // for it, and the next launch contains whatever outlived its stop before it
        // runs anything. Relaunching the old version instead would only repeat this.
        if (failed) this.#log("desktop.shutdown.update-after-forced-stop", {});
        // Electron closes windows before before-quit. The caller destroys them
        // after cleanup; allow Squirrel's subsequent app.quit through unchanged.
        this.#installing = true;
        this.#settled = true;
        const onHandoffDeadline = () => {
          this.#cancelUnarmedHandoff = undefined;
          this.#log("desktop.shutdown.handoff-deadline", {
            elapsedMs: performance.now() - started,
          });
          exitFailed();
        };
        let handoffWatchdog = setTimeout(onHandoffDeadline, desktopUpdateHandoffTimeoutMs);
        this.#cancelUnarmedHandoff = () => {
          if (armed && !waiting) return;
          this.#cancelUnarmedHandoff = undefined;
          clearTimeout(handoffWatchdog);
          this.#log("desktop.shutdown.update-skipped", {});
          this.#updateRejected?.(new Error("macOS ended the app before the update could finish."));
          this.#updateRejected = undefined;
          waiting?.cancel();
          exit(0);
        };
        const failHandoff = () => {
          this.#cancelUnarmedHandoff = undefined;
          this.#log("desktop.shutdown.update-handoff-failed", {});
          clearTimeout(handoffWatchdog);
          exitFailed();
        };
        try {
          waiting?.reopen();
          const handoff = install({
            markArmed: () => {
              armed = true;
              this.#cancelUnarmedHandoff = undefined;
            },
            extendHandoff: (timeoutMs: number) => {
              if (exited) return;
              clearTimeout(handoffWatchdog);
              handoffWatchdog = setTimeout(
                onHandoffDeadline,
                Math.max(desktopUpdateHandoffTimeoutMs, timeoutMs),
              );
            },
          });
          if (handoff && typeof handoff.then === "function") {
            void handoff.then(undefined, failHandoff);
          }
          return;
        } catch {
          failHandoff();
          return;
        }
      }
      clearTimeout(watchdog);
      exit(failed ? 1 : 0);
    })();
  }
}

export async function runShutdownStep<T>(
  log: ShutdownLog,
  component: string,
  step: string,
  timeoutMs: number,
  stop: (signal: AbortSignal) => Promise<T> | T,
  refreshOn?: (refresh: (remainingMs?: number) => void) => () => void,
): Promise<T> {
  const started = performance.now();
  const controller = new AbortController();
  log("desktop.shutdown.step.started", { component, step, timeoutMs });
  try {
    const result = await withTimeout(
      Promise.resolve().then(() => stop(controller.signal)),
      timeoutMs,
      {
        ...(refreshOn ? { refreshOn } : {}),
        timeoutError: () => {
          const error = new Error(`${component}: ${step} exceeded ${Math.round(timeoutMs)}ms.`);
          controller.abort(error);
          return error;
        },
      },
    );
    log("desktop.shutdown.step.finished", {
      component,
      step,
      elapsedMs: performance.now() - started,
    });
    return result;
  } catch (error) {
    logShutdownError(log, component, step, error, performance.now() - started);
    throw error;
  }
}

/** Emit each cause separately so AggregateError never hides the failing owner. */
export function logShutdownError(
  log: ShutdownLog,
  component: string,
  step: string,
  error: unknown,
  elapsedMs = 0,
): void {
  const seen = new Set<unknown>();
  const visit = (value: unknown, chain: string) => {
    if (seen.has(value)) return;
    seen.add(value);
    const message = (value instanceof Error ? (value.stack ?? value.message) : String(value))
      .replace(/Bearer\s+[^\s]+/giu, "Bearer [redacted]")
      .replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s/]+@/giu, "$1[redacted]@")
      .replace(/(password|secret)=([^\s&]+)/giu, "$1=[redacted]")
      .replace(/os_secret_[A-Za-z0-9_-]+/gu, "os_secret_[redacted]")
      .replace(/((?:tunnel[_ -]?token|token)\s*[:=]\s*)[^\s,}]+/giu, "$1[redacted]");
    log("desktop.shutdown.step.failed", { component, step, chain, elapsedMs, message });
    if (value instanceof AggregateError) {
      value.errors.forEach((cause: unknown, index: number) =>
        visit(cause, `${chain}.errors[${index}]`),
      );
    }
    if (value instanceof Error && value.cause !== undefined) visit(value.cause, `${chain}.cause`);
  };
  visit(error, "error");
}
