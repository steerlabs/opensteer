import { describe, expect, it } from "vitest";
import {
  MacOwnerSourceSchema,
  MacWindowVideoSourceEventSchema,
  macWindowVideoParams,
  macWindowVideoResults,
} from "./mac-window-video.js";

const sessionId = "cus_33333333-3333-4333-8333-333333333333";
const windowId = "win_55555555-5555-4555-8555-555555555555";
const task = { kind: "task-session", sessionId, appKey: "com.apple.Notes" } as const;
const owner = {
  kind: "owner-view",
  viewId: "cvw_44444444-4444-4444-8444-444444444444",
  generation: 1,
} as const;
const target = { kind: "mac-window", bindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } as const;

describe("helper display.resolve", () => {
  const resolve = macWindowVideoParams["display.resolve"];

  it("names an expected window only for a task session", () => {
    expect(resolve.parse({ source: task, expectedWindowId: windowId })).toEqual({
      source: task,
      expectedWindowId: windowId,
    });
    expect(resolve.parse({ source: owner })).toEqual({ source: owner });
    for (const params of [
      { source: owner, expectedWindowId: windowId },
      { source: task, expectedWindowId: "win_bad" },
      { source: { kind: "tab", tabId: "tab_1" } },
      { source: task, extra: true },
    ]) {
      expect(resolve.safeParse(params).success).toBe(false);
    }
  });

  it("answers with the target and the window it resolved", () => {
    const result = macWindowVideoResults["display.resolve"];
    expect(result.parse({ target, windowId })).toEqual({ target, windowId });
    for (const value of [
      { target },
      { target, windowId: "win_bad" },
      { target: null, windowId },
      { target, windowId, extra: 1 },
    ]) {
      expect(result.safeParse(value).success).toBe(false);
    }
  });

  it("keeps tabs out of every helper address", () => {
    const tab = { kind: "tab", tabId: "tab_1" };
    const streamId = "dsp_11111111-1111-4111-8111-111111111111";
    expect(MacOwnerSourceSchema.safeParse(tab).success).toBe(false);
    expect(
      MacWindowVideoSourceEventSchema.safeParse({ streamId, source: tab, reason: "session-ended" })
        .success,
    ).toBe(false);
    expect(
      macWindowVideoParams["display.demand"].safeParse({ streamId, revision: 1, sources: [tab] })
        .success,
    ).toBe(false);
  });
});
