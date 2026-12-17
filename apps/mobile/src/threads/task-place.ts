import type { ActionOutcome } from "@opensteer/client/actions";
import {
  sameTaskListSource,
  type HostSnapshot,
  type HostClient,
  type TaskPlacement,
  type TaskRow,
} from "@opensteer/client/host";
import * as Haptics from "expo-haptics";
import { useCallback, useMemo } from "react";
import { AccessibilityInfo } from "react-native";
import { actOnce, outcomeLine } from "../ui/client-feedback.js";
import type { TaskMenuItem } from "./task-row.js";

export function sameMobileTaskList(left: HostSnapshot, right: HostSnapshot): boolean {
  return left.taskGroupsAvailable === right.taskGroupsAvailable && sameTaskListSource(left, right);
}

export function moveToGroupItem(threadId: string, move: (threadId: string) => void): TaskMenuItem {
  return { title: "Move to group", icon: "list.bullet", onPress: () => move(threadId) };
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

/** Pins or unpins a task from its menu, saying how it went to a screen reader. */
function pin(hostClient: HostClient, row: TaskRow): void {
  void placeTask(hostClient, row.threadId, { pinned: !row.pinned, after: null }).then((outcome) => {
    const line = outcomeLine(outcome);
    if (line !== null) return AccessibilityInfo.announceForAccessibility(line.text);
    void Haptics.selectionAsync();
    AccessibilityInfo.announceForAccessibility(row.pinned ? "Unpinned" : "Pinned");
  });
}

/** A row compares its menu by identity, so keep it while its actions stay the same. */
export function useTaskPlaceMenus(
  hostClient: HostClient | null,
  arranges: boolean,
  onArrange: (() => void) | null,
  onMove: ((threadId: string) => void) | null,
): (row: TaskRow) => readonly TaskMenuItem[] | undefined {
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
      if (hostClient === null || row.done || (!arranges && !onMove)) return undefined;
      const key = `${row.threadId}:${row.pinned}`;
      const kept = menus.get(key);
      if (kept !== undefined) return kept;
      const menu: TaskMenuItem[] = [];
      if (arranges)
        menu.push({
          title: row.pinned ? "Unpin" : "Pin",
          icon: row.pinned ? "pin.slash" : "pin",
          onPress: () => pin(hostClient, row),
        });
      if (onMove) menu.push(moveToGroupItem(row.threadId, onMove));
      if (arranges && onArrange)
        menu.push({ title: "Arrange Tasks…", icon: "arrow.up.arrow.down", onPress: onArrange });
      menus.set(key, menu);
      return menu;
    },
    [held],
  );
}
