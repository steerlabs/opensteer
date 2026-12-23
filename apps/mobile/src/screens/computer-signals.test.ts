import { expect, it } from "vitest";
import { homeLine, homeNameReads } from "./computer-signals.js";

it("reads every other computer that can answer once, never the one on screen", () => {
  const rows = [
    { deploymentId: "dep_shown", status: "connected" },
    { deploymentId: "dep_work", status: "signed-in" },
    { deploymentId: "dep_asleep", status: "offline" },
    { deploymentId: "dep_new", status: "needs-sign-in" },
    { deploymentId: "dep_old", status: "update-required" },
  ] as const;
  expect(homeNameReads(rows, "dep_shown")).toEqual(["dep_work", "dep_asleep"]);
});

it("names the main computer when it adds to the row, and does without it on an older Host", () => {
  expect(homeLine("Mac mini", "Studio")).toBe("Mac mini");
  expect(homeLine("Mac mini", "Mac mini")).toBeNull();
  expect(homeLine(undefined, "Studio")).toBeNull();
  expect(homeLine(null, "Studio")).toBeNull();
});
