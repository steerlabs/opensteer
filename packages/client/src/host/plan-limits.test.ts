import { expect, it } from "vitest";
import { planLimits } from "./plan-limits.js";
import type { ThreadPlacementOption } from "./thread-placement.js";

const now = Date.parse("2026-12-22T12:00:00.000Z");
const connection = {
  connectionSlot: "primary",
  label: "Claude",
  status: "connected",
  usage: {
    limitReached: false,
    observedAt: "2026-12-22T11:00:00.000Z",
    windows: [
      { label: "session", resetsAt: "2026-12-22T15:00:00.000Z", usedPercent: 5 },
      { label: "weekly", resetsAt: null, usedPercent: 85 },
      { label: "elapsed", resetsAt: "2026-12-22T11:30:00.000Z", usedPercent: 99 },
    ],
  },
} as unknown as ThreadPlacementOption["observedConnections"][number];

it("lists every limit that still stands, how near it is, and when it resets", () => {
  expect(
    planLimits(connection, now).map(({ label, percent, resets, tone }) => [
      label,
      percent,
      resets === null,
      tone,
    ]),
  ).toEqual([
    ["Session", 5, false, "ok"],
    ["Weekly", 85, true, "low"],
  ]);
  expect(planLimits(null, now)).toEqual([]);
});
