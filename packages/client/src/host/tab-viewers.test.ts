import { BrowserSessionIdSchema, BrowserSurfaceIdSchema } from "@opensteer/core";
import { expect, it } from "vitest";
import {
  browserTabReturnOf,
  noteKey,
  TabReturnNotes,
  reopenedTabNote,
  tabViewerStands,
  tabAskStep,
  tabWakingWords,
  tabAsleepAfterAnswer,
} from "./tab-viewers.js";

it("keeps locally-owned tabs standing across Host syncs and reconnects via tabViewerStands", () => {
  expect(tabViewerStands(null, "asleep", { local: true, residency: "live" })).toBe(true);
  expect(tabViewerStands(null, undefined, { local: true, residency: "starting" })).toBe(true);
  expect(tabViewerStands(null, "open", { local: true, residency: "retained" })).toBe(true);
  expect(tabViewerStands(null, "open", { local: true })).toBe(true);
  expect(tabViewerStands(null, "asleep", { local: true, residency: "sleeping" })).toBe(false);
  expect(tabViewerStands(null, "open", { local: true, residency: "discarded" })).toBe(false);
  expect(tabViewerStands(null, "open", { local: true, residency: "crashed" })).toBe(false);
  expect(tabViewerStands(null, "unavailable", { local: true, residency: "live" })).toBe(false);
  // Remote viewer behavior stays unchanged.
  expect(tabViewerStands(null, "open")).toBe(false);
});

it("reports a tab reopened at its address on any Home", () => {
  const at = Date.parse("2026-11-20T09:00:00.000Z");
  const reopened = browserTabReturnOf({ kind: "kept" }, at);
  expect(reopened).toEqual({
    kind: "reloaded",
    typed: "no",
    reason: "tab-sleep",
    startAt: "2026-11-20T09:00:00.000Z",
  });
  expect(reopenedTabNote()).toEqual({
    title: "This page reloaded",
    detail: "It was closed to free memory and opened again from its address.",
    line: "This page reloaded because it was closed to free memory.",
  });
  expect(browserTabReturnOf({ kind: "kept" }, undefined)).toEqual({ kind: "kept" });

  expect(browserTabReturnOf({ kind: "kept" }, null)).toEqual({ kind: "kept" });
  expect(browserTabReturnOf({ kind: "kept" }, 0)).toEqual({ kind: "kept" });
});

it("dismisses an ordinary reopening once, independently per computer, tab and wake", () => {
  const notes = new TabReturnNotes();
  const at = Date.parse("2026-11-20T09:00:00.000Z");
  const reopened = browserTabReturnOf({ kind: "kept" }, at);
  const key = noteKey("mac", "first", reopened);
  expect(notes.has(key)).toBe(false);
  let changes = 0;
  const stop = notes.subscribe(() => changes++);
  notes.markSeen(key);
  notes.markSeen(key);
  expect(changes).toBe(1);
  expect(notes.has(key)).toBe(true);
  expect(notes.has(noteKey("mac", "second", reopened))).toBe(false);
  expect(notes.has(noteKey("phone", "first", reopened))).toBe(false);
  expect(notes.has(noteKey("mac", "first", browserTabReturnOf({ kind: "kept" }, at + 1)))).toBe(
    false,
  );
  stop();
});

const viewer = {
  kind: "page" as const,
  sessionId: BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000012"),
  surfaceId: BrowserSurfaceIdSchema.parse("tab-a"),
};
it("shows a newer open answer until a different row says the page slept again", () => {
  const row = { state: "asleep" } as const;
  const ask = { rowAtAnswer: row, answeredState: "open" } as const;
  expect(tabAskStep(viewer, ask, row)).toBe("show");
  expect(tabAskStep(viewer, ask, { ...row })).toBe("ask-again");
  expect(tabAskStep(viewer, ask, undefined)).toBe("show");
  expect(tabViewerStands(viewer, "open")).toBe(true);
  expect(tabViewerStands(viewer, "unavailable")).toBe(false);
  expect(tabViewerStands(viewer, "asleep")).toBe(false);
  expect(tabWakingWords).toBe("Waking this tab…");
});

it("waits for a manual retry if the answer itself found the page asleep", () => {
  const row = { state: "asleep" } as const;
  const ask = { rowAtAnswer: row, answeredState: "asleep" } as const;
  expect(tabAskStep(viewer, ask, row)).toBe("asleep");
  expect(tabAskStep(viewer, ask, { ...row })).toBe("asleep");
  expect(tabAskStep(viewer, ask, { state: "open" })).toBe("show");
  expect(tabAsleepAfterAnswer).toBe("This tab went back to sleep before it opened.");
});
