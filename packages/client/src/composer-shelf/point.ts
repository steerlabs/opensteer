import type { PlaceContentPart } from "@opensteer/core";
import type { TaskList, TaskRow } from "../host/task-list.js";
import { withPlace } from "./places.js";

/** A picker owns its local image or selected text until the person sends.
 * Nothing here grants access to the source. A custom composer can omit the place or image. */
export interface PointSelection<Image> {
  readonly id: string;
  readonly label: string;
  readonly image?: Image;
  readonly text?: string;
  readonly trimmed?: boolean;
  readonly place?: PlaceContentPart;
}

function quoteLines(text: string): string {
  return text
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function clipUtf16(value: string, budget: number): string {
  if (budget <= 1) return "…";
  if (value.length <= budget) return value;
  let end = budget - 1;
  // Never split a UTF-16 surrogate pair.
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return value.slice(0, Math.max(0, end)).trimEnd() + "…";
}

/** Combine selected text quotes as Markdown blockquotes ahead of the question,
 * each attributed to its source, trimming quotes evenly if needed so the
 * resulting body fits within `maxLength` without ever clipping the question itself. */
export function pointBody(
  picks: readonly PointSelection<unknown>[],
  question: string,
  maxLength: number,
): {
  readonly body: string;
  readonly trimmedIds: ReadonlySet<string>;
  readonly exceedsMaxLength: boolean;
} {
  const quotes = picks.filter(
    (pick): pick is PointSelection<unknown> & { readonly text: string } =>
      typeof pick.text === "string" && pick.text.trim().length > 0,
  );
  if (quotes.length === 0) {
    return {
      body: question,
      trimmedIds: new Set(),
      exceedsMaxLength: question.length > maxLength,
    };
  }

  const formatAll = (texts: readonly string[]) => {
    const blocks = quotes.map((pick, index) => {
      const quoted = quoteLines(texts[index]!);
      if (pick.label.trim()) return `${quoted}\n> — ${pick.label.trim()}`;
      return quoted;
    });
    return question ? `${blocks.join("\n\n")}\n\n${question}` : blocks.join("\n\n");
  };

  const current = quotes.map((pick) => pick.text.trim());
  const trimmedIds = new Set<string>(
    quotes.filter((pick) => pick.trimmed === true).map((pick) => pick.id),
  );
  let body = formatAll(current);
  while (body.length > maxLength) {
    let longestIndex = -1;
    let longestLength = 0;
    for (let i = 0; i < current.length; i++) {
      if (current[i]!.length > longestLength) {
        longestLength = current[i]!.length;
        longestIndex = i;
      }
    }
    if (longestIndex < 0 || longestLength <= 1) {
      return { body, trimmedIds, exceedsMaxLength: true };
    }
    const overflow = body.length - maxLength;
    const nextLength = Math.max(1, longestLength - Math.max(overflow, Math.ceil(overflow / 2)) - 1);
    current[longestIndex] = clipUtf16(current[longestIndex]!, nextLength);
    trimmedIds.add(quotes[longestIndex]!.id);
    body = formatAll(current);
  }
  return { body, trimmedIds, exceedsMaxLength: false };
}

/** Two picks in one tab are two pictures, even though the tab is named once. */
export function pointPlaces(
  picks: readonly PointSelection<unknown>[],
): readonly PlaceContentPart[] {
  return picks.reduce<readonly PlaceContentPart[]>(
    (parts, pick) => (pick.place ? withPlace(parts, pick.place) : parts),
    [],
  );
}

export function pointImageName(label: string, format: "jpg" | "png"): string {
  const source = Array.from(
    label
      .replace(/[\p{Cc}\p{Cf}/\\]/gu, " ")
      .replace(/\s+/gu, " ")
      .trim(),
  )
    .slice(0, 56)
    .join("");
  return (source || "Screen") + " selection." + format;
}

/** Pixels in a message are visible to its recipients: keep connected agents and their task trees
 * out of the personal destination picker. */
export function takesPoint(row: TaskRow): boolean {
  return row.canBeDone && !row.done && !row.originConnectionId;
}

/** Whoever the person texts, then their tasks. */
export function pointTasks({
  chats,
  open,
  snoozed = [],
}: Pick<TaskList, "chats" | "open"> & {
  readonly snoozed?: readonly TaskRow[] | undefined;
}): TaskRow[] {
  return [...chats, ...open, ...snoozed].filter(takesPoint);
}

export interface PointPosition {
  readonly x: number;
  readonly y: number;
}
export interface PointBox extends PointPosition {
  readonly width: number;
  readonly height: number;
}

/** Pick in displayed coordinates. The returned pixels lie entirely inside
 * the drag, independently of screen scale, letterboxing or drag direction. */
export function pointPixels(
  a: PointPosition,
  b: PointPosition,
  shown: PointBox,
  image: { readonly width: number; readonly height: number },
): PointBox | null {
  if (!(shown.width > 0 && shown.height > 0)) return null;
  const sx = image.width / shown.width;
  const sy = image.height / shown.height;
  const x = Math.max(0, Math.ceil((Math.min(a.x, b.x) - shown.x) * sx));
  const y = Math.max(0, Math.ceil((Math.min(a.y, b.y) - shown.y) * sy));
  const width = Math.min(image.width, Math.floor((Math.max(a.x, b.x) - shown.x) * sx)) - x;
  const height = Math.min(image.height, Math.floor((Math.max(a.y, b.y) - shown.y) * sy)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}
