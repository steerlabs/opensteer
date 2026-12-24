import { useSyncExternalStore } from "react";

/** The connection pill's height, which a bar row centres it in. */
export const pillHeight = 36;

/** Whether the connection pill floats under the focused bar now, over a page's first rows. */
let floats = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const read = () => floats;

export function publishPill(next: boolean): void {
  if (next === floats) return;
  floats = next;
  for (const listener of listeners) listener();
}

/** For a page that starts right under its bar: it leaves the pill a row of its own. */
export const usePillFloats = (): boolean => useSyncExternalStore(subscribe, read, read);
