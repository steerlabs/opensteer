import type { ThreadSummary } from "./client.js";
import { matchSearch, searchQuery, searchText, type SearchField } from "./search.js";
import type { TaskAttention } from "./task-list.js";

/**
 * How a list of Threads reads: which ones a query matches, and the times and
 * marks beside a row.
 *
 * It lives here rather than in either application because a phone and a
 * browser must fold the same Threads the same way — a row that says "2h" in
 * one and "2 hours ago" in the other is two products, not one.
 */

export function filterThreads(
  threads: readonly ThreadSummary[],
  query: string,
  attention: readonly Pick<TaskAttention, "threadId" | "title">[],
  groups: readonly { readonly id: string; readonly name: string }[] = [],
): ThreadSummary[] {
  const listed = threads.filter((thread) => thread.listed);
  const words = searchQuery(query);
  if (words.length === 0) return listed;

  const asks = new Map(attention.map((ask) => [ask.threadId, ask.title]));
  const names = new Map(groups.map((group) => [group.id, group.name]));
  return listed.filter((thread) => {
    const group = thread.groupId ? names.get(thread.groupId) : undefined;
    return (
      matchSearch(threadSearchFields(thread, asks.get(thread.id) ?? null, group ?? null), words) !==
      null
    );
  });
}

/**
 * What a task is found by: its title most, then the question it is asking,
 * then the group it is in, then where and how it runs.
 */
export function threadSearchFields(
  thread: Pick<ThreadSummary, "title" | "harnessLabel" | "runnerLabel">,
  ask: string | null = null,
  groupName: string | null = null,
): SearchField[] {
  return [
    { text: searchText(thread.title), weight: 1, inside: true, name: "title" },
    { text: searchText(ask ?? ""), weight: 0.7, name: "ask" },
    { text: searchText(groupName ?? ""), weight: 0.6, name: "group" },
    { text: searchText(thread.harnessLabel), weight: 0.4, name: "harness" },
    { text: searchText(thread.runnerLabel), weight: 0.4, name: "runner" },
  ];
}

export function formatRelativeTime(isoTimestamp: string, now = new Date()): string {
  return relativeTime(isoTimestamp, now)?.text ?? "";
}

/** A past moment as a phrase: "just now", "5m ago", "3d ago", then its date ("Nov 7"). */
export function formatTimeAgo(isoTimestamp: string, now = new Date(), datePrefix = ""): string {
  const time = relativeTime(isoTimestamp, now);
  if (time === null) return "";
  if (time.kind === "now") return "just now";
  return time.kind === "elapsed" ? `${time.text} ago` : datePrefix + time.text;
}

function relativeTime(
  isoTimestamp: string,
  now: Date,
): { readonly kind: "now" | "elapsed" | "date"; readonly text: string } | null {
  const timestamp = new Date(isoTimestamp).getTime();
  if (!Number.isFinite(timestamp)) return null;
  const elapsed = Math.max(0, now.getTime() - timestamp);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (elapsed < minute) return { kind: "now", text: "now" };
  if (elapsed < hour) return { kind: "elapsed", text: `${Math.floor(elapsed / minute)}m` };
  if (elapsed < day) return { kind: "elapsed", text: `${Math.floor(elapsed / hour)}h` };
  if (elapsed < 7 * day) return { kind: "elapsed", text: `${Math.floor(elapsed / day)}d` };
  return {
    kind: "date",
    text: new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(timestamp),
  };
}

/** No Intl, no locale: HH:MM in the viewer's local timezone. Tests must assert
    the source timestamp, never this rendered text. */
export function formatClockTime(isoTimestamp: string): string {
  const date = new Date(isoTimestamp);
  if (!Number.isFinite(date.getTime())) return "";
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

export function folderMonogram(name: string): string {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      // Code points, not UTF-16 units: an emoji or astral letter must not be
      // split into half a surrogate pair, which renders as a broken glyph.
      .map((part) => Array.from(part)[0]?.toLocaleUpperCase() ?? "")
      .join("")
  );
}
