import {
  macPermissionKeys,
  type DevicePermissionKey,
  type DevicePermissionState,
  type MacPermission,
} from "@opensteer/core";
import type {
  DesktopPermissionGuide,
  DesktopPermissionGuideStep,
} from "@opensteer/protocol/desktop";
import type { DevicePermissions } from "./device-permissions.js";
import {
  settingsAlert,
  settingsQuestion,
  type SystemSettingsView,
  type SystemSettingsWatch,
  type WatchSystemSettings,
} from "./system-settings.js";

/** How often a permission is read while the person is turning it on, and once they have paused. */
const lookMs = 700;
const slowLookMs = 3_000;
const pausedAfterMs = 120_000;
/** System Settings takes this long to be on the page a link opened. */
const pageMs = 600;
/** Long enough to read that it is on, before the next one. */
const doneMs = 1_250;
/** Between two of macOS's sheets there is a moment with none. */
const sheetGapMs = 1_000;
/** How long macOS takes to put its own question up, or to open System Settings from it. */
const questionMs = 2_000;

/** One of Opensteer's apps, as macOS lists it: what the person turns on, and what a drag carries. */
export interface PermissionApp {
  readonly name: string;
  readonly file: string;
}

export interface PermissionGuideOptions {
  readonly app: (permission: MacPermission) => PermissionApp;
  /** macOS 27.3 and later; see `macAsksHowMuch`. */
  readonly asksHowMuch: boolean;
  /** The person finished with System Settings in front of them: back to Opensteer. */
  readonly finished: () => void;
  readonly icon: (file: string) => Promise<string | null>;
  readonly log?: (event: string, fields?: Readonly<Record<string, string>>) => void;
  readonly openSettings: (permission: MacPermission) => Promise<void>;
  readonly permissions: Pick<DevicePermissions, "request" | "state">;
  readonly watch: WatchSystemSettings;
  readonly window: {
    open(): Promise<void>;
    /**
     * Beside System Settings, or out of sight while the person is elsewhere. `drag` shows the
     * icon's way into the list.
     */
    follow(view: SystemSettingsView | null, drag: boolean): void;
    close(): void;
  };
}

interface Flow {
  readonly permissions: readonly MacPermission[];
  readonly on: Set<MacPermission>;
  /** Ends every wait below it. */
  readonly ended: AbortController;
  /** Something is in front of the person, or it failed before anything was. */
  readonly begun: PromiseWithResolvers<void>;
  watch: SystemSettingsWatch | null;
  view: SystemSettingsView | null;
  /** macOS would not say where System Settings is, so the guide stands by itself. */
  unfollowed: boolean;
  /** System Settings has been open since this began, so its closing ends it. */
  opened: boolean;
  viewChangedAt: number;
  viewChanged: () => void;
  backTimer: ReturnType<typeof setTimeout> | undefined;
  /** The step the page starts at, which the sheets over it move on from. */
  base: DesktopPermissionGuideStep;
  shown: DesktopPermissionGuide | null;
}

/**
 * Turning permissions on, on this Mac, for the person who just asked to.
 *
 * Where macOS has a question of its own it asks that and nothing else. The rest are switches in
 * System Settings: it opens their page, shows the one thing to do beside it, watches for the
 * permission and goes on to the next. Closing the guide or System Settings is not now, and
 * nothing opens again until the person asks again.
 */
export class PermissionGuide {
  readonly #options: PermissionGuideOptions;
  readonly #listeners = new Set<(guide: DesktopPermissionGuide | null) => void>();
  readonly #icons = new Map<string, Promise<string | null>>();
  #flow: Flow | null = null;

  constructor(options: PermissionGuideOptions) {
    this.#options = options;
  }

  current(): DesktopPermissionGuide | null {
    return this.#flow?.shown ?? null;
  }

  subscribe(listener: (guide: DesktopPermissionGuide | null) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Returns once something is in front of the person. Rejects when nothing came up, so the page
   * they asked from can say so.
   */
  async turnOn(wanted: readonly DevicePermissionKey[]): Promise<void> {
    const permissions = macPermissionKeys.filter((key) => wanted.includes(key));
    const open = this.#flow;
    if (
      open?.shown &&
      open.shown.step !== "done" &&
      open.shown.step !== "reopen" &&
      permissions.includes(open.shown.permission) &&
      permissions.every((permission) => open.permissions.includes(permission))
    ) {
      await this.#openSettings(open, open.shown.permission).catch((error: unknown) => {
        if (!open.ended.signal.aborted) throw error;
      });
      return;
    }
    this.close();
    const flow = newFlow(permissions);
    this.#flow = flow;
    const states = new Map<MacPermission, DevicePermissionState>();
    try {
      for (const permission of permissions) {
        states.set(permission, await this.#options.permissions.state(permission));
        // Closed, or asked for again, while this was read.
        if (flow.ended.signal.aborted) return;
      }
    } catch (error) {
      this.#end(flow);
      throw error;
    }
    for (const [permission, state] of states) if (state === "granted") flow.on.add(permission);
    void this.#run(flow, states)
      .catch((error: unknown) => {
        if (flow.ended.signal.aborted) return;
        this.#failed("run", error);
        flow.begun.reject(error);
      })
      .finally(() => this.#end(flow));
    await flow.begun.promise;
  }

  /** What a drag from the guide carries: the app its step is about. */
  dragItem(): PermissionApp | null {
    const shown = this.current();
    return shown ? this.#options.app(shown.permission) : null;
  }

  /** Not now: the person closed the guide, or Opensteer is quitting. */
  close(): void {
    if (this.#flow) this.#end(this.#flow);
  }

  async #run(flow: Flow, states: ReadonlyMap<MacPermission, DevicePermissionState>) {
    for (const permission of flow.permissions) {
      if (flow.on.has(permission)) continue;
      // Asked in macOS's own words, and the answer is the person's: the next one either way.
      if (hasQuestion(permission) && states.get(permission) !== "denied") {
        flow.begun.resolve();
        if ((await this.#options.permissions.request(permission)) === "granted")
          flow.on.add(permission);
        flow.ended.signal.throwIfAborted();
        continue;
      }
      if (!(await this.#throughSettings(flow, permission))) return;
    }
    const view = flow.view;
    if (flow.shown && view?.window && !view.away) this.#options.finished();
  }

  /** One switch in System Settings. False when the person stopped. */
  async #throughSettings(flow: Flow, permission: MacPermission): Promise<boolean> {
    this.#watch(flow);
    flow.base = firstStep(permission, this.#options.asksHowMuch);
    const app = this.#options.app(permission);
    const iconPng = await this.#icon(app.file);
    flow.ended.signal.throwIfAborted();
    if (!(await this.#openPage(flow, permission))) return false;
    this.#show(flow, {
      app: { iconPng, name: app.name },
      ...(this.#options.asksHowMuch ? { asksHowMuch: true as const } : {}),
      permission,
      permissions: flow.permissions.map((key) => ({ on: flow.on.has(key), permission: key })),
      step: flow.base,
    });
    this.#followSheets(flow);
    await this.#options.window.open();
    flow.ended.signal.throwIfAborted();
    this.#place(flow);
    while (!(await this.#isOn(permission))) {
      flow.ended.signal.throwIfAborted();
      const paused = Date.now() - flow.viewChangedAt > pausedAfterMs || flow.view?.away === true;
      await waitFor(paused ? slowLookMs : lookMs, flow);
    }
    flow.ended.signal.throwIfAborted();
    flow.on.add(permission);
    clearTimeout(flow.backTimer);
    if (flow.shown)
      this.#show(flow, {
        ...flow.shown,
        permissions: flow.permissions.map((key) => ({ on: flow.on.has(key), permission: key })),
        step: "done",
      });
    await waitFor(doneMs, flow);
    await this.#answered(flow);
    return true;
  }

  /**
   * An app that was running has to be opened again to use what it was given. System Settings asks
   * about that, before or after how much of a calendar to share, and goes to no other page
   * meanwhile.
   */
  async #answered(flow: Flow): Promise<void> {
    while (flow.view?.sheets.length) {
      const asks = settingsAlert(flow.view);
      this.#step(flow, asks ? "reopen" : "done");
      await until(flow, null, (view) => !view.sheets.length || settingsAlert(view) !== asks);
      await until(flow, sheetGapMs, ({ sheets }) => sheets.length > 0);
    }
  }

  /**
   * Opens the permission's page, with the app where its step says it is. From 27.3 asking is what
   * puts it there. For Screen Recording macOS also shows its own question, whose button opens the
   * page; opening it from here as well would leave that question standing. False when the person
   * refused it there.
   */
  async #openPage(flow: Flow, permission: MacPermission): Promise<boolean> {
    if (this.#options.asksHowMuch && !hasQuestion(permission)) {
      const wasOpen = flow.view?.open === true;
      await this.#options.permissions.request(permission);
      flow.ended.signal.throwIfAborted();
      if (permission === "screen-recording") {
        flow.begun.resolve();
        if (
          (await until(flow, questionMs, (view) => view.asking)) &&
          (await until(flow, null, (view) => !view.asking))
        ) {
          if (!wasOpen && !flow.unfollowed)
            return await until(flow, questionMs, (view) => view.open);
        }
      }
    }
    await this.#openSettings(flow, permission);
    flow.ended.signal.throwIfAborted();
    flow.begun.resolve();
    return true;
  }

  /**
   * From 27.3 the link to Full Disk Access goes to its row among the others, and stops short of it
   * when they are slow to load. Opened once more, the row is in sight.
   */
  async #openSettings(flow: Flow, permission: MacPermission): Promise<void> {
    await this.#options.openSettings(permission);
    if (firstStep(permission, this.#options.asksHowMuch) !== "open") return;
    flow.begun.resolve();
    await waitFor(pageMs, flow);
    await this.#options.openSettings(permission);
  }

  async #isOn(permission: MacPermission): Promise<boolean> {
    try {
      return (await this.#options.permissions.state(permission)) === "granted";
    } catch {
      // A helper restarts when a permission reaches it; the next look finds it back.
      return false;
    }
  }

  #watch(flow: Flow): void {
    flow.watch ??= this.#options.watch({
      changed: (view) => {
        flow.view = view;
        flow.viewChangedAt = Date.now();
        flow.opened ||= view.open;
        if (flow.opened && !view.open) {
          this.#end(flow);
          return;
        }
        this.#followSheets(flow);
        this.#place(flow);
        flow.viewChanged();
      },
      failed: (error) => {
        this.#failed("watch", error);
        flow.view = null;
        flow.unfollowed = true;
        this.#place(flow);
        flow.viewChanged();
      },
    });
  }

  #place(flow: Flow): void {
    if (flow.shown && (flow.view || flow.unfollowed))
      this.#options.window.follow(
        flow.view,
        flow.shown.step === "drag" || flow.shown.step === "choose",
      );
  }

  /** On 27.3 what macOS opens over the page is what the step is. */
  #followSheets(flow: Flow): void {
    if (!this.#options.asksHowMuch || !flow.shown || flow.on.has(flow.shown.permission)) return;
    const question = flow.view && settingsQuestion(flow.view);
    clearTimeout(flow.backTimer);
    if (question) this.#step(flow, question);
    else if (flow.shown.step !== flow.base)
      flow.backTimer = setTimeout(() => this.#step(flow, flow.base), sheetGapMs);
  }

  #step(flow: Flow, step: DesktopPermissionGuideStep): void {
    if (flow.shown && flow.shown.step !== step) this.#show(flow, { ...flow.shown, step });
  }

  #show(flow: Flow, guide: DesktopPermissionGuide | null): void {
    flow.shown = guide;
    if (this.#flow !== flow) return;
    for (const listener of this.#listeners) listener(guide);
    this.#place(flow);
  }

  #end(flow: Flow): void {
    if (flow.ended.signal.aborted) return;
    flow.ended.abort();
    flow.begun.resolve();
    clearTimeout(flow.backTimer);
    flow.watch?.stop();
    if (this.#flow !== flow) return;
    this.#options.window.close();
    this.#show(flow, null);
    this.#flow = null;
  }

  #icon(file: string): Promise<string | null> {
    const icon = this.#icons.get(file) ?? this.#options.icon(file).catch(() => null);
    this.#icons.set(file, icon);
    return icon;
  }

  #failed(stage: string, error: unknown): void {
    this.#options.log?.("desktop.permission-guide.failed", {
      message: error instanceof Error ? error.message : "failed",
      stage,
    });
  }
}

/** macOS asks for these in place, until the person refuses. */
function hasQuestion(permission: MacPermission): boolean {
  return (
    permission === "contacts" ||
    permission === "calendars" ||
    permission === "reminders" ||
    permission === "automation"
  );
}

function firstStep(permission: MacPermission, asksHowMuch: boolean): DesktopPermissionGuideStep {
  switch (permission) {
    case "accessibility":
      return asksHowMuch ? "add" : "drag";
    case "screen-recording":
      return asksHowMuch ? "switch" : "drag";
    case "full-disk-access":
    case "messages":
      return asksHowMuch ? "open" : "switch";
    default:
      return "switch";
  }
}

function newFlow(permissions: readonly MacPermission[]): Flow {
  return {
    backTimer: undefined,
    base: "switch",
    begun: Promise.withResolvers(),
    ended: new AbortController(),
    on: new Set(),
    opened: false,
    permissions,
    shown: null,
    unfollowed: false,
    view: null,
    viewChanged: () => undefined,
    viewChangedAt: Date.now(),
    watch: null,
  };
}

/** Resolves after `ms`; rejects at once when the flow ends. */
function waitFor(ms: number, flow: Flow): Promise<void> {
  const { signal } = flow.ended;
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
}

/**
 * Whether what System Settings shows came to match, within `ms` if there is a limit and for as long
 * as it can be followed.
 */
async function until(
  flow: Flow,
  ms: number | null,
  matches: (view: SystemSettingsView) => boolean,
): Promise<boolean> {
  const { signal } = flow.ended;
  return await new Promise<boolean>((resolve, reject) => {
    const settle = (outcome: boolean) => {
      clearTimeout(timer);
      flow.viewChanged = () => undefined;
      signal.removeEventListener("abort", stop);
      resolve(outcome);
    };
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = ms === null ? undefined : setTimeout(() => settle(false), ms);
    const look = () => {
      if (flow.unfollowed) settle(false);
      else if (flow.view && matches(flow.view)) settle(true);
    };
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener("abort", stop, { once: true });
    flow.viewChanged = look;
    look();
  });
}
