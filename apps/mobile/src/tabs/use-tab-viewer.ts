import {
  tabAskStep,
  tabAsleepAfterAnswer,
  tabViewerStands,
  type HostClient,
  type TabAsk,
} from "@opensteer/client/host";
import { classifyClientFailure } from "@opensteer/client/connections";
import { sharedDisplayStreams } from "@opensteer/client/integrations";
import {
  useHostSelector,
  useOwnerViewReconnect,
  useOwnerViewRemoval,
} from "@opensteer/client/react";
import type { TabId } from "@opensteer/core";
import type { TabViewer } from "@opensteer/protocol";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useAppForeground, useAppNotBackground } from "../ui/foreground.js";
import { failureWords } from "../ui/client-feedback.js";
import { tabActionSpecs } from "./tab-actions.js";

export type TabViewerState =
  | { readonly status: "activating" }
  /**
   * The Host or the device the tab runs on is briefly out of reach: the ask is made again on its
   * own as the connection returns, the placement comes back, or after a short wait.
   */
  | { readonly status: "waiting" }
  | { readonly status: "ready"; readonly viewer: TabViewer }
  | { readonly status: "failed"; readonly error: string };

/** How long each calm wait lasts before the ask is made again; past the last, it is said as failed. */
export const tabViewerWaitsMs: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];

/** Refusals that only say the device or its link is away for now, never that the tab cannot open. */
const transientCodes = new Set([
  "runner_offline",
  "runner-unavailable",
  "transport-disconnected",
  "primary-lost",
  "target-suspended",
]);

/** Whether a failed Open only waits on the connection or the device coming back. */
export function tabOpenWaits(error: unknown): boolean {
  const failure = classifyClientFailure(error);
  if (failure.kind === "cancelled") return false;
  // An Open that may have happened is never asked again on its own: each ask carries a fresh
  // idempotency key, so it is said honestly and the tab list reconciles it.
  if (
    failure.outcomeUnknown === true ||
    failure.reason === "outcome-unknown" ||
    failure.code === "outcome-unknown"
  )
    return false;
  if (transientCodes.has(failure.code) || transientCodes.has(failure.reason)) return true;
  return (failure.kind === "service" || failure.kind === "transport") && failure.retryable;
}

/**
 * The person's Open of one tab: arriving at it, Try again or Reopen.
 * It lives as long as the route, so a viewer remounting as its tab comes and
 * goes never renews it; only the tab's next ask may spend it.
 */
export type OpenIntent = RefObject<TabId | null>;

/**
 * The viewer for one tab on this screen: the Host opens or wakes it and says
 * how to show it. It asks once when the tab comes into view, and again only
 * after this phone reconnects, returns to the foreground, or the viewed device restarts.
 * Only an ask that spends the person's Open may arm a phone's one-shot wake;
 * an answer for a tab no longer here arms nothing.
 */
export function useTabViewer(
  hostClient: HostClient,
  tabId: TabId,
  enabled: boolean,
  intent: OpenIntent,
  available = true,
  /** The tab's row: what follows an answer is decided by it and the answer (V8). */
  row?: { readonly state: "open" | "asleep" | "unavailable" },
): {
  readonly state: TabViewerState;
  readonly retry: () => void;
  readonly reconnect: ReturnType<typeof useOwnerViewReconnect>;
} {
  const connected = useHostSelector(hostClient, selectConnected);
  // Asking is held to the app being in front, but an interruption (Control Center, a Face ID
  // sheet, a call banner) is not leaving: it keeps what is shown and any ask already made, and
  // only defers a new ask until the app is active again. The background ends both.
  const foreground = useAppForeground();
  const notBackground = useAppNotBackground();
  const live = enabled && connected && notBackground;
  const [attempt, setAttempt] = useState(0);
  const [forcedTab, setForcedTab] = useState<TabId | null>(null);
  const tried = useRef(0);
  /** Whether an ask is in flight now: a calm wait's own retry never makes a second. */
  const inflight = useRef(false);
  /** Tabs with an unsettled activateTab request: background/foreground or A->B->A never starts a duplicate. */
  const pendingTabs = useRef(new Set<TabId>());
  /** Explicit user retries requested while an earlier ask for the same tab was still settling. */
  const queuedRetryTabs = useRef(new Set<TabId>());
  /** Calm waits spent on this tab since its last answer. */
  const waits = useRef(0);
  /** Tabs whose last activation ended with an uncertain outcome: never auto-rerun on foreground/reconnect. */
  const unconfirmedTabs = useRef(new Map<TabId, string>());
  const activeTabId = useRef(tabId);
  activeTabId.current = tabId;
  const mounted = useRef(true);
  const enabledNow = useRef(enabled);
  enabledNow.current = enabled;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  /** An ask that came due while the app was interrupted, made once it is active again. */
  const deferred = useRef(false);
  const [resumed, setResumed] = useState(0);
  const foregroundNow = useRef(foreground);
  foregroundNow.current = foreground;
  useEffect(() => {
    if (!foreground || !deferred.current) return;
    deferred.current = false;
    setResumed((value) => value + 1);
  }, [foreground]);
  const [answer, setAnswer] = useState<{
    readonly tabId: TabId;
    readonly state: TabViewerState;
    /** V8: the ask this answers, and what its answer said of the tab. */
    readonly ask?: TabAsk;
  } | null>(null);
  const reconnect = useOwnerViewReconnect(
    hostClient,
    enabled && notBackground ? tabId : null,
    (viewer) => setAnswer({ state: { status: "ready", viewer }, tabId }),
  );
  const bound = useHostSelector(hostClient, () => hostClient.tabViewer(tabId));
  const boundPageSession = bound?.kind === "page" ? bound.sessionId : null;
  const fastPage =
    bound?.kind === "page" && tabViewerStands(bound, row?.state) && forcedTab !== tabId
      ? bound
      : null;
  const answerCurrent =
    answer?.tabId === tabId &&
    !(
      fastPage !== null &&
      (answer.state.status === "failed" ||
        answer.state.status === "waiting" ||
        (answer.state.status === "ready" &&
          answer.state.viewer.kind === "page" &&
          answer.state.viewer.sessionId !== fastPage.sessionId))
    );
  const unconfirmedError = unconfirmedTabs.current.get(tabId);
  const state: TabViewerState = answerCurrent
    ? answer.state
    : fastPage
      ? ({ status: "ready", viewer: fastPage } as const)
      : unconfirmedError !== undefined
        ? ({ status: "failed", error: unconfirmedError } as const)
        : ({ status: "activating" } as const);
  const current = state.status === "ready" ? state.viewer : null;
  const view = current?.kind === "window" || current?.kind === "phone" ? current.view : null;
  useOwnerViewRemoval(hostClient, view?.viewId ?? "", view?.generation ?? 0, reconnect.removed);
  useEffect(() => {
    waits.current = 0;
  }, [hostClient, tabId]);
  useEffect(() => {
    if (fastPage) unconfirmedTabs.current.delete(tabId);
  }, [fastPage, tabId]);
  useEffect(() => {
    if (
      !live ||
      fastPage ||
      unconfirmedTabs.current.has(tabId) ||
      reconnect.getSnapshot() !== "idle" ||
      (!available && tried.current === attempt)
    )
      return;
    if (pendingTabs.current.has(tabId)) {
      if (tried.current !== attempt) queuedRetryTabs.current.add(tabId);
      return;
    }
    if (!foregroundNow.current) {
      deferred.current = true;
      return;
    }
    deferred.current = false;
    tried.current = attempt;
    inflight.current = true;
    pendingTabs.current.add(tabId);
    const wake = intent.current === tabId;
    if (wake) intent.current = null;
    let answeredState: TabAsk["answeredState"] = null;
    void hostClient
      .activateTab(tabId, {
        wake,
        answered: (tab) => {
          answeredState = tab.state;
        },
      })
      .then(
        (viewer) => {
          pendingTabs.current.delete(tabId);
          queuedRetryTabs.current.delete(tabId);
          unconfirmedTabs.current.delete(tabId);
          if (mounted.current) setForcedTab((prev) => (prev === tabId ? null : prev));
          // An answer for a tab no longer here wakes nothing.
          const source = phoneSource(viewer);
          if (!mounted.current || activeTabId.current !== tabId || !enabledNow.current) {
            if (source !== null && wake) sharedDisplayStreams(hostClient).cancelAutoWake(source);
            return;
          }
          inflight.current = false;
          waits.current = 0;
          const rowAtAnswer = hostClient.getSnapshot().tabs.get(tabId);
          setAnswer({
            ask: { answeredState, rowAtAnswer },
            state: { status: "ready", viewer },
            tabId,
          });
        },
        (error: unknown) => {
          pendingTabs.current.delete(tabId);
          const retryQueued = queuedRetryTabs.current.delete(tabId);
          if (mounted.current) setForcedTab((prev) => (prev === tabId ? null : prev));
          const failure = classifyClientFailure(error);
          const uncertain =
            failure.outcomeUnknown === true ||
            failure.reason === "outcome-unknown" ||
            failure.code === "outcome-unknown";
          const words = failureWords(error, tabActionSpecs.open, "This tab could not open.") ?? "";
          if (uncertain) unconfirmedTabs.current.set(tabId, words);
          if (!mounted.current || activeTabId.current !== tabId) return;
          inflight.current = false;
          if (retryQueued && !uncertain && enabledNow.current) {
            waits.current = 0;
            setAttempt((value) => value + 1);
            return;
          }
          // The phone or its link is only away for now: wait calmly and ask again on our own.
          if (tabOpenWaits(error) && waits.current < tabViewerWaitsMs.length) {
            waits.current++;
            setAnswer({ state: { status: "waiting" }, tabId });
            return;
          }
          waits.current = 0;
          setAnswer({ state: { error: words, status: "failed" }, tabId });
        },
      );
    return () => {
      inflight.current = false;
    };
  }, [
    attempt,
    available,
    fastPage,
    hostClient,
    intent,
    live,
    reconnect.getSnapshot,
    resumed,
    tabId,
  ]);
  // A calm wait asks again on its own: at once when the device's placement returns (the
  // connection's return is already a new ask), otherwise after a wait that grows each time.
  const waitingAnswer =
    answer?.tabId === tabId && answer.state.status === "waiting" ? answer : null;
  const link = useRef({ available, connected });
  useEffect(() => {
    const was = link.current;
    link.current = { available, connected };
    if (waitingAnswer === null || !connected || !available) return;
    const delay =
      !was.available && available
        ? 0
        : (tabViewerWaitsMs[Math.max(0, waits.current - 1)] ?? tabViewerWaitsMs.at(-1) ?? 0);
    const timer = setTimeout(() => {
      if (!inflight.current) setAttempt((value) => value + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, [available, connected, waitingAnswer]);
  // V8: what follows an answer is decided by the answer and the tab's row, not by timing. A tab
  // that slept under the shown view is asked for once more (a new ask; it keeps what is shown and
  // spends no Open); a tab the answer itself found asleep shows its status with Try again.
  const ask = answer?.tabId === tabId ? answer.ask : undefined;
  // An answer without an ask (a reconnect's) is judged from the row it came with.
  const step =
    state.status === "ready"
      ? tabAskStep(state.viewer, ask ?? { answeredState: null, rowAtAnswer: row }, row)
      : "show";
  // Once for each answer: the new ask is in flight until its own answer replaces this one. A row
  // that slept under a shown page also drops its fast page, and that alone already asks (the
  // effect above runs first in the same commit): that ask is this answer's one, never a second.
  const reasked = useRef<unknown>(null);
  useEffect(() => {
    if (step !== "ask-again" || !available || reasked.current === answer) return;
    reasked.current = answer;
    if (inflight.current) return;
    setAttempt((value) => value + 1);
  }, [answer, available, step]);
  const shown: TabViewerState =
    step === "asleep" ? { status: "failed", error: tabAsleepAfterAnswer } : state;
  // Try again and Reopen are the person's Open too.
  const retry = useCallback(() => {
    reconnect.reset();
    intent.current = tabId;
    hostClient.invalidatePageBinding?.(tabId, boundPageSession ?? undefined);
    setForcedTab(tabId);
    waits.current = 0;
    unconfirmedTabs.current.delete(tabId);
    setAnswer(null);
    setAttempt((value) => value + 1);
  }, [boundPageSession, hostClient, intent, reconnect.reset, tabId]);
  // Asking again keeps what is shown; a tab is never shown with another's viewer.
  return {
    retry,
    reconnect,
    state: shown,
  };
}

const selectConnected = (snapshot: { readonly connection: string }) =>
  snapshot.connection === "connected";

function phoneSource(viewer: TabViewer) {
  return viewer.kind === "phone"
    ? {
        generation: viewer.view.generation,
        kind: "owner-view" as const,
        viewId: viewer.view.viewId,
      }
    : null;
}
