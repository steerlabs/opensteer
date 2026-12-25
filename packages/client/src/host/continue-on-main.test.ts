import { expect, it } from "vitest";
import { AccountOwnerChanges, createId } from "@opensteer/core";
import { HostClientRequestError, type EnvironmentSummary } from "./client.js";
import { accountToldOf, continueOnMainOffer } from "./continue-on-main.js";
import { unwrapRpcResult } from "./rpc-result.js";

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
  automations?: Parameters<typeof continueOnMainOffer>[0]["automations"],
) =>
  continueOnMainOffer({
    capable,
    automations,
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
  expect(offer(mac, {}, true, [])).toEqual({
    waiting: "Studio Mac is offline",
    detail: "It goes on there with its messages so far.",
    action: "Continue on Cloud Computer",
  });
  expect(offer(mac, { folder: "/Users/sam/code" }, true, [])?.detail).toBe(
    "It goes on there with its messages so far. The files in /Users/sam/code stay on Studio Mac.",
  );
  expect(offer(mac, {}, false)).toBeNull();
  const watch = (kind: "watch" | "schedule", patch: { paused?: true; taskId?: string } = {}) =>
    offer(mac, {}, true, [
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
  expect(offer(mac, {}, true, undefined)?.detail).toBe(
    "It goes on there with its messages so far. If it has an automation that runs all the time, that starts there too. It may still be running on Studio Mac, and stops there once Studio Mac is back, so until then it can run on both.",
  );
  expect(offer(environment("Studio Mac"))).toBeNull();
  expect(offer(mac, { environmentId: main.id })).toBeNull();
});

it("names the account of a refusal only where that is what was refused", () => {
  const id = createId("harnessInstance");
  const { account, code, message, reason, retryable } = new AccountOwnerChanges(
    { byCompany: true, id, name: "Acme AI" },
    false,
  );
  const refused = (error: object) => {
    try {
      unwrapRpcResult({ ok: false, error: { code, message, retryable, ...error } } as never);
    } catch (thrown) {
      return accountToldOf(thrown);
    }
    throw new Error("It was not refused");
  };
  expect(refused({ account, reason })).toBe(id);
  // A Home that says no account, and any other refusal: there is nothing to name.
  expect(refused({ reason })).toBeNull();
  expect(refused({ account, reason: "another" })).toBeNull();
  expect(accountToldOf(new HostClientRequestError({ code, message, status: 409 }))).toBeNull();
});
