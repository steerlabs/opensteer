import type { ThreadAccessMode } from "@opensteer/core";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { classifyClientFailure } from "../connections/operation-error.js";
import {
  engineAccessMode,
  homeAccessMode,
  keptPick,
  lastOutboxExecution,
  messageExecution,
  nextTaskExecution,
  pickedExecution,
  pickExecution,
  sameExecution,
  type ChosenExecution,
  type DraftPick,
} from "../host/composer-execution.js";
import type { HostClient, ThreadSummary } from "../host/client.js";
import type { ExecutionSelection, SentExecution } from "../host/execution-preferences.js";
import type { MessageOutbox } from "../host/message-outbox.js";
import { placementForSelection } from "../host/model-catalog.js";
import type { ThreadPlacementOption } from "../host/thread-placement.js";

const noSubscribe = () => () => {};

/** Where an app keeps the pick of the message being written, beside its words. */
export interface DraftPickStore {
  readonly pick: DraftPick | undefined;
  /** Replaces the pick when it still is `expected`. */
  readonly write: (next: DraftPick | undefined, expected: DraftPick | undefined) => void;
}

export interface TaskExecutionControl extends ChosenExecution {
  /** Send carries this; absent, the message runs on what the task has chosen. */
  readonly execution: SentExecution | undefined;
  readonly freshContext: boolean;
  /** The mode without the pick, which every engine is measured against. */
  readonly keptAccessMode: ThreadAccessMode;
  /** Picks the AI of the next message. Nothing else changes until it is sent. */
  readonly pick: (selection: ExecutionSelection) => void;
  readonly pickAccessMode: (mode: ThreadAccessMode) => void;
  readonly setFreshContext: (fresh: boolean) => void;
}

/**
 * The AI choice of an open task's composer, for the web and the phone alike: what the next
 * message runs on, and how a pick changes it.
 *
 * A pick on the account the task already uses is also made the task's own at once, so the
 * messages waiting without a pick follow it. Another account would replace the session under a
 * reply or an open question, so that waits for Send.
 */
export function useTaskExecution(input: {
  readonly client: HostClient;
  readonly outbox: MessageOutbox | null;
  readonly thread: Pick<
    ThreadSummary,
    "accessMode" | "environmentId" | "harnessInstanceId" | "id" | "modelSelection" | "nextExecution"
  >;
  readonly placements: readonly ThreadPlacementOption[];
  readonly draft: DraftPickStore;
  readonly onError: (error: unknown) => void;
}): TaskExecutionControl {
  const { client, draft, onError, outbox, placements, thread } = input;
  const { pick, write } = draft;
  const readOutbox = useCallback(
    () => (outbox ? lastOutboxExecution(outbox.getSnapshot().messages, thread.id) : null),
    [outbox, thread.id],
  );
  const onDevice = useSyncExternalStore(outbox?.subscribe ?? noSubscribe, readOutbox, readOutbox);
  const next = useMemo(() => nextTaskExecution(thread, onDevice), [onDevice, thread]);

  // Once the next message would run on the pick anyway, it is no longer one: the task's choice
  // caught up, here or from another device.
  useEffect(() => {
    if (!pick?.selection || !sameExecution(next, pickedExecution(next, pick), placements)) return;
    write(keptPick({ freshContext: pick.freshContext }), pick);
  }, [next, pick, placements, write]);

  return useMemo(() => {
    const chosen = pickedExecution(next, pick);
    return {
      ...chosen,
      accessMode: homeAccessMode(
        chosen.accessMode,
        placementForSelection(placements, chosen.selection),
      ),
      keptAccessMode: next.accessMode,
      execution: messageExecution(pick),
      freshContext: pick?.freshContext === true,
      pick: (selection) => {
        const changed = pickExecution(next, pick, selection, placements);
        if (!changed) return;
        write(keptPick(changed), pick);
        if (changed.selection && selection.harnessInstanceId === thread.harnessInstanceId)
          void client
            .updateThreadExecution(thread.id, {
              harnessInstanceId: selection.harnessInstanceId,
              modelSelection: selection.modelSelection,
            })
            .catch((error: unknown) => {
              // Unsent, the draft still carries the pick. Only what the Home refused is news.
              const failure = classifyClientFailure(error);
              if (failure.kind === "rejection" && !failure.retryable) onError(error);
            });
      },
      pickAccessMode: (mode) => {
        if (!pick?.selection) {
          void client.updateThreadAccess(thread.id, mode).catch(onError);
          return;
        }
        const placement = placementForSelection(placements, pick.selection);
        if (placement && engineAccessMode(mode, placement) !== mode) return;
        write(keptPick({ ...pick, accessMode: mode === next.accessMode ? undefined : mode }), pick);
      },
      setFreshContext: (fresh) =>
        write(keptPick({ ...pick, freshContext: fresh ? true : undefined }), pick),
    };
  }, [client, next, onError, pick, placements, thread.harnessInstanceId, thread.id, write]);
}
