import { useCallback, useRef, useSyncExternalStore } from "react";
import type { UserId } from "@opensteer/core";
import type { TranscriptEntry } from "../host/client.js";
import {
  projectMessageOutbox,
  sameTranscript,
  taskStart,
  type MessageOutbox,
  type MessageOutboxSnapshot,
  type StoredMessage,
} from "../host/message-outbox.js";

const noSubscribe = () => () => {};
const noStarts: Pick<MessageOutboxSnapshot, "started"> & {
  readonly rows: readonly StoredMessage[];
} = { rows: [], started: new Map() };

/**
 * The new tasks this device still holds, for Home to draw, and the task each finished start
 * became. It redraws only when one of them changes.
 */
export function useTaskStarts(outbox: MessageOutbox | null): typeof noStarts {
  const last = useRef(noStarts);
  const read = useCallback(() => {
    if (!outbox) return noStarts;
    const { messages, started } = outbox.getSnapshot();
    const rows = messages.filter(({ command }) => command.type === "thread.start");
    const held = last.current;
    return held.started === started &&
      held.rows.length === rows.length &&
      held.rows.every((row, index) => row === rows[index])
      ? held
      : (last.current = { rows, started });
  }, [outbox]);
  return useSyncExternalStore(outbox?.subscribe ?? noSubscribe, read, read);
}

/**
 * The start this device holds for the task a view shows (`taskStart`): null shows none, undefined
 * says that what this device holds isn't read yet.
 */
export function useTaskStart(
  outbox: MessageOutbox | null,
  threadId: string | null,
): StoredMessage | null | undefined {
  const read = () => {
    if (!outbox || !threadId) return null;
    const held = outbox.getSnapshot();
    return taskStart(held, threadId) ?? (held.loading ? undefined : null);
  };
  return useSyncExternalStore(outbox?.subscribe ?? noSubscribe, read, read);
}

/**
 * One task's transcript with this device's waiting messages drawn in it. It
 * redraws only when a row of this task changes, never for another task's queue.
 */
export function useOutboxTranscript(
  outbox: MessageOutbox | null,
  threadId: string,
  entries: readonly TranscriptEntry[],
  viewerId: UserId | null,
): readonly TranscriptEntry[] {
  const last = useRef<readonly TranscriptEntry[] | null>(null);
  const read = useCallback(() => {
    const next =
      outbox && viewerId
        ? projectMessageOutbox(outbox.getSnapshot(), threadId, entries, viewerId)
        : entries;
    return (last.current = sameTranscript(last.current, next));
  }, [entries, outbox, threadId, viewerId]);
  return useSyncExternalStore(outbox?.subscribe ?? noSubscribe, read, read);
}
