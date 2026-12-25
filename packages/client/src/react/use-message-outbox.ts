import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { UserId } from "@opensteer/core";
import type { HostSnapshot, ThreadSummary, TranscriptEntry } from "../host/client.js";
import {
  projectMessageOutbox,
  sameTranscript,
  taskStart,
  type MessageOutbox,
  type MessageOutboxSnapshot,
  type StoredMessage,
} from "../host/message-outbox.js";
import { startingThread } from "../host/starting-thread.js";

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
 * A task this device is starting, for its open view to draw until `row`, the Home's own, is there.
 * It is kept for as long as that takes: the outbox can let go of the start a moment earlier.
 */
export function useStartingThread(
  outbox: MessageOutbox | null,
  threadId: string | null,
  row: ThreadSummary | null,
  { environments, harnesses }: Pick<HostSnapshot, "environments" | "harnesses">,
): ThreadSummary | null {
  const last = useRef<StoredMessage | null>(null);
  const read = useCallback(() => {
    if (row !== null || threadId === null || !outbox) return (last.current = null);
    const held = last.current?.command.threadId === threadId ? last.current : null;
    return (last.current = taskStart(outbox.getSnapshot(), threadId) ?? held);
  }, [outbox, row, threadId]);
  const start = useSyncExternalStore(outbox?.subscribe ?? noSubscribe, read, read);
  return useMemo(
    () => start && startingThread(start, { environments, harnesses }),
    [environments, harnesses, start],
  );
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
