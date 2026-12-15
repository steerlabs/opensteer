import { useCallback, useMemo, useSyncExternalStore } from "react";
import type {
  ClientConnection,
  ClientConnectionState,
} from "../connections/connection-controller.js";
import {
  mainComputerAwayFor,
  mainComputerAwayWords,
  type MainComputerAwayWords,
} from "../feedback/client-issue.js";

const noConnection = () => () => {};
const detached = () => null;

export function useClientConnection(connection: ClientConnection): ClientConnectionState;
export function useClientConnection(
  connection: ClientConnection | null,
): ClientConnectionState | null;
export function useClientConnection(
  connection: ClientConnection | null,
): ClientConnectionState | null {
  const read = connection?.getSnapshot ?? detached;
  return useSyncExternalStore(connection?.subscribe ?? noConnection, read, read);
}

/** The connection's display name, redrawing only when it changes. */
export function useClientConnectionName(connection: ClientConnection | null): string | null {
  const read = useCallback(() => connection?.getSnapshot().name ?? null, [connection]);
  return useSyncExternalStore(connection?.subscribe ?? noConnection, read, read);
}

/** Whether this connection has been ready at least once in this session. */
export function useClientConnectionEverReady(connection: ClientConnection | null): boolean {
  const read = useCallback(() => (connection?.getSnapshot().readyRevision ?? 0) > 0, [connection]);
  return useSyncExternalStore(connection?.subscribe ?? noConnection, read, read);
}

/**
 * The words for this connection while its main computer is asleep or signed out, or null while it
 * isn't, redrawing only when that changes. Actions that need it say `title` in place of an error.
 */
export function useMainComputerAway(
  connection: ClientConnection | null,
): MainComputerAwayWords | null {
  const read = useCallback(() => {
    const state = connection?.getSnapshot();
    if (!state || !mainComputerAwayFor(state)) return null;
    return `${state.signedOut ? "1" : "0"}:${state.name ?? ""}`;
  }, [connection]);
  const key = useSyncExternalStore(connection?.subscribe ?? noConnection, read, read);
  return useMemo(
    () => (key === null ? null : mainComputerAwayWords(key.slice(2), key.startsWith("1:"))),
    [key],
  );
}
