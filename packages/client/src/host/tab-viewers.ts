import type { BrowserTabResidency } from "@opensteer/core";
import { deviceDriverKey } from "./device-projection.js";
import type { MachineSummary, TabViewer } from "@opensteer/protocol";
import { classifyClientFailure } from "../connections/operation-error.js";

/**
 * This device's viewer of each tab, as its own activation bound it. A window
 * or phone viewer reads its owner view as the Host lists it now, never as it
 * was answered: a view the Host removed reads as no viewer, so the tab's next
 * selection acquires a fresh one, and a newer generation replaces the old.
 */
export class TabViewers {
  readonly #bound = new Map<string, TabViewer>();
  readonly #drivers = new Map<string, string | null>();

  set(tabId: string, viewer: TabViewer, machines?: readonly MachineSummary[]): void {
    const existing = this.#bound.get(tabId);
    if (
      viewer.kind === "page" &&
      existing?.kind === "page" &&
      existing.sessionId === viewer.sessionId &&
      existing.surfaceId === viewer.surfaceId
    )
      return;
    if (viewer.kind === "phone") {
      const machine = machines?.find((machine) => machine.id === viewer.view.machineId);
      this.#drivers.set(tabId, machine ? deviceDriverKey(machine) : null);
    }
    this.#bound.set(tabId, viewer);
  }
  delete(tabId: string): boolean {
    this.#drivers.delete(tabId);
    return this.#bound.delete(tabId);
  }
  /** Keeps only the tabs still listed. */
  retain(listed: { has(tabId: string): boolean }): void {
    for (const tabId of this.#bound.keys())
      if (!listed.has(tabId)) {
        this.#bound.delete(tabId);
        this.#drivers.delete(tabId);
      }
  }
  clear(): void {
    this.#bound.clear();
    this.#drivers.clear();
  }
  /** The same object while nothing it shows changed, so selectors stay still. */
  get(tabId: string, machines: readonly MachineSummary[]): TabViewer | null {
    const viewer = this.#bound.get(tabId);
    if (!viewer || (viewer.kind !== "window" && viewer.kind !== "phone"))
      return viewer?.kind === "page" || viewer?.kind === "plugin" ? viewer : null;
    const machine = machines.find((machine) => machine.id === viewer.view.machineId);
    if (
      viewer.kind === "phone" &&
      machine &&
      this.#drivers.has(tabId) &&
      this.#drivers.get(tabId) !== deviceDriverKey(machine)
    )
      return null;
    const current = machines
      .find((machine) => machine.id === viewer.view.machineId)
      ?.computerUse?.ownerViews?.find((view) => view.viewId === viewer.view.viewId);
    if (
      !current ||
      (machine?.phoneDisplay?.driver?.role === "screen" &&
        (!("driverGeneration" in current) ||
          current.driverGeneration !== machine.phoneDisplay.driver.generation))
    )
      return null;
    if (current === viewer.view) return viewer;
    const followed = { ...viewer, view: current };
    this.#bound.set(tabId, followed);
    return followed;
  }
}

type TabReturn =
  | { readonly kind: "kept" }
  | {
      readonly kind: "reloaded" | "lost";
      readonly startAt: string | null;
      readonly noticeId?: string;
    };

interface ReopenedTab {
  readonly kind: "reloaded";
  readonly typed: "no";
  readonly reason: "tab-sleep";
  readonly startAt: string;
}

export function reopenedTabNote() {
  return {
    title: "This page reloaded",
    detail: "It was closed to free memory and opened again from its address.",
    line: "This page reloaded because it was closed to free memory.",
  };
}

/**
 * TS7: a tab whose last wake opened it again at its address (the tab row's `reopenedAt`), on any
 * Home: it was put to sleep by closing, so its history, scroll and page state are gone, and it says
 * so once, as a page that reloaded after a browser restart does. A report's own note comes first.
 */
export function browserTabReturnOf<const T extends TabReturn>(
  reported: T,
  reopenedAt: number | null | undefined,
): T | ReopenedTab {
  if (reported.kind !== "kept" || !reopenedAt) return reported;
  return {
    kind: "reloaded",
    typed: "no",
    reason: "tab-sleep",
    startAt: new Date(reopenedAt).toISOString(),
  };
}

/** One note: a later loss of the same tab has its own notice id, so it is a new note. */
export function noteKey(computerId: string, tabId: string, tab: TabReturn): string {
  return JSON.stringify([
    computerId,
    tabId,
    tab.kind,
    tab.kind === "kept" ? null : tab.startAt,
    tab.kind === "kept" ? null : (tab.noticeId ?? null),
  ]);
}

/** Even without a browser restart report, show each reopening only once on this device. */
export class TabReturnNotes {
  readonly #seen = new Set<string>();
  readonly #listeners = new Set<() => void>();
  #version = 0;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  readonly version = (): number => this.#version;

  has(key: string) {
    return this.#seen.has(key);
  }
  markSeen(key: string, onSeen?: () => void) {
    if (this.#seen.has(key)) return;
    this.#seen.add(key);
    onSeen?.();
    this.#version += 1;
    for (const listener of this.#listeners) listener();
  }
}

/**
 * TS10: whether the viewer this device holds for a tab still stands. A page is shown only while
 * its tab is open: a tab this device looks at that is not open (it went to sleep before or under
 * the Home's answer) is asked for again, and asking wakes it. One rule for the web and the phone.
 */
export function tabViewerStands(
  viewer: TabViewer | null,
  tabState: "open" | "asleep" | "unavailable" | undefined,
  options?: {
    readonly local?: boolean | undefined;
    readonly residency?: BrowserTabResidency | undefined;
  },
): boolean {
  if (options?.local) {
    // A locally-owned live tab stands across Host syncs and reconnects unless
    // explicitly sleeping, discarded, or crashed on this device.
    if (
      options.residency === "sleeping" ||
      options.residency === "discarded" ||
      options.residency === "crashed"
    ) {
      return false;
    }
    return tabState !== "unavailable";
  }
  if (viewer === null) return false;
  if (viewer.kind === "page") return tabState === "open";
  if (viewer.kind === "plugin") return true;
  if (viewer.kind !== "window" && viewer.kind !== "phone") return false;
  return viewer.view.state !== "closed" && viewer.view.state !== "expired";
}

/**
 * V8: one ask for a tab's viewer, as the web and the phone hold it. An ask has an identity (the
 * caller's own), and what comes after it is decided by its answer and the tab's row, never by a
 * timer.
 */
export interface TabAsk {
  /** The tab's state as the Home read it after this ask's activation; null when it did not say. */
  readonly answeredState: "open" | "asleep" | "unavailable" | null;
  /** The tab's row this device held when the answer came (the store's own object). */
  readonly rowAtAnswer: unknown;
}

/**
 * What follows an answered ask:
 * - `show`: the tab is open, or the answer found it open and the row has said nothing since (the
 *   answer is the newer word);
 * - `ask-again`: the answer found it open and the row has since said it is not: it slept under
 *   the view, and one new ask (with its own identity) wakes it;
 * - `asleep`: the answer itself found it asleep (it slept again under the answer): the tab's
 *   status with Try again, and nothing is asked by itself.
 * A window or phone view stands until it is closed or expired, as `tabViewerStands` says.
 */
export function tabAskStep(
  viewer: TabViewer,
  ask: TabAsk,
  row: { readonly state: "open" | "asleep" | "unavailable" } | undefined,
): "show" | "ask-again" | "asleep" {
  if (viewer.kind !== "page") return tabViewerStands(viewer, row?.state) ? "show" : "ask-again";
  if (row === undefined || row.state !== "asleep") return "show";
  if (ask.answeredState === "asleep") return "asleep";
  return row === ask.rowAtAnswer ? "show" : "ask-again";
}

/**
 * V10: what the stage says while a sleeping tab wakes, above its address: never an empty stage,
 * and never the browser starting (only the browser itself starts).
 */
export const tabWakingWords = "Waking this tab…";
/** What a person reads while a page's picture has been waited for unusually long. */
export const slowPictureWords = "Taking longer than usual…";

/** The words for a tab still asleep after its answer; it is shown with Try again. */
export const tabAsleepAfterAnswer = "This tab went back to sleep before it opened.";

/** How long each next ask waits after a refusal that will pass; the last wait repeats. */
export const tabViewerWaitsMs: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];

/** Refusals that only say the device or its link is away for now, never that the tab cannot open. */
const transientCodes = new Set([
  "runner_offline",
  "runner-unavailable",
  "transport-disconnected",
  "transport-unreachable",
  "transport-timed-out",
  "outcome-unknown",
  "primary-lost",
  "target-suspended",
]);

/** Whether a failed Open only waits on the connection or the device coming back. */
export function tabOpenWaits(error: unknown): boolean {
  const failure = classifyClientFailure(error);
  // Activation reconciles an existing tab ID. Only the first ask may spend a wake intent.
  if (failure.kind === "cancelled" || failure.outcomeUnknown) return true;
  if (transientCodes.has(failure.code) || transientCodes.has(failure.reason)) return true;
  if (
    failure.kind === "service" &&
    error &&
    typeof error === "object" &&
    "status" in error &&
    typeof error.status === "number" &&
    error.status >= 500
  )
    return true;
  // The Home says so itself of a refusal that will pass, such as while a profile's computer is away.
  return ["service", "transport", "rejection"].includes(failure.kind) && failure.retryable;
}
