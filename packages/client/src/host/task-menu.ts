import { managerWords } from "./personal-manager.js";
import { taskDoneLabel } from "./task-list.js";

/** A chat on this screen: what is said in it, or, `whole`, its work log. */
export interface ChatShown {
  readonly whole: boolean;
  /** Stays the same function while the chat is on screen. */
  readonly show: (whole: boolean) => void;
}

/**
 * The menu behind a task's title: what a person can do with the task they are in. Every app offers
 * the same rows, by these names and in this order, and draws them its own way.
 *
 * What only concerns the task's place among the others (its reminder, pin, group and icon) is on
 * its row in the list instead. Stop is the message box's own, and Copy link the row's.
 */
export type TaskMenuRow =
  /** A chat's other side; `whole` is what choosing it shows. */
  | { readonly id: "log"; readonly label: string; readonly whole: boolean }
  /** `done` is what choosing it makes the task. A chat's `ends` it, and asks first. */
  | {
      readonly id: "done";
      readonly label: string;
      readonly done: boolean;
      readonly ends: boolean;
    }
  | { readonly id: "rename"; readonly label: "Rename…" }
  | { readonly id: "find"; readonly label: "Find…" }
  | {
      readonly id: "compact";
      readonly label: "Compact";
      /** How full the conversation is. */
      readonly detail: string;
      readonly compact: () => Promise<void>;
    }
  /** How full it is alone, where the engine can't summarize when asked. */
  | { readonly id: "fullness"; readonly label: string };

/** Ends for good a task someone else handed out, and tells them. */
export const stopTaskLabel = "Stop task…";

export function taskMenuRows(offers: {
  /** What a chat shows now, or null for any other task. */
  readonly chat: Pick<ChatShown, "whole"> | null;
  /** Whether the task is Done now, or null where it cannot be. */
  readonly done: boolean | null;
  readonly find: boolean;
  readonly rename: boolean;
  readonly fullness: string | null;
  readonly compact: (() => Promise<void>) | null;
}): readonly TaskMenuRow[] {
  const { chat, compact, done, fullness } = offers;
  const rows: TaskMenuRow[] = [];
  const ends = chat !== null && done === false;
  const doneRow: TaskMenuRow | null =
    done === null
      ? null
      : { id: "done", label: taskDoneLabel({ chat: ends, done }), done: !done, ends };
  if (chat)
    rows.push({
      id: "log",
      label: chat.whole ? managerWords.chat : managerWords.log,
      whole: !chat.whole,
    });
  if (doneRow && !ends) rows.push(doneRow);
  if (offers.rename) rows.push({ id: "rename", label: "Rename…" });
  if (offers.find) rows.push({ id: "find", label: "Find…" });
  if (fullness !== null)
    rows.push(
      compact === null
        ? { id: "fullness", label: fullness }
        : { id: "compact", label: "Compact", detail: fullness, compact },
    );
  // What a chat is left with, apart from what is done in it.
  if (doneRow && ends) rows.push(doneRow);
  return rows;
}
