import { useEffect, useMemo, useSyncExternalStore } from "react";
import { clientScopeKey } from "../connections/connection-controller.js";
import type { HostClient, ThreadSummary } from "../host/client.js";
import { sameFields } from "../host/thread-scope.js";
import type { ThreadPlacementOption } from "../host/thread-placement.js";
import type { ExecutionSelection } from "../host/execution-preferences.js";
import {
  draftHandoff,
  inspectHandoff,
  handoffNotice,
  type ThreadHandoff,
  type HandoffState,
} from "../host/thread-handoff.js";
import { useClientConnection } from "./use-client-connection.js";
import { useHostSelectorWhen } from "./use-host-snapshot.js";

// The mobile picker and composer live on separate screens. Keep their unsent
// choice in memory, scoped to the same client, login and thread as the text.
function draftStore() {
  const drafts = new Map<string, ThreadHandoff | "clear">();
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: (key: string) => drafts.get(key),
    set(key: string, draft?: ThreadHandoff | "clear") {
      if (draft) drafts.set(key, draft);
      else if (!drafts.delete(key)) return;
      for (const notify of listeners) notify();
    },
  };
}
const stores = new WeakMap<HostClient, ReturnType<typeof draftStore>>();
function storeFor(client: HostClient) {
  let store = stores.get(client);
  if (!store) {
    store = draftStore();
    stores.set(client, store);
  }
  return store;
}

export function useThreadHandoff(
  client: HostClient,
  threadId: string,
  {
    waiting = 0,
    stopped = false,
    running = false,
  }: {
    waiting?: number | undefined;
    stopped?: boolean | undefined;
    running?: boolean | undefined;
  } = {},
) {
  const connection = useClientConnection(client.connection);
  const login = clientScopeKey(connection.scope);
  const key = JSON.stringify([login, threadId]);
  const store = storeFor(client);
  const read = () => store.read(key);
  const choice = useSyncExternalStore(store.subscribe, read, read);
  const freshContext = choice === "clear";
  const draft = freshContext ? undefined : choice;
  const status = useHostSelectorWhen<HandoffState | null>(
    client,
    !!draft,
    (snapshot) => (draft ? inspectHandoff(snapshot, draft) : null),
    null,
    (a, b) => a === b || (a !== null && b !== null && sameFields(a, b)),
  );
  const applied = status?.kind === "applied";
  useEffect(() => {
    if (applied && store.read(key) === choice) store.set(key);
  }, [applied, choice, key, store]);
  return useMemo(() => {
    const cancel = () => {
      if (store.read(key) === choice) store.set(key);
    };
    const state: HandoffState | null =
      !status || applied || connection.phase === "ready"
        ? status
        : { kind: "blocked", reason: "Reconnect to transfer context." };
    return {
      freshContext,
      clearContext: () => store.set(key, "clear"),
      route: state?.kind === "pending" ? state : null,
      selection: applied ? undefined : draft?.selection,
      model: state?.kind === "pending" ? state.model : null,
      notice: freshContext
        ? "Your next message starts without earlier messages. The transcript stays here."
        : state
          ? handoffNotice(state, waiting, stopped, running)
          : null,
      blocked: state?.kind === "blocked" ? state.reason : null,
      stage: (
        thread: ThreadSummary,
        selection: ExecutionSelection,
        placements: readonly ThreadPlacementOption[],
      ) => store.set(key, draftHandoff(thread, selection, placements)),
      cancel,
      async commit() {
        const current = client.connection.getSnapshot();
        if (store.read(key) !== choice || login !== clientScopeKey(current.scope)) {
          if (applied && !store.read(key)) return;
          throw new Error("This conversation changed. Review the model and send again.");
        }
        if (!draft) return;
        if (current.phase !== "ready") throw new Error("Reconnect to transfer context.");
        const live = inspectHandoff(client.getSnapshot(), draft);
        if (live.kind === "blocked") throw new Error(live.reason);
        if (live.kind === "pending") {
          const { harnessInstanceId, modelSelection } = draft.selection;
          await client.updateThreadExecution(
            threadId,
            { harnessInstanceId, modelSelection },
            { expectedProviderSessionId: draft.session },
          );
        }
        cancel();
      },
    };
  }, [
    applied,
    choice,
    client,
    connection.phase,
    draft,
    freshContext,
    key,
    login,
    running,
    status,
    stopped,
    store,
    threadId,
    waiting,
  ]);
}
export type ThreadHandoffController = ReturnType<typeof useThreadHandoff>;
