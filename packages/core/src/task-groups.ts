import { z } from "zod";
import { TaskGroupIdSchema } from "./ids.js";
import { TaskOrderKeySchema } from "./task-order.js";

/**
 * A person's task groups: named sections of their own task list ("Sales", "Hiring"). A group
 * stands in that list as a task does, wherever its person puts it, Pinned included, with its tasks
 * inside it; pinning a group pins none of them. Each top-level task is in at most one, and a task
 * keeps its group while Pinned or Done, so unpinning or reopening it puts it back. Nothing files a
 * task on its own: the person does, or an agent they ask. A group is not a folder on disk; a task's
 * working folder (`Thread.folder`) is unrelated.
 */

/** The longest name a group may have, in UTF-16 units. */
export const taskGroupNameMaxLength = 80;

/** How many groups one person may have. */
export const taskGroupLimit = 200;

/**
 * A group's name: one line of text. Stored with its whitespace runs collapsed to one space
 * (`normalizeTaskGroupName`), so "Sales " and "Sales" are the same name; names compare
 * case-insensitively (`taskGroupNameKey`).
 */
export const TaskGroupNameSchema = z
  .string()
  .trim()
  .min(1, "A group needs a name.")
  .max(taskGroupNameMaxLength, `A group name is at most ${taskGroupNameMaxLength} characters.`)
  .regex(/^[^\p{Cc}]*$/u, "A group name is one line of text.");

/** A name as stored: whitespace runs collapsed to one space, trimmed. */
export function normalizeTaskGroupName(name: string): string {
  return name.replace(/\s+/gu, " ").trim();
}

/** What makes two names the same group: case and spacing aside. */
export function taskGroupNameKey(name: string): string {
  return normalizeTaskGroupName(name).toLocaleLowerCase("en-US");
}

/** One group as every client reads it; a person's groups list in their order. */
export const TaskGroupViewSchema = z.object({
  id: TaskGroupIdSchema,
  name: z.string().min(1).max(taskGroupNameMaxLength),
  /** It stands in Pinned. Absent from a Home that pins no group. */
  pinned: z.boolean().optional(),
  /** Where it stands there, among the tasks. Absent only from a Home that kept groups last. */
  orderKey: TaskOrderKeySchema.optional(),
});
export type TaskGroupView = z.infer<typeof TaskGroupViewSchema>;

/** A person's groups in their order, top first. */
export const TaskGroupListSchema = z.array(TaskGroupViewSchema).max(taskGroupLimit);
