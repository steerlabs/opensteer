import { createId } from "@opensteer/core";
import { expect, it } from "vitest";
import { taskView } from "./personal-snapshot-store.js";

it("publishes runStartHoldReason as null once a stop hold clears", () => {
  const base = {
    id: createId("thread"),
    originConnectionId: null,
    title: "Fixture",
    icon: null,
    color: "blue" as const,
    pinned: false,
    orderKey: "a0",
    groupId: null,
    chat: false,
    folder: null,
    revision: "2",
    status: "running" as const,
    inputQueuePaused: false,
    purpose: "task" as const,
    askedAt: new Date("2026-11-17T18:00:00.000Z"),
    doneAt: null,
    doneReason: null,
    pendingRequestCount: 0,
    lastReplyPreview: null,
    failureCode: null,
    failureProviderCode: null,
    failurePreview: null,
    usageLimitResetAt: null,
    limitRecovery: null,
    latestRunCompletedAt: null,
    markedUnreadAt: null,
    snoozedUntil: null,
    latestDirectMessageAt: null,
    environmentId: createId("environment"),
    harnessInstanceId: createId("harnessInstance"),
    runQueued: false,
    personWaiting: true,
    latestRunStatus: "running" as const,
    runStartHoldReason: null,
    retry: null,
  } as unknown as Parameters<typeof taskView>[0];

  expect(taskView(base, undefined).runStartHoldReason).toBeNull();
  expect(
    taskView({ ...base, runStartHoldReason: "previous-stop-unconfirmed" }, undefined)
      .runStartHoldReason,
  ).toBe("previous-stop-unconfirmed");
});
