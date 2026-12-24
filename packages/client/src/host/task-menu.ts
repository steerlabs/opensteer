/**
 * The menu behind a task's title: what a person can do with the task they are in. Every app offers
 * the same rows, by these names and in this order, and draws them its own way.
 *
 * What only concerns the task's place among the others (its reminder, pin, group and icon) is on
 * its row in the list instead. Stop is the message box's own, and Copy link the row's.
 */
export type TaskMenuRow =
  | { readonly id: "done"; readonly label: "Mark Done" | "Reopen"; readonly done: boolean }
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
  /** Whether the task is Done now, or null where it cannot be. */
  readonly done: boolean | null;
  readonly find: boolean;
  readonly rename: boolean;
  readonly fullness: string | null;
  readonly compact: (() => Promise<void>) | null;
}): readonly TaskMenuRow[] {
  const { compact, done, fullness } = offers;
  const rows: TaskMenuRow[] = [];
  if (done !== null) rows.push({ id: "done", label: done ? "Reopen" : "Mark Done", done: !done });
  if (offers.rename) rows.push({ id: "rename", label: "Rename…" });
  if (offers.find) rows.push({ id: "find", label: "Find…" });
  if (fullness !== null)
    rows.push(
      compact === null
        ? { id: "fullness", label: fullness }
        : { id: "compact", label: "Compact", detail: fullness, compact },
    );
  return rows;
}
