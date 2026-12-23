import type { ClientConnection } from "@opensteer/client/connections";
import { useIsFocused } from "@react-navigation/native";
import { useEffect } from "react";

/** Gates explaining a focused route; while any is up, the pill steps aside. */
const gates = new Set<object>();
const gateListeners = new Set<() => void>();
export const subscribeGates = (listener: () => void) => {
  gateListeners.add(listener);
  return () => gateListeners.delete(listener);
};
export const gated = () => gates.size > 0;
function changedGates(): void {
  for (const listener of gateListeners) listener();
}

/**
 * Said by a screen while it shows a gate, or a sheet that already explains the
 * connection: the pill would only repeat it.
 */
export function useShellGate(shown: boolean): void {
  const focused = useIsFocused();
  useEffect(() => {
    if (!shown || !focused) return;
    const token = {};
    gates.add(token);
    changedGates();
    return () => {
      gates.delete(token);
      changedGates();
    };
  }, [focused, shown]);
}

/**
 * Connections whose interruption the focused screen's bar says ("Reconnecting…" under
 * a thread's title): while one is, the pill leaves that
 * connection's own trying to the bar and floats over no one's words for it.
 */
const inBar = new Map<object, ClientConnection>();
const barListeners = new Set<() => void>();
export const subscribeBars = (listener: () => void) => {
  barListeners.add(listener);
  return () => barListeners.delete(listener);
};
export function saidInBar(connection: ClientConnection): boolean {
  for (const each of inBar.values()) if (each === connection) return true;
  return false;
}
function changedBars(): void {
  for (const listener of barListeners) listener();
}

/**
 * Said by a bar that can carry this connection's state while its screen is
 * focused. It holds for as long as the bar could say it, not only while it
 * does, so the pill never shows for the moment between the two. A screen that
 * needs no Home says it too, such as a page of this phone's own browser: a pill
 * over it would only be in the way.
 */
export function useConnectionInBar(connection: ClientConnection | null): void {
  const focused = useIsFocused();
  useEffect(() => {
    if (connection === null || !focused) return;
    const token = {};
    inBar.set(token, connection);
    changedBars();
    return () => {
      inBar.delete(token);
      changedBars();
    };
  }, [connection, focused]);
}
