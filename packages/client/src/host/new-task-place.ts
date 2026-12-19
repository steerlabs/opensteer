import type { TaskGroupView } from "@opensteer/core";
import type { ComposerComputers } from "./execution-computers.js";

/** One name in a new task's place line, after the word that leads to it. */
export type NewTaskPlacePart =
  | { readonly kind: "computer" | "group"; readonly lead: string; readonly name: string }
  /** Led by its icon alone where a computer comes before it. */
  | { readonly kind: "folder"; readonly lead: string | null; readonly name: string }
  /** The task is in no group: the line offers one (`taskGroupOffer`). */
  | { readonly kind: "group"; readonly lead: null; readonly name: null };

/**
 * Where a new task will go, as the one line every new-task surface draws: "Run on Mac mini in
 * Sales". It says only what is a choice: the computer once more than one could run the task, the
 * folder a page or an app asked for, by its path, which the line names by the folder's own name
 * (`folderName`), and the group once the person has any. Nothing to choose is no line.
 *
 * What is so comes before what is offered: a task in no group is offered one at the line's end,
 * where the group's name then stands, so choosing it moves nothing else.
 */
export function newTaskPlace({
  computers,
  folder,
  group,
  groups,
}: {
  readonly computers: ComposerComputers;
  readonly folder: string | null;
  /** The group it starts in; null for none. */
  readonly group: TaskGroupView | null;
  readonly groups: readonly TaskGroupView[] | null | undefined;
}): readonly NewTaskPlacePart[] {
  const parts: NewTaskPlacePart[] = [];
  if (computers.selected && computers.options.length > 1)
    parts.push({ kind: "computer", lead: "Run on", name: computers.selected.name });
  // After a computer its icon says what it is, and leaves "in" to the group.
  if (folder) parts.push({ kind: "folder", lead: parts.length ? null : "In", name: folder });
  if (groups?.length)
    parts.push(
      group
        ? { kind: "group", lead: parts.length ? "in" : "In", name: group.name }
        : { kind: "group", lead: null, name: null },
    );
  return parts;
}

/**
 * A folder as a short line names it, the way a title bar or a project picker does: by its own
 * name, "acme" for "/Users/ana/Clients/acme", leaving its path to where there is room to read it,
 * such as a menu. A path with no name of its own, "/", is its own name.
 */
export function folderName(path: string): string {
  return path.split(/[/\\]/u).findLast(Boolean) ?? path;
}
