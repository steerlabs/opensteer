import { readFile, rm } from "node:fs/promises";
import type { DesktopUpdateState } from "@opensteer/protocol/desktop";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { z } from "zod";
import type { ShutdownLog } from "./desktop-shutdown.js";

export const backgroundUpdateRecheckMs = 15 * 60_000;
/** An urgent update on a visible window looks for the person to step away this often. */
export const urgentUpdateRecheckMs = 60_000;
export const hiddenRelaunchFreshMs = 5 * 60_000;
/**
 * Quiet jobs and agent-started servers hold a background update for at most three days from when
 * an update is first downloaded. Kept equal to Linux's `RESTART_WAITS = 3 * 24 * 3600`. What ended
 * here and the Home has yet to acknowledge holds it for longer.
 */
export const backgroundUpdateWaitMs = 3 * 24 * 60 * 60_000;
/** After `backgroundUpdateWaitMs`, wait up to this long for a moment with no active job running. */
export const backgroundUpdateJobGraceMs = 4 * 60 * 60_000;

/**
 * Squirrel installs a staged update on quit, and the person rarely quits now.
 * A staged update waits for work to finish and the window to hide. When the
 * main computer refuses this version, an open window is no reason to wait, but
 * a person at the keyboard still is: it installs once they step away.
 * A remote update installs itself through the Host's own path.
 */
export function backgroundUpdateDue(input: {
  readonly state: Pick<
    DesktopUpdateState,
    "availableVersion" | "notAppliedVersion" | "reservedBy" | "status"
  >;
  readonly windowVisible: boolean;
  readonly urgent?: boolean;
  /** No keyboard or mouse input for a while; unknown is not away. */
  readonly personAway?: boolean;
  readonly activeWork: boolean;
  readonly stopping: boolean;
}): boolean {
  return (
    input.state.status === "downloaded" &&
    input.state.reservedBy !== "remote" &&
    input.state.notAppliedVersion !== input.state.availableVersion &&
    (!input.windowVisible || (input.urgent === true && input.personAway === true)) &&
    !input.activeWork &&
    !input.stopping
  );
}

export interface DesktopBackgroundUpdateOptions {
  readonly updater: {
    state(): DesktopUpdateState;
    subscribe(listener: (state: DesktopUpdateState) => void): () => void;
    restart(install: () => Promise<void>): Promise<void>;
  };
  /**
   * Prepares the update and hands off to the updater. `stillDue` is asked once more, as late as
   * the handoff can ask it; the install goes ahead only if it answers true.
   */
  readonly install: (
    stillDue: () => Promise<boolean>,
    allowBackground?: "none" | "quiet" | "any" | "refused",
  ) => Promise<void>;
  readonly windowVisible: () => boolean;
  readonly urgent?: () => boolean;
  /** No keyboard or mouse input on this computer for a while. */
  readonly personAway?: () => boolean;
  /** True only when nothing can be using this Mac; unknown is not idle. */
  readonly idle: () => Promise<boolean>;
  readonly stopping: () => boolean;
  readonly log: ShutdownLog;
  readonly recheckMs?: number;
  /** Persists when a waiting update was first downloaded so the 3-day limit survives restarts. */
  readonly readySincePath?: string;
}

export class DesktopBackgroundUpdate {
  readonly #options: DesktopBackgroundUpdateOptions;
  #checking: Promise<void> | null = null;
  #again = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** An install that got as far as preparing waits its turn, whatever else asks for a look. */
  #deferred = false;
  #stopped = false;
  #readySince: z.infer<typeof ReadySinceSchema> | null = null;
  #readySinceLoaded = false;

  constructor(options: DesktopBackgroundUpdateOptions) {
    this.#options = options;
  }

  start(signal: AbortSignal): void {
    const detach = this.#options.updater.subscribe((next) => {
      if (noUpdateWaiting(next.status)) this.#deferred = false;
      this.evaluate();
    });
    signal.addEventListener(
      "abort",
      () => {
        this.#stopped = true;
        clearTimeout(this.#timer);
        detach();
      },
      { once: true },
    );
    this.evaluate();
  }

  /** Looks again now: the window hid, work on this Mac finished, or an update staged. */
  evaluate(): void {
    if (this.#stopped || this.#deferred) return;
    if (this.#checking) {
      this.#again = true;
      return;
    }
    this.#checking = this.#evaluate().finally(() => {
      this.#checking = null;
      if (this.#again) {
        this.#again = false;
        this.evaluate();
      }
    });
  }

  #due(idle: boolean, personAway = this.#options.personAway?.() ?? false): boolean {
    return backgroundUpdateDue({
      state: this.#options.updater.state(),
      windowVisible: this.#options.windowVisible(),
      urgent: this.#options.urgent?.() ?? false,
      personAway,
      activeWork: !idle,
      stopping: this.#options.stopping() || this.#stopped,
    });
  }

  #recheck(delayMs: number): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#deferred = false;
      this.evaluate();
    }, delayMs);
    this.#timer.unref?.();
  }

  async #idleNow(): Promise<boolean> {
    return this.#due(await this.#options.idle().catch(() => false));
  }

  async #syncReadySince(): Promise<void> {
    const filePath = this.#options.readySincePath;
    if (!this.#readySinceLoaded) {
      this.#readySinceLoaded = true;
      const text = filePath ? await readFile(filePath, "utf8").catch(() => null) : null;
      if (text !== null) {
        try {
          const parsed = ReadySinceSchema.safeParse(JSON.parse(text));
          if (parsed.success) this.#readySince = parsed.data;
        } catch {
          // Ignore a corrupt marker; the next downloaded update overwrites it.
        }
      }
    }
    if (this.#stopped) return;
    const state = this.#options.updater.state();
    const now = Date.now();
    if (
      this.#readySince &&
      (noUpdateWaiting(state.status) || this.#readySince.fromVersion !== state.currentVersion)
    ) {
      this.#readySince = null;
      if (filePath) await rm(filePath, { force: true }).catch(() => undefined);
    }
    if (state.status !== "downloaded" || (this.#readySince && this.#readySince.at <= now)) return;
    this.#readySince = { at: now, fromVersion: state.currentVersion };
    if (filePath)
      await replacePrivateFileAtomically(filePath, `${JSON.stringify(this.#readySince)}\n`).catch(
        () => undefined,
      );
  }

  #holdBackground(): "none" | "quiet" | "any" | "refused" {
    if (this.#options.urgent?.() === true) return "refused";
    const waitedMs = this.#readySince ? Date.now() - this.#readySince.at : 0;
    if (waitedMs >= backgroundUpdateWaitMs + backgroundUpdateJobGraceMs) return "any";
    return waitedMs >= backgroundUpdateWaitMs ? "quiet" : "none";
  }

  async #evaluate(): Promise<void> {
    clearTimeout(this.#timer);
    await this.#syncReadySince();
    // What follows reads everything fresh, so it also answers a look asked for meanwhile.
    this.#again = false;
    if (!this.#due(true)) {
      // Nothing announces that the person stepped away, so an urgent update asks again soon.
      if (this.#due(true, true)) this.#recheck(urgentUpdateRecheckMs);
      return;
    }
    let installed = false;
    let attempted = false;
    if (await this.#idleNow()) {
      attempted = true;
      this.#options.log("desktop.update.background-install", {});
      installed = await this.#options.updater
        .restart(() => this.#options.install(() => this.#idleNow(), this.#holdBackground()))
        .then(
          () => true,
          () => {
            this.#options.log("desktop.update.background-install-deferred", {});
            return false;
          },
        );
    }
    // Nothing announces that a task on a Home finished, so a staged update
    // waiting on work looks again later rather than never.
    if (!installed && this.#due(true, true)) {
      this.#deferred = attempted;
      this.#recheck(this.#options.recheckMs ?? backgroundUpdateRecheckMs);
    }
  }
}

const HiddenRelaunchSchema = z.object({ at: z.number() });
const ReadySinceSchema = z.object({ at: z.number(), fromVersion: z.string().min(1) });
const noUpdateWaiting = (status: DesktopUpdateState["status"]) =>
  status === "up-to-date" || status === "ahead" || status === "unavailable";

/** Written just before an update hands off, so the new version comes back as it was left. */
export async function rememberHiddenRelaunch(filePath: string, now = Date.now()): Promise<void> {
  await replacePrivateFileAtomically(filePath, `${JSON.stringify({ at: now })}\n`);
}

/** One use: a marker left by an install that never relaunched expires. */
export async function takeHiddenRelaunch(filePath: string, now = Date.now()): Promise<boolean> {
  const text = await readFile(filePath, "utf8").catch(() => null);
  if (text === null) return false;
  await rm(filePath, { force: true });
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  const parsed = HiddenRelaunchSchema.safeParse(value);
  return parsed.success && now >= parsed.data.at && now - parsed.data.at <= hiddenRelaunchFreshMs;
}
