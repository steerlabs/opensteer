import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { HostClient, HostSnapshot } from "../host/client.js";
import {
  hostSnapshotStore,
  memoizeSnapshotSelector,
  type HostSelectionEquality,
  type HostSnapshotSelector,
  type HostSnapshotSource,
} from "../host/host-snapshot-store.js";

interface SnapshotSource<Snapshot> {
  readonly getSnapshot: () => Snapshot;
  readonly getNotificationVersion?: () => number;
  readonly subscribe: (listener: () => void) => () => void;
}

export function useSnapshotSelector<Snapshot, Selection>(
  source: SnapshotSource<Snapshot>,
  selector: (snapshot: Snapshot) => Selection,
  isEqual: HostSelectionEquality<Selection> = Object.is,
): Selection {
  const committed = useRef<{
    readonly source: SnapshotSource<Snapshot>;
    readonly value: Selection;
  }>(undefined);
  const notificationVersion = useRef(0);
  const subscribe = useCallback(
    (listener: () => void) =>
      source.subscribe(() => {
        notificationVersion.current += 1;
        listener();
      }),
    [source],
  );
  const getSelection = useMemo(() => {
    const select = memoizeSnapshotSelector(selector, isEqual, () =>
      committed.current?.source === source ? committed.current : undefined,
    );
    return () =>
      select(
        source.getSnapshot(),
        source.getNotificationVersion?.() ?? notificationVersion.current,
      );
  }, [source, selector, isEqual]);
  const value = useSyncExternalStore(subscribe, getSelection, getSelection);
  useEffect(() => {
    committed.current = { source, value };
  }, [source, value]);
  return value;
}

export function useHostSelector<Selection>(
  hostClient: HostSnapshotSource,
  selector: HostSnapshotSelector<Selection>,
  isEqual: HostSelectionEquality<Selection> = Object.is,
): Selection {
  const store = hostSnapshotStore(hostClient);
  const source = useMemo(() => {
    const reader = store.reader?.();
    if (!reader) return store;
    return {
      getSnapshot: () => reader.view(store.getSnapshot()),
      getNotificationVersion: store.getNotificationVersion,
      subscribe: (listener: () => void) => {
        reader.open();
        const unsubscribe = store.subscribe(listener);
        return () => {
          unsubscribe();
          reader.close();
        };
      },
    };
  }, [store]);
  return useSnapshotSelector(source, selector, isEqual);
}

const selectCompany = (snapshot: HostSnapshot) => snapshot.company ?? null;

/** The company this Home works for, or null. Its times are as of the last change. */
export function useCompany(client: HostClient) {
  return useHostSelector(client, selectCompany);
}

const idleSubscribe = () => () => undefined;

/**
 * Like `useHostSelector`, but creates and opens its `SnapshotReader` strictly while `active` is
 * true and calls `reader.close()` immediately when `active` flips to false so idle surfaces hold
 * zero resource subscriptions. A client that hasn't attached yet is also idle.
 */
export function useHostSelectorWhen<Selection>(
  hostClient: HostSnapshotSource | null,
  active: boolean,
  selector: HostSnapshotSelector<Selection>,
  fallback: Selection,
  isEqual: HostSelectionEquality<Selection> = Object.is,
): Selection {
  const store = hostClient && hostSnapshotStore(hostClient);
  const source = useMemo<SnapshotSource<HostSnapshot | null>>(() => {
    if (!active || !store) {
      return {
        getSnapshot: () => null,
        subscribe: idleSubscribe,
      };
    }
    const reader = store.reader?.();
    if (!reader) return store;
    return {
      getSnapshot: () => reader.view(store.getSnapshot()),
      getNotificationVersion: store.getNotificationVersion,
      subscribe: (listener: () => void) => {
        reader.open();
        const unsubscribe = store.subscribe(listener);
        return () => {
          unsubscribe();
          reader.close();
        };
      },
    };
  }, [active, store]);
  const select = useCallback(
    (snapshot: HostSnapshot | null): Selection =>
      snapshot === null ? fallback : selector(snapshot),
    [fallback, selector],
  );
  return useSnapshotSelector(source, select, isEqual);
}

const selectSnapshot = (snapshot: HostSnapshot) => snapshot;

export function useHostSnapshot(
  hostClient: HostClient,
  isEqual: HostSelectionEquality<HostSnapshot> = Object.is,
) {
  const snapshot = useHostSelector(hostClient, selectSnapshot, isEqual);
  return { snapshot };
}
