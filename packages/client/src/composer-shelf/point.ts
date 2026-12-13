import type { PlaceContentPart } from "@opensteer/core";
import type { TaskList, TaskRow } from "../host/task-list.js";
import { withPlace } from "./places.js";

/** A picker owns its local image until the person sends. Nothing here grants
 * access to the source. A custom composer can omit the place or the image. */
export interface PointSelection<Image> {
  readonly id: string;
  readonly label: string;
  readonly image: Image;
  readonly place?: PlaceContentPart;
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

/** Pixels in a message are visible to its recipients. Keep connected agents
 * and their task trees out of the personal destination picker. */
export function pointTasks(list: Pick<TaskList, "working" | "ready">): TaskRow[] {
  return [...list.working, ...list.ready].filter(
    (row) => row.canBeDone && !row.done && !row.originConnectionId,
  );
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
