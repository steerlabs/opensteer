import type { TranscriptGroup } from "@opensteer/client/host";
import { workspaceItemLimit } from "@opensteer/protocol";
import { createContext, useCallback, useContext, useLayoutEffect, useRef } from "react";

export interface WorkspaceList {
  readonly ids: readonly string[];
  /** On a wide display the task beside a tab can differ from the task that opened it. */
  readonly threadId?: string | undefined;
}

type Publish = (routeKey: string, list: WorkspaceList | null) => void;

/** Native lists know which rows are in view. Keep their order local to the owning route. */
export const WorkspaceItems = createContext<Publish | null>(null);
export const WorkspaceRoute = createContext<string | null>(null);

export function useWorkspaceItems(threadId?: string, visible = true) {
  const publish = useContext(WorkspaceItems);
  const key = useContext(WorkspaceRoute);
  const rows = useRef<readonly string[]>([]);
  const showing = useRef(visible);
  useLayoutEffect(() => {
    showing.current = visible;
    if (!key || !publish || !visible) return;
    if (threadId || rows.current.length) publish(key, { ids: rows.current, threadId });
    return () => publish(key, null);
  }, [key, publish, threadId, visible]);
  // FlatList keeps the same viewability callback as a second pane hides or reappears.
  return useCallback(
    (ids: readonly string[]) => {
      if (!key || !publish) return;
      rows.current = ids.slice(0, workspaceItemLimit);
      if (showing.current) publish(key, { ids: rows.current, threadId });
    },
    [key, publish, threadId],
  );
}

/** One object per visible row, omitting delivery placeholders and folded work. */
export function transcriptReferences(group: TranscriptGroup): string[] {
  if (group.kind === "message" && !group.entry.localDelivery) return [group.entry.id];
  if (group.kind === "question") return [group.entry.requestId];
  if (group.kind === "turn") {
    const id = group.turn.reply?.id ?? group.turn.runId;
    if (id) return [id];
  }
  return [];
}
