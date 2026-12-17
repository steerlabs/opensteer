import {
  DeviceIdSchema,
  HarnessIdSchema,
  createId,
  type DeviceNeed,
  type RequestId,
} from "@opensteer/core";
import { expect } from "vitest";
import { commitPersonalMutation } from "./personal-mutation.js";
import { RequestStore } from "./request-store.js";
import { cancelPending } from "./request-cancellation.js";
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

    const pendingBefore = await f.store.requests.listPendingDeviceAsksForDevice(deviceId);
    expect(pendingBefore.map((entry) => entry.id)).toContain(first.request.id);

    // Waking without Accessibility granted leaves the ask pending.
    const partial = await f.store.requests.settleDeviceNeedsForDevice(deviceId, {
      deviceId,
      online: true,
      asleep: false,
      switches: { browser: true, apps: true, files: true },
      facts: { permissions: { accessibility: "denied" } },
    });
    expect(partial.requests).toEqual([]);
    expect(await continuationsFor(f, first.request.id)).toEqual([]);

    // Once awake AND Accessibility is granted, the ask auto-settles and enqueues a continuation.
    const settled = await f.store.requests.settleDeviceNeedsForDevice(deviceId, {
      deviceId,
      online: true,
      asleep: false,
      switches: { browser: true, apps: true, files: true },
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

  it("dates usage-limit asks by their Run and continues only those at the reset, telling the task why", async ({
    storeFixture: f,
  }) => {
    const run = await f.startRunFixture("home-auth-usage-reset");
    const harnessInstanceId = createId("harnessInstance");
    const base = {
      originatingThreadId: run.thread.id,
      requestedBy: run.userId,
      harnessId: "codex",
      harnessInstanceId,
      harnessLabel: "Codex",
      sourceRunId: run.run.id,
    };
    const signedOut = (await f.store.requests.createHomeAuthRequest({
      ...base,
      callId: `home-auth:${run.run.id}:signed-out`,
      authReason: "signed-out",
    }))!;
    const limit = (await f.store.requests.createHomeAuthRequest({
      ...base,
      callId: `home-auth:${run.run.id}:usage-limit`,
      authReason: "usage-limit",
    }))!;

    // A reset counts from when the Home dispatched the refused Run (its own clock, never the
    // Runner's), however soon after the refusal it fell.
    const { dispatchedAt } = await f.database
      .selectFrom("runAttempts")
      .select((eb) => eb.fn.max("dispatchedAt").as("dispatchedAt"))
      .where("runId", "=", run.run.id)
      .executeTakeFirstOrThrow();
    expect(dispatchedAt).not.toBeNull();
    // A Runner two minutes behind stamps the Run's start early; that never moves the cutoff.
    await f.database
      .updateTable("runs")
      .set({ startedAt: new Date(new Date(dispatchedAt!).getTime() - 120_000) })
      .where("id", "=", run.run.id)
      .execute();
    const asks = await f.store.requests.pendingUsageLimitAsks();
    expect(asks).toEqual([
      {
        requestId: limit.request.id,
        threadId: run.thread.id,
        harnessInstanceId,
        environmentId: run.run.environmentId,
        modelSelection: run.run.modelSelection,
        pausedAt: new Date(dispatchedAt!),
        createdAt: new Date(limit.request.createdAt),
        resumesAt: null,
      },
    ]);
    expect(asks[0]!.pausedAt.getTime()).toBeLessThanOrEqual(Date.parse(limit.request.createdAt));

    // The Home keeps the reset it dated, moving it only later, and every client reads it.
    const resetAt = new Date("2100-01-01T15:00:30.000Z");
    expect(await f.store.requests.dateUsageLimitAsk(limit.request.id, resetAt)).toBe(true);
    expect(
      await f.store.requests.dateUsageLimitAsk(limit.request.id, new Date("2100-01-01T09:00:00Z")),
    ).toBe(false);
    expect(await f.store.requests.dateUsageLimitAsk(signedOut.request.id, resetAt)).toBe(false);
    // A provider that now says blocked with no reset withdraws the time; a later date restores it.
    expect(await f.store.requests.dateUsageLimitAsk(limit.request.id, null)).toBe(true);
    expect(await f.store.requests.dateUsageLimitAsk(limit.request.id, null)).toBe(false);
    expect((await f.store.requests.get(limit.request.id))?.settlement).not.toHaveProperty(
      "resumesAt",
    );
    expect(await f.store.requests.dateUsageLimitAsk(limit.request.id, resetAt)).toBe(true);
    const dated = await f.store.requests.get(limit.request.id);
    expect(dated?.settlement?.resumesAt).toBe(resetAt.toISOString());
    expect((await f.store.requests.pendingUsageLimitAsks())[0]?.resumesAt).toEqual(resetAt);

    // An empty list settles nothing rather than everything.
    expect(
      (
        await f.store.requests.settleHomeAuthForHarness(harnessInstanceId, {
          threadId: run.thread.id,
          requestIds: [],
          includeUsageLimit: true,
        })
      ).requests,
    ).toEqual([]);
    // Before its stored time, a reset settles nothing, whatever the caller read.
    const early = await f.store.requests.settleHomeAuthForHarness(harnessInstanceId, {
      threadId: run.thread.id,
      requestIds: [limit.request.id, signedOut.request.id],
      includeUsageLimit: true,
      usageResetBy: new Date(resetAt.getTime() - 1),
    });
    expect(early.requests).toEqual([]);
    const reset = await f.store.requests.settleHomeAuthForHarness(harnessInstanceId, {
      threadId: run.thread.id,
      requestIds: [limit.request.id, signedOut.request.id],
      includeUsageLimit: true,
      usageResetBy: resetAt,
    });
    expect(reset.requests.map((entry) => entry.id)).toEqual([limit.request.id]);
    expect(reset.requests[0]?.response).toEqual({
      kind: "external",
      value: { decision: "fulfilled", harnessInstanceId, cause: "usage-reset" },
    });
    expect(await continuationsFor(f, limit.request.id)).toEqual([{ requestId: limit.request.id }]);
    // A reset lifts the limit it dated and nothing else: signing in is still needed.
    expect((await f.store.requests.get(signedOut.request.id))?.status).toBe("pending");
    expect(await f.store.requests.pendingUsageLimitAsks()).toEqual([]);
    // A settled ask keeps the time it continued at.
    expect(await f.store.requests.dateUsageLimitAsk(limit.request.id, new Date("2100-02-01"))).toBe(
      false,
    );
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
    expect(await requests.pendingUsageLimitAsks()).toEqual([]);
    // Back on that account, the task waits for it again.
    await f.database
      .updateTable("threads")
      .set({ harnessInstanceId: run.harnessInstance.id })
      .where("id", "=", run.thread.id)
      .execute();
    expect((await ask("usage-limit"))?.request.status).toBe("pending");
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

  it("excludes connection-lineage device asks from listPendingDeviceAsksForDevice (Rule 3)", async ({
    storeFixture: f,
  }) => {
    const ownerRun = await f.startRunFixture("device-ask-owner");
    const lineageRun = await f.startRunFixture("device-ask-lineage");
    const deviceId = DeviceIdSchema.parse(
      (await f.store.getSelfDeviceId(ownerRun.runnerId)) ?? createId("device"),
    );
    const needs: readonly DeviceNeed[] = [
      {
        kind: "os-permission",
        deviceId,
        deviceName: "Studio Mac",
        permission: "accessibility",
        state: "denied",
        settledOn: "device",
      },
    ];

    // Mark lineageRun's Run row as belonging to a connected agent's lineage (even on an owner thread).
    await f.database
      .updateTable("runs")
      .set({ connectionId: "mcn_lineage_test" })
      .where("id", "=", lineageRun.run.id)
      .execute();

    const ownerAsk = await f.store.requests.createDeviceNeedsRequest({
      callId: "call_owner_ask",
      deviceId,
      deviceName: "Studio Mac",
      needs,
      title: "Allow Accessibility on Studio Mac",
      originatingRunId: ownerRun.run.id,
      originatingThreadId: ownerRun.thread.id,
      requestedBy: ownerRun.userId,
    });
    const lineageAsk = await f.store.requests.createDeviceNeedsRequest({
      callId: "call_lineage_ask",
      deviceId,
      deviceName: "Studio Mac",
      needs,
      title: "Allow Accessibility on Studio Mac",
      detail: "Connected agent detail that must not be replayed over host.device.ask",
      originatingRunId: lineageRun.run.id,
      originatingThreadId: lineageRun.thread.id,
      requestedBy: lineageRun.userId,
    });

    const replayable = await f.store.requests.listPendingDeviceAsksForDevice(deviceId);
    const replayableIds = replayable.map((entry) => entry.id);
    expect(replayableIds).toContain(ownerAsk.request.id);
    expect(replayableIds).not.toContain(lineageAsk.request.id);
  });
});
