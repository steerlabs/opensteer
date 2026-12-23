import { useCallback, useSyncExternalStore } from "react";
import {
  browserTabReturnOf,
  noteKey,
  reopenedTabNote,
  TabReturnNotes,
} from "../host/tab-viewers.js";
import type { TabId } from "@opensteer/core";
import type { HostClient } from "../host/client.js";

type TabClient = Pick<HostClient, "getSnapshot">;
const byClient = new WeakMap<TabClient, TabReturnNotes>();

export function useTabReturn(
  hostClient: TabClient,
  tabId: string | null,
  reopenedAt?: number | null,
) {
  const tabs = hostClient.getSnapshot().tabs;
  const computerId = useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        tabId === null ? () => {} : tabs.subscribeTab(tabId as TabId, listener),
      [tabs, tabId],
    ),
    useCallback(() => {
      const listed = tabId === null ? undefined : tabs.get(tabId as TabId);
      return listed?.kind === "page" ? listed.computer.computerId : null;
    }, [tabs, tabId]),
  );
  let notes = byClient.get(hostClient);
  if (!notes) {
    notes = new TabReturnNotes();
    byClient.set(hostClient, notes);
  }
  useSyncExternalStore(notes.subscribe, notes.version, notes.version);
  const tab = browserTabReturnOf({ kind: "kept" }, reopenedAt);
  const key = computerId && tabId && tab.kind !== "kept" ? noteKey(computerId, tabId, tab) : null;
  const seen = useCallback(() => {
    if (key) notes.markSeen(key);
  }, [notes, key]);
  return { note: key && !notes.has(key) ? reopenedTabNote() : null, noteKey: key, seen };
}
