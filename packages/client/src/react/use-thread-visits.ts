import { useEffect, useRef } from "react";
import type { HostClient } from "../host/client.js";
import { heldThread } from "../host/task-list.js";
import { trackThreadVisits } from "../host/thread-visits.js";
import {
  useThreadTranscriptSelector,
  type ThreadTranscriptSnapshot,
} from "./use-thread-transcript.js";

const inSync = (view: ThreadTranscriptSnapshot) => view.synchronized;

/** `presented`: the task is on screen in front of the person (focused screen, foreground app). */
export function useThreadVisits(client: HostClient, threadId: string, presented = true): void {
  // The task list can already know about a reply while the pane still shows the previous visit.
  const synchronized = useThreadTranscriptSelector(
    presented ? client : null,
    threadId,
    inSync,
    Object.is,
    false,
  );
  const mark = useRef<{
    readonly client: HostClient;
    readonly threadId: string;
    current: string | null | undefined;
  } | null>(null);
  useEffect(() => {
    let held = mark.current;
    if (!held || held.client !== client || held.threadId !== threadId) {
      held = { client, threadId, current: undefined };
      mark.current = held;
    }
    if (!presented) return;

    // A mark made while the pane catches up belongs to this visit and must survive it.
    if (!synchronized && held.current === undefined) {
      const thread = heldThread(client.getSnapshot(), threadId);
      if (thread) held.current = thread.markedUnreadAt ?? null;
    }
    return synchronized ? trackThreadVisits(client, threadId, held) : undefined;
  }, [client, threadId, presented, synchronized]);
}
