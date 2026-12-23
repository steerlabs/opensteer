import {
  workspaceBrowsers,
  hostedIdentity,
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
import type { Tab, TabId } from "@opensteer/core";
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

/** Reattach with bounded backoff while this viewer is in front. */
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

/**
 * The person's Open of one tab: arriving at it, Try again or Reopen.
 * It lives as long as the route, so a viewer remounting as its tab comes and
 * goes never renews it; only the tab's next ask may spend it.
 */
export type OpenIntent = RefObject<TabId | null>;

/**
 * The viewer for one tab on this screen: the Host opens or wakes it and says
 * how to show it. It asks once when the tab comes into view, and again only
 * after this phone reconnects, returns to the foreground, or the viewed device restarts, or
 * when a tab whose ask failed comes to stand open anew.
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
  row?: Pick<Tab, "kind" | "state" | "computer" | "generation">,
): {
  readonly state: TabViewerState;
  /** Try again and Reopen: the person's Open, which may wake a phone. */
  readonly retry: () => void;
  /** The shown page's session is gone: ask where the tab is now, spending no Open. */
  readonly rebind: () => void;
  readonly reconnect: ReturnType<typeof useOwnerViewReconnect>;
} {
  const connected = useHostSelector(hostClient, selectConnected);
  // Asking is held to the app being in front, but an interruption (Control Center, a Face ID
  // sheet, a call banner) is not leaving: it keeps what is shown and any ask already made, and
  // only defers a new ask until the app is active again. The background ends both.
  const foreground = useAppForeground();
  const notBackground = useAppNotBackground();
  const live = enabled && connected && notBackground && !hostedIdentity(tabId);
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
    /** For a failed ask: which standing of the tab it was made on. */
    readonly standing?: number;
  } | null>(null);
  const reconnect = useOwnerViewReconnect(
    hostClient,
    enabled && notBackground ? tabId : null,
    (viewer) => setAnswer({ state: { status: "ready", viewer }, tabId }),
  );
  const bound = useHostSelector(hostClient, () =>
    workspaceBrowsers(hostClient).forTab(tabId).tabViewer(tabId),
  );
  const boundPageSession = bound?.kind === "page" ? bound.sessionId : null;
  // Counts each time the tab comes to stand open with another binding or computer, or a page
  // opens again. Its title, address and progress say nothing of whether it can open, and a tab
  // that only fell asleep is not woken for it. A window or phone reads open because it is viewed,
  // so this phone's own ask changes its state: that is no news to ask again on.
  const standsAs = JSON.stringify([
    tabId,
    bound?.kind === "window" || bound?.kind === "phone"
      ? [bound.view.viewId, bound.view.generation]
      : boundPageSession,
    row?.kind === "page" ? row.state : null,
    row?.computer.computerId,
    row?.generation,
  ]);
  const stands = useRef({ as: standsAs, count: 0 });
  if (stands.current.as !== standsAs)
    stands.current = {
      as: standsAs,
      count: stands.current.count + (row?.state === "open" ? 1 : 0),
    };
  const standing = stands.current.count;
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
  const state: TabViewerState = answerCurrent
    ? answer.state
    : fastPage
      ? ({ status: "ready", viewer: fastPage } as const)
      : { status: "activating" };
  const current = state.status === "ready" ? state.viewer : null;
  const view = current?.kind === "window" || current?.kind === "phone" ? current.view : null;
  useOwnerViewRemoval(hostClient, view?.viewId ?? "", view?.generation ?? 0, reconnect.removed);
  useEffect(() => {
    waits.current = 0;
  }, [hostClient, tabId]);
  useEffect(() => {
    if (
      !live ||
      fastPage ||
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
    const standing = stands.current.count;
    // The failure is of the ask before this one.
    setAnswer((previous) => (previous?.state.status === "failed" ? null : previous));
    let answeredState: TabAsk["answeredState"] = null;
    void workspaceBrowsers(hostClient)
      .forTab(tabId)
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
          // A stale binding is still stale if reattachment failed. Only a successful
          // activation above may let the cached viewer satisfy this forced retry.
          if (!mounted.current || activeTabId.current !== tabId) return;
          inflight.current = false;
          if (retryQueued && enabledNow.current) {
            waits.current = 0;
            setAttempt((value) => value + 1);
            return;
          }
          // The phone or its link is only away for now: wait calmly and ask again on our own.
          if (tabOpenWaits(error)) {
            waits.current = Math.min(waits.current + 1, tabViewerWaitsMs.length);
            setAnswer({ state: { status: "waiting" }, tabId });
            return;
          }
          waits.current = 0;
          const words =
            failureWords(error, tabActionSpecs.open, "This tab could not open.") ||
            "This tab could not open.";
          setAnswer({ standing, state: { error: words, status: "failed" }, tabId });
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
  // A refusal is the answer for the tab as it stood when asked: once it stands open anew, ask again.
  const failedStanding = answer?.tabId === tabId ? answer.standing : undefined;
  useEffect(() => {
    if (failedStanding === undefined || failedStanding === standing) return;
    if (!live || !available || fastPage || inflight.current) return;
    setAttempt((value) => value + 1);
  }, [available, failedStanding, fastPage, live, standing]);
  // A calm wait asks again on its own: at once when the device's placement returns (the
  // connection's return is already a new ask), otherwise after a wait that grows each time.
  const waitingAnswer =
    answer?.tabId === tabId && answer.state.status === "waiting" ? answer : null;
  const link = useRef({ available, connected });
  useEffect(() => {
    const was = link.current;
    link.current = { available, connected };
    if (waitingAnswer === null || !live || !available) return;
    const delay =
      !was.available && available
        ? 0
        : (tabViewerWaitsMs[Math.max(0, waits.current - 1)] ?? tabViewerWaitsMs.at(-1) ?? 0);
    const timer = setTimeout(() => {
      if (!inflight.current) setAttempt((value) => value + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, [available, connected, live, waitingAnswer]);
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
  const rebind = useCallback(() => {
    hostClient.invalidatePageBinding?.(tabId, boundPageSession ?? undefined);
    setForcedTab(tabId);
    waits.current = 0;
    setAnswer(null);
    setAttempt((value) => value + 1);
  }, [boundPageSession, hostClient, tabId]);
  // Try again and Reopen are the person's Open too.
  const retry = useCallback(() => {
    reconnect.reset();
    intent.current = tabId;
    rebind();
  }, [intent, rebind, reconnect.reset, tabId]);
  // Asking again keeps what is shown; a tab is never shown with another's viewer.
  return {
    retry,
    rebind,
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
