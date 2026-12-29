import { useMemo, useRef, useSyncExternalStore } from "react";
import type { RequestView, ReviewedRequest } from "../host/client.js";
import { commandApproveArmMs } from "../host/command-request.js";

export interface AnswerElement {
  readonly parentElement: AnswerElement | null;
  readonly scrollLeft: number;
  readonly scrollTop: number;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
}

const watching = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

function tick() {
  for (const measure of watching) measure();
}

function answerPlace(visible: boolean) {
  const rows = new Set<() => void>();
  let since = Infinity;
  let armed = false;
  const listeners = new Set<() => void>();
  return {
    armed: () => armed,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    readyAt() {
      for (const measure of rows) measure();
      return rows.size ? since + commandApproveArmMs : Infinity;
    },
    ref(row: AnswerElement | null) {
      if (!visible || !row) return;
      let last = -Infinity;
      let lastWall = -Infinity;
      let box: number[] = [];
      const measure = () => {
        const now = performance.now();
        // The wall clock can reveal sleep while the monotonic clock stood still.
        const wall = Date.now();
        const { left, top, width, height } = row.getBoundingClientRect();
        let x = left;
        let y = top;
        for (let node = row.parentElement; node; node = node.parentElement) {
          x += node.scrollLeft;
          y += node.scrollTop;
        }
        const next = [x, y, width, height];
        if (
          now < last ||
          now - last > commandApproveArmMs ||
          wall < lastWall ||
          wall - lastWall > commandApproveArmMs ||
          next.some((n, i) => Math.abs(n - box[i]!) > 3)
        ) {
          since = now;
          box = next;
        }
        const nextArmed = now >= since + commandApproveArmMs;
        if (armed !== nextArmed) {
          armed = nextArmed;
          for (const listener of listeners) listener();
        }
        last = now;
        lastWall = wall;
      };
      measure();
      rows.add(measure);
      watching.add(measure);
      timer ??= setInterval(tick, 250);
      return () => {
        rows.delete(measure);
        watching.delete(measure);
        if (!watching.size) {
          clearInterval(timer);
          timer = undefined;
        }
      };
    },
  };
}

export type AnswerPress = number | "Space" | `pointer:${number}`;

export function useAnswerPlace(visible: boolean, identity: string) {
  const presses = useRef(new Map<AnswerPress, number>());
  const { ref, readyAt, subscribe, armed } = useMemo(
    () => answerPlace(visible),
    [visible, identity],
  );
  return {
    ref,
    armed: useSyncExternalStore(subscribe, armed, armed),
    begin(id: AnswerPress, repeat = false) {
      const start = performance.now();
      readyAt();
      presses.current.set(id, repeat ? -Infinity : start);
    },
    end(id: AnswerPress) {
      const start = presses.current.get(id);
      presses.current.delete(id);
      return start === undefined ? undefined : start >= readyAt();
    },
    /** `end`, once what this release delivers has been read. A new touch with the same ID stays. */
    release(id: number) {
      const start = presses.current.get(id);
      setTimeout(() => {
        if (presses.current.get(id) === start) presses.current.delete(id);
      }, 0);
    },
    /** Only these fingers are on the screen. Another one's end went to a view that is gone. */
    onScreen(ids: readonly number[]) {
      for (const id of presses.current.keys())
        if (typeof id === "number" && !ids.includes(id)) presses.current.delete(id);
    },
    ready() {
      const at = readyAt();
      // Web releases name their press. Native onPress can belong to any current touch.
      for (const [id, start] of presses.current) {
        if (typeof id === "number" && start < at) return false;
      }
      return performance.now() >= at;
    },
  };
}

export type AnswerPlace = ReturnType<typeof useAnswerPlace>;

/** A new revision, step or visit detaches the old refs. Without a drawn row there is no answer. */
export function useAnswerDelay(request: RequestView, visible: boolean, detail?: string) {
  const identity = JSON.stringify([request.id, request.reviewedRevision, detail]);
  const place = useAnswerPlace(visible, identity);
  return { ...place, read: () => (place.ready() ? (request as ReviewedRequest) : null) };
}

export function useAnswerGroup(requests: readonly RequestView[], visible: boolean) {
  const identity = JSON.stringify(
    requests.map(({ id, reviewedRevision }) => [id, reviewedRevision]),
  );
  const place = useAnswerPlace(visible, identity);
  return {
    ...place,
    read: () => (place.ready() ? (requests as readonly ReviewedRequest[]) : null),
  };
}
