import { expect, it } from "vitest";
import {
  BrowserReplRequestSchema,
  browserPageSchema,
  browserTargetSchema,
} from "./browser-repl-messages.js";

it("round trips a hosted tab from pages through open and the bound handle", () => {
  const request = (tabId: string) =>
    BrowserReplRequestSchema.safeParse({
      operation: "browser.open",
      target: null,
      args: { tabId },
    });
  for (const tabId of [
    "tab-1",
    "hbt:browser-1:guest:42",
    "hbt::x-2:guest:42",
    "hbt:b:" + "x".repeat(256),
  ]) {
    expect(browserPageSchema.parse({ tabId, url: "", title: "", profile: "" }).tabId).toBe(tabId);
    expect(request(tabId).success).toBe(true);
    expect(browserTargetSchema.parse({ tabId, targetId: "t", sessionId: "s" }).tabId).toBe(tabId);
  }
  for (const bad of ["hbt::guest", "hbt:b:", "hbt:b:../x", "x:y", "hbt:b:" + "x".repeat(257)]) {
    expect(request(bad).success).toBe(false);
  }
});
