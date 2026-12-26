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
  automations?: Parameters<typeof continueOnMainOffer>[0]["automations"],
  onto = main,
) =>
  continueOnMainOffer({
    automations,
    environments: [onto, here],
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
  expect(offer(mac, {}, [])).toEqual({
    waiting: "Studio Mac is offline",
    detail: "It goes on there with its messages so far.",
    action: "Continue on Cloud Computer",
  });
  expect(offer(mac, { folder: "/Users/sam/code" }, [])?.detail).toBe(
    "It goes on there with its messages so far. The files in /Users/sam/code stay on Studio Mac.",
  );
  const watch = (kind: "watch" | "schedule", patch: { paused?: true; taskId?: string } = {}) =>
    offer(mac, {}, [
      {
        id: "trg_1",
        name: "Inbox",
        kind,
        paused: false,
        ended: false,
        taskId: null,
        nextFireAt: null,
        ...patch,
      },
    ]);
  expect(watch("watch")?.detail).toBe(
    "It goes on there with its messages so far. Its automation starts there too. If it is still running on Studio Mac, it stops there once Studio Mac is back, so until then it can run on both.",
  );
  for (const quiet of [
    watch("schedule"),
    watch("watch", { paused: true }),
    watch("watch", { taskId: "thr_2" }),
  ])
    expect(quiet?.detail).toBe("It goes on there with its messages so far.");
  // Not read yet, or not readable: it may have one.
  expect(offer(mac, {}, undefined)?.detail).toBe(
    "It goes on there with its messages so far. If it has an automation that runs all the time, that starts there too. It may still be running on Studio Mac, and stops there once Studio Mac is back, so until then it can run on both.",
  );
  expect(offer(environment("Studio Mac"))).toBeNull();
  expect(offer(mac, { environmentId: main.id })).toBeNull();
});

it("says nothing while the main computer takes over, as right after a switch: the task goes on there by itself", () => {
  const mac = environment("Studio Mac", { connected: false });
  const onto = (patch: Partial<EnvironmentSummary>) => offer(mac, {}, [], { ...main, ...patch });
  expect(onto({ takingOver: true })).toBeNull();
  expect(onto({ connected: false, takingOver: true })).toBeNull();
  expect(onto({})?.action).toBe("Continue on Cloud Computer");
});
