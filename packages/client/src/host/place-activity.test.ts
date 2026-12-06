import { describe, expect, it, vi } from "vitest";
import { PlaceActivityStore, placeActivityPoint } from "./place-activity.js";
import { BrowserSurfaceIdSchema, createId } from "@opensteer/core";

const surfaceId = BrowserSurfaceIdSchema.parse("tab-x");
const otherSurfaceId = BrowserSurfaceIdSchema.parse("tab-y");
const key = surfaceId;
const otherKey = otherSurfaceId;
const threadId = createId("thread");
const runId = createId("run");
const activity = {
  tabId: surfaceId,
  threadId,

  runId,
  generation: 1,
  seq: 1,
  order: 1,
  at: 1000,
  expiresAt: 2000,
  pointer: { x: 0.2, y: 0.8 },
  geometryRevision: 1,
};
const header = {
  surfaceId,
  geometryRevision: 1,
  viewportWidth: 1000,
  viewportHeight: 800,
};

/*
 * Ways the store can fail its presence contract:
 *  - a record goes when its wire `expiresAt` passes, though the agent is still there;
 *  - a replayed or older record replaces a newer one, or comes back after a clear;
 *  - a pointer-less record hides the agent instead of keeping it present;
 *  - the same Run acting in another place stays in the first one;
 *  - an older arrival from another place, delivered last, moves the Run back;
 *  - two Runs that share a thread id, in two places, lose one of their records;
 *  - a place is notified for a change that is not its own.
 */
describe("place activity presence", () => {
  it("keeps a record past its wire expiry, rejects replay and honors null and clear", () => {
    vi.useFakeTimers();
    try {
      const store = new PlaceActivityStore();
      const changed = vi.fn();
      const unrelated = vi.fn();
      store.subscribe(key, changed);
      store.subscribe("elsewhere", unrelated);
      store.apply({ type: "host.place-activity", activity });
      store.apply({ type: "host.place-activity", activity: { ...activity, seq: 0 } });
      expect(store.get(key)[0]?.pointer).toEqual(activity.pointer);
      vi.advanceTimersByTime(60_000);
      expect(store.get(key)).toHaveLength(1);
      store.apply({
        type: "host.place-activity",
        activity: { ...activity, seq: 2, order: 2, pointer: null },
      });
      expect(store.get(key)).toEqual([expect.objectContaining({ pointer: null, placeKey: key })]);
      store.apply({
        type: "host.place-activity-cleared",
        tabId: surfaceId,
        runId,
        generation: 1,
        seq: 3,
      });
      store.apply({ type: "host.place-activity", activity: { ...activity, seq: 2, order: 3 } });
      expect(store.get(key)).toEqual([]);
      store.apply({
        type: "host.place-activity",
        activity: { ...activity, generation: 2, order: 4 },
      });
      vi.advanceTimersByTime(60_000);
      expect(store.get(key)).toHaveLength(1);
      expect(unrelated).not.toHaveBeenCalled();
      expect(changed).toHaveBeenCalledTimes(4);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves a Run to the place it acted in last, whatever order the places arrive in", () => {
    const store = new PlaceActivityStore();
    const here = vi.fn();
    const there = vi.fn();
    store.subscribe(key, here);
    store.subscribe(otherKey, there);
    store.apply({ type: "host.place-activity", activity: { ...activity, order: 5 } });
    store.apply({
      type: "host.place-activity",
      activity: { ...activity, tabId: otherSurfaceId, seq: 2, order: 6 },
    });
    expect(store.get(key)).toEqual([]);
    expect(store.get(otherKey)).toEqual([expect.objectContaining({ runId, order: 6 })]);
    expect(here).toHaveBeenCalledTimes(2);
    // Each place flushes on its own timer: an older record from the first place arrives last.
    store.apply({ type: "host.place-activity", activity: { ...activity, seq: 3, order: 4 } });
    expect(store.get(key)).toEqual([]);
    expect(store.get(otherKey)).toHaveLength(1);
    expect(here).toHaveBeenCalledTimes(2);
    store.apply({ type: "host.place-activity", activity: { ...activity, seq: 4, order: 7 } });
    expect(store.get(key)).toEqual([expect.objectContaining({ runId, order: 7 })]);
    expect(store.get(otherKey)).toEqual([]);
    expect(there).toHaveBeenCalledTimes(2);
    store.dispose();
  });

  it("keeps two Runs that share a thread id in two places, and one per thread in a place", () => {
    const store = new PlaceActivityStore();
    const delegated = createId("run");
    store.apply({ type: "host.place-activity", activity });
    store.apply({
      type: "host.place-activity",
      activity: { ...activity, tabId: otherSurfaceId, runId: delegated, order: 2 },
    });
    expect(store.get(key)).toEqual([expect.objectContaining({ runId })]);
    expect(store.get(otherKey)).toEqual([expect.objectContaining({ runId: delegated })]);
    store.apply({
      type: "host.place-activity",
      activity: { ...activity, runId: delegated, seq: 2, order: 3 },
    });
    expect(store.get(key)).toEqual([expect.objectContaining({ runId: delegated, order: 3 })]);
    expect(store.get(otherKey)).toEqual([]);
    store.dispose();
  });

  it("reconciles places away and starts over after clear", () => {
    const store = new PlaceActivityStore();
    store.apply({ type: "host.place-activity", activity: { ...activity, order: 9 } });
    store.reconcile(new Set([otherKey]));
    expect(store.get(key)).toEqual([]);
    store.apply({ type: "host.place-activity", activity: { ...activity, seq: 2, order: 10 } });
    store.clear();
    expect(store.get(key)).toEqual([]);
    // A new connection's Host counts again: nothing from before the clear holds it back.
    store.apply({
      type: "host.place-activity",
      activity: { ...activity, tabId: otherSurfaceId, order: 1 },
    });
    expect(store.get(otherKey)).toHaveLength(1);
    store.dispose();
  });

  // Failure mode: a notice for a just-bound window's tab arrives before the tab list names that
  // tab, and the next reconcile discards it, so the acting ring never shows.
  it("holds a notice for a tab not listed yet, and lets it go only once its wait is over", () => {
    let now = 0;
    const store = new PlaceActivityStore(() => now);
    const ready = (listed: ReadonlyMap<string, boolean>) => (place: string) => listed.get(place);
    store.apply({ type: "host.place-activity", activity });
    store.apply({
      type: "host.place-activity",
      activity: {
        ...activity,
        tabId: otherSurfaceId,
        runId: createId("run"),
        threadId: createId("thread"),
      },
    });
    // Neither tab is listed yet: both are held through reconciles within their acting window.
    store.reconcile(ready(new Map()));
    now = 999;
    store.reconcile(ready(new Map()));
    expect(store.get(key)).toHaveLength(1);
    expect(store.get(otherKey)).toHaveLength(1);
    // The list caught up: one tab is listed and ready, the other listed and unavailable.
    store.reconcile(
      ready(
        new Map([
          [key, true],
          [otherKey, false],
        ]),
      ),
    );
    expect(store.get(key)).toHaveLength(1);
    expect(store.get(otherKey)).toEqual([]);
    // A tab that is never listed lets its record go once the record's own window has passed.
    now = 1000;
    store.reconcile(ready(new Map([[key, true]])));
    expect(store.get(key)).toHaveLength(1);
    store.reconcile(ready(new Map()));
    expect(store.get(key)).toEqual([]);
    store.dispose();
  });
});

/*
 * Ways the point helper can fail: a pointer is drawn against geometry it was not
 * measured in, on another surface or with no pointer at all, instead of saying
 * nothing; a point outside the captured region is drawn instead of hidden; a
 * point inside it is not re-normalised into the region.
 */
describe("a record's point on a drawn picture", () => {
  const record = { ...activity, placeKey: key };
  it("re-normalises into the captured region and hides outside it", () => {
    expect(placeActivityPoint(record, header)).toEqual({ kind: "point", x: 0.2, y: 0.8 });
    const capture = { width: 500, height: 400, revision: 1 };
    expect(
      placeActivityPoint({ ...record, pointer: { x: 0.25, y: 0.5 } }, { ...header, capture }),
    ).toEqual({ kind: "point", x: 0.5, y: 1 });
    expect(placeActivityPoint(record, { ...header, capture })).toEqual({ kind: "hidden" });
    expect(
      placeActivityPoint({ ...record, pointer: { x: 0.6, y: 0.1 } }, { ...header, capture }),
    ).toEqual({ kind: "hidden" });
  });
  it("says nothing for no pointer, another tab or other geometry", () => {
    const unknown = { kind: "unknown" };
    expect(placeActivityPoint({ ...record, pointer: null }, header)).toEqual(unknown);
    expect(placeActivityPoint(record, { ...header, surfaceId: otherSurfaceId })).toEqual(unknown);
    expect(placeActivityPoint(record, { ...header, geometryRevision: 2 })).toEqual(unknown);
    expect(placeActivityPoint(record, { ...header, geometryRevision: undefined })).toEqual(unknown);
  });
});
