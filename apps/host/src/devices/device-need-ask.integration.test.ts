import {
  createId,
  DeviceIdSchema,
  type DevicePermissionsMap,
  type RequestId,
  type RunnerId,
} from "@opensteer/core";
import { describeStore, type StoreFixture } from "@opensteer/database/test-support/store";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import { ContinuationService } from "../agents/continuation-service.js";
import type { ProgramCaller, RunCaller } from "../mcp/agent-caller.js";
import { RealtimeHub } from "@opensteer/orchestration";
import { RequestHold } from "../mcp/request-hold.js";
import { DeviceAskReconciler } from "./device-ask-reconciler.js";
import { DeviceNeedAsk, type DeviceNeeds } from "./device-need-ask.js";

const bothOff = { "screen-recording": "denied", accessibility: "denied" } as const;
const bothOn = { "screen-recording": "granted", accessibility: "granted" } as const;

/** A running task, the Mac its calls work on, and everything that asks about it and answers. */
async function setup(f: StoreFixture, suffix: string) {
  const { database, store } = f;
  const task = await f.startRunFixture(suffix);
  const claims = (await store.runCapabilityScope(task.run.id))!;
  const deviceId = await store.requireSelfDeviceId(task.runnerId);
  const device = (values: { platform?: string; facts?: DevicePermissionsMap; removedAt?: Date }) =>
    database
      .updateTable("devices")
      .set({
        name: "Studio Mac",
        ...(values.platform ? { platform: values.platform as "macos" } : {}),
        ...(values.facts
          ? { facts: sql`${JSON.stringify({ permissions: values.facts })}::jsonb` }
          : {}),
        ...(values.removedAt ? { removedAt: values.removedAt } : {}),
      })
      .where("id", "=", deviceId)
      .execute();
  await device({ platform: "macos", facts: bothOff });

  const continuations = new ContinuationService({
    requests: store.requests,
    commands: { enqueueThreadInput: (input) => store.enqueueThreadInput(input) },
    onError: (error) => {
      throw error;
    },
  });
  const onError = (error: unknown) => {
    throw error;
  };
  const connected = { value: true };
  const lookAtDevices = vi.fn((_runnerId: RunnerId) => undefined);
  const reconciler = new DeviceAskReconciler({
    database,
    store,
    runners: {
      isRunnerConnected: () => connected.value,
      isRunnerAsleep: () => false,
      lookAtDevices,
    },
    onSettled: () => continuations.notify(),
    onError,
  });
  const caughtUp = vi.fn(async () => undefined);
  const realtime = new RealtimeHub();
  f.observePersonalCommits((head, scopes) => realtime.wake(head, scopes));
  const joined = Promise.withResolvers<void>();
  let pending = 0;
  const asks = new DeviceNeedAsk({
    asked: () => {
      if (++pending === 2) joined.resolve();
    },
    database,
    requests: store.requests,
    hold: new RequestHold({ store, continuations, realtime, onError, onStopped: () => undefined }),
    caughtUp,
  });
  const caller = {
    kind: "run",
    key: `run:${task.run.id}`,
    userId: task.userId,
    thread: task.thread,
    accessMode: "full-access",
    claims,
  } as unknown as RunCaller;
  const computerUseOff = () =>
    asks.refused({
      code: "permission_required",
      machineId: deviceId,
      capability: "apps",
      permission: "accessibility",
    });
  const ask = (needs: DeviceNeeds | null, operationKey: string) =>
    asks.ask(caller, needs!, { tool: "computer_use", operationKey, reason: "Read my notes" });
  const opened = () =>
    database
      .selectFrom("requests")
      .selectAll()
      .where("originatingThreadId", "=", task.threadId)
      .orderBy("createdAt")
      .execute();
  const waiting = async (count = 1) => {
    await vi.waitFor(async () => expect(await opened()).toHaveLength(count), { timeout: 10_000 });
    return (await opened()).at(-1)!;
  };
  /** The Mac says what its permissions are now, as `runner.device.facts` records it. */
  const reports = async (facts: DevicePermissionsMap) => {
    await device({ facts });
    return (await reconciler.reconcileRunner(task.runnerId)).map(({ id }) => id);
  };
  const status = async (id: RequestId) => (await store.requests.get(id))?.status;
  return {
    ...task,
    joined: joined.promise,
    ask,
    asks,
    caller,
    caughtUp,
    computerUseOff,
    connected,
    device,
    deviceId,
    lookAtDevices,
    opened,
    reconciler,
    reports,
    status,
    waiting,
  };
}

describeStore("what a call needs on a device", (it) => {
  it("asks once for everything the call lacks, and goes on when the Mac reports it all", async ({
    storeFixture,
  }) => {
    const s = await setup(storeFixture, "needs-resume");
    const first = s.ask(await s.computerUseOff(), "use-notes");
    const request = await s.waiting();
    expect(request).toMatchObject({
      kind: "person.question",
      requiredActor: "owner",
      requestedBy: s.userId,
      originatingRunId: s.run.id,
      presentation: {
        title: "Computer Use is off on Studio Mac",
        detail: "Read my notes",
        subject: { kind: "device.needs", id: s.deviceId },
      },
      settlement: {
        deviceId: s.deviceId,
        needs: [
          { kind: "os-permission", permission: "accessibility" },
          { kind: "os-permission", permission: "screen-recording" },
        ],
      },
    });
    // Another call that meets the same refusal waits for the same answer.
    const refusal = await s.computerUseOff();
    // The first grant lands between the second refusal and admission. Opening
    // that call must not undo it, even when the next report is only a delta.
    expect(await s.reports({ ...bothOff, accessibility: "granted" })).toEqual([]);
    const second = s.ask(refusal, "use-notes-again");
    await s.joined;
    expect(await s.status(request.id)).toBe("pending");
    await storeFixture.database
      .updateTable("devices")
      .set({ facts: sql`jsonb_set(facts, '{permissions,screen-recording}', '"granted"')` })
      .where("id", "=", s.deviceId)
      .execute();
    expect(await s.reconciler.reconcileRunner(s.runnerId)).toMatchObject([{ id: request.id }]);

    for (const answer of await Promise.all([first, second]))
      expect(answer).toMatchObject({
        requestId: request.id,
        status: "ready",
        text: expect.stringContaining("Studio Mac is ready"),
      });
    expect(await s.opened()).toHaveLength(1);
    expect(s.caughtUp).toHaveBeenCalledWith(
      s.deviceId,
      ["accessibility", "screen-recording"],
      undefined,
    );
  });

  it("goes on without it when the person says Not now", async ({ storeFixture }) => {
    const { store } = storeFixture;
    const s = await setup(storeFixture, "needs-not-now");
    const call = s.ask(await s.computerUseOff(), "use-notes");
    const { id } = await s.waiting();
    await store.requests.answerPersonQuestion({
      requestId: id,
      expectedRevision: (await store.requests.revision(id))!,
      resolvedBy: s.userId,
      response: { kind: "external", value: { decision: "declined" } },
    });
    expect(await call).toMatchObject({
      status: "declined",
      text: expect.stringContaining("Continue without it; do not ask again"),
    });
    expect(s.caughtUp).not.toHaveBeenCalled();
  });

  it("keeps waiting while the Mac is away, and is answered when it comes back with it on", async ({
    storeFixture,
  }) => {
    const s = await setup(storeFixture, "needs-offline");
    const call = s.ask(await s.computerUseOff(), "use-notes");
    const { id } = await s.waiting();
    s.connected.value = false;
    expect(await s.reconciler.reconcileRunner(s.runnerId)).toEqual([]);
    await s.reconciler.reconcilePendingDevices();
    expect(await s.status(id)).toBe("pending");
    s.connected.value = true;
    expect(await s.reports(bothOn)).toEqual([id]);
    expect(await call).toMatchObject({ status: "ready" });
  });

  it("looks again only at the devices whose permissions something waits on", async ({
    storeFixture,
  }) => {
    const s = await setup(storeFixture, "needs-look");
    const asleep = (await s.asks.refused({ code: "device-asleep", machineId: s.deviceId }))!;
    await s.asks.open(s.caller, asleep, { id: "asleep" });
    s.reconciler.watch();
    const settled = vi.spyOn(storeFixture.store.requests, "settleDeviceNeedsForDevice");
    try {
      await s.reconciler.reconcilePendingDevices();
      expect(settled).toHaveBeenCalled();
      expect(s.lookAtDevices).not.toHaveBeenCalled();

      await s.asks.open(s.caller, (await s.computerUseOff())!, { id: "permission" });
      s.reconciler.watch();
      await vi.waitFor(() => expect(s.lookAtDevices).toHaveBeenCalledWith(s.runnerId), {
        timeout: 10_000,
      });
    } finally {
      settled.mockRestore();
      s.reconciler.close();
    }
  });

  it("names nothing to turn on for a permission that is on, or a device that has none", async ({
    storeFixture,
  }) => {
    const s = await setup(storeFixture, "needs-none");
    const fullDiskAccess = () => s.asks.permission(s.deviceId, "full-disk-access");
    expect(await fullDiskAccess()).toMatchObject({
      title: "Full Disk Access is off on Studio Mac",
      needs: [{ permission: "full-disk-access", state: "unknown" }],
    });
    await s.device({ facts: { "full-disk-access": "granted" } });
    expect(await fullDiskAccess()).toBeNull();

    for (const platform of ["windows", "linux", "android"]) {
      await s.device({ platform, facts: bothOff });
      expect(await fullDiskAccess()).toBeNull();
      expect(await s.computerUseOff()).toBeNull();
    }
    await s.device({ platform: "macos", removedAt: new Date() });
    expect(await fullDiskAccess()).toBeNull();
    expect(await s.computerUseOff()).toBeNull();
    expect(
      await s.asks.permission(DeviceIdSchema.parse(createId("runner")), "full-disk-access"),
    ).toBeNull();
  });

  it("does not falsely fulfill against a stale granted fact when a revoked permission refuses", async ({
    storeFixture,
  }) => {
    const s = await setup(storeFixture, "needs-revoked");
    await s.device({ facts: bothOn });
    const needs = (await s.computerUseOff())!;
    expect(needs.needs).toMatchObject([{ permission: "accessibility", state: "denied" }]);
    const call = s.ask(needs, "use-notes-revoked");
    const { id } = await s.waiting();
    // Reconciling right away must NOT fulfill from the stale pre-revocation "granted" fact.
    expect(await s.reconciler.reconcileRunner(s.runnerId)).toEqual([]);
    expect(await s.status(id)).toBe("pending");
    // Only once the Mac reports it granted again does the Request fulfill.
    expect(await s.reports(bothOn)).toEqual([id]);
    expect(await call).toMatchObject({ requestId: id, status: "ready" });
  });

  it("asks for an automation in its own task, without holding it", async ({ storeFixture }) => {
    const s = await setup(storeFixture, "needs-automation");
    const occurrence = await storeFixture.startTriggerOccurrence(s, "needs-automation");
    const automation = {
      kind: "program",
      key: `trigger:${occurrence.id}`,
      userId: s.userId,
      anchor: { id: s.threadId },
      program: { kind: "trigger", occurrenceId: occurrence.id },
    } as unknown as ProgramCaller;
    const answer = await s.asks.ask(automation, (await s.computerUseOff())!, {
      tool: "computer_use",
      operationKey: "use-notes",
    });
    expect(answer).toMatchObject({ status: "pending", replayed: false });
    expect((await s.opened())[0]).toMatchObject({
      id: answer.requestId,
      originatingOccurrenceId: occurrence.id,
      originatingRunId: null,
    });
  });
});
