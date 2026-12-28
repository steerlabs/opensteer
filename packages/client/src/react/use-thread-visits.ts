import { useEffect, useRef } from "react";
import type { HostClient } from "../host/client.js";
import { trackThreadVisits } from "../host/thread-visits.js";

/** `presented`: the task is on screen in front of the person (focused screen, foreground app). */
export function useThreadVisits(client: HostClient, threadId: string, presented = true): void {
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
    return presented ? trackThreadVisits(client, threadId, held) : undefined;
  }, [client, threadId, presented]);
}
