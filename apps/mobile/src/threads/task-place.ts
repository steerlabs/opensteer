import type { ActionOutcome } from "@opensteer/client/actions";
import type { HostClient, TaskPlacement, TaskRow } from "@opensteer/client/host";
import * as Haptics from "expo-haptics";
import { useCallback, useMemo } from "react";
import { AccessibilityInfo } from "react-native";
import { actOnce, outcomeLine } from "../ui/client-feedback.js";
import type { TaskMenuItem } from "./task-row.js";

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

/**
 * The menu items an open task's row adds on a Home that arranges lists (`arranges`): Pin or
 * Unpin, and the sheet that arranges every task. Each row keeps the same items while it stays
 * pinned or not, as rows compare their menus by identity.
 */
export function useTaskPlaceMenus(
  hostClient: HostClient | null,
  arranges: boolean,
  onArrange: (() => void) | null,
): (row: TaskRow) => readonly TaskMenuItem[] | undefined {
  const held = useMemo(
    () => ({
      hostClient: arranges ? hostClient : null,
      onArrange,
      menus: new Map<string, readonly TaskMenuItem[]>(),
    }),
    [arranges, hostClient, onArrange],
  );
  return useCallback(
    (row: TaskRow) => {
      const { hostClient, onArrange, menus } = held;
      if (hostClient === null || row.done) return undefined;
      const key = `${row.threadId}:${row.pinned}`;
      const kept = menus.get(key);
      if (kept !== undefined) return kept;
      const menu: readonly TaskMenuItem[] = [
        {
          title: row.pinned ? "Unpin" : "Pin",
          icon: row.pinned ? "pin.slash" : "pin",
          onPress: () => pin(hostClient, row),
        },
        ...(onArrange === null
          ? []
          : [
              { title: "Arrange Tasks…", icon: "arrow.up.arrow.down" as const, onPress: onArrange },
            ]),
      ];
      menus.set(key, menu);
      return menu;
    },
    [held],
  );
}
