import type { TaskGroupView } from "@opensteer/core";
import type { ComposerComputers } from "./execution-computers.js";

/** One name in a new task's place line, after the word that leads to it. */
export interface NewTaskPlacePart {
  readonly kind: "group" | "computer" | "folder";
  readonly lead: string;
  readonly name: string;
}

/**
 * Where a new task will go, as the one line every new-task surface draws: "In Sales on Mac mini".
 * It says only what is a choice: the group once the person has any, the computer once more than
 * one could run the task, and the folder a page or an app asked for, by its path, which the line
 * names by the folder's own name (`folderName`). Nothing to choose is no line.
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
  if (groups?.length) parts.push({ kind: "group", lead: "In", name: group?.name ?? "no group" });
  if (computers.selected && computers.options.length > 1)
    parts.push({
      kind: "computer",
      lead: parts.length ? "on" : "Run on",
      name: computers.selected.name,
    });
  if (folder) parts.push({ kind: "folder", lead: parts.length ? "in" : "In", name: folder });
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
