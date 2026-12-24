import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { HostClient } from "../host/client.js";
import {
  buildHomeStarters,
  dismissHomeSetup,
  dismissHomeSuggestion,
  homeSetupStarter,
  readHomeSuggestions,
  suggestionsPluginId,
  suggestionsPluginOn,
  type HomeSuggestionsData,
} from "../host/home-suggestions.js";
import type { TaskStarter } from "../host/task-starters.js";
import { usePluginDataVersion } from "./use-plugin-data-version.js";

const noop = () => {};
const emptyData: HomeSuggestionsData = { setup: null, items: [] };
const noStarters: readonly TaskStarter[] = [];
const noIds: ReadonlySet<string> = new Set();

export interface HomeSuggestionsView {
  readonly starters: readonly TaskStarter[];
  /** Hides a starter at once; it comes back only if the Home did not record the dismissal. */
  readonly dismiss: (id: string) => void;
}

/**
 * Home's starters from the Suggestions plugin the Home installed, read again on every plugin
 * change and data notice. Nothing shows without it, or while the person has it switched off. A
 * read that failed, as while the Home starts after an update, keeps what was shown and is tried
 * again once plugins answer.
 */
export function useHomeSuggestions(client: HostClient | null): HomeSuggestionsView {
  const subscribe = useCallback(
    (listener: () => void) => client?.subscribe(listener) ?? noop,
    [client],
  );
  const readPluginId = useCallback(
    () => (client ? suggestionsPluginId(client.getSnapshot()) : null),
    [client],
  );
  const readRevision = useCallback(() => {
    const snapshot = client?.getSnapshot();
    return (snapshot?.pluginsRevision ?? 0) + (snapshot?.pluginsResyncRevision ?? 0);
  }, [client]);
  const pluginId = useSyncExternalStore(subscribe, readPluginId, readPluginId);
  const revision = useSyncExternalStore(subscribe, readRevision, readRevision);
  const dataVersion = usePluginDataVersion(client, pluginId ?? "");
  const [read, setRead] = useState<{
    readonly client: HostClient;
    readonly pluginId: string;
    readonly data: HomeSuggestionsData;
  } | null>(null);
  const [hidden, setHidden] = useState<{
    readonly pluginId: string;
    readonly ids: ReadonlySet<string>;
  } | null>(null);

  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!client || !failed) return;
    // Once at first, as they may answer again by now; then only when they had stopped.
    let again = true;
    return client.subscribePluginEngine(({ status }) => {
      if (status !== "ready" && status !== "idle") again = true;
      else if (again) {
        again = false;
        setAttempt((count) => count + 1);
      }
    });
  }, [client, failed]);

  useEffect(() => {
    if (!client || !pluginId) return;
    const controller = new AbortController();
    const { signal } = controller;
    const settle = (data: HomeSuggestionsData) => {
      if (signal.aborted) return;
      setFailed(false);
      setRead({ client, pluginId, data });
    };
    void suggestionsPluginOn(client, pluginId, signal)
      .then((on) => (on ? readHomeSuggestions(client, pluginId, signal) : emptyData))
      .then(settle, () => {
        if (!signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [client, pluginId, revision, dataVersion, attempt]);

  const dismiss = useCallback(
    (id: string) => {
      if (!client || !pluginId) return;
      const update = (change: (ids: Set<string>) => void) =>
        setHidden((current) => {
          const ids = new Set(current?.pluginId === pluginId ? current.ids : noIds);
          change(ids);
          return { pluginId, ids };
        });
      update((ids) => ids.add(id));
      const work =
        id === homeSetupStarter.id
          ? dismissHomeSetup(client, pluginId)
          : dismissHomeSuggestion(client, pluginId, id);
      void work.catch(() => update((ids) => ids.delete(id)));
    },
    [client, pluginId],
  );

  if (!client || !pluginId || read?.client !== client || read.pluginId !== pluginId)
    return { starters: noStarters, dismiss };
  const ids = hidden?.pluginId === pluginId ? hidden.ids : noIds;
  const { data } = read;
  return {
    starters: buildHomeStarters({
      setup:
        (data.setup === "offered" || data.setup === "started") && ids.has(homeSetupStarter.id)
          ? "dismissed"
          : data.setup,
      items: data.items.filter(({ id }) => !ids.has(id)),
    }),
    dismiss,
  };
}
