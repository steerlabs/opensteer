import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { workspaceBrowsers } from "../host/browser-controller.js";
import type { HostClient } from "../host/client.js";
import type { HostedBrowser } from "../host/hosted-browser.js";
import { hostedIdentity } from "../host/hosted-browser-home.js";
import { reportRunPlacePicture } from "../host/run-place-picture.js";
import { useTab } from "./use-tabs.js";
import { useTabPreviewImage } from "./use-tab-preview.js";
import { useHostSelector } from "./use-host-snapshot.js";
import { TabIdSchema, type TabId } from "@opensteer/core";

export function useHostedLaunch(client: HostClient) {
  const workspace = workspaceBrowsers(client);
  return useSyncExternalStore(workspace.subscribe, workspace.launching, workspace.launching);
}

export function useHostedPage(client: HostClient, tabId: string | null) {
  return useHostSelector(client, (snapshot) => {
    if (!hostedIdentity(tabId ?? undefined)) return undefined;
    // Restoring a cold workspace may need the placement even before its tab row arrives.
    void snapshot.browserPlacements;
    return workspaceBrowsers(client).forTab(tabId ?? undefined).hosted;
  });
}

export function useHostedState(browser: HostedBrowser) {
  return useSyncExternalStore(browser.subscribe, browser.getSnapshot, browser.getSnapshot);
}

/** A pin outlives its guest. Selecting it opens the saved address once. If
 * the page ends while on screen, wait for the person instead of looping. */
export function useHostedRestore(
  client: HostClient,
  tabId: string | null,
  visible: boolean,
  show: (id: TabId) => void,
) {
  const tab = useTab(client, tabId);
  const asleep = tab?.state === "asleep";
  const selection = useRef<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const restore = useCallback(() => {
    if (!tabId || !asleep || pending === tabId) return;
    setPending(tabId);
    void workspaceBrowsers(client)
      .reopenTab(TabIdSchema.parse(tabId))
      .then(
        (replacement) => {
          if (selection.current === tabId) show(replacement.tabId);
        },
        () => setPending(null),
      );
  }, [asleep, client, pending, show, tabId]);
  useEffect(() => {
    const next = visible ? tabId : null;
    if (next !== selection.current) {
      selection.current = next;
      if (next && asleep) restore();
    }
  }, [asleep, restore, tabId, visible]);
  return { asleep, restore, opening: pending === tabId && !!tabId };
}

export function useHostedWatch(
  client: HostClient,
  person: HostedBrowser,
  tabId: string,
  threadId: string,
  shown: boolean,
  onPainted: (painted: boolean) => void,
) {
  const watch = useMemo(() => person.watch(TabIdSchema.parse(tabId)), [person, tabId]);
  const state = useHostedState(watch);
  const tab = useTab(client, tabId);
  const closed = state.phase === "signedOut" || state.phase === "closed" || state.phase === "ended";
  const { picture } = useTabPreviewImage(client, closed ? null : (tab ?? null), {
    enabled: shown && !closed,
  });
  const live =
    shown && state.phase === "live" && state.tabs.some((tab) => tab.id === watch.guest(tabId));
  const painted = live || !!picture || !!state.painted;
  const width = picture?.width ?? 1280;
  const height = picture?.height ?? 720;
  useEffect(() => {
    onPainted(painted);
    reportRunPlacePicture(
      client,
      threadId,
      tabId,
      painted ? { kind: "drawn", width, height, stale: !live } : { kind: "cleared" },
    );
  }, [client, threadId, tabId, onPainted, painted, width, height, live]);
  return { watch, live, painted, picture: state.painted ? null : picture, phase: state.phase };
}

export function useHostedDocument(client: HostClient, tabId: string | null) {
  const browser = useHostedPage(client, tabId);
  const read = useCallback(
    () => browser?.document(tabId ?? "")?.documentId ?? null,
    [browser, tabId],
  );
  return useSyncExternalStore(browser?.subscribe ?? quiet, read, read);
}
const quiet = () => () => undefined;

/** Browser-provided icons are display data only. Never fetch a page-supplied location. */
export function hostedIcon(value: string | undefined) {
  return value &&
    value.length <= 262144 &&
    /^data:image\/(?:png|jpeg|gif|webp|x-icon);base64,[a-z0-9+/]+=*$/iu.test(value)
    ? value
    : null;
}
export function useHostedMark(client: HostClient, tabId: string) {
  const browser = useHostedPage(client, tabId);
  const id = browser?.guest(tabId);
  const readRow = useCallback(
    () => browser?.getSnapshot().tabs.find((tab) => tab.id === id),
    [browser, id],
  );
  const readAttention = useCallback(
    () => !!id && browser?.getSnapshot().attention?.tabId === id,
    [browser, id],
  );
  const row = useSyncExternalStore(browser?.subscribe ?? quiet, readRow, readRow);
  const attention = useSyncExternalStore(browser?.subscribe ?? quiet, readAttention, readAttention);
  if (!row) return null;
  return { icon: hostedIcon(row.icon), audible: row.audible, attention };
}
