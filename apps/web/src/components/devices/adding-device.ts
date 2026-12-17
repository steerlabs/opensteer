import { useEffect, useSyncExternalStore } from "react";

let open = 0;
const listeners = new Set<() => void>();

function changed(by: number) {
  open += by;
  for (const listener of listeners) listener();
}

/** Marks Add a device open while the calling dialog is mounted. */
export function useAddDeviceOpen(): void {
  useEffect(() => {
    changed(1);
    return () => changed(-1);
  }, []);
}

/** Whether Add a device is open, which says itself when a phone joins. */
export function useAddingDevice(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => open > 0,
  );
}
