import { useCallback, useEffect, useSyncExternalStore } from "react";

const shown = new Map<string, number>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const changed = () => {
  for (const listener of listeners) listener();
};

/** These are on screen to be answered, for as long as what calls it is. */
export function useShowsAsks(requestIds: readonly string[]): void {
  const ids = requestIds.join("\n");
  useEffect(() => {
    if (!ids) return;
    const showing = ids.split("\n");
    for (const id of showing) shown.set(id, (shown.get(id) ?? 0) + 1);
    changed();
    return () => {
      for (const id of showing) {
        const rest = (shown.get(id) ?? 1) - 1;
        if (rest > 0) shown.set(id, rest);
        else shown.delete(id);
      }
      changed();
    };
  }, [ids]);
}

/** Whether this one is, wherever it is shown: its pop-up steps aside meanwhile. */
export function useAskInView(requestId: string): boolean {
  const read = useCallback(() => shown.has(requestId), [requestId]);
  return useSyncExternalStore(subscribe, read, read);
}
