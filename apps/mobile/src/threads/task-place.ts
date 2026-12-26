import type { ActionOutcome } from "@opensteer/client/actions";
import {
  sameTaskListSource,
  taskGroupOffer,
  taskList,
  taskStep,
  type TaskList,
  type HostSnapshot,
  type HostClient,
  type TaskGroupPlacement,
  type TaskPlacement,
  type TaskRow,
} from "@opensteer/client/host";
import * as Haptics from "expo-haptics";
import { useCallback, useMemo } from "react";
import { AccessibilityInfo, Alert } from "react-native";
import { actOnce, outcomeLine } from "../ui/client-feedback.js";
import { arrangeable, arrangeLines } from "./task-arrangement.js";
import type { TaskMenuItem } from "./task-row.js";

export function sameMobileTaskList(left: HostSnapshot, right: HostSnapshot): boolean {
  return (
    left.taskGroupsAvailable === right.taskGroupsAvailable &&
    left.taskGroupPinsAvailable === right.taskGroupPinsAvailable &&
    sameTaskListSource(left, right)
  );
}

export function taskGroupItem(
  { groupId, threadId }: Pick<TaskRow, "groupId" | "threadId">,
  open: (threadId: string) => void,
): TaskMenuItem {
  return {
    title: taskGroupOffer(groupId).label,
    icon: "list.bullet",
    onPress: () => open(threadId),
  };
}

const placeWords = { label: "move this task", done: "moved", happened: "this task moved" } as const;

/**
 * Puts a task where the person put it. The list shows it there at once and
 * keeps it there; a refusal steps it back, and the outcome says why.
 */
export function placeTask(
  hostClient: HostClient,
  threadId: string,
  placement: TaskPlacement,
): Promise<ActionOutcome<void>> {
  return actOnce(hostClient, placeWords, () => hostClient.placeTask(threadId, placement));
}

export function placeGroup(host: HostClient, groupId: string, placement: TaskGroupPlacement) {
  return actOnce(
    host,
    { label: "move this group", done: "moved", happened: "this group moved" },
    () => host.moveTaskGroup(groupId, placement),
  );
}

/** Menu actions have no sheet to show an error in. */
export function reportMenuAction(action: Promise<ActionOutcome<void>>, words: string): void {
  void action.then((outcome) => {
    const line = outcomeLine(outcome);
    if (line) return Alert.alert(line.text);
    void Haptics.selectionAsync();
    AccessibilityInfo.announceForAccessibility(words);
  });
}

function pin(host: HostClient, row: TaskRow): void {
  reportMenuAction(
    placeTask(host, row.threadId, { pinned: !row.pinned, after: null }),
    row.pinned ? "Unpinned" : "Pinned",
  );
}

/** Resolve against the current order even if another device moved a row while the menu was up. */
function step(host: HostClient, threadId: string, direction: -1 | 1): void {
  const placement = taskStep(taskList(host.getSnapshot()), threadId, direction);
  if (placement)
    reportMenuAction(
      placeTask(host, threadId, placement),
      direction < 0 ? "Moved up" : "Moved down",
    );
}

/** A row compares its menu by identity, so keep it while its actions stay the same. */
export function useTaskPlaceMenus(
  hostClient: HostClient | null,
  arranges: boolean,
  onArrange: (() => void) | null,
  onMove: ((threadId: string) => void) | null,
  list?: TaskList | null,
): (row: TaskRow) => readonly TaskMenuItem[] | undefined {
  // Compute the same boundaries as Arrange Tasks once per list, not per row.
  const positions = useMemo(() => {
    const result = new Map<string, { index: number; size: number }>();
    if (arranges && list) {
      for (const line of arrangeLines(arrangeable(list)))
        if (line.kind === "task") result.set(line.key, { index: line.index, size: line.size });
    }
    return result;
  }, [arranges, list]);
  const held = useMemo(
    () => ({
      hostClient,
      arranges,
      onMove,
      onArrange,
      menus: new Map<string, readonly TaskMenuItem[]>(),
    }),
    [arranges, hostClient, onArrange, onMove],
  );
  return useCallback(
    (row: TaskRow) => {
      const { hostClient, onArrange, onMove, arranges, menus } = held;
      // A chat stands above the tasks, so it has no place among them to change.
      if (hostClient === null || row.done || row.chat || (!arranges && !onMove)) return undefined;
      const position = positions.get(row.threadId);
      const up = position && position.index > 0;
      const down = position && position.index + 1 < position.size;
      const key = `${row.threadId}:${row.pinned}:${row.groupId !== null}:${up}:${down}`;
      const kept = menus.get(key);
      if (kept !== undefined) return kept;
      const menu: TaskMenuItem[] = [];
      if (arranges)
        menu.push({
          title: row.pinned ? "Unpin" : "Pin",
          icon: row.pinned ? "pin.slash" : "pin",
          onPress: () => pin(hostClient, row),
        });
      if (onMove) menu.push(taskGroupItem(row, onMove));
      if (arranges && onArrange)
        menu.push({ title: "Arrange Tasks…", icon: "arrow.up.arrow.down", onPress: onArrange });
      if (up)
        menu.push({
          title: "Move up",
          icon: "arrow.up",
          onPress: () => step(hostClient, row.threadId, -1),
        });
      if (down)
        menu.push({
          title: "Move down",
          icon: "arrow.down",
          onPress: () => step(hostClient, row.threadId, 1),
        });
      menus.set(key, menu);
      return menu;
    },
    [held, positions],
  );
}
