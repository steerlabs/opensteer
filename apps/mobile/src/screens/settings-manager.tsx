import {
  chatStanding,
  taskList,
  taskMark,
  type HostClient,
  type HostSnapshot,
  type TaskRow,
} from "@opensteer/client/host";
import { useHostSelectorWhen, useMinuteClock, useSuggestsManager } from "@opensteer/client/react";
import { useState } from "react";
import { setTaskDone, useTaskDoneLine } from "../threads/task-row.js";
import { settingsFooter } from "../ui/client-feedback.js";
import { ContactAvatar } from "../ui/task-mark.js";
import type { ManagerSetting } from "./settings-form.types.js";

const selectChats = (snapshot: HostSnapshot): readonly TaskRow[] | null =>
  snapshot.chatTasksAvailable === true && snapshot.tasks !== null ? taskList(snapshot).chats : null;

/** The list keeps a row that has not changed. */
const sameChats = (left: readonly TaskRow[] | null, right: readonly TaskRow[] | null): boolean =>
  left === right ||
  (left !== null &&
    left.length === right?.length &&
    left.every((row, index) => row === right[index]));

/** Settings' one line on personal managers: see `ManagerSetting`. */
export function useManagerSetting(hostClient: HostClient | null): ManagerSetting | null {
  const chats = useHostSelectorWhen(hostClient, true, selectChats, null, sameChats);
  const on = useSuggestsManager(hostClient, chats);
  const [ending, setEnding] = useState("");
  const line = useTaskDoneLine(hostClient, ending);
  const now = useMinuteClock(chats?.some((row) => row.usageLimit !== undefined) === true);
  if (hostClient === null || chats === null) return null;
  if (chats.length === 0)
    return {
      kind: "suggest",
      on,
      onChange: (next) => {
        hostClient.browserPreferences.suggestsManager = next;
      },
    };
  return {
    kind: "chats",
    chats: chats.map((row) => ({
      id: row.threadId,
      name: row.title,
      detail: chatStanding(row, now),
      avatar: <ContactAvatar mark={taskMark(row)} name={row.title} size={26} />,
      onTurnOff: () => {
        setEnding(row.threadId);
        setTaskDone(hostClient, row.threadId, true);
      },
    })),
    line: settingsFooter(line) ?? null,
  };
}
