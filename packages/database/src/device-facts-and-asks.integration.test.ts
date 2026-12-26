import {
  DeviceIdSchema,
  HarnessIdSchema,
  createId,
  type DeviceId,
  type DeviceNeed,
  type DevicePermissionsMap,
  type RequestId,
  osPermissionNeed,
} from "@opensteer/core";
import { machineAccessPolicyDefault } from "@opensteer/protocol";
import { describe, expect } from "vitest";
import { commitPersonalMutation } from "./personal-mutation.js";
import { RequestStore } from "./request-store.js";
import { cancelPending } from "./request-cancellation.js";
import { jsonValue } from "./store-primitives.js";
import { describeStore, type StoreFixture } from "./store.integration.test-support.js";

async function continuationsFor(f: StoreFixture, requestId: RequestId) {
  return f.database
    .selectFrom("requestContinuations")
    .select(["requestId"])
    .where("requestId", "=", requestId)
    .execute();
}

describeStore("device facts, persisted sleep, and unified setup asks", (it) => {
  it("persists device facts and asleep_since on devices across reads", async ({
    storeFixture: f,
  }) => {
    const run = await f.startRunFixture("device-facts-persist");
    const reported = await f.store.recordDeviceFacts(run.runnerId, {
      permissions: {
        accessibility: "denied",
        "screen-recording": "granted",
        "full-disk-access": "granted",
      },
      power: "awake",
      runtimeVersion: "0.2.0",
      passwordsAvailable: true,
    });

    expect(reported.changed).toBe(true);
    expect(reported.deviceId).not.toBeNull();

    const asleepAt = new Date("2026-11-20T12:00:00.000Z");
    expect(await f.store.setDeviceAsleep(run.runnerId, asleepAt)).toBe(true);

    const listed = await f.store.listDevices({
      ownerId: run.userId,
      includeDeployment: true,
      limit: 50,
    });
    const device = listed.devices.find((entry) => entry.id === reported.deviceId);
    expect(device).toBeDefined();
    expect(device?.facts.permissions.accessibility).toBe("denied");
    expect(device?.facts.permissions["screen-recording"]).toBe("granted");
    expect(device?.facts.runtimeVersion).toBe("0.2.0");
    expect(device?.facts.passwordsAvailable).toBe(true);
    expect(device?.factsReportedAt).toBeInstanceOf(Date);
    expect(device?.asleepSince?.toISOString()).toBe(asleepAt.toISOString());

    // Clearing sleep on reconnect/wake clears persisted asleep_since.
    expect(await f.store.setDeviceAsleep(run.runnerId, null)).toBe(true);
    const afterWake = await f.store.listDevices({
      ownerId: run.userId,
      includeDeployment: true,
      limit: 50,
    });
    expect(
      afterWake.devices.find((entry) => entry.id === reported.deviceId)?.asleepSince,
    ).toBeNull();
  });

  it("coalesces device-needs asks and auto-settles with a continuation once wake and OS permission are met", async ({
    storeFixture: f,
  }) => {
    const run = await f.startRunFixture("device-needs-auto-settle");
    const deviceId = DeviceIdSchema.parse(
      (await f.store.getSelfDeviceId(run.runnerId)) ?? createId("device"),
    );

    const needs: readonly DeviceNeed[] = [
      {
        kind: "awake",
        deviceId,
        deviceName: "Studio Mac",
        settledOn: "device",
      },
      {
        kind: "os-permission",
        deviceId,
        deviceName: "Studio Mac",
        permission: "accessibility",
        state: "denied",
        settledOn: "device",
      },
    ];

    const first = await f.store.requests.createDeviceNeedsRequest({
      callId: "call_device_needs_1",
      deviceId,
      deviceName: "Studio Mac",
      needs,
      title: "Allow Accessibility on Studio Mac",
      detail: "Opensteer needs Accessibility on Studio Mac to inspect apps.",
      originatingRunId: run.run.id,
      originatingThreadId: run.thread.id,
      requestedBy: run.userId,
    });

    // Coalesces identical unmet needs on the same thread + device into a single Request.
    const second = await f.store.requests.createDeviceNeedsRequest({
      callId: "call_device_needs_2",
      deviceId,
      deviceName: "Studio Mac",
      needs,
      title: "Allow Accessibility on Studio Mac",
      originatingRunId: run.run.id,
      originatingThreadId: run.thread.id,
      requestedBy: run.userId,
    });
    expect(second.request.id).toBe(first.request.id);
    expect(first.request.settlement?.subjectKind).toBe("device-needs");

    // Waking without Accessibility granted leaves the ask pending.
    const partial = await f.store.requests.settleDeviceNeedsForDevice(deviceId, {
      deviceId,
      online: true,
      asleep: false,
      facts: { permissions: { accessibility: "denied" } },
    });
    expect(partial.requests).toEqual([]);
    expect(await continuationsFor(f, first.request.id)).toEqual([]);

    // Once awake AND Accessibility is granted, the ask auto-settles and enqueues a continuation.
    const settled = await f.store.requests.settleDeviceNeedsForDevice(deviceId, {
      deviceId,
      online: true,
      asleep: false,
      facts: { permissions: { accessibility: "granted" } },
    });
    expect(settled.requests.map((entry) => entry.id)).toEqual([first.request.id]);
    expect(settled.requests[0]?.status).toBe("fulfilled");
    expect(await continuationsFor(f, first.request.id)).toEqual([{ requestId: first.request.id }]);
  });

  it("creates Home-originated home-auth asks, coalesces duplicates, and auto-settles when the harness signs back in", async ({
    storeFixture: f,
  }) => {
    const run = await f.startRunFixture("home-auth-auto-settle");
    const harnessInstanceId = createId("harnessInstance");

    const created = (await f.store.requests.createHomeAuthRequest({
      callId: `home-auth:${run.run.id}`,
      originatingThreadId: run.thread.id,
      requestedBy: run.userId,
      harnessId: "claude",
      harnessInstanceId,
      harnessLabel: "Claude Code",
      authReason: "signed-out",
      sourceRunId: run.run.id,
      detail: "Sign in to Claude Code to continue this task.",
    }))!;

    expect(created.request.status).toBe("pending");
    expect(created.request.originatingHomeKey).toBeTruthy();
    expect(created.request.settlement).toMatchObject({
      subjectKind: "home-auth",
      harnessInstanceId,
      authReason: "signed-out",
      sourceRunId: run.run.id,
    });

    // Same thread + user + harnessInstanceId coalesces cleanly.
    const duplicate = (await f.store.requests.createHomeAuthRequest({
      callId: `home-auth:${run.run.id}:retry`,
      originatingThreadId: run.thread.id,
      requestedBy: run.userId,
      harnessId: "claude",
      harnessInstanceId,
      harnessLabel: "Claude Code",
      authReason: "signed-out",
      sourceRunId: run.run.id,
    }))!;
    expect(duplicate.request.id).toBe(created.request.id);

    // Signing back in auto-settles the ask and enqueues its continuation.
    const settled = await f.store.requests.settleHomeAuthForHarness(harnessInstanceId);
    expect(settled.requests.map((entry) => entry.id)).toEqual([created.request.id]);
    expect(settled.requests[0]?.status).toBe("fulfilled");
    expect(await continuationsFor(f, created.request.id)).toEqual([
      { requestId: created.request.id },
    ]);
  });

  it("asks for a Run that waits for an account only while it does, and each time it is news", async ({
    storeFixture: f,
  }) => {
    const { environmentId, harnessInstance, thread, userId } = await f.createRunFixture("waits");
    const { run } = await f.enqueueHumanTrigger({
      content: [{ type: "text", text: "Go on" }],
      idempotencyKey: "waits",
      requestedBy: userId,
      threadId: thread.id,
    });
    const first = harnessInstance.id;
    const { id: second } = await f.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("claude"),
      environmentId,
      name: "Claude",
      stateKind: "isolated",
    });
    const reads = (account: typeof first, status: "authentication-required" | "ready") =>
      f.database
        .insertInto("harnessCatalogs")
        .values({
          capturedAt: new Date(),
          catalog: jsonValue({ status }),
          environmentId,
          harnessInstanceId: account,
        } as never)
        .onConflict((row) =>
          row
            .columns(["environmentId", "harnessInstanceId"])
            .doUpdateSet({ catalog: jsonValue({ status }) } as never),
        )
        .execute();
    const chooses = (account: typeof first) =>
      f.database
        .updateTable("threads")
        .set({ harnessInstanceId: account })
        .where("id", "=", thread.id)
        .execute();
    const becomes = (status: "interrupted" | "queued" | "running" | "starting") =>
      f.database.updateTable("runs").set({ status }).where("id", "=", run.id).execute();
    const ask = async (account: typeof first) =>
      (
        await f.store.requests.createHomeAuthRequest({
          callId: `home-auth:${run.id}`,
          originatingThreadId: thread.id,
          requestedBy: userId,
          harnessId: "claude",
          harnessInstanceId: account,
          harnessLabel: "Claude Code",
          authReason: "signed-out",
          sourceRunId: run.id,
          waits: true,
        })
      )?.request;
    const open = async () =>
      (
        await f.database
          .selectFrom("requests")
          .select("id")
          .where("originatingThreadId", "=", thread.id)
          .where("status", "=", "pending")
          .execute()
      ).map(({ id }) => id);

    // Signed in by the time the question is written, moved to another account, or stopped: none.
    await reads(first, "ready");
    expect(await ask(first)).toBeUndefined();
    await reads(first, "authentication-required");
    await reads(second, "authentication-required");
    expect(await ask(second)).toBeUndefined();
    await becomes("interrupted");
    expect(await ask(first)).toBeUndefined();
    await becomes("queued");
    expect(await open()).toEqual([]);

    // Each account the task is moved to asks for its own sign-in, and one it comes back to again.
    const one = (await ask(first))!;
    expect((await ask(first))!.id).toBe(one.id);
    await chooses(second);
    await f.store.requests.withdrawEndedWaits();
    expect(await open()).toEqual([]);
    const two = (await ask(second))!;
    expect(await open()).toEqual([two.id]);
    await chooses(first);
    await f.store.requests.withdrawEndedWaits();
    const again = (await ask(first))!;
    expect(again.id).not.toBe(one.id);
    expect(await open()).toEqual([again.id]);

    // Claimed to try, it still waits: it comes back when the account turns out signed out.
    await becomes("starting");
    await f.store.requests.withdrawEndedWaits();
    expect(await open()).toEqual([again.id]);
    await becomes("queued");
    // A ready from before the sign-out, heard late, answers nothing.
    const settles = (ms: number) =>
      f.store.requests.settleHomeAuthForHarness(first, {
        inspectedAt: new Date(new Date(again.createdAt).getTime() + ms),
      });
    for (const ms of [-1, 1]) await settles(ms);
    expect(await open()).toEqual([again.id]);
    // Read before the question was written, recorded after it: it is the newer word all the same.
    await reads(first, "ready");
    await settles(-1);
    expect((await f.store.requests.get(again.id))?.status).toBe("fulfilled");
    await reads(first, "authentication-required");
    // Signed out once more before it went out; then it goes out.
    const last = (await ask(first))!;
    expect(await open()).toEqual([last.id]);
    await becomes("running");
    await f.store.requests.withdrawEndedWaits();
    expect(await open()).toEqual([]);
    // The Run needs no word to go on, and nothing is held against either account.
    for (const { id } of [one, two, again, last]) expect(await continuationsFor(f, id)).toEqual([]);
    expect(
      await f.database.selectFrom("harnessInstances").select("authRefusedAt").distinct().execute(),
    ).toEqual([{ authRefusedAt: null }]);
  });

  it("shows one card and goes on once when a refused Run and what was written after it wait together", async ({
    storeFixture: f,
  }) => {
    const { environmentId, harnessInstance, thread, userId } = await f.createRunFixture("one-card");
    const account = harnessInstance.id;
    const reads = async (status: "authentication-required" | "ready") => {
      const row = { environmentId, harnessInstanceId: account, capturedAt: new Date() };
      await f.database
        .deleteFrom("harnessCatalogs")
        .where("harnessInstanceId", "=", account)
        .execute();
      await f.database
        .insertInto("harnessCatalogs")
        .values({ ...row, catalog: jsonValue({ status, models: [] }) } as never)
        .execute();
    };
    const writes = (text: string) =>
      f.enqueueHumanTrigger({
        content: [{ type: "text", text }],
        idempotencyKey: `one-card-${text}`,
        requestedBy: userId,
        threadId: thread.id,
      });
    type Written = Awaited<ReturnType<typeof writes>>;
    const isRefused = async ({ command }: Written) => {
      await f.store.claimCommand(command.id, "one-card");
      await f.store.failCommand(command.id, "Sign in again", "seed-input");
    };
    const ask = async (
      { run }: Written,
      waits?: true,
      authReason: "signed-out" | "usage-limit" = "signed-out",
    ) =>
      (await f.store.requests.createHomeAuthRequest({
        callId: `home-auth:${run.id}:${authReason}`,
        originatingThreadId: thread.id,
        requestedBy: userId,
        harnessId: "claude",
        harnessInstanceId: account,
        harnessLabel: "Claude Code",
        authReason,
        sourceRunId: run.id,
        ...(waits ? { waits } : {}),
      }))!.request;
    const open = () =>
      f.database
        .selectFrom("requests")
        .select("id")
        .where("originatingThreadId", "=", thread.id)
        .where("status", "=", "pending")
        .execute();
    const signsIn = async () => {
      await reads("ready");
      await f.store.requests.settleHomeAuthForHarness(account, {
        inspectedAt: new Date(Date.now() + 1_000),
      });
      expect(await open()).toEqual([]);
      await reads("authentication-required");
    };
    await reads("authentication-required");

    // Refused, and the person writes again before signing in: their message is the way on.
    const refused = await writes("first");
    await isRefused(refused);
    const card = await ask(refused);
    const second = await writes("second");
    expect((await ask(second, true)).id).toBe(card.id);
    expect(await open()).toEqual([{ id: card.id }]);
    await signsIn();
    expect(await continuationsFor(f, card.id)).toEqual([]);

    // The other way round: it waited, went out, and was refused before its question had closed.
    const waited = await ask(second, true);
    await reads("ready");
    await isRefused(second);
    const again = await ask(second);
    // The card stays the same one, and what closes waiting questions leaves it open now.
    expect(again).toMatchObject({
      id: waited.id,
      callId: `home-auth:${second.run.id}:signed-out`,
      settlement: { sourceRunId: second.run.id },
    });
    expect(again.createdAt > waited.createdAt).toBe(true);
    // The refusal is remembered as any is, until the account itself says that it is signed out.
    const refusal = () =>
      f.database
        .selectFrom("harnessInstances")
        .select("authRefusedRunId")
        .where("id", "=", account)
        .executeTakeFirstOrThrow();
    expect(await refusal()).toEqual({ authRefusedRunId: second.run.id });
    await f.database
      .updateTable("harnessInstances")
      .set({ authRefusedAt: null, authRefusedRunId: null })
      .where("id", "=", account)
      .execute();
    await reads("authentication-required");
    await f.store.requests.withdrawEndedWaits();
    expect(await open()).toEqual([{ id: again.id }]);
    // What an automation or another agent has waiting there is no word on the refused one.
    const third = await writes("third");
    await f.database
      .updateTable("messages")
      .set({ author: jsonValue({ kind: "platform", cause: "test" }) } as never)
      .where("id", "=", third.message.id)
      .execute();
    expect((await ask(third, true)).id).toBe(again.id);
    await signsIn();
    expect(await continuationsFor(f, again.id)).toEqual([{ requestId: again.id }]);

    // A used-up limit is another matter: no sign-in answers it, so it closes no card for one.
    const still = await ask(third, true);
    const limit = await ask(second, undefined, "usage-limit");
    expect((await open()).map(({ id }) => id).sort()).toEqual([still.id, limit.id].sort());
  });

  it("keeps usage-limit asks pending on ready catalog, settles on engine switch, skips continuation on dismiss, and seeds cache across restarts (H4 & H7)", async ({
    storeFixture: f,
  }) => {
    const run = await f.startRunFixture("home-auth-usage-limit");
    const harnessInstanceId = "harness_claude_limit";

    const usageLimit = (await f.store.requests.createHomeAuthRequest({
      callId: `home-auth:${run.run.id}:limit`,
      originatingThreadId: run.thread.id,
      requestedBy: run.userId,
      harnessId: "claude",
      harnessInstanceId,
      harnessLabel: "Claude Code",
      authReason: "usage-limit",
      sourceRunId: run.run.id,
    }))!;
    expect(usageLimit.request.status).toBe("pending");

    // Simulate Host restart: a brand-new RequestStore seeds its pending-ask cache from DB.
    const restarted = new RequestStore(f.database);
    await restarted.seedPendingUnifiedAsks();
    expect(restarted.mayNeedHomeAuth(harnessInstanceId)).toBe(true);
    expect(restarted.mayNeedHomeAuth("harness_unrelated")).toBe(false);

    // Ready catalog observation alone must NOT settle a usage-limit ask (would loop).
    const onReady = await restarted.settleHomeAuthForHarness(harnessInstanceId);
    expect(onReady.requests).toEqual([]);
    expect((await restarted.get(usageLimit.request.id))?.status).toBe("pending");

    // Switching the task to another engine DOES settle the usage-limit ask and enqueues continuation.
    const onSwitch = await restarted.settleHomeAuthForHarness(harnessInstanceId, {
      threadId: run.thread.id,
      switchedToHarnessLabel: "Codex",
    });
    expect(onSwitch.requests.map((entry) => entry.id)).toEqual([usageLimit.request.id]);
    expect(onSwitch.requests[0]?.status).toBe("fulfilled");
    expect(await continuationsFor(f, usageLimit.request.id)).toEqual([
      { requestId: usageLimit.request.id },
    ]);

    // Dismissing a home-auth ask declines it WITHOUT enqueuing a continuation (prevents failure loop).
    const second = (await restarted.createHomeAuthRequest({
      callId: `home-auth:${run.run.id}:dismiss`,
      originatingThreadId: run.thread.id,
      requestedBy: run.userId,
      harnessId: "claude",
      harnessInstanceId,
      harnessLabel: "Claude Code",
      authReason: "signed-out",
      sourceRunId: run.run.id,
    }))!;
    const declined = await restarted.answerPersonQuestion({
      requestId: second.request.id,
      expectedRevision: (await restarted.revision(second.request.id))!,
      resolvedBy: run.userId,
      response: { kind: "external", value: { decision: "declined" } },
    });
    expect(declined.request.status).toBe("declined");
    expect(await continuationsFor(f, second.request.id)).toEqual([]);
  });

  it("separates sign-in and usage limits, ignores stale evidence and avoids waking the completed task twice", async ({
    storeFixture: f,
  }) => {
    const run = await f.startRunFixture("home-auth-guardrails");
    const harnessInstanceId = createId("harnessInstance");

    const signedOut = (await f.store.requests.createHomeAuthRequest({
      callId: `home-auth:${run.run.id}:signed-out`,
      originatingThreadId: run.thread.id,
      requestedBy: run.userId,
      harnessId: "claude",
      harnessInstanceId,
      harnessLabel: "Claude Code",
      authReason: "signed-out",
      sourceRunId: run.run.id,
    }))!;
    // A usage-limit ask on the same thread + harness must NOT coalesce into the signed-out ask.
    const usageLimit = (await f.store.requests.createHomeAuthRequest({
      callId: `home-auth:${run.run.id}:usage-limit`,
      originatingThreadId: run.thread.id,
      requestedBy: run.userId,
      harnessId: "claude",
      harnessInstanceId,
      harnessLabel: "Claude Code",
      authReason: "usage-limit",
      sourceRunId: run.run.id,
    }))!;
    expect(usageLimit.request.id).not.toBe(signedOut.request.id);

    // A capture started before the ask was created must NOT settle it.
    const staleInspectedAt = new Date(new Date(signedOut.request.createdAt).getTime() - 1_000);
    const staleResult = await f.store.requests.settleHomeAuthForHarness(harnessInstanceId, {
      inspectedAt: staleInspectedAt,
    });
    expect(staleResult.requests).toEqual([]);
    expect((await f.store.requests.get(signedOut.request.id))?.status).toBe("pending");

    // A capture started strictly after the ask was created settles signed-out (leaving usage-limit pending).
    const freshInspectedAt = new Date(new Date(signedOut.request.createdAt).getTime() + 1_000);
    const freshResult = await f.store.requests.settleHomeAuthForHarness(harnessInstanceId, {
      inspectedAt: freshInspectedAt,
    });
    expect(freshResult.requests.map((entry) => entry.id)).toEqual([signedOut.request.id]);
    expect((await f.store.requests.get(usageLimit.request.id))?.status).toBe("pending");

    expect(f.store.requests.mayNeedHomeAuth()).toBe(true);
    const completedSettled = await f.store.requests.settleHomeAuthForHarness(harnessInstanceId, {
      completedRun: {
        threadId: run.thread.id,
        runOrdinal: run.run.runOrdinal + 1,
        dispatchedAt: freshInspectedAt,
      },
    });
    expect(completedSettled.requests.map((entry) => entry.id)).toEqual([usageLimit.request.id]);
    expect(completedSettled.requests[0]?.status).toBe("fulfilled");
    expect(await continuationsFor(f, usageLimit.request.id)).toEqual([]);
  });

  it("asks nothing for a task that moved off the account its refused Run ran on", async ({
    storeFixture: f,
  }) => {
    const run = await f.startRunFixture("home-auth-moved");
    const other = await f.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("claude"),
      environmentId: run.environmentId,
      name: "Claude",
      stateKind: "isolated",
    });
    const requests = new RequestStore(f.database);
    requests.markNoPendingUnifiedAsks();
    const ask = (authReason: "signed-out" | "usage-limit") =>
      requests.createHomeAuthRequest({
        callId: `home-auth:${run.run.id}:${authReason}`,
        originatingThreadId: run.thread.id,
        requestedBy: run.userId,
        harnessId: run.harnessInstance.driverKind,
        harnessInstanceId: run.harnessInstance.id,
        harnessLabel: "Account",
        authReason,
        sourceRunId: run.run.id,
      });
    // The person moved the task while the refused Run was still running; its refusal lands after.
    await f.database
      .updateTable("threads")
      .set({ harnessInstanceId: other.id })
      .where("id", "=", run.thread.id)
      .execute();
    expect(await ask("usage-limit")).toBeNull();
    expect(requests.mayNeedHomeAuth(run.harnessInstance.id)).toBe(false);
    expect(await ask("signed-out")).toBeNull();
    // The account's refusal still stands, for every task, until the account proves a sign-in.
    expect(
      await f.database
        .selectFrom("harnessInstances")
        .select("authRefusedRunId")
        .where("id", "=", run.harnessInstance.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ authRefusedRunId: run.run.id });
    expect(requests.mayNeedHomeAuth(run.harnessInstance.id)).toBe(true);
    // Back on that account, the task waits for it again.
    await f.database
      .updateTable("threads")
      .set({ harnessInstanceId: run.harnessInstance.id })
      .where("id", "=", run.thread.id)
      .execute();
    expect((await ask("usage-limit"))?.request.status).toBe("pending");
  });

  it("ignores a late sign-in failure after the account was switched off", async ({
    storeFixture: f,
  }) => {
    const run = await f.startRunFixture("auth-disabled");
    const account = run.harnessInstance;
    await f.database
      .updateTable("harnessInstances")
      .set({ enabled: false, isDefault: false })
      .where("id", "=", account.id)
      .execute();
    expect(
      await f.store.requests.createHomeAuthRequest({
        callId: "late-sign-in",
        originatingThreadId: run.thread.id,
        requestedBy: run.userId,
        harnessId: account.driverKind,
        harnessInstanceId: account.id,
        harnessLabel: "Account",
        authReason: "signed-out",
        sourceRunId: run.run.id,
      }),
    ).toBeNull();
    expect(
      await f.database
        .selectFrom("harnessInstances")
        .select("authRefusedAt")
        .where("id", "=", account.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ authRefusedAt: null });
  });

  it("retains a cancelled warning's account refusal across restart until a later successful run", async ({
    storeFixture: f,
  }) => {
    const failed = await f.startRunFixture("auth-refusal-cancelled");
    const harnessInstanceId = failed.harnessInstance.id;
    const refusal = {
      callId: "cancelled-sign-in",
      originatingThreadId: failed.thread.id,
      requestedBy: failed.userId,
      harnessId: failed.harnessInstance.driverKind,
      harnessInstanceId,
      harnessLabel: "Account",
      authReason: "signed-out",
      sourceRunId: failed.run.id,
    } as const;
    const { request } = (await f.store.requests.createHomeAuthRequest(refusal))!;
    expect((await f.store.requests.createHomeAuthRequest(refusal))?.replayed).toBe(true);
    await commitPersonalMutation(f.database, (tx) =>
      cancelPending(tx, {
        requestIds: [request.id],
        reason: "thread-archived",
        resolvedAt: new Date(),
      }),
    );
    const restart = new RequestStore(f.database);
    await restart.seedPendingUnifiedAsks();
    expect(restart.mayNeedHomeAuth(harnessInstanceId)).toBe(true);
    const account = () =>
      f.database
        .selectFrom("harnessInstances")
        .select(["authRefusedAt", "authRefusedRunId"])
        .where("id", "=", harnessInstanceId)
        .executeTakeFirstOrThrow();
    expect(await account()).toEqual({
      authRefusedRunId: failed.run.id,
      authRefusedAt: new Date(request.createdAt),
    });
    await restart.settleHomeAuthForHarness(harnessInstanceId, {
      inspectedAt: new Date(request.createdAt),
    });
    expect((await account()).authRefusedAt).not.toBeNull();
    expect(restart.mayNeedHomeAuth(harnessInstanceId)).toBe(true);
    await restart.settleHomeAuthForHarness(harnessInstanceId, {
      completedRun: {
        threadId: failed.thread.id,
        runOrdinal: failed.run.runOrdinal + 1,
        dispatchedAt: new Date(new Date(request.createdAt).getTime() - 1),
      },
    });
    expect(await account()).toEqual({ authRefusedRunId: null, authRefusedAt: null });
    expect(restart.mayNeedHomeAuth(harnessInstanceId)).toBe(false);
    expect((await restart.get(request.id))?.status).toBe("cancelled");
    expect(await continuationsFor(f, request.id)).toEqual([]);
  });

  it("a later successful run clears sign-in across the account but only its own usage limit", async ({
    storeFixture: f,
  }) => {
    const first = await f.startRunFixture("home-auth-first");
    const second = await f.startRunFixture("home-auth-second");
    const account = first.harnessInstance.id;
    const ask = async (run: typeof first, reason: "signed-out" | "usage-limit", id = account) =>
      (await f.store.requests.createHomeAuthRequest({
        callId: `home-auth:${run.run.id}:${reason}:${id}`,
        originatingThreadId: run.thread.id,
        requestedBy: run.userId,
        harnessId: "claude",
        harnessInstanceId: id,
        harnessLabel: "Claude Code",
        authReason: reason,
        sourceRunId: run.run.id,
      }))!.request;
    const own = await ask(first, "signed-out");
    const other = await ask(second, "signed-out");
    const ownLimit = await ask(first, "usage-limit");
    const otherLimit = await ask(second, "usage-limit");
    const separate = await ask(second, "signed-out", createId("harnessInstance"));
    const completed = (dispatchedAt: Date, runOrdinal = first.run.runOrdinal + 1) =>
      f.store.requests.settleHomeAuthForHarness(account, {
        completedRun: { threadId: first.thread.id, runOrdinal, dispatchedAt },
      });
    const before = new Date(new Date(own.createdAt).getTime() - 1);
    expect((await completed(before, first.run.runOrdinal)).requests).toEqual([]);
    // The retry started before its own failure card committed. Its order is
    // known within the task, but it cannot prove a later refusal elsewhere.
    const retry = await completed(before);
    expect(retry.requests.map((entry) => entry.id).sort()).toEqual([own.id, ownLimit.id].sort());
    const refused = async () =>
      (
        await f.database
          .selectFrom("harnessInstances")
          .select("authRefusedRunId")
          .where("id", "=", account)
          .executeTakeFirstOrThrow()
      ).authRefusedRunId;
    expect(await refused()).toBe(second.run.id);
    expect((await f.store.requests.get(other.id))?.status).toBe("pending");
    const success = await completed(new Date(new Date(separate.createdAt).getTime() + 1));
    expect(success.requests.map((entry) => entry.id)).toEqual([other.id]);
    expect(await refused()).toBeNull();
    for (const request of [own, ownLimit])
      expect(await continuationsFor(f, request.id)).toEqual([]);
    expect(await continuationsFor(f, other.id)).toEqual([{ requestId: other.id }]);
    for (const request of [otherLimit, separate])
      expect((await f.store.requests.get(request.id))?.status).toBe("pending");
    expect((await completed(new Date())).requests).toEqual([]);
  });

  describe("what a task waits for on a device", () => {
    const permission = (
      deviceId: DeviceId,
      name: "accessibility" | "screen-recording",
    ): DeviceNeed => osPermissionNeed({ deviceId, deviceName: "Studio Mac" }, name, "denied");
    const asks =
      (f: StoreFixture, deviceId: DeviceId) =>
      (
        run: Awaited<ReturnType<StoreFixture["startRunFixture"]>>,
        callId: string,
        needs: readonly DeviceNeed[],
      ) =>
        f.store.requests.createDeviceNeedsRequest({
          callId,
          deviceId,
          deviceName: "Studio Mac",
          needs,
          title: "Computer Use is off on Studio Mac",
          originatingRunId: run.run.id,
          originatingThreadId: run.thread.id,
          requestedBy: run.userId,
        });
    const reports = (
      f: StoreFixture,
      deviceId: DeviceId,
      permissions: DevicePermissionsMap,
      about = deviceId,
    ) =>
      f.store.requests.settleDeviceNeedsForDevice(deviceId, {
        deviceId: about,
        online: true,
        asleep: false,
        facts: { permissions },
      });

    it("is one Request per task for the same needs, and a call that asks again reads its own", async ({
      storeFixture: f,
    }) => {
      const task = await f.startRunFixture("needs-one-request");
      const other = await f.startRunFixture("needs-other-task");
      const deviceId = await f.store.requireSelfDeviceId(task.runnerId);
      const ask = asks(f, deviceId);
      const screen = permission(deviceId, "screen-recording");
      const control = permission(deviceId, "accessibility");

      const first = await ask(task, "call-1", [screen, control]);
      expect(first).toMatchObject({ replayed: false, request: { status: "pending" } });
      for (const [callId, needs] of [
        ["call-1", [screen, control]],
        ["call-2", [control, screen]],
      ] as const)
        expect(await ask(task, callId, needs)).toEqual({ replayed: true, request: first.request });

      const fewer = await ask(task, "call-3", [screen]);
      const elsewhere = await ask(other, "call-1", [screen, control]);
      expect(fewer.replayed || elsewhere.replayed).toBe(false);
      expect(new Set([first, fewer, elsewhere].map(({ request }) => request.id)).size).toBe(3);

      await f.store.requests.answerPersonQuestion({
        requestId: first.request.id,
        expectedRevision: (await f.store.requests.revision(first.request.id))!,
        resolvedBy: task.userId,
        response: { kind: "external", value: { decision: "declined" } },
      });
      expect(await ask(task, "call-1", [screen, control])).toMatchObject({
        replayed: true,
        request: { id: first.request.id, status: "declined" },
      });
      const again = await ask(task, "call-4", [screen, control]);
      expect(again).toMatchObject({ replayed: false, request: { status: "pending" } });
      expect(again.request.id).not.toBe(first.request.id);
    });

    it("is answered once, by its own device, when every permission it names is on", async ({
      storeFixture: f,
    }) => {
      const task = await f.startRunFixture("needs-every-permission");
      const deviceId = await f.store.requireSelfDeviceId(task.runnerId);
      const another = createId("device");
      const ask = asks(f, deviceId);
      const both = await ask(task, "both", [
        permission(deviceId, "screen-recording"),
        permission(deviceId, "accessibility"),
      ]);
      const messages = await ask(task, "messages", [
        osPermissionNeed({ deviceId, deviceName: "Studio Mac" }, "full-disk-access", "denied", {
          bundleId: "com.opensteer.plugin.apple-messages",
          name: "Opensteer Messages",
        }),
      ]);

      for (const permissions of [
        {},
        { "screen-recording": "granted" },
        { "screen-recording": "granted", accessibility: "unknown" },
        { "screen-recording": "granted", "full-disk-access": "granted" },
      ] as const)
        expect((await reports(f, deviceId, permissions)).requests).toEqual([]);
      const on = { "screen-recording": "granted", accessibility: "granted" } as const;
      expect((await reports(f, another, on)).requests).toEqual([]);
      expect((await reports(f, deviceId, on, another)).requests).toEqual([]);

      const answered = await reports(f, deviceId, on);
      expect(answered.requests).toMatchObject([
        { id: both.request.id, status: "fulfilled", resolvedBy: task.userId },
      ]);
      expect((await reports(f, deviceId, on)).requests).toEqual([]);
      expect(await continuationsFor(f, both.request.id)).toHaveLength(1);
      expect((await f.store.requests.get(messages.request.id))?.status).toBe("pending");
    });

    it("ends with the device, while what is asked of another one goes on waiting", async ({
      storeFixture: f,
    }) => {
      const task = await f.startRunFixture("needs-removed-device");
      const { deploymentId } = await f.database
        .selectFrom("devices")
        .select("deploymentId")
        .where("id", "=", await f.store.requireSelfDeviceId(task.runnerId))
        .executeTakeFirstOrThrow();
      const device = async () => {
        const id = createId("device");
        await f.database
          .insertInto("devices")
          .values({
            id,
            deploymentId,
            ownerKind: "user",
            ownerUserId: task.userId,
            name: "Studio Mac",
            kind: "computer",
            platform: "macos",
            form: "desktop",
            accessPolicy: jsonValue(machineAccessPolicyDefault),
          })
          .execute();
        return id;
      };
      const removed = await device();
      const kept = await device();
      const gone = await asks(f, removed)(task, "gone", [permission(removed, "accessibility")]);
      const waits = await asks(f, kept)(task, "waits", [permission(kept, "accessibility")]);

      const effects = await f.store.removeDevice(removed, task.userId);
      expect(effects.cancelledRequestIds).toEqual([gone.request.id]);
      expect(await f.store.requests.get(gone.request.id)).toMatchObject({
        status: "cancelled",
        cancellationReason: "resource-deleted",
      });
      expect((await f.store.requests.get(waits.request.id))?.status).toBe("pending");
    });
  });
});
