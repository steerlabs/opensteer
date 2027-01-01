import type { ScheduleItem } from "@opensteer/client/host";
import { createId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { automationRow } from "./automation-row.js";

function watch(observed: NonNullable<ScheduleItem["watch"]>["observed"]): ScheduleItem {
  return {
    anchor: { home: true, title: "Chat", visible: true },
    kind: "watch",
    latestOccurrence: null,
    name: "Downloads folder",
    nextFireAt: null,
    pauseReason: null,
    source: { kind: "watch" },
    status: "active",
    updatedAt: new Date(0).toISOString(),
    waitingReason: null,
    watch: { lastError: null, observed },
  } as unknown as ScheduleItem;
}

describe("a watch's row", () => {
  it("reads as active only while it is running", () => {
    const now = Date.now();
    expect(automationRow(watch("running"), null, now).trailing).toEqual({
      kind: "state",
      text: "Watching",
      tone: "accent",
    });
    expect(automationRow(watch("expired"), null, now).trailing).toEqual({
      kind: "state",
      text: "Waiting for its computer",
      tone: "warn",
    });
    expect(automationRow(watch("stopped"), null, now).trailing).toMatchObject({ tone: "muted" });
  });
});

it("shows a reminder as queued until its computer starts it", () => {
  const now = Date.now();
  const at = new Date(now).toISOString();
  const queued: ScheduleItem = {
    ...watch("stopped"),
    kind: "schedule",
    source: { kind: "schedule", schedule: { kind: "at", at } },
    watch: null,
    latestOccurrence: {
      id: createId("triggerOccurrence"),
      createdAt: at,
      completedAt: null,
      error: null,
      sent: false,
      source: "schedule",
      status: "pending",
    },
  };
  const row = automationRow(queued, null, now);
  expect(row.trailing).toMatchObject({ text: "Queued" });
  expect(row.accessibilityLabel).toContain("Queued");
  expect(automationRow(queued, null, now + 60_000).trailing).toMatchObject({ text: "Waiting" });
  const running = {
    ...queued,
    latestOccurrence: { ...queued.latestOccurrence!, sent: true, status: "running" as const },
  };
  expect(automationRow(running, null, now).trailing).toMatchObject({ text: "Running" });
});
