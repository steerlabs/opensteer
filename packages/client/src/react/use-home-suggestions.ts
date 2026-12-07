import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { HostClient } from "../host/client.js";
import {
  buildHomeStarters,
  dismissHomeSetup,
  dismissHomeSuggestion,
  findSuggestionsPlugin,
  homeSetupStarter,
  readHomeSuggestions,
  type HomeSuggestionsData,
} from "../host/home-suggestions.js";
import { pluginDataVersion } from "../host/plugin-data.js";
import type { TaskStarter } from "../host/task-starters.js";
import { usePluginDataVersion } from "./use-plugin-data-version.js";

const noop = () => {};
const emptyData: HomeSuggestionsData = { setup: null, items: [] };
const noStarters: readonly TaskStarter[] = [];

interface HomeSuggestionsView extends HomeSuggestionsData {
  readonly starters: readonly TaskStarter[];
  readonly dismiss: (id: string) => void;
  readonly dismissSetup: () => void;
  readonly loading: boolean;
}

const disconnected: HomeSuggestionsView = {
  ...emptyData,
  starters: noStarters,
  dismiss: noop,
  dismissSetup: noop,
  loading: false,
};

interface Discovery {
  readonly client: HostClient;
  readonly revision: number;
  readonly pluginId: string | null;
}

interface Target {
  readonly client: HostClient;
  readonly pluginId: string;
  readonly pending: Set<string>;
}

interface View {
  readonly target: Target;
  readonly data: HomeSuggestionsData;
  readonly loaded: boolean;
  /** A pending dismissal is null. A confirmed one masks reads already in flight. */
  readonly dismissals: ReadonlyMap<string, number | null>;
}

function containsStarter(data: HomeSuggestionsData, id: string): boolean {
  if (id === homeSetupStarter.id) return data.setup === "offered";
  return data.items.some((item) => item.id === id);
}

export function useHomeSuggestions(
  client: HostClient | null,
  options?: { readonly frozen?: boolean },
): HomeSuggestionsView {
  const frozen = options?.frozen ?? false;
  const readRevision = useCallback(() => {
    const snapshot = client?.getSnapshot();
    return (snapshot?.pluginsRevision ?? 0) + (snapshot?.pluginsResyncRevision ?? 0);
  }, [client]);
  const subscribe = useCallback(
    (listener: () => void) => client?.subscribe(listener) ?? noop,
    [client],
  );
  const revision = useSyncExternalStore(subscribe, readRevision, readRevision);
  const [discovery, setDiscovery] = useState<Discovery | null>(null);
  useEffect(() => {
    if (!client) return;
    const controller = new AbortController();
    const { signal } = controller;
    const settle = (pluginId: string | null) => {
      if (!signal.aborted && readRevision() === revision)
        setDiscovery({ client, revision, pluginId });
    };
    void findSuggestionsPlugin(client, signal).then(settle, () => settle(null));
    return () => controller.abort();
  }, [client, readRevision, revision]);

  const inventory = discovery?.client === client ? discovery : null;
  const pluginId = inventory?.pluginId ?? null;
  const target = useMemo<Target | null>(
    () => (client && pluginId !== null ? { client, pluginId, pending: new Set() } : null),
    [client, pluginId],
  );
  const inventoryCurrent = inventory?.revision === revision;
  // Recheck inventory before calling the plugin after an access change or reconnect.
  const readTarget = inventoryCurrent ? target : null;
  const dataVersion = usePluginDataVersion(target?.client ?? null, pluginId ?? "");
  const [view, setView] = useState<View | null>(null);
  const sequence = useRef(0);
  const latestRead = useRef<{ target: Target; data: HomeSuggestionsData } | null>(null);
  const held = useRef<{
    target: Target | null;
    loaded: boolean;
    starters: readonly TaskStarter[];
    items: HomeSuggestionsData["items"];
  } | null>(null);

  useEffect(() => {
    if (!readTarget) return;
    const controller = new AbortController();
    const request = ++sequence.current;
    const settle = (data: HomeSuggestionsData) => {
      if (
        controller.signal.aborted ||
        readRevision() !== revision ||
        pluginDataVersion(readTarget.client.getSnapshot(), readTarget.pluginId) !== dataVersion
      )
        return;
      latestRead.current = { target: readTarget, data };
      setView((previous) => ({
        target: readTarget,
        data,
        loaded: true,
        dismissals: new Map(
          previous?.target === readTarget
            ? [...previous.dismissals].filter(
                ([, through]) => through === null || through >= request,
              )
            : [],
        ),
      }));
    };
    void readHomeSuggestions(readTarget.client, readTarget.pluginId, controller.signal).then(
      settle,
      () => settle(emptyData),
    );
    return () => controller.abort();
  }, [readTarget, dataVersion, readRevision, revision]);

  const current = view?.target === target ? view : null;
  const server = current?.data ?? emptyData;
  const hidden = current?.dismissals;
  const dismiss = useCallback(
    (id: string) => {
      const active = readTarget ?? target;
      if (!active || hidden?.has(id) || active.pending.has(id)) return;
      active.pending.add(id);
      setView((previous) => {
        const existing = previous?.target === active ? previous : null;
        return {
          target: active,
          data: existing?.data ?? emptyData,
          loaded: existing?.loaded ?? false,
          dismissals: new Map(existing?.dismissals).set(id, null),
        };
      });
      const settle = (confirmed: boolean) => {
        active.pending.delete(id);
        const latest = latestRead.current;
        if (
          held.current?.target === active &&
          (confirmed || (latest?.target === active && !containsStarter(latest.data, id)))
        ) {
          held.current = {
            ...held.current,
            starters: held.current.starters.filter((starter) => starter.id !== id),
          };
        }
        const through = sequence.current;
        setView((previous) => {
          if (previous?.target !== active) return previous;
          const dismissals = new Map(previous.dismissals);
          if (confirmed) dismissals.set(id, through);
          else dismissals.delete(id);
          return { ...previous, dismissals };
        });
      };
      const work =
        id === homeSetupStarter.id
          ? dismissHomeSetup(active.client, active.pluginId)
          : dismissHomeSuggestion(active.client, active.pluginId, id);
      void work.then(
        () => settle(true),
        () => settle(false),
      );
    },
    [hidden, readTarget, target],
  );
  const dismissSetup = useCallback(() => dismiss(homeSetupStarter.id), [dismiss]);

  const data = hidden?.size
    ? {
        setup:
          server.setup === "offered" && hidden.has(homeSetupStarter.id)
            ? ("dismissed" as const)
            : server.setup,
        items: server.items.filter(({ id }) => !hidden.has(id)),
      }
    : server;
  const loaded = current?.loaded ?? false;
  const nowMs = Date.now();
  const liveStarters = target ? buildHomeStarters(data, { nowMs }) : noStarters;
  useLayoutEffect(() => {
    if (!frozen || held.current?.target !== target || !held.current.loaded)
      held.current = { target, loaded, starters: liveStarters, items: data.items };
  }, [data.items, frozen, liveStarters, loaded, target]);

  let starters = liveStarters;
  if (frozen) {
    const display = held.current;
    starters =
      display?.target === target && display.loaded
        ? display.starters.filter(({ id }) => {
            if (id === undefined || hidden?.has(id)) return false;
            if (id === homeSetupStarter.id) return true;
            const expiresAt = display.items.find((item) => item.id === id)?.expiresAt;
            return expiresAt === undefined || Date.parse(expiresAt) > nowMs;
          })
        : liveStarters;
  }

  return client
    ? {
        ...data,
        starters,
        dismiss,
        dismissSetup,
        loading: !inventoryCurrent || (target !== null && !current?.loaded),
      }
    : disconnected;
}
