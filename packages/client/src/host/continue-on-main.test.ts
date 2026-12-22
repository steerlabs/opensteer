import { expect, it } from "vitest";
import type { EnvironmentSummary } from "./client.js";
import { continueOnMainOffer } from "./continue-on-main.js";

const environment = (id: string, patch: Partial<EnvironmentSummary> = {}) =>
  ({
    id,
    kind: "local",
    name: id,
    connected: true,
    can: { executeTasks: true },
    harnessDrivers: [],
    ...patch,
  }) as unknown as EnvironmentSummary;
const main = environment("Cloud Computer", { kind: "main" });
const offer = (
  here: EnvironmentSummary,
  thread: { folder?: string; environmentId?: string } = {},
  capable = true,
) =>
  continueOnMainOffer({
    capable,
    environments: [main, here],
    runQueue: [],
    thread: {
      id: "thr_1",
      environmentId: here.id,
      harnessInstanceId: "hin_1",
      harnessLabel: "Codex",
      inputQueuePaused: false,
      status: "idle",
      ...thread,
    },
  });

it("offers to go on at the main computer while a task's own computer is away", () => {
  const mac = environment("Studio Mac", { connected: false });
  expect(offer(mac)).toEqual({
    waiting: "Studio Mac is offline",
    detail: "It goes on there with its messages so far.",
    action: "Continue on Cloud Computer",
  });
  expect(offer(mac, { folder: "/Users/sam/code" })?.detail).toBe(
    "It goes on there with its messages so far. The files in /Users/sam/code stay on Studio Mac.",
  );
  expect(offer(mac, {}, false)).toBeNull();
  expect(offer(environment("Studio Mac"))).toBeNull();
  expect(offer(mac, { environmentId: main.id })).toBeNull();
});
