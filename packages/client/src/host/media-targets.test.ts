import { BrowserSessionIdSchema, BrowserSurfaceIdSchema } from "@opensteer/core";
import type { TabViewer } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { tabFixture } from "../test-support/tab-fixtures.js";
import {
  mediaTargetForOwnerView,
  mediaTargetForTab,
  mediaTargetForTaskSession,
} from "./media-targets.js";

const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000001");
const surfaceId = BrowserSurfaceIdSchema.parse("srf_page");

it("names a page by this device's binding of it, and a window tab by the tab", () => {
  const page = tabFixture({ tabId: surfaceId });
  const viewer = { kind: "page", sessionId, surfaceId } as TabViewer;
  expect(mediaTargetForTab(page, viewer)).toEqual({ kind: "browser", sessionId, surfaceId });
  // Until this device's view of the page is bound, there is nothing to subscribe to.
  expect(mediaTargetForTab(page, null)).toBeNull();
  expect(
    mediaTargetForTab(
      tabFixture({ tabId: BrowserSurfaceIdSchema.parse("tab_window"), kind: "window" }),
      null,
    ),
  ).toEqual({
    kind: "display",
    source: { kind: "tab", tabId: "tab_window" },
  });
  expect(
    mediaTargetForTab({ tabId: BrowserSurfaceIdSchema.parse("tab_plugin"), kind: "plugin" }, null),
  ).toBeNull();
});

// Failure mode: a phone Run place asks the Home for a tab source it refuses, and shows nothing.
it("gives a phone tab no media target: its screen shows on the display socket", () => {
  expect(
    mediaTargetForTab(
      tabFixture({ tabId: BrowserSurfaceIdSchema.parse("tab_phone"), kind: "phone" }),
      null,
    ),
  ).toBeNull();
});

it("names a task's Watch by its session and app, and a Take over by its owner view", () => {
  expect(mediaTargetForTaskSession("cus_1", "com.apple.TextEdit")).toEqual({
    kind: "display",
    source: { kind: "task-session", sessionId: "cus_1", appKey: "com.apple.TextEdit" },
  });
  // A phone's session has no app.
  expect(mediaTargetForTaskSession("cus_1")).toEqual({
    kind: "display",
    source: { kind: "task-session", sessionId: "cus_1" },
  });
  expect(mediaTargetForTaskSession("cus_1", null)).toEqual(mediaTargetForTaskSession("cus_1"));
  expect(mediaTargetForOwnerView({ viewId: "cvw_1", generation: 3 } as never)).toEqual({
    kind: "display",
    source: { kind: "owner-view", viewId: "cvw_1", generation: 3 },
  });
});
