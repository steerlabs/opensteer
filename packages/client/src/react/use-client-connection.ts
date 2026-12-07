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

export function useClientConnection(connection: ClientConnection): ClientConnectionState {
  return useSyncExternalStore(connection.subscribe, connection.getSnapshot, connection.getSnapshot);
}

const noConnection = () => () => {};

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
 * The words for this connection while its main computer is asleep, or null while it isn't,
 * redrawing only when that changes. Actions that need it say `title` in place of an error.
 */
export function useMainComputerAway(
  connection: ClientConnection | null,
): MainComputerAwayWords | null {
  const read = useCallback(() => {
    const state = connection?.getSnapshot();
    return state && mainComputerAwayFor(state) ? (state.name ?? "") : null;
  }, [connection]);
  const name = useSyncExternalStore(connection?.subscribe ?? noConnection, read, read);
  return useMemo(() => (name === null ? null : mainComputerAwayWords(name)), [name]);
}
