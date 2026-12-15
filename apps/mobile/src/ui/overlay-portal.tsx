import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { BackHandler, StyleSheet, View } from "react-native";

/**
 * A layer over a whole window that a component deep in a list can draw into, for a menu that
 * must not be clipped by its card or scroll view.
 *
 * React Native has no `createPortal`, and a `Modal` is a window of its own: it takes focus from
 * the field being typed in, which closes the keyboard under a composer's menu. So what a portal
 * holds is projected, after each commit, into the layer of the nearest `OverlayPortalProvider`,
 * drawn over everything the provider holds. The app mounts one over its navigator; a sheet's
 * `Modal` mounts its own, because Android draws a `Modal` in a native window above the app's, and
 * a menu projected into the app's layer from inside one would be drawn behind it.
 *
 * Each layer also keeps the Back of whatever it holds open, innermost last: Back steps out of an
 * open menu before it reaches the screen or sheet beneath. The app's layer answers the system's
 * Back itself; a `Modal` takes Back for its own `onRequestClose`, which asks its layer first
 * (`dismissTop`). The layer draws nothing — and costs nothing — while no portal is open.
 */

type Entries = ReadonlyMap<number, ReactNode>;

/** One window's overlay layer: what its portals hold, and the Back of what is open in it. */
export interface OverlayPortalLayer {
  /**
   * Runs the Back of the overlay opened last in this layer. False when none is open, so the
   * window's own Back (a sheet's close, a screen's pop) goes on.
   */
  readonly dismissTop: () => boolean;
  /** @internal */ readonly store: OverlayPortalStore;
}

interface OverlayPortalStore {
  readonly allocate: () => number;
  readonly backDepth: () => number;
  readonly pushBack: (handler: () => void) => () => void;
  readonly remove: (key: number) => void;
  readonly set: (key: number, node: ReactNode) => void;
  readonly snapshot: () => Entries;
  readonly subscribe: (listener: () => void) => () => void;
}

/** A layer of its own, for a window that draws a provider (`OverlayPortalProvider`'s `layer`). */
export function createOverlayPortalLayer(): OverlayPortalLayer {
  let nextKey = 0;
  const entries = new Map<number, ReactNode>();
  const backs: { readonly handler: () => void }[] = [];
  const listeners = new Set<() => void>();
  let snapshot: Entries = new Map();

  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  const emit = (): void => {
    snapshot = new Map(entries);
    notify();
  };

  const store: OverlayPortalStore = {
    allocate: () => nextKey++,
    backDepth: () => backs.length,
    pushBack: (handler) => {
      const entry = { handler };
      backs.push(entry);
      notify();
      return () => {
        const index = backs.indexOf(entry);
        if (index === -1) return;
        backs.splice(index, 1);
        notify();
      };
    },
    remove: (key) => {
      if (!entries.delete(key)) return;
      emit();
    },
    set: (key, node) => {
      entries.set(key, node);
      emit();
    },
    snapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    dismissTop: () => {
      const top = backs[backs.length - 1];
      if (top === undefined) return false;
      top.handler();
      return true;
    },
    store,
  };
}

const OverlayPortalContext = createContext<OverlayPortalLayer | null>(null);

/**
 * Gives what it holds a layer of its own, drawn over them. `layer` is for a window whose Back
 * comes from outside the tree (a `Modal`'s `onRequestClose`): it asks `layer.dismissTop()`.
 * `hardwareBack` is for the app's own window, where the system's Back goes to `BackHandler`.
 */
export function OverlayPortalProvider(props: {
  readonly children: ReactNode;
  readonly hardwareBack?: boolean;
  readonly layer?: OverlayPortalLayer;
}): ReactNode {
  const [own] = useState(createOverlayPortalLayer);
  const layer = props.layer ?? own;
  return (
    <OverlayPortalContext value={layer}>
      <OverlayPortalContent layer={layer}>{props.children}</OverlayPortalContent>
      <OverlayPortalHost layer={layer} />
      {props.hardwareBack === true ? <HardwareBack layer={layer} /> : null}
    </OverlayPortalContext>
  );
}

/**
 * Keeps the window's content inside one non-collapsing host so opening an overlay hides the
 * background from Android TalkBack (`no-hide-descendants`) without reparenting the tree.
 */
function OverlayPortalContent(props: {
  readonly children: ReactNode;
  readonly layer: OverlayPortalLayer;
}): ReactNode {
  const { store } = props.layer;
  const open = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot).size > 0;
  return (
    <View
      collapsable={false}
      importantForAccessibility={open ? "no-hide-descendants" : "auto"}
      style={styles.content}
    >
      {props.children}
    </View>
  );
}

/**
 * Answers the system's Back while something is open in the layer. Subscribed only then, so it is
 * the newest listener — ahead of a screen's own — exactly while a menu is open over it.
 */
function HardwareBack(props: { readonly layer: OverlayPortalLayer }): null {
  const { store } = props.layer;
  const open = useSyncExternalStore(store.subscribe, store.backDepth, store.backDepth) > 0;
  useEffect(() => {
    if (!open) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () =>
      props.layer.dismissTop(),
    );
    return () => subscription.remove();
  }, [open, props.layer]);
  return null;
}

/** The nearest layer, or null outside every provider (where nothing projects). */
export function useOverlayPortalLayer(): OverlayPortalLayer | null {
  return useContext(OverlayPortalContext);
}

/**
 * Keeps `handler` as the layer's Back while `active`: it runs ahead of the window's own Back (the
 * app's screens, a sheet's close) until it is released. Outside every provider it listens to the
 * system's Back directly.
 */
export function useOverlayBack(active: boolean, handler: () => void): void {
  const layer = useOverlayPortalLayer();
  // The latest handler, without registering again: a new place on the stack would put this
  // overlay's Back ahead of one opened after it.
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => {
    if (!active) return;
    const run = (): void => latest.current();
    if (layer === null) {
      const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
        run();
        return true;
      });
      return () => subscription.remove();
    }
    return layer.store.pushBack(run);
  }, [active, layer]);
}

/** Draws its children in its window's overlay layer, above everything there, while mounted. */
export function OverlayPortal(props: { readonly children: ReactNode }): null {
  const layer = useOverlayPortalLayer();
  const store = layer?.store ?? null;
  const [key] = useState(() => store?.allocate() ?? -1);

  // Re-project after every render, so a menu that changes while open (a submenu drilled into)
  // shows its current content.
  useEffect(() => {
    store?.set(key, props.children);
  });

  // Removed only on unmount: deleting on every projection would move the entry to the end of the
  // map and stack it over an overlay opened after it.
  useEffect(() => () => store?.remove(key), [key, store]);

  return null;
}

/** The overlay layer itself, over what its provider holds. Nothing while no portal is open. */
function OverlayPortalHost(props: { readonly layer: OverlayPortalLayer }): ReactNode {
  const { store } = props.layer;
  const current = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  if (current.size === 0) return null;
  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      {[...current.entries()].map(([key, node]) => (
        <View key={key} pointerEvents="box-none" style={StyleSheet.absoluteFill}>
          {node}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { flex: 1 },
});
