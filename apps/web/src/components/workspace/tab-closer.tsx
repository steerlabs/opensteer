import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { BrowserSessionIdSchema, type BrowserSessionId, type TabId } from "@opensteer/core";
import type {
  DesktopBrowserLocalCommand,
  DesktopBrowserPresentationUpdateResult,
} from "@opensteer/protocol/desktop";
import { desktopBridge } from "../../desktop/desktop-bridge.js";
import { closeLocalTab, localOpening, reconcileClose } from "./navigation.js";
import {
  createClientAction,
  type ActionOutcome,
  type ClientAction,
} from "@opensteer/client/actions";
import { classifyClientFailure } from "@opensteer/client/connections";
import {
  workspaceBrowsers,
  unwrapRpcResult,
  type HostClient,
  type PlaceItem,
} from "@opensteer/client/host";
import { useClientAction } from "@opensteer/client/react";
import type { ActionLineValue } from "../action-line.js";
import { popUpHintMs, usePopUps, type PopUps } from "../pop-up.js";
import { actionLine } from "../use-action.js";

/**
 * Closing removes tabs from the person's list and ends a page tab's page, as a
 * regular browser does, whoever opened it; it never quits an app, stops a
 * phone, stops an agent's task or stops a server. Native pages get the same
 * chance to cancel a close from any gesture. When the tab
 * there leaves the list, its neighbour takes it ([succession](./place-succession.ts)).
 *
 * A close that didn't happen leaves the tab in the list, so its outcome is
 * said on that tab's row, whichever control asked: never a pop-up.
 *
 * A pinned tab is closed on purpose only: by name from a menu, or by ⌘W
 * pressed twice. Nothing a stray click reaches closes one.
 */
type CloseGuard = (
  command: DesktopBrowserLocalCommand,
) => Promise<DesktopBrowserPresentationUpdateResult>;
interface TabCloser {
  readonly guards: Map<TabId, CloseGuard>;
  remember(tabId: TabId, sessionId: BrowserSessionId): void;
  close(tabIds: readonly TabId[]): void;
  closeByKey(tabId: TabId, held: boolean): void;
  /** Whether the person closed this tab here, told once: what follows it is then their doing. */
  closedHere(tabId: TabId): boolean;
  outcome(tabId: TabId): ClientAction<TabId, void> | null;
  subscribe(tabId: TabId, listener: () => void): () => void;
}
const TabCloserContext = createContext<TabCloser | null>(null);

function useCloser(): TabCloser {
  const closer = useContext(TabCloserContext);
  if (!closer) throw new Error("Closing tabs is not available here.");
  return closer;
}

export function useTabCloser(): (place: Pick<PlaceItem, "key">) => void {
  const closer = useCloser();
  return useCallback((place) => closer.close([place.key]), [closer]);
}

/**
 * ⌘W, wherever it was pressed: it closes a tab at once, and a pinned one when pressed again. A key
 * held down is still the first press.
 */
export function useTabKeyCloser(): (place: Pick<PlaceItem, "key">, held?: boolean) => void {
  const closer = useCloser();
  return useCallback((place, held = false) => closer.closeByKey(place.key, held), [closer]);
}

/** Whether the person closed a tab in this window, not an agent or another device. */
export function useTabClosedHere(): (tabId: TabId) => boolean {
  return useCloser().closedHere;
}

/** The selected native page supplies its revision-fenced command to every close gesture. */
export function useTabCloseGuard(tabId: TabId, guard: CloseGuard | null, sessionId?: string) {
  const closer = useCloser();
  useLayoutEffect(() => {
    if (!guard) return;
    closer.guards.set(tabId, guard);
    const session = BrowserSessionIdSchema.safeParse(sessionId);
    if (session.success) closer.remember(tabId, session.data);
    return () => {
      if (closer.guards.get(tabId) === guard) closer.guards.delete(tabId);
    };
  }, [closer, guard, sessionId, tabId]);
}

const idle = { key: "", running: false, outcome: null, issue: null } as const;
const noAction = {
  getSnapshot: () => idle,
  subscribe: () => () => {},
  preflight: () => null,
  run: () => Promise.resolve({ kind: "not-sent", issue: null }),
  reconcile: () => Promise.resolve(),
  dismiss: () => {},
  dispose: () => {},
} satisfies ClientAction<TabId, void>;

/** How long a "Not closed" line stays when nothing else clears it. */
const notSentMs = 6_000;

/** The line a tab's row shows for its last close that didn't happen; null otherwise. */
export function useTabCloseLine(tabId: TabId): ActionLineValue | null {
  const closer = useContext(TabCloserContext);
  const read = useCallback(() => closer?.outcome(tabId) ?? null, [closer, tabId]);
  const subscribe = useCallback(
    (listener: () => void) => closer?.subscribe(tabId, listener) ?? (() => {}),
    [closer, tabId],
  );
  const owned = useSyncExternalStore(subscribe, read, read);
  const action = owned ?? noAction;
  const state = useClientAction(action);
  const notSent = state.outcome?.kind === "not-sent" && state.issue !== null;
  useEffect(() => {
    if (!notSent) return;
    const timer = setTimeout(action.dismiss, notSentMs);
    return () => clearTimeout(timer);
  }, [action, notSent, state.outcome]);
  return useMemo(
    () => (state.issue === null ? null : actionLine(state.issue, () => void action.reconcile())),
    [action, state.issue],
  );
}

/** The Host's in-band refusal of a tab, carried as the refusal it is. */
function tabCloseRefused(code: string): Error {
  return Object.assign(new Error("The tab was not closed."), {
    code,
    provenance: "host",
    retryable: false,
  });
}

export function TabCloserProvider({
  children,
  hostClient,
}: {
  readonly children: ReactNode;
  readonly hostClient: HostClient;
}) {
  const popUps = useRef(usePopUps());
  const closer = useMemo(
    () => createTabCloser(hostClient, (words, icon) => popUps.current.hint(words, icon)),
    [hostClient],
  );
  useEffect(() => () => closer.dispose(), [closer]);
  return <TabCloserContext.Provider value={closer}>{children}</TabCloserContext.Provider>;
}

const keptOutcomes = 32;

function createTabCloser(
  hostClient: HostClient,
  hint: PopUps["hint"],
): TabCloser & { dispose(): void } {
  const latest = new Map<TabId, ClientAction<TabId, void>>();
  const listeners = new Map<() => void, TabId>();
  const publish = () => listeners.forEach((_tabId, listener) => listener());
  const release = (action: ClientAction<TabId, void>) => {
    for (const [tabId, held] of latest) if (held === action) latest.delete(tabId);
    action.dispose();
  };
  const exists = async (tabId: TabId, signal: AbortSignal): Promise<boolean | null> => {
    try {
      signal.throwIfAborted();
      unwrapRpcResult(await hostClient.rpc["tabs.get"]({ tabId }, { signal }));
      return true;
    } catch (error) {
      return classifyClientFailure(error).code === "not_found" ? false : null;
    }
  };
  const guards = new Map<TabId, CloseGuard>();
  const background = new Map<TabId, { sessionId: BrowserSessionId; dispose(): void }>();
  const confirming = new Set<TabId>();
  const here = new Set<TabId>();
  /** The pinned tab the next ⌘W closes, until its hint goes. */
  let asked: { tabId: TabId; until: number; unsay: () => void } | null = null;
  const confirm = async (
    id: TabId,
    guard: CloseGuard | undefined,
    opening: ReturnType<typeof localOpening>,
  ) => {
    const snapshot = hostClient.getSnapshot();
    if (opening?.ready) await opening.ready.catch(() => undefined);
    if (!snapshot.tabs.get(id)) return;
    const closePage = async () => {
      if (guard) return (await guard({ type: "tab.requestClose" })).closed === true;
      const sessionId = opening?.sessionId ?? background.get(id)?.sessionId;
      if (!sessionId) return true;
      const result = await desktopBridge()?.browserPresentation?.update({
        localPage: { type: "requestClose", tabId: id, sessionId },
      });
      return result?.closed === true;
    };
    if (opening) opening.closing = true;
    if (!(await closePage().catch(() => false))) {
      if (opening) opening.closing = false;
      return;
    }
    if (opening) return closeLocalTab(hostClient, id);
    if (!snapshot.tabs.get(id)) return;
    hostClient.markLocalClosed(id);
    reconcileClose(
      hostClient,
      { deploymentId: snapshot.deploymentId, userId: snapshot.user?.id ?? null },
      async () => {
        const result = await workspaceBrowsers(hostClient).closeTabs([id]);
        const refusal = result.failed.find((row) => row.tabId === id);
        if (refusal && refusal.error.code !== "not_found")
          throw tabCloseRefused(refusal.error.code);
      },
    );
  };
  const closer: TabCloser & { dispose(): void } = {
    guards,
    closedHere: (tabId) => here.delete(tabId),
    closeByKey(tabId, held) {
      const now = Date.now();
      if (hostClient.getSnapshot().tabs.strip.pinned.includes(tabId)) {
        if (asked?.tabId !== tabId || now >= asked.until) {
          asked?.unsay();
          asked = {
            tabId,
            until: now + popUpHintMs,
            unsay: hint("Press ⌘W again to close the pinned tab", "pushpin"),
          };
          return;
        }
        if (held) return;
      }
      asked?.unsay();
      asked = null;
      closer.close([tabId]);
    },
    remember(id, sessionId) {
      if (background.get(id)?.sessionId === sessionId) return;
      background.get(id)?.dispose();
      const { tabs } = hostClient.getSnapshot();
      const dispose = tabs.subscribeTab(id, () => {
        if (tabs.get(id)) return;
        dispose();
        background.delete(id);
      });
      background.set(id, { sessionId, dispose });
    },
    close(tabIds) {
      // What followed an earlier close has happened by now.
      for (const id of here) if (!hostClient.getSnapshot().tabs.get(id)) here.delete(id);
      const ids = [...new Set(tabIds)].filter((id) => {
        if (confirming.has(id)) return false;
        const guard = guards.get(id);
        const opening = localOpening(hostClient, id);
        if (!guard && !opening?.ready && !background.has(id)) return true;
        confirming.add(id);
        here.add(id);
        void confirm(id, guard, opening)
          .catch(() => undefined)
          .finally(() => {
            confirming.delete(id);
            if (hostClient.getSnapshot().tabs.get(id)) here.delete(id);
          });
        return false;
      });
      if (!ids.length) return;
      for (const id of ids) here.add(id);
      let batch: ReturnType<HostClient["closeTabs"]> | undefined;
      const rows = ids.map((tabId) => {
        const action = createClientAction<TabId, void>(hostClient, {
          key: `close:${tabId}`,
          label: "close this tab",
          done: "closed",
          happened: "this tab closed",
          execute: async (id) => {
            const result = await (batch ??= workspaceBrowsers(hostClient).closeTabs(ids));
            const refused = result.failed.find((row) => row.tabId === id);
            if (refused) throw tabCloseRefused(refused.error.code);
          },
          reconcile: async (id, signal): Promise<ActionOutcome<void> | null> => {
            const found = await exists(id, signal);
            if (found === null) return null;
            return found
              ? { kind: "not-sent", issue: { code: "not-sent", done: "closed" } }
              : { kind: "confirmed", value: undefined };
          },
        });
        latest.get(tabId)?.dispose();
        latest.delete(tabId);
        latest.set(tabId, action);
        return { tabId, action };
      });
      // Outcomes of tabs no row shows any more must not pile up; the oldest go first.
      const observed = new Set(listeners.values());
      const stale = [...latest].filter(
        ([tabId, action]) =>
          !observed.has(tabId) && !ids.includes(tabId) && !action.getSnapshot().running,
      );
      for (const [tabId, action] of stale.slice(0, Math.max(0, latest.size - keptOutcomes))) {
        latest.delete(tabId);
        action.dispose();
      }
      publish();
      for (const { tabId, action } of rows) {
        // Held only while it has something to say: closed or dismissed lets it go.
        const settle = () => {
          const state = action.getSnapshot();
          if (state.running) return;
          if (state.outcome?.kind !== "confirmed") here.delete(tabId);
          if (latest.get(tabId) !== action) return;
          if (state.outcome?.kind !== "confirmed" && state.issue !== null) return;
          release(action);
          publish();
        };
        action.subscribe(settle);
        void action.run(tabId).then(settle);
      }
    },
    outcome: (tabId) => latest.get(tabId) ?? null,
    subscribe(tabId, listener) {
      listeners.set(listener, tabId);
      return () => listeners.delete(listener);
    },
    dispose() {
      for (const action of new Set(latest.values())) action.dispose();
      for (const entry of background.values()) entry.dispose();
      background.clear();
      latest.clear();
      listeners.clear();
      here.clear();
    },
  };
  return closer;
}
