import type { TranscriptGroup } from "@opensteer/client/host";
import { workspaceItemLimit } from "@opensteer/protocol";
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import type { ScrollViewInstance, ViewInstance } from "react-native";

export interface WorkspaceList {
  readonly visibleIds: () => readonly string[];
  /** On a wide display the task beside a tab can differ from the task that opened it. */
  readonly threadId?: string | undefined;
}

type Publish = (routeKey: string, list: WorkspaceList | null) => void;

/** Native lists know which rows are in view. Keep their order local to the owning route. */
export const WorkspaceItems = createContext<Publish | null>(null);
export const WorkspaceRoute = createContext<string | null>(null);

/** Register the list once and read its current viewport only when Voice needs the route. */
function useWorkspaceList(
  visibleIds: WorkspaceList["visibleIds"],
  visible: boolean,
  threadId?: string,
) {
  const publish = useContext(WorkspaceItems);
  const key = useContext(WorkspaceRoute);
  const refresh = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!key || !publish || !visible) return;
    refresh.current = () => publish(key, { visibleIds, threadId });
    refresh.current();
    return () => {
      refresh.current = null;
      publish(key, null);
    };
  }, [key, publish, threadId, visible, visibleIds]);
  return refresh;
}

export function useWorkspaceItems(threadId?: string, visible = true) {
  const rows = useRef<readonly string[]>([]);
  const read = useCallback(() => rows.current, []);
  const refresh = useWorkspaceList(read, visible, threadId);
  // FlatList keeps the same viewability callback as a second pane hides or reappears.
  return useCallback(
    (ids: readonly string[]) => {
      const next = ids.slice(0, workspaceItemLimit);
      if (next.length === rows.current.length && next.every((id, i) => id === rows.current[i]))
        return;
      rows.current = next;
      refresh.current?.();
    },
    [refresh],
  );
}

export type MeasuredRows = Map<Pick<ViewInstance, "getBoundingClientRect">, string>;
export const WorkspaceRows = createContext<MeasuredRows | null>(null);

/** Track the actual controls, including a custom tree's repeated or reordered tasks. */
export function useWorkspaceRow(id: string | undefined) {
  const rows = useContext(WorkspaceRows);
  const register = useCallback(
    (row: Pick<ViewInstance, "getBoundingClientRect"> | null) => {
      if (!rows || !id || !row) return undefined;
      rows.set(row, id);
      return () => {
        rows.delete(row);
      };
    },
    [rows, id],
  );
  return rows && id ? register : undefined;
}

// Unlike a FlatList, a ScrollView keeps every row mounted. Measure only on
// a voice read so scrolling costs nothing and nested, pinned and excluded rows stay accurate.
export function visibleWorkspaceRows(
  rows: MeasuredRows,
  scroll: ScrollViewInstance | null,
  top: number,
  bottom: number,
) {
  if (!scroll || !rows.size) return [];
  const viewport = scroll.getBoundingClientRect();
  if (!viewport.width || viewport.height <= top + bottom) return [];
  const shown = [];
  for (const [row, id] of rows) {
    const box = row.getBoundingClientRect();
    const center = box.top + box.height / 2;
    if (
      !box.width ||
      !box.height ||
      center < viewport.top + top ||
      center >= viewport.bottom - bottom ||
      box.right <= viewport.left ||
      box.left >= viewport.right
    )
      continue;
    shown.push({ id, top: box.top, left: box.left });
  }
  shown.sort((a, b) => a.top - b.top || a.left - b.left);
  return shown.slice(0, workspaceItemLimit).map(({ id }) => id);
}

/** A scrolling sheet has either a native header inset or a sticky bar in the scroll view. */
export function useWorkspaceSheetRows(top: number | undefined, bottom: number, visible: boolean) {
  const scroll = useRef<ScrollViewInstance>(null);
  const bar = useRef<ViewInstance>(null);
  const [rows] = useState<MeasuredRows>(() => new Map());
  const read = useCallback(() => {
    const header = top ?? bar.current?.getBoundingClientRect().height;
    return header === undefined ? [] : visibleWorkspaceRows(rows, scroll.current, header, bottom);
  }, [bottom, rows, top]);
  useWorkspaceList(read, visible);
  return { scroll, bar, rows };
}

/** One object per visible row, omitting delivery placeholders and folded work. */
export function transcriptReferences(group: TranscriptGroup): string[] {
  if (group.kind === "message" && !group.entry.localDelivery) return [group.entry.id];
  if (group.kind === "question") return [group.entry.requestId];
  if (group.kind === "turn") {
    const ids = [
      ...(group.turn.answers ?? []).map((answer) => answer.id),
      ...(group.turn.reply ? [group.turn.reply.id] : []),
    ];
    if (ids.length > 0) return ids;
    if (group.turn.runId) return [group.turn.runId];
  }
  return [];
}
