import type { HostClient, HostSnapshot } from "./client.js";

export type HostSnapshotSelector<Selection> = (snapshot: HostSnapshot) => Selection;
export type HostSelectionEquality<Selection> = (previous: Selection, next: Selection) => boolean;
export type HostSnapshotSource = Pick<HostClient, "getSnapshot" | "subscribe" | "snapshotReader">;

/**
 * Consumers share the Host subscription and the subscription to its tab store.
 * Each screen can still select at the smallest useful granularity.
 */
export interface HostSnapshotStore {
  readonly getSnapshot: () => HostSnapshot;
  readonly getNotificationVersion: () => number;
  readonly subscribe: (listener: () => void) => () => void;
  /** A reader of its own, for a client whose fields are read on demand. */
  readonly reader?: () => SnapshotReader;
}

/**
 * One mounted reader of the snapshot. Fields read through `view` are what it needs; they stay
 * current while it is open and for a short grace after its last close.
 */
export interface SnapshotReader {
  view(snapshot: HostSnapshot): HostSnapshot;
  open(): void;
  close(): void;
}

const stores = new WeakMap<HostSnapshotSource, HostSnapshotStore>();
const tracked = new WeakMap<object, HostSnapshot>();

/**
 * A view of the snapshot that calls `read` with each field read through it. Equal snapshots give
 * the same view, so selections keep their identity.
 */
export function trackSnapshot(
  snapshot: HostSnapshot,
  views: WeakMap<HostSnapshot, HostSnapshot>,
  read: (field: PropertyKey) => void,
): HostSnapshot {
  snapshot = rawSnapshot(snapshot);
  const held = views.get(snapshot);
  if (held) return held;
  const view = new Proxy(snapshot, {
    get(target, field, receiver) {
      read(field);
      return Reflect.get(target, field, receiver);
    },
  });
  tracked.set(view, snapshot);
  views.set(snapshot, view);
  return view;
}

/** The snapshot under a tracked view; comparing raw snapshots reads nothing on anyone's behalf. */
export function rawSnapshot<Value>(value: Value): Value {
  return (
    typeof value === "object" && value !== null ? (tracked.get(value) ?? value) : value
  ) as Value;
}

function createHostSnapshotStore(hostClient: HostSnapshotSource): HostSnapshotStore {
  const listeners = new Set<() => void>();
  let unsubscribeFromClient: (() => void) | null = null;
  let tabs: { store: HostSnapshot["tabs"]; revision: number; unsubscribe: () => void } | undefined;
  let observedTabs: { store: HostSnapshot["tabs"]; revision: number } | undefined;
  let notificationVersion = 0;

  const syncTabsVersion = () => {
    const store = rawSnapshot(hostClient.getSnapshot()).tabs;
    if (
      store !== observedTabs?.store ||
      (store !== undefined && store.revision !== observedTabs?.revision)
    ) {
      observedTabs = store ? { store, revision: store.revision } : undefined;
      notificationVersion += 1;
    }
    return notificationVersion;
  };

  const publish = () => {
    const store = rawSnapshot(hostClient.getSnapshot()).tabs;
    observedTabs = store ? { store, revision: store.revision } : undefined;
    notificationVersion += 1;
    for (const listener of listeners) listener();
  };

  const observeTabs = () => {
    const store = rawSnapshot(hostClient.getSnapshot()).tabs;
    if (!store || typeof store.subscribe !== "function") {
      tabs?.unsubscribe();
      tabs = undefined;
      return;
    }
    if (tabs?.store === store) {
      // The real Host also forwards tab changes through its own subscription.
      tabs.revision = store.revision;
      return;
    }
    tabs?.unsubscribe();
    tabs = {
      store,
      revision: store.revision,
      unsubscribe: store.subscribe(() => {
        if (tabs?.store !== store || tabs.revision === store.revision) return;
        tabs.revision = store.revision;
        publish();
      }),
    };
  };

  return {
    getSnapshot: hostClient.getSnapshot,
    getNotificationVersion: syncTabsVersion,
    ...(hostClient.snapshotReader ? { reader: hostClient.snapshotReader } : {}),
    subscribe: (listener) => {
      listeners.add(listener);
      if (listeners.size === 1) {
        observeTabs();
        unsubscribeFromClient = hostClient.subscribe(() => {
          observeTabs();
          publish();
        });
      }

      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(listener);
        if (listeners.size !== 0) return;
        unsubscribeFromClient?.();
        unsubscribeFromClient = null;
        tabs?.unsubscribe();
        tabs = undefined;
      };
    },
  };
}

export function hostSnapshotStore(hostClient: HostSnapshotSource): HostSnapshotStore {
  const current = stores.get(hostClient);
  if (current) return current;
  const created = createHostSnapshotStore(hostClient);
  stores.set(hostClient, created);
  return created;
}

export interface HostSelection<Selection> {
  readonly getSnapshot: () => Selection;
  /** Calls the listener only when this selection, not the whole snapshot, changed. */
  readonly subscribe: (listener: () => void) => () => void;
}

export function memoizeSnapshotSelector<Snapshot, Selection>(
  selector: (snapshot: Snapshot) => Selection,
  isEqual: HostSelectionEquality<Selection>,
  committed?: () => { readonly value: Selection } | undefined,
): (snapshot: Snapshot, notificationVersion: number) => Selection {
  let memo: { snapshot: Snapshot; notificationVersion: number; value: Selection } | undefined;
  return (snapshot, notificationVersion) => {
    if (
      memo &&
      memo.notificationVersion === notificationVersion &&
      Object.is(memo.snapshot, snapshot)
    )
      return memo.value;
    const next = selector(snapshot);
    const previous = memo ?? committed?.();
    const value =
      previous && isEqual(rawSnapshot(previous.value), rawSnapshot(next)) ? previous.value : next;
    memo = { snapshot, notificationVersion, value };
    return value;
  };
}

/**
 * Cache selector results by semantic equality. A subscriber only re-reads when
 * this returned identity changes.
 */
export function createHostSelection<Selection>(
  store: HostSnapshotStore,
  selector: HostSnapshotSelector<Selection>,
  isEqual: HostSelectionEquality<Selection> = Object.is,
  /** The mounted reader this selection reads for; one of its own when none is given. */
  reader: SnapshotReader | undefined = store.reader?.(),
): HostSelection<Selection> {
  const select = memoizeSnapshotSelector(
    (snapshot: HostSnapshot) => selector(reader ? reader.view(snapshot) : snapshot),
    isEqual,
  );
  const getSnapshot = () => {
    return select(store.getSnapshot(), store.getNotificationVersion());
  };

  return {
    getSnapshot,
    subscribe: (listener) => {
      reader?.open();
      let value = getSnapshot();
      const unsubscribe = store.subscribe(() => {
        const next = getSnapshot();
        if (Object.is(next, value)) return;
        value = next;
        listener();
      });
      let open = true;
      return () => {
        if (!open) return;
        open = false;
        unsubscribe();
        reader?.close();
      };
    },
  };
}
