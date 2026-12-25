import { AsyncResource } from "node:async_hooks";
import { personTaskReader } from "@opensteer/database";
import { OpensteerError } from "@opensteer/core";
import { sql } from "kysely";
import {
  createId,
  ThreadAccessModeSchema,
  type CommandId,
  type HarnessInstanceId,
  type MessageId,
  type RunId,
  type RunnerId,
  type Thread,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  ChannelStore,
  completeDeploymentAdoption,
  createDatabase,
  createMemoryPass,
  environmentsToWake,
  recordLeaseRenewed,
  recordTransferCompleted,
  settleSealedHomeWork,
  threadContextLineage,
  threadPathLinks,
  TriggerStore,
  type MemoryPassExecution,
} from "@opensteer/database";
import { ofNoCompany, putCompanyInForce } from "@opensteer/database/test-support/company";
import {
  seedPersonalFixture,
  writeAgentHomeSettings,
} from "@opensteer/database/test-support/personal";
import { startPersonalQueuedRunFixture } from "@opensteer/database/test-support/personal-run";
import { HarnessIdSchema, ModelSelectionSchema } from "@opensteer/core";
import {
  describeStore,
  enrollTestRunner,
  pendingEvent,
  testContinuationIdentity,
  testModelSelection,
  testReadyHarnessCatalog,
  type StoreFixture,
  testMessagingRunnerId,
} from "@opensteer/database/test-support/store";
import { HarnessInstanceCatalogSchema } from "@opensteer/protocol";
import {
  MANAGED_MEMORY_REFUSAL,
  MANAGED_MEMORY_WAKE_SKIPPED,
  type Trigger,
  type TriggerSystemRole,
} from "@opensteer/triggers";
import { expect, vi } from "vitest";
import { MemoryPassService, memoryPassWaitingReason } from "./memory-pass-service.js";
import { TriggerScheduleLoop } from "../triggers/trigger-service.js";
import { memoryPassScript } from "./memory-pass-script.js";
import { initializePersonalState } from "../runtime/personal-state.js";
import { agentInstructionsUnusable } from "../threads/agent-home-files.js";
import type { AgentCaller } from "../mcp/agent-caller.js";
import { lastService, serveMcp } from "../mcp/connection-caller.test-support.js";
const computerZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
async function enableSchedules(f: StoreFixture, runnerId: RunnerId) {
  await f.database
    .updateTable("runners")
    .set({ capabilities: sql`'["automation-script-v1"]'::jsonb` })
    .where("id", "=", runnerId)
    .execute();
}
async function fixture(
  f: StoreFixture,
  suffix: string,
  options: {
    light?: boolean;
    accessMode?: Thread["accessMode"];
  } = {},
) {
  const base = await f.createRunFixture(suffix);
  await f.store.rememberExecutionChoice(base.userId, {
    selection: {
      environmentId: base.environmentId,
      harnessInstanceId: base.harnessInstance.id,
      modelSelection: base.thread.modelSelection,
    },
  });
  await enableSchedules(f, base.runnerId);
  const catalog = HarnessInstanceCatalogSchema.parse({
    ...testReadyHarnessCatalog(base.harnessInstance.id),
    ...(options.light === false
      ? {}
      : {
          lightModel: {
            providerId: "openai",
            modelId: "light",
            options: {},
          },
          models: [
            ...testReadyHarnessCatalog(base.harnessInstance.id).models,
            {
              displayName: "Light",
              isDefault: false,
              providerId: "openai",
              modelId: "light",
              nativeModelId: "native-light",
              options: [],
            },
          ],
        }),
  });
  await f.store.recordHarnessCatalogs({
    environmentId: base.environmentId,
    catalogs: [catalog],
    expectedRevisions: new Map([[base.harnessInstance.id, base.harnessInstance.runtimeRevision]]),
  });
  return {
    ...base,
    catalog,
  };
}
function service(
  f: StoreFixture,
  options: {
    off?: boolean;
    offline?: Thread["environmentId"];
    clock?: import("@opensteer/shared/clock").Clock;
  } = {},
) {
  const preview = vi.fn(async () =>
    options.off ? "## Memory\nMemory: off at the person's request\n" : "",
  );
  const onError = vi.fn();
  const runners = {
    isAvailable: vi.fn((id: Thread["environmentId"]) => id !== options.offline),
    canRunHarness: vi.fn(() => true),
    harnessAccessModes: vi.fn(() => ThreadAccessModeSchema.options),
  };
  const instance = new MemoryPassService({
    store: f.store,
    runners,
    readAgentInstructions: preview,
    onChanged: vi.fn(),
    onError,
    ...(options.clock ? { clock: options.clock } : {}),
  });
  return {
    instance,
    preview,
    onError,
    runners,
  };
}
async function detail(f: StoreFixture, ownerId: Trigger["createdBy"], id: Trigger["id"]) {
  const result = await f.triggers.getForOwner(id, ownerId, 25, personTaskReader);
  if (!result) throw new Error("Managed Trigger detail missing");
  return result;
}
async function role(
  f: StoreFixture,
  ownerId: Trigger["createdBy"],
  systemRole: TriggerSystemRole = "memory-light",
) {
  const found = await f.triggers.listForOwner({ reader: personTaskReader, ownerId, systemRole });
  if (!found[0]) throw new Error("Managed role missing");
  return detail(f, ownerId, found[0].id);
}
// Advance a separate scheduler clock so a tick cannot claim another role's real cron boundary.
let nextTickAt = Date.parse("2000-01-01T00:00:00.000Z");
async function completeRunningTicks(
  f: StoreFixture,
  base: { runnerId: RunnerId },
  trigger: Trigger,
) {
  const running = await f.database
    .selectFrom("triggerOccurrences")
    .select(["id", "executionGeneration", "runnerBootId"])
    .where("triggerId", "=", trigger.id)
    .where("status", "=", "running")
    .execute();
  for (const row of running) {
    await f.triggers.completeExecution({
      executionGeneration: row.executionGeneration,
      runnerBootId: row.runnerBootId ?? `boot-${row.id}`,
      runnerId: base.runnerId,
      output: {
        occurrenceId: row.id,
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        result: null,
        status: "succeeded",
        stderr: "",
        stdout: "",
      },
    });
  }
}
async function tick(f: StoreFixture, base: { runnerId: RunnerId }, trigger: Trigger) {
  // Y11: A schedule skips while an earlier occurrence is still running, so finish prior test ticks first.
  await completeRunningTicks(f, base, trigger);
  const now = new Date(nextTickAt++);
  await f.database
    .updateTable("triggers")
    .set({
      nextFireAt: now,
    })
    .where("id", "=", trigger.id)
    .execute();
  const occurrence = (await f.triggers.claimDueSchedules(now)).occurrences.find(
    ({ triggerId }) => triggerId === trigger.id,
  );
  if (!occurrence) throw new Error("Due managed tick missing");
  await f.store.claimCommand(occurrence.commandId, `claim-${occurrence.id}`);
  const runnerBootId = `boot-${occurrence.id}`;
  const started = await f.triggers.startExecution({
    commandId: occurrence.commandId,
    runnerBootId,
    runnerId: base.runnerId,
  });
  return {
    occurrence,
    runnerBootId,
    ...started,
  };
}
/** A real engine's account: the maintained light ranking reaches its small model. */
async function claudeAccount(f: StoreFixture, base: Awaited<ReturnType<typeof fixture>>) {
  const account = await f.store.createHarnessInstance({
    config: {},
    driverKind: HarnessIdSchema.parse("claude"),
    environmentId: base.environmentId,
    name: "Claude",
    stateKind: "isolated",
  });
  const catalog = HarnessInstanceCatalogSchema.parse({
    driverKind: "claude",
    harnessInstanceId: account.id,
    status: "ready",
    continuationIdentity: {
      driverKind: "claude",
      continuationKey: "runner:v1:" + "a".repeat(43),
    },
    models: [
      {
        displayName: "Claude Haiku 5.5",
        isDefault: true,
        providerId: "anthropic",
        modelId: "claude-haiku-5-5",
        nativeModelId: "claude-haiku-5-5",
        options: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            values: [
              {
                value: "low",
                label: "Low",
              },
              {
                value: "high",
                label: "High",
              },
            ],
          },
        ],
      },
    ],
  });
  await f.store.recordHarnessCatalogs({
    environmentId: base.environmentId,
    expectedRevisions: new Map([[account.id, account.runtimeRevision]]),
    catalogs: [catalog],
  });
  return {
    account,
    catalog,
  };
}
/** Holds a row so `work` can stop an admission at a known lock, then releases it. */
async function holdingRow(
  f: StoreFixture,
  table: "threads" | "syncFence",
  id: string,
  work: (release: () => void) => Promise<void>,
) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held!: () => void;
  const holding = new Promise<void>((resolve) => (held = resolve));
  const blocker = f.database.transaction().execute(async (transaction) => {
    // Every personal commit takes the `client_sync_state` fence first.
    if (table === "syncFence")
      await sql`select deployment_id from client_sync_state for no key update`.execute(transaction);
    else await sql`select id from threads where id = ${id} for no key update`.execute(transaction);
    held();
    await released;
  });
  try {
    await holding;
    await work(release);
  } finally {
    release();
    await blocker;
  }
}
function lockWaiters(f: StoreFixture, count: number) {
  return vi.waitFor(
    async () => {
      const { rows } = await sql<{
        count: string;
      }>`select count(*) from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`.execute(f.database);
      expect(Number(rows[0]!.count)).toBe(count);
    },
    {
      timeout: 5_000,
    },
  );
}
/** The Host resolves each pass's model; by default this one keeps the worker's. */
async function wake(
  f: StoreFixture,
  trigger: Trigger,
  occurrenceId: ReturnType<typeof createId<"triggerOccurrence">>,
  key: string,
  memoryPass?: MemoryPassExecution | null,
) {
  const worker = await f.database
    .selectFrom("threads")
    .innerJoin("harnessInstances", "harnessInstances.id", "threads.harnessInstanceId")
    .select([
      "threads.harnessInstanceId",
      "threads.modelSelection",
      "harnessInstances.runtimeRevision as harnessRevision",
    ])
    .where("threads.id", "=", trigger.anchorThreadId)
    .executeTakeFirstOrThrow();
  return f.store.enqueueThreadInput({
    content: [
      {
        type: "text",
        text: "Memory pass due",
      },
    ],
    idempotencyKey: key,
    policy: "queue",
    requestedBy: trigger.createdBy,
    source: {
      kind: "trigger",
      occurrenceId,
    },
    threadId: trigger.anchorThreadId,
    ...(memoryPass === null
      ? {}
      : {
          memoryPass: memoryPass ?? worker,
        }),
  });
}
async function delivered(
  f: StoreFixture,
  base: Awaited<ReturnType<typeof fixture>>,
  threadId: Thread["id"],
  key: string,
) {
  const { run } = await f.enqueueHumanTrigger({
    content: [
      {
        type: "text",
        text: "Dinner at eight",
      },
    ],
    idempotencyKey: key,
    requestedBy: base.userId,
    threadId,
  });
  await finish(f, run, "completed");
}
async function finish(
  f: StoreFixture,
  run: {
    readonly id: RunId;
    readonly seedInputId: MessageId;
  },
  status: "completed" | "failed",
) {
  await f.database
    .updateTable("runs")
    .set({
      status,
      completedAt: new Date(),
    })
    .where("id", "=", run.id)
    .execute();
  await f.database
    .updateTable("threadInputs")
    .set({
      state: "delivered",
      deliveredAt: new Date(),
      runId: run.id,
      updatedAt: new Date(),
    })
    .where("messageId", "=", run.seedInputId)
    .execute();
  // Mirror syncTranscriptMessage when simulating delivery to the Runner.
  await f.database
    .updateTable("messages")
    .set({ published: true })
    .where("id", "=", run.seedInputId)
    .execute();
}
/** A Run's own caller, as the Run's tool token would name it once its Runner holds it. */
/** A subagent node on a started Run. */
async function subagentNode(f: StoreFixture, runId: RunId) {
  const attempt = await f.database
    .selectFrom("runAttempts")
    .select("id")
    .where("runId", "=", runId)
    .where("status", "=", "current")
    .executeTakeFirstOrThrow();
  const id = createId("executionNode");
  await f.database
    .insertInto("executionNodes")
    .values({
      id,
      attemptId: attempt.id,
      runId,
      status: "running",
      kind: "subagent",
      effort: null,
      phaseIndex: null,
      phases: sql`'[]'::jsonb`,
      title: "Subagent",
      startedAt: new Date(),
      endedAt: null,
      nativeRef: `native:${id}`,
      originCallId: null,
      parentNodeId: null,
      prompt: null,
      result: null,
      sessionRef: null,
      model: null,
    })
    .execute();
  return id;
}
async function runCaller(
  f: StoreFixture,
  base: Awaited<ReturnType<typeof fixture>>,
  runId: RunId,
  commandId: string,
  threadId: Thread["id"],
): Promise<AgentCaller> {
  await f.store.claimCommand(commandId as never, `caller-${runId}`);
  const binding = await f.bindAgentControlRun(base, runId, `caller-${runId}`, threadId);
  await f.database.updateTable("runs").set({ status: "running" }).where("id", "=", runId).execute();
  const thread = (await f.store.getThreadForOwner(threadId, base.userId))!;
  const epoch = Math.floor(Date.now() / 1000);
  return {
    kind: "run",
    key: `run:${runId}`,
    userId: base.userId,
    accessMode: thread.accessMode,
    thread,
    claims: {
      aud: "opensteer-run-tools",
      iss: "opensteer-host",
      jti: crypto.randomUUID(),
      exp: epoch + 60,
      iat: epoch,
      environmentId: binding.environmentId,
      runnerId: binding.runnerId,
      runId,
      bindingGeneration: binding.bindingGeneration,
      runnerBootId: binding.runnerBootId,
      requestedBy: base.userId,
      threadId,
    },
  } as AgentCaller;
}
function wakeText(admitted: Awaited<ReturnType<typeof wake>>) {
  return admitted.message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
}

/** Adopt the fixture's database as a restored archive, then register the new Home's Runner. */
async function moveHome(f: StoreFixture) {
  const target = { environmentId: createId("environment"), runnerId: createId("runner") };
  const archiveId = `arc_${crypto.randomUUID()}`;
  const transferId = `dtr_${crypto.randomUUID()}`;
  const source = await f.database
    .selectFrom("deployments")
    .select(["id", "activeHostInstanceId", "epoch"])
    .executeTakeFirstOrThrow();
  // Adoption runs on its own connection before the Host installs Personal mutation hooks.
  const database = ofNoCompany(
    createDatabase({ connectionString: f.databaseUrl, maxConnections: 2 }),
  );
  try {
    await sql`create table deployment_adoption_in_progress (archive_id text not null)`.execute(
      database,
    );
    await sql`insert into deployment_adoption_in_progress values (${archiveId})`.execute(database);
    await completeDeploymentAdoption(database, {
      deploymentId: source.id,
      archiveCreatedAt: new Date(),
      source: {
        hostInstanceId: source.activeHostInstanceId,
        epoch: source.epoch,
        verificationKeys: [{ algorithm: "Ed25519", spki: "AAAA" }],
      },
      target: {
        hostInstanceId: createId("hostInstance"),
        canonicalOrigin: "https://new-home.example.invalid",
        deploymentShape: { kind: "personal" },
        environmentId: target.environmentId,
      },
      completion: { transferId, completionToken: "test-completion", fromEpoch: source.epoch },
      links: threadPathLinks,
    });
  } finally {
    await database.destroy();
  }
  await enrollTestRunner(f.store, {
    ...target,
    createdBy: null,
    name: "New Home",
    tokenSuffix: "memory-move",
  });
  await enableSchedules(f, target.runnerId);
  const agentHome = "/new-agent-home";
  expect(
    await initializePersonalState(f.database, {
      environmentId: target.environmentId,
      agentHome,
      reportedAgentHome: { computerId: target.runnerId, path: agentHome },
    }),
  ).not.toBeNull();
  expect(
    await recordTransferCompleted(f.database, { transferId, deploymentCredential: "test" }),
  ).toBe(true);
  await recordLeaseRenewed(f.database, {
    renewedAt: new Date(),
    leaseUntil: new Date(Date.now() + 60_000),
  });
  return target;
}

async function moveAndChoose(f: StoreFixture, ownerId: Trigger["createdBy"]) {
  const home = await moveHome(f);
  const account = await f.store.createHarnessInstance({
    config: {},
    driverKind: HarnessIdSchema.parse("native"),
    environmentId: home.environmentId,
    name: "Home model",
    stateKind: "isolated",
  });
  await f.recordReadyHarnessCatalog(home.environmentId, account);
  await f.store.rememberExecutionChoice(ownerId, {
    selection: {
      environmentId: home.environmentId,
      harnessInstanceId: account.id,
      modelSelection: testModelSelection,
    },
  });
  return { home, account };
}

describeStore("managed memory passes", (it) => {
  it("moves only memory after a choice on the new Home and preserves pauses", async ({
    storeFixture: f,
  }) => {
    const old = await fixture(f, "move-memory");
    await service(f).instance.ensureForPersonal();
    const light = await role(f, old.userId);
    const nightly = await role(f, old.userId, "memory-nightly");
    await f.triggers.setStatus({
      actorThreadId: null,
      ownerId: old.userId,
      triggerId: light.trigger.id,
      status: "paused",
    });
    await f.store.setThreadDone({
      done: true,
      idempotencyKey: "done-before-move",
      requestedBy: old.userId,
      threadId: light.trigger.anchorThreadId,
    });
    // Read with its next pass, so it must not keep that pass on the computer Opensteer left.
    await f.store.enqueueThreadInput({
      content: [{ type: "text", text: "Something left running ended with its computer." }],
      idempotencyKey: "report-before-move",
      policy: "report",
      requestedBy: old.userId,
      source: { kind: "human" },
      threadId: nightly.trigger.anchorThreadId,
    });
    const home = await moveHome(f);
    const account = await f.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId: home.environmentId,
      name: "New Home account",
      stateKind: "isolated",
    });
    await f.recordReadyHarnessCatalog(home.environmentId, account);
    const { instance, onError } = service(f, { offline: old.environmentId });
    // Being signed in on the destination computer does not select that account.
    expect(await instance.reconcileMissing()).toBe("waiting");
    expect(instance.settled).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    const waiting = await role(f, old.userId, "memory-nightly");
    expect(waiting.trigger.waitingReason ?? waiting.trigger.pauseReason).toBeTruthy();
    expect(await f.database.selectFrom("runs").select("id").execute()).toEqual([]);

    const choice = {
      environmentId: home.environmentId,
      harnessInstanceId: account.id,
      modelSelection: testModelSelection,
    };
    await f.store.rememberExecutionChoice(old.userId, { selection: choice });
    expect(await instance.reconcileMissing()).toBe("settled");
    expect(onError).not.toHaveBeenCalled();
    const paused = await role(f, old.userId);
    expect(paused.anchorThread?.doneAt).not.toBeNull();
    expect(paused.anchorThread?.environmentId).toBe(home.environmentId);
    expect(paused.trigger).toMatchObject({
      id: light.trigger.id,
      anchorThreadId: light.trigger.anchorThreadId,
      status: "paused",
    });
    const current = await role(f, old.userId, "memory-nightly");
    expect(current.trigger).toMatchObject({
      id: nightly.trigger.id,
      anchorThreadId: nightly.trigger.anchorThreadId,
      status: "active",
    });
    expect(current.trigger.waitingReason).toBeNull();
    expect(current.trigger.nextFireAt).toEqual(nightly.trigger.nextFireAt);
    expect(current.revision.source).toEqual(nightly.revision.source);
    expect(current.anchorThread).toMatchObject(choice);
    expect(
      await f.database
        .selectFrom("threads")
        .select(["environmentId", "harnessInstanceId"])
        .where("id", "=", old.thread.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ environmentId: old.environmentId, harnessInstanceId: old.harnessInstance.id });

    // A real scheduled occurrence now dispatches on Home even with the former computer offline.
    const due = await tick(f, home, current.trigger);
    const execution = await instance.admissionSelection(due.occurrence.id, current.anchorThread!);
    expect(execution?.harnessInstanceId).toBe(account.id);
    const admitted = await wake(f, current.trigger, due.occurrence.id, "after-move", execution);
    expect(admitted.command).toMatchObject({ environmentId: home.environmentId });
    expect(admitted.run).toMatchObject({
      environmentId: home.environmentId,
      harnessInstanceId: account.id,
      threadId: nightly.trigger.anchorThreadId,
    });
  });

  it("skips an unsent memory script on adoption and holds both scheduled and manual starts on the old computer", async ({
    storeFixture: f,
  }) => {
    const old = await fixture(f, "move-script");
    await service(f).instance.ensureForPersonal();
    const { trigger } = await role(f, old.userId, "memory-nightly");
    const manual = { actorThreadId: null, ownerId: old.userId, triggerId: trigger.id };
    const unsent = await f.triggers.enqueueManual(manual);
    const claimed = await f.triggers.enqueueManual({
      ...manual,
      triggerId: (await role(f, old.userId)).trigger.id,
    });
    await f.store.claimCommand(claimed.commandId, "script-in-transit");
    await moveHome(f);
    expect(
      await f.database
        .selectFrom("triggerOccurrences")
        .select("status")
        .where("id", "=", unsent.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "canceled" });
    expect(
      await f.database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", unsent.commandId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "failed" });
    expect(
      await f.database
        .selectFrom("triggerOccurrences")
        .select("status")
        .where("id", "=", claimed.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "unknown" });
    // The deadline loop can run before the first reconciliation.
    const now = new Date(nextTickAt++);
    await f.database
      .updateTable("triggers")
      .set({ nextFireAt: now })
      .where("id", "=", trigger.id)
      .execute();
    expect(await f.triggers.nextScheduleAt()).toBeNull();
    expect(await f.triggers.claimDueSchedules(now)).toMatchObject({
      occurrences: [],
      failures: [],
      changed: false,
    });
    await expect(f.triggers.enqueueManual(manual)).rejects.toThrow("waiting to move");
    await expect(f.triggers.loadDispatchContext(unsent.commandId)).rejects.toThrow(
      "waiting to move",
    );
    expect((await role(f, old.userId, "memory-nightly")).trigger.nextFireAt).toBe(
      now.toISOString(),
    );

    // An older adoption can leave a pending script for the live Host to
    // retire. This is the same skip, never an owner's cancellation.
    const readScript = () =>
      f.database
        .selectFrom("triggerOccurrences")
        .innerJoin("commands", "commands.id", "triggerOccurrences.commandId")
        .select([
          "triggerOccurrences.status",
          "triggerOccurrences.error",
          "commands.status as commandStatus",
          "commands.lastError",
        ])
        .where("triggerOccurrences.id", "=", unsent.id)
        .executeTakeFirstOrThrow();
    const skipped = await readScript();
    expect(skipped).toMatchObject({
      status: "canceled",
      error: { code: "home_moved" },
      commandStatus: "failed",
      lastError: { code: "home_moved" },
    });
    await f.database
      .updateTable("triggerOccurrences")
      .set({ status: "pending", completedAt: null, error: null })
      .where("id", "=", unsent.id)
      .execute();
    await f.database
      .updateTable("commands")
      .set({ status: "pending", lastError: null })
      .where("id", "=", unsent.commandId)
      .execute();
    const s = service(f, { offline: old.environmentId });
    expect(await s.instance.reconcileMissing()).toBe("waiting");
    expect(s.onError).not.toHaveBeenCalled();
    expect(await readScript()).toEqual(skipped);
  });

  it("retires a queued memory turn without replaying it or moving its provider session", async ({
    storeFixture: f,
  }) => {
    const old = await fixture(f, "move-turn");
    await service(f).instance.ensureForPersonal();
    const { trigger } = await role(f, old.userId, "memory-nightly");
    const started = await tick(f, old, trigger);
    const admitted = await wake(f, trigger, started.occurrence.id, "before-move");
    if (!admitted.run || !admitted.command) throw new Error("Expected a queued memory turn");
    await completeRunningTicks(f, old, trigger);
    const { home, account } = await moveAndChoose(f, old.userId);
    const s = service(f, { offline: old.environmentId });
    expect(
      await f.database
        .selectFrom("runs")
        .select(["status", "environmentId"])
        .where("id", "=", admitted.run.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "interrupted", environmentId: old.environmentId });
    expect(await s.instance.reconcileMissing()).toBe("settled");
    expect(s.onError).not.toHaveBeenCalled();
    const current = await role(f, old.userId, "memory-nightly");
    expect(current.anchorThread?.environmentId).toBe(home.environmentId);
    expect(
      await f.database
        .selectFrom("providerSessions")
        .select(["active", "harnessInstanceId"])
        .where("threadId", "=", trigger.anchorThreadId)
        .where("active", "=", true)
        .execute(),
    ).toEqual([{ active: true, harnessInstanceId: account.id }]);
    expect(
      await f.database
        .selectFrom("commands")
        .select("id")
        .where("id", "=", admitted.command.id)
        .where("status", "in", ["pending", "dispatched"])
        .execute(),
    ).toEqual([]);
  });

  for (const stage of ["seal", "adoption"]) {
    it(`retires an unbound memory claim at ${stage} without waiting for impossible Stop proof`, async ({
      storeFixture: f,
    }) => {
      const old = await fixture(f, "move-claimed");
      await service(f).instance.ensureForPersonal();
      const { trigger } = await role(f, old.userId, "memory-nightly");
      const started = await tick(f, old, trigger);
      const admitted = await wake(f, trigger, started.occurrence.id, "before-move");
      if (!admitted.run || !admitted.command) throw new Error("Expected a queued memory turn");
      await completeRunningTicks(f, old, trigger);
      expect(
        await f.store.claimCommand(admitted.command.id, "claim-before-binding"),
      ).not.toBeNull();
      if (stage === "seal") {
        await settleSealedHomeWork(f.database, {
          links: threadPathLinks,
          liveOperationIds: new Set(),
        });
      }
      const { home } = await moveAndChoose(f, old.userId);
      expect(await f.store.readThreadUnconfirmedStop(trigger.anchorThreadId)).toBeNull();
      expect(
        await f.database
          .selectFrom("runs")
          .select(["status", "environmentId", "bindingGeneration"])
          .where("id", "=", admitted.run.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({
        status: "interrupted",
        environmentId: old.environmentId,
        bindingGeneration: null,
      });
      const s = service(f, { offline: old.environmentId });
      expect(await s.instance.reconcileMissing()).toBe("settled");
      expect(s.onError).not.toHaveBeenCalled();
      expect((await role(f, old.userId, "memory-nightly")).anchorThread?.environmentId).toBe(
        home.environmentId,
      );
    });
  }

  it("moves a paused memory worker on late Stop proof without another registration or Run", async ({
    storeFixture: f,
  }) => {
    const old = await fixture(f, "move-busy");
    await service(f).instance.ensureForPersonal();
    const { trigger } = await role(f, old.userId, "memory-nightly");
    const started = await tick(f, old, trigger);
    const admitted = await wake(f, trigger, started.occurrence.id, "before-move");
    if (!admitted.run || !admitted.command) throw new Error("Expected a queued memory turn");
    await completeRunningTicks(f, old, trigger);
    const attempt = await startPersonalQueuedRunFixture(f.store, admitted.run.id);
    await f.triggers.setStatus({
      actorThreadId: null,
      ownerId: old.userId,
      triggerId: trigger.id,
      status: "paused",
    });
    const { home, account } = await moveAndChoose(f, old.userId);
    const s = service(f, { offline: old.environmentId });
    const unsubscribe = f.observePersonalReactions({
      notice: () => {},
      reaction: (reaction) => s.instance.observe(reaction),
    });
    try {
      s.instance.wake();
      await s.instance.idle();
      expect(s.instance.settled).toBe(false);
      expect((await role(f, old.userId, "memory-nightly")).anchorThread?.environmentId).toBe(
        old.environmentId,
      );
      expect((await role(f, old.userId)).anchorThread?.environmentId).toBe(home.environmentId);
      expect(await f.store.readThreadUnconfirmedStop(trigger.anchorThreadId)).toMatchObject({
        runId: admitted.run.id,
        runnerId: old.runnerId,
        runnerBootId: attempt.runnerBootId,
      });

      // Registration completed first. The original Runner then proves the
      // Stop on this same boot. Its old Run has already emitted runFinished.
      await f.store.commitRunnerEvent({
        environmentId: old.environmentId,
        runnerId: old.runnerId,
        runnerBootId: attempt.runnerBootId,
        verifiedContainment: true,
        event: pendingEvent({
          type: "run.interrupted",
          bindingGeneration: attempt.bindingGeneration,
          ordinal: 1,
          data: { status: "interrupted" },
          environmentId: old.environmentId,
          runId: admitted.run.id,
          threadId: trigger.anchorThreadId,
        }),
      });
      await s.instance.idle();
      expect(s.onError).not.toHaveBeenCalled();
      expect(await f.store.readThreadUnconfirmedStop(trigger.anchorThreadId)).toBeNull();
      expect(s.instance.settled).toBe(true);
      const current = await role(f, old.userId, "memory-nightly");
      expect(current.trigger).toMatchObject({
        id: trigger.id,
        anchorThreadId: trigger.anchorThreadId,
        status: "paused",
        waitingReason: null,
      });
      expect(current.anchorThread).toMatchObject({
        environmentId: home.environmentId,
        harnessInstanceId: account.id,
      });
      expect(
        await f.database
          .selectFrom("runs")
          .select(["id", "status", "environmentId"])
          .where("threadId", "=", trigger.anchorThreadId)
          .execute(),
      ).toEqual([{ id: admitted.run.id, status: "interrupted", environmentId: old.environmentId }]);
    } finally {
      unsubscribe();
      await s.instance.close();
    }
  });

  it("waits for a Home choice after a Linux-first task and remembers it across later Linux tasks", async ({
    storeFixture: f,
  }) => {
    const home = await seedPersonalFixture(f.database, "/agent-home");
    await enableSchedules(f, home.runnerId);
    async function choiceOn(environmentId: Thread["environmentId"]) {
      const account = await f.store.createHarnessInstance({
        config: {},
        driverKind: HarnessIdSchema.parse("native"),
        environmentId,
        name: "Personal",
        stateKind: "isolated",
      });
      await f.store.recordHarnessCatalogs({
        environmentId,
        catalogs: [testReadyHarnessCatalog(account.id)],
        expectedRevisions: new Map([[account.id, account.runtimeRevision]]),
      });
      return { environmentId, harnessInstanceId: account.id, modelSelection: testModelSelection };
    }
    const local = await choiceOn(home.environmentId);
    const linux = await choiceOn(
      await f.store.createEnvironment({ kind: "local", name: "Linux workspace" }),
    );
    const { instance, onError } = service(f);
    await f.store.rememberExecutionChoice(home.userId, { selection: linux });
    // A ready account on the Home alone is not a choice to use it.
    expect(await instance.reconcileMissing()).toBe("waiting");
    expect(onError).not.toHaveBeenCalled();
    expect(await f.database.selectFrom("triggers").select("id").execute()).toEqual([]);

    await f.store.rememberExecutionChoice(home.userId, { selection: local });
    await f.store.rememberExecutionChoice(home.userId, { selection: linux });
    expect(await instance.reconcileMissing()).toBe("settled");
    expect((await role(f, home.userId)).anchorThread).toMatchObject(local);
    const nightly = await role(f, home.userId, "memory-nightly");
    expect(nightly.anchorThread).toMatchObject(local);
    const run = await tick(f, home, nightly.trigger);
    expect(
      await instance.admissionSelection(run.occurrence.id, nightly.anchorThread!),
    ).toMatchObject({
      harnessInstanceId: local.harnessInstanceId,
      modelSelection: local.modelSelection,
    });
    expect((await f.store.getExecutionPreferences(home.userId)).history[0]).toEqual(linux);
    expect(onError).not.toHaveBeenCalled();
  });

  it("regenerates changed system programs through a new revision on start", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "regenerate");
    const instance = service(f).instance;
    await instance.ensureForPersonal();
    const prior = await role(f, base.userId);
    await f.database
      .updateTable("triggerRevisions")
      .set({
        script: {
          interpreter: null,
          text: "console.log('outdated')",
        },
      })
      .where("id", "=", prior.revision.id)
      .execute();
    await instance.reconcileMissing();
    const current = await role(f, base.userId);
    expect(current.revision.id).not.toBe(prior.revision.id);
    expect(current.revision.ordinal).toBe(prior.revision.ordinal + 1);
    expect(current.revision.script?.text).not.toBe("console.log('outdated')");
    expect(current.revision.script?.text).toContain("opensteer_task_send");
    await instance.reconcileMissing();
    expect((await role(f, base.userId)).revision.id).toBe(current.revision.id);
  });

  it("fires its schedules after the time limit they were made under is over", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "limit-over");
    const s = service(f);
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const armed: (() => void)[] = [];
    const queued: Trigger["id"][] = [];
    const onError = vi.fn();
    const loop = new TriggerScheduleLoop({
      onChanged: vi.fn(),
      onError,
      onOccurrenceQueued: ({ triggerId }) => queued.push(triggerId),
      store: f.triggers,
      // A real timer runs in the context it was set in; this one does too, when the test says so.
      clock: {
        now: Date.now,
        schedule: (callback) => {
          const fire = AsyncResource.bind(callback);
          armed.push(fire);
          return () => armed.splice(armed.indexOf(fire), 1);
        },
      },
    });
    const pass = Promise.withResolvers<void>();
    const unobserve = f.observePersonalReactions({
      notice: () => undefined,
      reaction: (reaction) => {
        if (reaction.type !== "triggerSchedulesChanged") return;
        loop.wake();
        pass.resolve();
      },
    });
    try {
      s.instance.wake();
      await s.instance.idle();
      await pass.promise;
      await vi.waitFor(() => expect(armed).toHaveLength(1));
      expect(s.instance.settled).toBe(true);
      const light = (await role(f, base.userId)).trigger;
      unobserve();
      limit.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      await f.database
        .updateTable("triggers")
        .set({ nextFireAt: new Date() })
        .where("id", "=", light.id)
        .execute();
      armed.shift()!();
      await vi.waitFor(() => expect(armed).toHaveLength(1));
      expect(onError).not.toHaveBeenCalled();
      expect(queued).toEqual([light.id]);
    } finally {
      timeout.mockRestore();
      unobserve();
      await loop.close();
      await s.instance.close();
    }
  });
  it("creates exactly one atomic pair under concurrent provisioning in the personal agent home, and never recreates paused/Done identities", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "concurrent", {
      accessMode: "approval-required",
    });
    const s = service(f);
    await Promise.all([s.instance.ensureForPersonal(), s.instance.ensureForPersonal()]);
    const rows = await f.triggers.listForOwner({ reader: personTaskReader, ownerId: base.userId });
    expect(rows).toHaveLength(2);
    const light = await role(f, base.userId);
    const nightly = await role(f, base.userId, "memory-nightly");
    expect(light.anchorThread).toMatchObject({
      accessMode: "full-access",
      createdBy: base.userId,
      environmentId: base.environmentId,
      harnessInstanceId: base.harnessInstance.id,
      parentThreadId: null,
      lineageRootThreadId: light.trigger.anchorThreadId,
      purpose: "background-job",
      modelSelection: base.thread.modelSelection,
    });
    expect(nightly.anchorThread?.modelSelection).toEqual(base.thread.modelSelection);
    expect(light.revision.source).toEqual({
      kind: "schedule",
      schedule: {
        kind: "cron",
        expression: "*/30 8-22 * * *",
        timezone: computerZone,
      },
    });
    expect(nightly.revision.source).toEqual({
      kind: "schedule",
      schedule: {
        kind: "cron",
        expression: "0 3 * * *",
        timezone: computerZone,
      },
    });
    expect(await f.database.selectFrom("runs").selectAll().execute()).toHaveLength(0);
    expect(await f.database.selectFrom("delegations").selectAll().execute()).toHaveLength(0);
    await f.triggers.setStatus({
      actorThreadId: null,
      ownerId: base.userId,
      triggerId: light.trigger.id,
      status: "paused",
    });
    await f.store.setThreadDone({
      done: true,
      idempotencyKey: "nightly-done",
      requestedBy: base.userId,
      threadId: nightly.trigger.anchorThreadId,
    });
    s.preview.mockClear();
    await s.instance.ensureForPersonal();
    expect(s.preview).not.toHaveBeenCalled();
    expect((await role(f, base.userId)).trigger).toMatchObject({
      id: light.trigger.id,
      status: "paused",
    });
    expect((await role(f, base.userId, "memory-nightly")).anchorThread?.doneAt).not.toBeNull();
  });
  it("rolls back Thread, session, command and events when Trigger creation fails", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "rollback");
    const tables = ["threads", "providerSessions", "commands", "clientChanges"] as const;
    const counts = () =>
      Promise.all(
        tables.map((table) =>
          f.database
            .selectFrom(table)
            .select(({ fn }) => fn.countAll<string>().as("count"))
            .executeTakeFirstOrThrow(),
        ),
      );
    const input = {
      ownerId: base.userId,
      execution: {
        environmentId: base.environmentId,
        harnessInstanceId: base.harnessInstance.id,
        modelSelection: base.thread.modelSelection,
      },
      systemRole: "memory-light" as const,
      script: memoryPassScript("memory-light"),
      source: {
        kind: "schedule",
        schedule: {
          kind: "cron",
          expression: "0 3 * * *",
          timezone: "UTC",
        },
      } as const,
      pauseReason: null,
    };
    const before = await counts();
    await expect(
      createMemoryPass(f.database, {
        ...input,
        script: {
          ...input.script,
          text: "",
        },
      }),
    ).rejects.toThrow();
    expect(await counts()).toEqual(before);
    const light = await createMemoryPass(f.database, {
      ...input,
      pauseReason: "Paused deliberately",
    });
    if (!light) throw new Error("Partial pair creation missing");
    // A memory pass is one of the person's own automations, driven by
    // Opensteer's fixed script for them, so it stays in their own lineage.
    expect(
      (await threadContextLineage(f.database, light.trigger.anchorThreadId, base.userId))
        .personLineage,
    ).toBe(true);
    await expect(
      createMemoryPass(f.database, {
        ...input,
        systemRole: "memory-nightly",
        script: {
          ...input.script,
          text: "",
        },
      }),
    ).rejects.toThrow();
    await service(f).instance.ensureForPersonal();
    expect((await role(f, base.userId)).trigger).toMatchObject({
      id: light.trigger.id,
      status: "paused",
      pauseReason: "Paused deliberately",
    });
    expect((await role(f, base.userId, "memory-nightly")).trigger.status).toBe("active");
  });
  it("defers missing owner setup and unreadable files, but never waits on a model", async ({
    storeFixture: f,
  }) => {
    await service(f).instance.ensureForPersonal();
    const base = await fixture(f, "prerequisites", {
      light: false,
    });
    const s = service(f);
    s.preview.mockRejectedValueOnce(new Error("Storage unreadable"));
    await s.instance.ensureForPersonal();
    expect(
      await f.triggers.listForOwner({ reader: personTaskReader, ownerId: base.userId }),
    ).toEqual([]);
    // Unsettled, so the Host asks again on the next Runner registration or finished Run.
    expect(s.instance.settled).toBe(false);
    // An offline computer or an account without a light model does not
    // defer creation: each pass chooses its model when it is admitted.
    s.runners.isAvailable.mockReturnValue(false);
    await s.instance.ensureForPersonal();
    expect((await role(f, base.userId)).trigger).toMatchObject({
      status: "active",
      pauseReason: null,
    });
    expect((await role(f, base.userId, "memory-nightly")).trigger.status).toBe("active");
    await s.instance.ensureForPersonal();
    expect(s.instance.settled).toBe(true);
  });
  it("retries provisioning after a transient failure with no further Run or registration", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "transient", { light: false });
    let now = Date.now();
    const timers = new Set<{ at: number; run: () => void }>();
    const clock = {
      now: () => now,
      schedule(run: () => void, milliseconds: number) {
        const timer = { at: now + milliseconds, run };
        timers.add(timer);
        return () => timers.delete(timer);
      },
    };
    const s = service(f, { clock });
    s.preview.mockRejectedValueOnce(new Error("Runner busy"));
    s.instance.wake();
    await s.instance.idle();
    expect(
      await f.triggers.listForOwner({ reader: personTaskReader, ownerId: base.userId }),
    ).toEqual([]);
    expect(s.instance.settled).toBe(false);
    // The failed pass left a deadline: nothing else wakes it.
    expect([...timers].map((timer) => timer.at - now)).toEqual([5_000]);
    now += 5_000;
    const due = [...timers].filter((timer) => timer.at <= now);
    for (const timer of due) {
      timers.delete(timer);
      timer.run();
    }
    await s.instance.idle();
    expect((await role(f, base.userId)).trigger.status).toBe("active");
    expect(s.instance.settled).toBe(true);
    expect(timers.size).toBe(0);
    await s.instance.close();
  });
  it("waits, without a retry timer, on an AGENTS.md a Run on the Home would refuse", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "unusable", { light: false });
    const timers = new Set<number>();
    const clock = {
      now: () => Date.now(),
      schedule(_run: () => void, milliseconds: number) {
        timers.add(milliseconds);
        return () => timers.delete(milliseconds);
      },
    };
    const s = service(f, { clock });
    s.preview.mockRejectedValueOnce(
      new OpensteerError({
        code: "bad_request",
        reason: agentInstructionsUnusable,
        message: "Agent home instructions file is too large",
      }),
    );
    s.instance.wake();
    await s.instance.idle();
    expect(
      await f.triggers.listForOwner({ reader: personTaskReader, ownerId: base.userId }),
    ).toEqual([]);
    expect(s.onError).toHaveBeenCalledTimes(1);
    // Asking again does not fix the file: the next Runner registration or finished Run asks.
    expect(timers.size).toBe(0);
    expect(s.instance.settled).toBe(false);
    s.instance.wake();
    await s.instance.idle();
    expect(s.instance.settled).toBe(true);
    await s.instance.close();
  });
  it("creates both identities paused, with one reason, when memory is off", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "off", {
      light: false,
    });
    await service(f, {
      off: true,
    }).instance.ensureForPersonal();
    const rows = await f.triggers.listForOwner({ reader: personTaskReader, ownerId: base.userId });
    expect(rows).toHaveLength(2);
    for (const row of rows)
      expect(row).toMatchObject({
        status: "paused",
        nextFireAt: null,
        pauseReason: "Memory is off at your request.",
      });
  });
  it("cancels a pending offline tick on Pause and skips an in-flight wake after Pause without recording a failure (Y12)", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "late-pause");
    await service(f).instance.ensureForPersonal();
    const light = (await role(f, base.userId)).trigger;
    await f.database
      .updateTable("triggers")
      .set({
        nextFireAt: new Date(Date.now() - 1_000),
      })
      .where("id", "=", light.id)
      .execute();
    const occurrence = (await f.triggers.claimDueSchedules()).occurrences[0]!;
    await f.triggers.setStatus({
      actorThreadId: null,
      ownerId: base.userId,
      triggerId: light.id,
      status: "paused",
    });
    // Y12: Pausing immediately cancels any pending offline tick.
    const canceled = await f.database
      .selectFrom("triggerOccurrences")
      .select("status")
      .where("id", "=", occurrence.id)
      .executeTakeFirstOrThrow();
    expect(canceled.status).toBe("canceled");

    // Resume, start an occurrence, then pause while it is running: its late wake is still skipped cleanly.
    await f.triggers.setStatus({
      actorThreadId: null,
      ownerId: base.userId,
      triggerId: light.id,
      status: "active",
    });
    const started = await tick(f, base, light);
    await f.triggers.setStatus({
      actorThreadId: null,
      ownerId: base.userId,
      triggerId: light.id,
      status: "paused",
    });
    await expect(wake(f, light, started.occurrence.id, "late-wake")).rejects.toThrow(
      MANAGED_MEMORY_WAKE_SKIPPED,
    );
    await f.triggers.completeExecution({
      executionGeneration: started.executionGeneration,
      runnerBootId: started.runnerBootId,
      runnerId: base.runnerId,
      output: {
        occurrenceId: started.occurrence.id,
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        result: null,
        status: "succeeded",
        stderr: "",
        stdout: "",
      },
    });
    expect((await detail(f, base.userId, light.id)).trigger).toMatchObject({
      status: "paused",
    });
  });
  it("admits only one competing wake and replays its accepted receipt after pause", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "wake-race");
    await service(f).instance.ensureForPersonal();
    const light = (await role(f, base.userId)).trigger;
    const first = await tick(f, base, light);
    const results = await Promise.allSettled([
      wake(f, light, first.occurrence.id, "wake-one"),
      wake(f, light, first.occurrence.id, "wake-two"),
    ]);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({
      reason: {
        message: MANAGED_MEMORY_WAKE_SKIPPED,
      },
    });
    const accepted =
      results[0]!.status === "fulfilled"
        ? {
            key: "wake-one",
            tick: first,
          }
        : {
            key: "wake-two",
            tick: first,
          };
    await f.triggers.setStatus({
      actorThreadId: null,
      ownerId: base.userId,
      triggerId: light.id,
      status: "paused",
    });
    const replay = await wake(f, light, accepted.tick.occurrence.id, accepted.key);
    expect(replay.wasDuplicate).toBe(true);
    expect(
      await f.database
        .selectFrom("runs")
        .selectAll()
        .where("threadId", "=", light.anchorThreadId)
        .execute(),
    ).toHaveLength(1);
    expect(
      (
        await f.database
          .selectFrom("runs")
          .select("personWaited")
          .where("id", "=", replay.run!.id)
          .executeTakeFirstOrThrow()
      ).personWaited,
    ).toBe(false);
  });
  it("skips stopped, Done, archived and pending-input anchors after source authorization", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "unusable");
    await service(f).instance.ensureForPersonal();
    const light = (await role(f, base.userId)).trigger;
    const started = await tick(f, base, light);
    for (const patch of [
      {
        inputQueuePaused: true,
        inputQueuePausedBy: base.userId,
      },
      {
        doneAt: new Date(),
      },
      {
        status: "archived" as const,
      },
    ]) {
      await f.database
        .updateTable("threads")
        .set(patch)
        .where("id", "=", light.anchorThreadId)
        .execute();
      await expect(
        wake(f, light, started.occurrence.id, `skip-${Object.keys(patch)[0]}`),
      ).rejects.toThrow(MANAGED_MEMORY_WAKE_SKIPPED);
      await f.database
        .updateTable("threads")
        .set({
          doneAt: null,
          inputQueuePaused: false,
          inputQueuePausedBy: null,
          status: "idle",
        })
        .where("id", "=", light.anchorThreadId)
        .execute();
    }
    await f.store.enqueueThreadInput({
      content: [
        {
          type: "text",
          text: "A later human input",
        },
      ],
      idempotencyKey: "human-pending",
      policy: "queue",
      requestedBy: base.userId,
      source: {
        kind: "human",
      },
      threadId: light.anchorThreadId,
    });
    await f.database
      .updateTable("runs")
      .set({
        status: "completed",
      })
      .where("threadId", "=", light.anchorThreadId)
      .execute();
    await f.database
      .updateTable("threadInputs")
      .set({
        state: "pending",
        runId: null,
      })
      .where("threadId", "=", light.anchorThreadId)
      .execute();
    await expect(wake(f, light, started.occurrence.id, "pending-input-wake")).rejects.toThrow(
      MANAGED_MEMORY_WAKE_SKIPPED,
    );
  });
  it("enforces managed lifetime and allows cron CAS while paused", async ({ storeFixture: f }) => {
    const base = await fixture(f, "guards");
    await service(f).instance.ensureForPersonal();
    const light = await role(f, base.userId);
    const common = {
      actorThreadId: null,
      ownerId: base.userId,
      triggerId: light.trigger.id,
    };
    await expect(
      f.triggers.setStatus({
        ...common,
        status: "archived",
      }),
    ).rejects.toThrow(MANAGED_MEMORY_REFUSAL);
    // T13: Manual run_now works on active memory passes (stripping payload and bypassing the 2-hour quiet skip).
    const manualOcc = await f.triggers.enqueueManual({
      ...common,
      idempotencyKey: "manual-run-before-pause",
      payload: { ignored: true },
    });
    expect(manualOcc.status).toBe("pending");
    expect(manualOcc.event.payload).toBeNull();
    await f.triggers.cancelPendingOccurrences(base.userId, common);
    for (const changed of [
      {
        name: "Other",
      },
      {
        script: memoryPassScript("memory-nightly"),
      },
      {
        source: {
          kind: "webhook" as const,
        },
      },
      {
        source: {
          kind: "watch" as const,
        },
      },
      {
        source: {
          kind: "schedule" as const,
          schedule: {
            kind: "at" as const,
            at: new Date(Date.now() + 60_000).toISOString(),
          },
        },
      },
    ]) {
      await expect(
        f.triggers.update({
          ...common,
          expectedRevisionId: light.revision.id,
          ...changed,
        }),
      ).rejects.toThrow(MANAGED_MEMORY_REFUSAL);
    }
    const nextFireAt = new Date(Date.now() + 60_000).toISOString();
    expect(
      await f.triggers.setNextFire({
        ...common,
        nextFireAt,
      }),
    ).toMatchObject({
      nextFireAt,
      status: "active",
    });
    await tick(f, base, light.trigger);
    expect(
      await f.triggers.cancelPendingOccurrences(base.userId, {
        actorThreadId: null,
        triggerId: light.trigger.id,
      }),
    ).toEqual({
      canceledOccurrenceIds: [],
    });
    await f.triggers.setStatus({
      ...common,
      status: "paused",
    });
    // Retrying an earlier idempotency key after pause still replays its saved occurrence.
    const replayedManual = await f.triggers.enqueueManual({
      ...common,
      idempotencyKey: "manual-run-before-pause",
    });
    expect(replayedManual.id).toBe(manualOcc.id);
    // A fresh manual firing while paused is refused cleanly.
    await expect(f.triggers.enqueueManual(common)).rejects.toThrow(
      "Resume this memory pass before running it now.",
    );
    const updated = await f.triggers.update({
      ...common,
      expectedRevisionId: light.revision.id,
      source: {
        kind: "schedule",
        schedule: {
          kind: "cron",
          expression: "0 9 * * *",
          timezone: "UTC",
        },
      },
    });
    expect(updated.trigger).toMatchObject({
      status: "paused",
      nextFireAt: null,
    });
    await expect(
      f.triggers.update({
        ...common,
        expectedRevisionId: light.revision.id,
        source: updated.revision.source,
      }),
    ).rejects.toThrow("revision changed");
  });
  it("discovers roles before LIMIT beyond 100 ordinary Triggers and authorizes hidden anchor detail", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "discovery");
    await service(f).instance.ensureForPersonal();
    const light = await role(f, base.userId);
    for (let index = 0; index < 101; index++)
      await f.triggers.create({
        actorThreadId: null,
        anchorThreadId: base.thread.id,
        createdBy: base.userId,
        idempotencyKey: `ordinary-${index}`,
        name: `Ordinary ${index}`,
        script: memoryPassScript("memory-light"),
        source: light.revision.source,
      });
    expect(
      (
        await f.triggers.listForOwner({
          reader: personTaskReader,
          ownerId: base.userId,
          systemRole: "memory-light",
          limit: 1,
        })
      )[0]?.id,
    ).toBe(light.trigger.id);
    expect(
      (
        await f.triggers.listForOwner({
          reader: personTaskReader,
          ownerId: base.userId,
          limit: 100,
        })
      ).filter(({ systemRole }) => systemRole),
    ).toHaveLength(2);
    await expect(
      f.triggers.getForOwner(
        light.trigger.id,
        await f.store.createUser("Another person"),
        1,
        personTaskReader,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(light.anchorThread?.id).toBe(light.trigger.anchorThreadId);
  });
  it("keeps a managed worker unlisted when a person reuses it for delegated work", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "reuse");
    await service(f).instance.ensureForPersonal();
    const light = await role(f, base.userId);
    const parent = await f.enqueueHumanTrigger({
      content: [
        {
          type: "text",
          text: "Check this with a helper",
        },
      ],
      idempotencyKey: "reuse-parent",
      requestedBy: base.userId,
      threadId: base.thread.id,
    });
    await f.store.claimCommand(parent.command.id, "reuse-parent-dispatcher");
    await f.bindAgentControlRun(base, parent.run.id, "reuse-parent", base.thread.id);
    await f.database
      .updateTable("runs")
      .set({
        status: "running",
      })
      .where("id", "=", parent.run.id)
      .execute();
    const delegated = await f.store.delegateThread({
      accessMode: light.anchorThread!.accessMode,
      createdBy: base.userId,
      environmentId: base.environmentId,
      harnessInstanceId: base.harnessInstance.id,
      idempotencyKey: "reuse-managed",
      modelSelection: light.anchorThread!.modelSelection,
      origin: {
        kind: "run",
        parentRunId: parent.run.id,
        parentThreadId: base.thread.id,
      },
      task: [
        {
          type: "text",
          text: "Check this",
        },
      ],
      threadId: light.trigger.anchorThreadId,
      title: "Check",
    });
    expect(delegated.thread.listed).toBe(false);
  });
  for (const mode of ["live", "durable"] as const)
    it(`presents an unassigned hidden worker's ${mode} Request as waiting, preserving worker authority and denying other readers`, async ({
      storeFixture: f,
    }) => {
      const base = await fixture(f, `request-${mode}`);
      await service(f).instance.ensureForPersonal();
      const light = (await role(f, base.userId)).trigger;
      const occurrence = await tick(f, base, light);
      const admitted = await wake(f, light, occurrence.occurrence.id, `request-wake-${mode}`);
      if (!admitted.run || !admitted.command) throw new Error("Worker Run missing");
      await f.store.claimCommand(admitted.command.id, `request-dispatch-${mode}`);
      const binding = await f.bindAgentControlRun(
        base,
        admitted.run.id,
        `request-${mode}`,
        light.anchorThreadId,
      );
      await f.database
        .updateTable("runs")
        .set({
          status: "running",
        })
        .where("id", "=", admitted.run.id)
        .execute();
      await expect(
        f.store.resolvePlaceActors({
          agentBindingIds: [`run:${admitted.run.id}`],
          ownerIds: [base.userId],
        }),
      ).resolves.toEqual([]);
      const opened = await f.store.requests.create({
        callId: `question-${mode}`,
        kind: mode === "live" ? "harness.input" : "browser.access",
        mode,
        originatingRunId: admitted.run.id,
        originatingThreadId: light.anchorThreadId,
        requestedBy: base.userId,
        requiredActor: "requester",
        payload:
          mode === "live"
            ? {
                kind: "harness.input",
              }
            : {
                kind: "browser.access",
                reason: "Read a page",
                suggestion: { kind: "user_choice" },
              },
        presentation:
          mode === "live"
            ? {
                kind: "choice",
                title: "A question",
                options: [
                  {
                    id: "allow",
                    label: "Allow",
                    hint: "allow-once",
                  },
                ],
              }
            : {
                kind: "external",
                title: "Choose access",
                subject: {
                  kind: "thread",
                  id: light.anchorThreadId,
                },
              },
      });
      // It is asked in the pass's own background job, which no task list shows.
      const waiting = (
        await f.store.requests.waitingOnUserPage({ userId: base.userId, limit: 100 })
      ).requests.find(({ request }) => request.id === opened.request.id)!;
      expect(waiting).toMatchObject({
        presentation: null,
        request: { originatingThreadId: light.anchorThreadId, originatingRunId: admitted.run.id },
      });
      await expect(
        f.store.requests.waitingOnUserPage({
          userId: await f.store.createUser("Denied"),
          limit: 100,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(binding.requestedBy).toBe(base.userId);
    });
  it("starts each admitted pass in a fresh native session on its own model, and never reroutes an active pass", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "fresh-pass");
    await service(f).instance.ensureForPersonal();
    const light = (await role(f, base.userId)).trigger;
    const sessions = () =>
      f.database
        .selectFrom("providerSessions")
        .selectAll()
        .where("threadId", "=", light.anchorThreadId)
        .execute();
    const runs = () =>
      f.database
        .selectFrom("runs")
        .selectAll()
        .where("threadId", "=", light.anchorThreadId)
        .orderBy("runOrdinal")
        .execute();
    const first = await tick(f, base, light);
    await expect(wake(f, light, first.occurrence.id, "unresolved", null)).rejects.toThrow(
      MANAGED_MEMORY_WAKE_SKIPPED,
    );
    const lightModel = ModelSelectionSchema.parse({
      providerId: "openai",
      modelId: "light",
      nativeModelId: "native-light",
      options: {},
    });
    await wake(f, light, first.occurrence.id, "first-pass", {
      harnessInstanceId: base.harnessInstance.id,
      harnessRevision: base.harnessInstance.runtimeRevision,
      modelSelection: lightModel,
    });
    await expect(
      f.database
        .selectFrom("threads")
        .select("modelSelection")
        .where("id", "=", light.anchorThreadId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ modelSelection: lightModel });
    const [firstRun] = await runs();
    const firstSession = (await sessions()).find(({ active }) => active);
    expect(firstRun).toMatchObject({
      modelSelection: lightModel,
      providerSessionId: firstSession?.id,
    });
    expect(firstSession?.providerSessionReference).toBeNull();
    await f.database
      .updateTable("providerSessions")
      .set({
        continuationIdentity: sql`${JSON.stringify(testContinuationIdentity)}::jsonb`,
        providerSessionReference: "native-first-pass",
      })
      .where("id", "=", firstSession!.id)
      .execute();

    // A later wake while the pass is active neither runs nor reroutes it.
    const second = await tick(f, base, light);
    await expect(wake(f, light, second.occurrence.id, "while-active")).rejects.toThrow(
      MANAGED_MEMORY_WAKE_SKIPPED,
    );
    await expect(
      wake(f, light, second.occurrence.id, "while-active-other-model", {
        harnessInstanceId: base.harnessInstance.id,
        harnessRevision: base.harnessInstance.runtimeRevision,
        modelSelection: base.thread.modelSelection,
      }),
    ).rejects.toThrow(MANAGED_MEMORY_WAKE_SKIPPED);
    expect((await role(f, base.userId)).anchorThread?.modelSelection).toEqual(lightModel);
    expect((await sessions()).find(({ active }) => active)?.id).toBe(firstSession!.id);
    await f.database
      .updateTable("runs")
      .set({
        status: "completed",
        completedAt: new Date(),
      })
      .where("id", "=", firstRun!.id)
      .execute();
    await f.database
      .updateTable("threadInputs")
      .set({
        state: "delivered",
        deliveredAt: new Date(),
        runId: firstRun!.id,
      })
      .where("messageId", "=", firstRun!.seedInputId)
      .execute();
    await delivered(f, base, base.thread.id, "chat-before-next-pass");
    const third = await tick(f, base, light);
    await wake(f, light, third.occurrence.id, "next-pass", {
      harnessInstanceId: base.harnessInstance.id,
      harnessRevision: base.harnessInstance.runtimeRevision,
      modelSelection: base.thread.modelSelection,
    });
    const [frozen, next] = await runs();
    const nextSession = (await sessions()).find(({ active }) => active);
    expect(frozen).toMatchObject({
      modelSelection: lightModel,
      providerSessionId: firstSession!.id,
    });
    expect(next).toMatchObject({
      modelSelection: base.thread.modelSelection,
      providerSessionId: nextSession?.id,
    });
    expect(nextSession).toMatchObject({
      providerSessionReference: null,
      status: "starting",
    });
    expect(nextSession!.id).not.toBe(firstSession!.id);
  });
  it("never reads a task that had no personal context into the person's memory", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "strangers");
    await service(f).instance.ensureForPersonal();
    const light = (await role(f, base.userId)).trigger;
    const first = await wake(f, light, (await tick(f, base, light)).occurrence.id, "strangers-1");
    await finish(f, first.run!, "completed");
    const task = async (title: string) =>
      (
        await f.store.createThread({
          createdBy: base.userId,
          environmentId: base.environmentId,
          harnessInstanceId: base.harnessInstance.id,
          idempotencyKey: `strangers-${title}`,
          modelSelection: base.thread.modelSelection,
          title,
        })
      ).thread;
    // A task from a channel where anyone may speak.
    await f.enrollMessagingRunner(testMessagingRunnerId, "Messaging");
    const account = await new ChannelStore(f.database).createConnection({
      account: { displayName: "Team", externalAccountId: "T-strangers", routingMode: "dedicated" },
      connection: {
        runnerId: testMessagingRunnerId,
        connectionMethod: "bring-your-own",
        displayName: "Team",
        externalIdentityId: "U-BOT-strangers",
        externalTenantId: "T-strangers",
        provider: "slack",
        transportKind: "socket",
      },
      createdBy: base.userId,
      credential: {
        encryptedPayload: Buffer.from("strangers"),
        encryptionKeyVersion: 1,
        id: createId("credential"),
        name: "Team",
        ownerId: base.userId,
        provider: "channel:slack",
      },
    });
    const anyone = await new AgentConnectionStore(f.database).createBridge({
      userId: base.userId,
      accountId: account.account.id,
      conversation: { id: "C-team", name: "#team" },
      senders: "anyone",
      accessMode: "approval-required",
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    const fromStrangers = await task("From the channel");
    const own = await task("Own work");
    await f.database
      .updateTable("threads")
      .set({ originConnectionId: anyone.id })
      .where("id", "=", fromStrangers.id)
      .execute();
    await delivered(f, base, fromStrangers.id, "strangers-channel");
    await delivered(f, base, own.id, "strangers-own");
    const second = await wake(f, light, (await tick(f, base, light)).occurrence.id, "strangers-2");
    const text = wakeText(second).join("\n");
    expect(text).toContain(own.id);
    expect(text).not.toContain(fromStrangers.id);
  });

  it("never lists or reads a task without personal context to a memory pass, through its own tools", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "memory-tools");
    await service(f).instance.ensureForPersonal();
    const light = (await role(f, base.userId)).trigger;
    await serveMcp(f);
    const task = async (title: string, extra: Record<string, unknown> = {}) =>
      (
        await f.store.createThread({
          createdBy: base.userId,
          environmentId: base.environmentId,
          harnessInstanceId: base.harnessInstance.id,
          idempotencyKey: `memory-tools-${title}`,
          modelSelection: base.thread.modelSelection,
          title,
          ...extra,
        })
      ).thread;
    // A chat where anyone may speak, its task and a task made under it.
    await f.enrollMessagingRunner(testMessagingRunnerId, "Messaging");
    const account = await new ChannelStore(f.database).createConnection({
      account: { displayName: "Team", externalAccountId: "T-tools", routingMode: "dedicated" },
      connection: {
        runnerId: testMessagingRunnerId,
        connectionMethod: "bring-your-own",
        displayName: "Team",
        externalIdentityId: "U-BOT-tools",
        externalTenantId: "T-tools",
        provider: "slack",
        transportKind: "socket",
      },
      createdBy: base.userId,
      credential: {
        encryptedPayload: Buffer.from("tools"),
        encryptionKeyVersion: 1,
        id: createId("credential"),
        name: "Team",
        ownerId: base.userId,
        provider: "channel:slack",
      },
    });
    const anyone = await new AgentConnectionStore(f.database).createBridge({
      userId: base.userId,
      accountId: account.account.id,
      conversation: { id: "C-tools", name: "#tools" },
      senders: "anyone",
      accessMode: "approval-required",
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    const fromStrangers = await task("From the channel", {
      authority: {
        kind: "connection",
        connectionId: anyone.id,
        userId: base.userId,
        accessMode: "approval-required",
      },
    });
    const under = await task("Under the channel's task", { parentThreadId: fromStrangers.id });
    // A task that ran without personal context before the update.
    const legacyId = `mcn_${crypto.randomUUID()}`;
    await sql`insert into agent_connections (id, user_id, label, client_name, access_mode,
        resource, created_at, expires_at, revoked_at, "grant", grant_revision,
        consent_version, cleanup_reason, cleanup_requested_at, bridge_senders)
      values (${legacyId}, ${base.userId}, 'Chats from before the update', 'Messaging',
        'approval-required', 'opensteer:bridge', now(), now(), now(),
        '{"scope":"selected","tasks":true,"resources":[]}'::jsonb, 2, 2, 'revoked', now(),
        'anyone')`.execute(f.database);
    const legacy = await task("Before the update");
    await f.database
      .updateTable("threads")
      .set({ originConnectionId: legacyId })
      .where("id", "=", legacy.id)
      .execute();
    const own = await task("Own work");
    // The light pass's own Run, as its Runner would hold it.
    const admitted = await wake(f, light, (await tick(f, base, light)).occurrence.id, "tools-1");
    if (!admitted.run || !admitted.command) throw new Error("Worker Run missing");
    const caller = await runCaller(
      f,
      base,
      admitted.run.id,
      admitted.command.id,
      light.anchorThreadId,
    );
    const call = (name: string, args: Record<string, unknown>, key: string) =>
      lastService!.callTool("", name, args, { caller, operationKey: key });
    // The worker starts in a fresh session and recovers its own history without a task ID.
    await expect(call("opensteer_task_read", {}, "tools-own-history")).resolves.toMatchObject({
      task: { id: light.anchorThreadId },
    });
    const listed = (await call("opensteer_task_list", { limit: 50 }, "tools-list")) as {
      readonly tasks: readonly { readonly id: string }[];
    };
    const ids = listed.tasks.map(({ id }) => id);
    expect(ids).toContain(own.id);
    for (const hidden of [fromStrangers, under, legacy]) expect(ids).not.toContain(hidden.id);
    // Reading one reads exactly like reading a task that does not exist.
    const missing = await call(
      "opensteer_task_read",
      { taskId: createId("thread") },
      "tools-missing",
    ).catch((error: unknown) => error);
    for (const hidden of [fromStrangers, under, legacy])
      await expect(
        call("opensteer_task_read", { taskId: hidden.id }, `tools-read-${hidden.id}`),
      ).rejects.toMatchObject({
        code: (missing as { code: string }).code,
        message: (missing as Error).message,
      });
    // What the channel's task made: a Run with a subagent, a question, a worker and an automation.
    const turn = await f.store.enqueueThreadInput({
      requestedBy: base.userId,
      threadId: fromStrangers.id,
      content: [{ type: "text", text: "Work for #tools" }],
      source: { kind: "human" },
      policy: "queue",
      idempotencyKey: "tools-strangers-turn",
    });
    if (!turn.run) throw new Error("The channel's task reserved no Run");
    await startPersonalQueuedRunFixture(f.store, turn.run.id);
    const node = await subagentNode(f, turn.run.id);
    const question = await f.store.requests.create({
      callId: "tools-strangers-question",
      kind: "person.question",
      mode: "durable",
      originatingRunId: turn.run.id,
      originatingThreadId: fromStrangers.id,
      requestedBy: base.userId,
      requiredActor: "requester",
      payload: { kind: "person.question" },
      presentation: {
        kind: "form",
        title: "From #tools",
        fields: [
          { id: "answer", prompt: "Ready?", secret: false, custom: true, multiSelect: false },
        ],
      },
    });
    const strangersWorker = await f.store.delegateThread({
      accessMode: "approval-required",
      createdBy: base.userId,
      environmentId: base.environmentId,
      harnessInstanceId: base.harnessInstance.id,
      idempotencyKey: "tools-strangers-worker",
      modelSelection: base.thread.modelSelection,
      origin: { kind: "run", parentRunId: turn.run.id, parentThreadId: fromStrangers.id },
      task: [{ type: "text", text: "Work for #tools" }],
      title: "Worker for #tools",
    });
    // An automation in the chat's task, as one made before such lineages were refused one: made
    // on the person's task, then held in the chat's task and lineage, as its row would be.
    const automation = await new TriggerStore(f.database).create({
      actorThreadId: null,
      anchorThreadId: own.id,
      createdBy: base.userId,
      idempotencyKey: "tools-strangers-automation",
      name: "Briefing for #tools",
      script: {
        interpreter: null,
        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
      },
    });
    await f.database
      .updateTable("triggers")
      .set({ anchorThreadId: fromStrangers.id, originConnectionId: anyone.id })
      .where("id", "=", automation.trigger.id)
      .execute();
    const hiddenTasks = [fromStrangers, under, legacy, strangersWorker.thread];
    // A person's automation on their own task, one of whose downstream Runs is in the chat's task.
    const ownAutomation = await new TriggerStore(f.database).create({
      actorThreadId: null,
      anchorThreadId: own.id,
      createdBy: base.userId,
      idempotencyKey: "tools-own-automation",
      name: "My briefing",
      script: {
        interpreter: null,
        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
      },
    });
    const ownOccurrence = await new TriggerStore(f.database).enqueueManual({
      actorThreadId: null,
      ownerId: base.userId,
      triggerId: ownAutomation.trigger.id,
    });
    const chainId = createId("causalChain");
    await f.database
      .insertInto("causalChains")
      .values({
        id: chainId,
        rootMessageId: null,
        rootOccurrenceId: ownOccurrence.id,
      })
      .execute();
    await f.database
      .updateTable("triggerOccurrences")
      .set({ causalChainId: chainId })
      .where("id", "=", ownOccurrence.id)
      .execute();
    await f.database
      .updateTable("runs")
      .set({ causalChainId: chainId })
      .where("id", "=", turn.run.id)
      .execute();
    // The pass's own task tree reads as the pass: a worker it delegated to. A task it created for
    // the person is an ordinary task of theirs, and reads as one (below).
    const passWorker = await f.store.delegateThread({
      accessMode: "approval-required",
      createdBy: base.userId,
      environmentId: base.environmentId,
      harnessInstanceId: base.harnessInstance.id,
      idempotencyKey: "tools-pass-worker",
      modelSelection: base.thread.modelSelection,
      origin: {
        kind: "run",
        parentRunId: admitted.run.id,
        parentThreadId: light.anchorThreadId,
      },
      task: [{ type: "text", text: "Look through the tasks" }],
      title: "Pass worker",
    });
    const passTask = await task("Made by the pass");
    const sent = await f.store.enqueueThreadInput({
      requestedBy: base.userId,
      threadId: passTask.id,
      content: [{ type: "text", text: "Look through the tasks" }],
      source: { kind: "agent", runId: admitted.run.id },
      policy: "queue",
      idempotencyKey: "tools-pass-task",
    });
    if (!sent.run || !sent.command) throw new Error("The pass's task reserved no Run");
    const readers = {
      pass: caller,
      "a worker the pass delegated to": await runCaller(
        f,
        base,
        passWorker.run.id,
        passWorker.command.id,
        passWorker.thread.id,
      ),
    };
    const passTaskCaller = await runCaller(f, base, sent.run.id, sent.command.id, passTask.id);
    const outcome = (promise: Promise<unknown>) =>
      promise.then(
        (value) => ({ value }),
        (error: { code?: string; message?: string }) => ({
          error: { code: error.code, message: error.message },
        }),
      );
    for (const [who, reader] of Object.entries(readers)) {
      let key = 0;
      const ask = (name: string, args: Record<string, unknown>) =>
        outcome(
          lastService!.callTool("", name, args, {
            caller: reader,
            operationKey: `tools-${who}-${name}-${key++}`,
          }),
        );
      const tasks = (await ask("opensteer_task_list", { limit: 50 })) as {
        value: { tasks: readonly { id: string }[] };
      };
      const listedIds = tasks.value.tasks.map(({ id }) => id);
      expect.soft(listedIds, who).toContain(own.id);
      for (const hidden of hiddenTasks) expect.soft(listedIds, who).not.toContain(hidden.id);
      for (const hidden of hiddenTasks) {
        expect
          .soft(await ask("opensteer_task_read", { taskId: hidden.id }), who)
          .toEqual(await ask("opensteer_task_read", { taskId: createId("thread") }));
        expect
          .soft(await ask("opensteer_task_list", { limit: 50, parentTaskId: hidden.id }), who)
          .toEqual(
            await ask("opensteer_task_list", { limit: 50, parentTaskId: createId("thread") }),
          );
      }
      expect
        .soft(await ask("opensteer_subagent_read", { subagentId: node }), who)
        .toEqual(await ask("opensteer_subagent_read", { subagentId: createId("executionNode") }));
      const delegationId = strangersWorker.assignment.id;
      expect
        .soft(await ask("opensteer_delegation_status", { delegationId }), who)
        .toEqual(
          await ask("opensteer_delegation_status", { delegationId: createId("delegation") }),
        );
      expect
        .soft(await ask("opensteer_delegation_wait", { delegationId, timeoutMs: 250 }), who)
        .toEqual(
          await ask("opensteer_delegation_wait", {
            delegationId: createId("delegation"),
            timeoutMs: 250,
          }),
        );
      expect
        .soft(await ask("opensteer_request_read", { requestId: question.request.id }), who)
        .toEqual(await ask("opensteer_request_read", { requestId: createId("request") }));
      const automations = (await ask("opensteer_automation_list", { limit: 50 })) as {
        value: { automations?: readonly { id: string }[]; triggers?: readonly { id: string }[] };
      };
      expect.soft(JSON.stringify(automations.value), who).not.toContain(automation.trigger.id);
      expect
        .soft(await ask("opensteer_automation_read", { automationId: automation.trigger.id }), who)
        .toEqual(await ask("opensteer_automation_read", { automationId: createId("trigger") }));
      // Every automation door reads a hidden one as missing, the controls among them.
      for (const action of ["pause", "resume", "archive", "run_now", "cancel_pending"] as const)
        expect
          .soft(
            await ask("opensteer_automation_control", {
              automationId: automation.trigger.id,
              action,
            }),
            `${who} ${action}`,
          )
          .toEqual(
            await ask("opensteer_automation_control", {
              automationId: createId("trigger"),
              action,
            }),
          );
      // A visible automation's work in a hidden task is not shown: neither its Run nor its title.
      const read = (await ask("opensteer_automation_read", {
        automationId: ownAutomation.trigger.id,
      })) as { value?: unknown };
      expect.soft(read.value, who).toBeDefined();
      expect.soft(JSON.stringify(read.value), who).not.toContain(turn.run.id);
      expect.soft(JSON.stringify(read.value), who).not.toContain("From the channel");
    }
    // A task the pass created for the person reads as any task of theirs: nothing is hidden.
    const ordinary = (await lastService!.callTool(
      "",
      "opensteer_task_list",
      { limit: 50 },
      { caller: passTaskCaller, operationKey: "tools-pass-task-list" },
    )) as { readonly tasks: readonly { readonly id: string }[] };
    expect(ordinary.tasks.map(({ id }) => id)).toContain(fromStrangers.id);
    // The person's own agents still see their tasks as before.
    const ownRun = await f.enqueueHumanTrigger({
      content: [{ type: "text", text: "Look around" }],
      idempotencyKey: "tools-own-run",
      requestedBy: base.userId,
      threadId: own.id,
    });
    const ownCaller = await runCaller(f, base, ownRun.run.id, ownRun.command.id, own.id);
    const ownListed = (await lastService!.callTool(
      "",
      "opensteer_task_list",
      { limit: 50 },
      { caller: ownCaller, operationKey: "tools-own-list" },
    )) as { readonly tasks: readonly { readonly id: string }[] };
    expect(ownListed.tasks.map(({ id }) => id)).toContain(fromStrangers.id);
  });

  it("runs on no account of a company, and never reads what was said on one", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "memory-company", { light: false });
    // The company's account has the better model for it, and new tasks start there.
    const { account: given, catalog } = await claudeAccount(f, base);
    await f.database
      .updateTable("harnessInstances")
      .set({ providedBy: "ai" })
      .where("id", "=", given.id)
      .execute();
    const accounts = {
      ai: { name: "Acme AI", engine: "claude", source: "anthropic", secret: "acme-ai" },
    };
    const secrets = { "acme-ai": "sk-acme" };
    const apply = (limits: object = {}) =>
      putCompanyInForce(f.database, { name: "Acme", accounts, limits }, { secrets });
    apply();
    const { providerId, modelId } = catalog.models[0]!;
    const claude = ModelSelectionSchema.parse({ providerId, modelId, options: {} });
    await f.store.rememberExecutionChoice(base.userId, {
      selection: {
        environmentId: base.environmentId,
        harnessInstanceId: given.id,
        modelSelection: claude,
      },
    });
    const { instance } = service(f);
    await instance.ensureForPersonal();
    const light = await role(f, base.userId);
    const nightly = await role(f, base.userId, "memory-nightly");
    const chosen = async (due: typeof light) => {
      const { occurrence } = await tick(f, base, due.trigger);
      const selection = instance.admissionSelection(occurrence.id, due.anchorThread!);
      return { occurrence, selection: (await selection)! };
    };
    const waiting = async (due: typeof light) => {
      await expect(chosen(due)).rejects.toThrow(MANAGED_MEMORY_WAKE_SKIPPED);
      return (await detail(f, base.userId, due.trigger.id)).trigger.waitingReason;
    };
    // Without an account of the person's own that may do it, no pass runs, and its page says why.
    const why =
      "Memory reads your own chats and mail, so it runs only on an AI account of your own, never on one from Acme.";
    expect(await waiting(light)).toBe(
      `${why} Connect one on the hosting computer, or turn one on for automatic work in AI settings; it resumes by itself.`,
    );
    apply({ companyOnly: ["accounts"] });
    for (const due of [light, nightly])
      expect(await waiting(due)).toBe(`${why} Acme doesn't allow one here.`);
    apply();

    // With one it runs there, and what the company's account was used for is none of its sources.
    const { account: mine } = await claudeAccount(f, base);
    const task = async (title: string, harnessInstanceId: HarnessInstanceId) => {
      const { thread } = await f.store.createThread({
        createdBy: base.userId,
        environmentId: base.environmentId,
        harnessInstanceId,
        idempotencyKey: `memory-company-${title}`,
        modelSelection: claude,
        title,
      });
      await delivered(f, base, thread.id, `memory-company-${title}`);
      return thread;
    };
    const own = await task("Own work", mine.id);
    const forAcme = await task("Work for Acme", given.id);
    const { occurrence, selection } = await chosen(light);
    expect(selection.harnessInstanceId).toBe(mine.id);
    const pass = await wake(f, light.trigger, occurrence.id, "memory-company", selection);
    const sources = wakeText(pass).join("\n");
    expect(sources).toContain(own.id);
    expect(sources).not.toContain(forAcme.id);

    // Nor can a pass look for it: that task reads like one that does not exist. This one is on the
    // person's last choice, once that is an account of their own.
    await writeAgentHomeSettings(f.database, {
      backgroundModels: { excludedAccounts: [mine.id] },
    });
    const { environmentId, harnessInstance, thread } = base;
    await f.store.rememberExecutionChoice(base.userId, {
      selection: {
        environmentId,
        harnessInstanceId: harnessInstance.id,
        modelSelection: thread.modelSelection,
      },
    });
    const night = await chosen(nightly);
    expect(night.selection.harnessInstanceId).toBe(harnessInstance.id);
    const searching = await wake(
      f,
      nightly.trigger,
      night.occurrence.id,
      "memory-company-night",
      night.selection,
    );
    await serveMcp(f);
    const { anchorThreadId } = nightly.trigger;
    const { run, command } = searching;
    const caller = await runCaller(f, base, run!.id, command!.id, anchorThreadId);
    const call = (name: string, args: Record<string, unknown>) =>
      lastService!.callTool("", name, args, { caller, operationKey: crypto.randomUUID() });
    const { tasks } = (await call("opensteer_task_list", { limit: 50 })) as {
      readonly tasks: readonly { readonly id: string }[];
    };
    const ids = tasks.map(({ id }) => id);
    expect(ids).toContain(own.id);
    expect(ids).not.toContain(forAcme.id);
    const read = (taskId: string) =>
      call("opensteer_task_read", { taskId }).catch((error: unknown) => error);
    expect(await read(own.id)).toMatchObject({ task: { id: own.id } });
    expect(await read(forAcme.id)).toEqual(await read(createId("thread")));
    // It reads its own history, and the person all of theirs.
    expect(await call("opensteer_task_read", {})).toMatchObject({
      task: { id: anchorThreadId },
    });
    expect(JSON.stringify(await f.store.listThreadsForOwner(base.userId))).toContain(forAcme.id);

    // It ended: what was said there is still the company's.
    putCompanyInForce(f.database, null);
    expect(await read(forAcme.id)).toBeInstanceOf(OpensteerError);
  });

  it("lists what a light pass must read, with no old wakes, and skips an idle wake", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "activity");
    await service(f).instance.ensureForPersonal();
    const light = (await role(f, base.userId)).trigger;
    const thread = async (
      title: string,
      patch: {
        purpose?: "voice";
      },
    ) => {
      const { thread } = await f.store.createThread({
        createdBy: base.userId,
        environmentId: base.environmentId,
        harnessInstanceId: base.harnessInstance.id,
        idempotencyKey: `activity-${title}`,
        modelSelection: base.thread.modelSelection,
        title,
      });
      if (Object.keys(patch).length === 0) return thread;
      await f.database.transaction().execute(async (transaction) => {
        await sql`set local session_replication_role = replica`.execute(transaction);
        await transaction.updateTable("threads").set(patch).where("id", "=", thread.id).execute();
      });
      return thread;
    };
    const voice = await thread("Voice", {
      purpose: "voice",
    });
    const shared = await thread("Shared channel", {});
    const first = await wake(f, light, (await tick(f, base, light)).occurrence.id, "activity-1");
    expect(wakeText(first).join("\n")).toContain("No new tasks");
    await finish(f, first.run!, "completed");
    await expect(
      wake(f, light, (await tick(f, base, light)).occurrence.id, "activity-idle"),
    ).rejects.toThrow(MANAGED_MEMORY_WAKE_SKIPPED);
    await delivered(f, base, voice.id, "activity-voice");
    await delivered(f, base, shared.id, "activity-shared");
    await delivered(f, base, base.thread.id, "activity-chat");
    await f.enqueueHumanTrigger({
      content: [
        {
          type: "text",
          text: "Still waiting behind a Run",
        },
      ],
      idempotencyKey: "activity-waiting",
      requestedBy: base.userId,
      threadId: (await thread("Waiting", {})).id,
    });
    const next = await tick(f, base, light);
    const second = await wake(f, light, next.occurrence.id, "activity-2");
    const text = wakeText(second).join("\n");
    // The pass takes its connected-source positions from the Run that completed.
    expect(text).toContain(`Run ${first.run!.id}`);
    expect(text).toContain(`"Voice": taskId ${voice.id}, 1 new messages`);
    expect(text).toContain(`taskId ${base.thread.id}, 1 new messages`);
    expect(text).toContain(shared.id);
    expect(text).not.toContain("Waiting");
    expect(text).not.toContain(light.anchorThreadId);
    await f.store.claimCommand(second.command!.id, "activity-dispatcher");
    expect((await f.store.loadRunDispatchContext(second.command!.id)).initialContext).toBeNull();

    // A replay keeps what the wake froze, though the world has moved on.
    await delivered(f, base, voice.id, "activity-after-freeze");
    const replay = await wake(f, light, next.occurrence.id, "activity-2");
    expect(wakeText(replay)).toEqual(wakeText(second));

    // A failed pass read nothing durable, so its conversations come back.
    await finish(f, second.run!, "failed");

    // Another Trigger's work on this worker says nothing about what memory read.
    await sql`update messages set created_at = created_at - interval '1 hour'
      where thread_id in (${voice.id}, ${light.anchorThreadId})`.execute(f.database);
    await sql`update thread_inputs set updated_at = updated_at - interval '1 hour'
      where thread_id in (${voice.id}, ${light.anchorThreadId})`.execute(f.database);
    const nightly = (await role(f, base.userId, "memory-nightly")).trigger;
    // A light-pass boundary can arrive while the nightly fixture starts.
    await f.database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(Date.now() - 1_000) })
      .where("id", "=", light.id)
      .execute();
    const other = await f.store.enqueueThreadInput({
      content: [
        {
          type: "text",
          text: "Unrelated work",
        },
      ],
      idempotencyKey: "activity-other-trigger",
      policy: "queue",
      requestedBy: base.userId,
      source: {
        kind: "trigger",
        occurrenceId: (await tick(f, base, nightly)).occurrence.id,
      },
      threadId: light.anchorThreadId,
    });
    await finish(f, other.run!, "completed");
    const retried = await wake(f, light, (await tick(f, base, light)).occurrence.id, "activity-3");
    expect(wakeText(retried).join("\n")).toContain(`"Voice": taskId ${voice.id}, 2 new messages`);

    // A published report is readable before any Run consumes it.
    await finish(f, retried.run!, "completed");
    const reported = await thread("Reported", {});
    await f.store.enqueueThreadInput({
      content: [
        {
          type: "text",
          text: "The ferry is booked",
        },
      ],
      idempotencyKey: "activity-report",
      policy: "report",
      requestedBy: base.userId,
      source: {
        kind: "human",
      },
      threadId: reported.id,
    });
    const after = await wake(f, light, (await tick(f, base, light)).occurrence.id, "activity-4");
    expect(wakeText(after).join("\n")).toContain(
      `"Reported": taskId ${reported.id}, 1 new messages`,
    );
  });
  it("keeps a first pass's window across a retry", async ({ storeFixture: f }) => {
    const base = await fixture(f, "first-window");
    await service(f).instance.ensureForPersonal();
    const light = (await role(f, base.userId)).trigger;
    const since = (admitted: Awaited<ReturnType<typeof wake>>) =>
      Date.parse(/(\S+Z), as this is your first pass/.exec(wakeText(admitted).join("\n"))![1]!);
    const first = await wake(f, light, (await tick(f, base, light)).occurrence.id, "first-1");
    await finish(f, first.run!, "failed");
    // The retry comes hours later; its window still starts where the first wake's did.
    await sql`update messages set created_at = created_at - interval '3 hours'
      where thread_id = ${light.anchorThreadId}`.execute(f.database);
    const retry = await wake(f, light, (await tick(f, base, light)).occurrence.id, "first-2");
    expect(since(retry)).toBeLessThanOrEqual(since(first) - 3 * 60 * 60 * 1000 + 1_000);
  });
  it("replays an accepted pass's wake without choosing its model again", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "accepted-replay");
    const s = service(f);
    await s.instance.ensureForPersonal();
    const light = await role(f, base.userId);
    const worker = light.anchorThread!;
    const { occurrence } = await tick(f, base, light.trigger);
    const { account: claude } = await claudeAccount(f, base);
    const durable = async () => ({
      inputs: await f.database
        .selectFrom("threadInputs")
        .select("messageId")
        .where("threadId", "=", worker.id)
        .execute(),
      runs: await f.database
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", worker.id)
        .execute(),
      sessions: await f.database
        .selectFrom("providerSessions")
        .selectAll()
        .where("threadId", "=", worker.id)
        .orderBy("id")
        .execute(),
    });

    // This retry reads the person's settings only after the other retry's pass commits.
    const read = f.store.getAgentHomeSettings.bind(f.store);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const held = vi
      .spyOn(f.store, "getAgentHomeSettings")
      .mockImplementationOnce(async (userId) => {
        await released;
        return read(userId);
      });
    const retry = s.instance.admissionSelection(occurrence.id, worker);
    await vi.waitFor(() => expect(held).toHaveBeenCalled(), {
      timeout: 5_000,
    });
    const accepted = await wake(f, light.trigger, occurrence.id, "accepted");
    const committed = await durable();
    expect(committed.runs).toEqual([
      {
        id: accepted.run!.id,
      },
    ]);
    // Nothing is usable any more, but this occurrence's pass is already decided.
    await writeAgentHomeSettings(f.database, {
      backgroundModels: { excludedAccounts: [claude.id] },
    });
    release();
    await expect(retry).resolves.toBeUndefined();
    held.mockRestore();
    const assertReplays = async () => {
      expect((await role(f, base.userId)).trigger.waitingReason).toBeNull();
      await expect(s.instance.admissionSelection(occurrence.id, worker)).resolves.toBeUndefined();
      const replayed = await wake(f, light.trigger, occurrence.id, "accepted", null);
      expect(replayed).toMatchObject({
        wasDuplicate: true,
        message: {
          id: accepted.message.id,
        },
      });
      expect(await durable()).toEqual(committed);
    };
    await assertReplays();

    // A failed pass stays that occurrence's pass: its wake never starts another.
    await f.database
      .updateTable("runs")
      .set({
        status: "failed",
        completedAt: new Date(),
      })
      .where("id", "=", accepted.run!.id)
      .execute();
    await assertReplays();
  });
  it("settles a retry's waiting decision behind an admission still in flight", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "in-flight");
    const s = service(f);
    await s.instance.ensureForPersonal();
    const light = await role(f, base.userId);
    const { occurrence } = await tick(f, base, light.trigger);
    await writeAgentHomeSettings(f.database, {
      backgroundModels: { excludedAccounts: [base.harnessInstance.id] },
    });
    // Admission holds the occurrence until the personal mutation fence is released.
    await holdingRow(f, "syncFence", "personal", async (release) => {
      const admission = wake(f, light.trigger, occurrence.id, "in-flight");
      await lockWaiters(f, 1);
      const retry = s.instance.admissionSelection(occurrence.id, light.anchorThread!);
      await lockWaiters(f, 2);
      release();
      await expect(retry).resolves.toBeUndefined();
      expect((await admission).wasDuplicate).toBe(false);
    });
    expect((await role(f, base.userId)).trigger.waitingReason).toBeNull();
  });
  it("clears a waiting decision that reached the occurrence before admission", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "waiting-first");
    const s = service(f);
    await s.instance.ensureForPersonal();
    const light = await role(f, base.userId);
    const { occurrence } = await tick(f, base, light.trigger);
    await writeAgentHomeSettings(f.database, {
      backgroundModels: { excludedAccounts: [base.harnessInstance.id] },
    });
    await expect(s.instance.admissionSelection(occurrence.id, light.anchorThread!)).rejects.toThrow(
      MANAGED_MEMORY_WAKE_SKIPPED,
    );
    expect((await role(f, base.userId)).trigger.waitingReason).toBe(memoryPassWaitingReason);
    await wake(f, light.trigger, occurrence.id, "waiting-first");
    expect((await role(f, base.userId)).trigger.waitingReason).toBeNull();
  });
  it("holds a pass to the endpoint it resolved until its Run binds", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "endpoint-fence");
    const s = service(f);
    await s.instance.ensureForPersonal();
    const light = await role(f, base.userId);
    const worker = light.anchorThread!;
    const { occurrence } = await tick(f, base, light.trigger);
    const { account: claude, catalog } = await claudeAccount(f, base);
    const moveEndpoint = async (baseUrl: string) => {
      const moved = await f.store.updateHarnessInstance({
        id: claude.id,
        config: {
          baseUrl,
        },
      });
      await f.store.recordHarnessCatalogs({
        environmentId: base.environmentId,
        expectedRevisions: new Map([[moved.id, moved.runtimeRevision]]),
        catalogs: [catalog],
      });
    };
    const chosen = (await s.instance.admissionSelection(occurrence.id, worker))!;
    await moveEndpoint("https://b.example/v1");
    await expect(wake(f, light.trigger, occurrence.id, "changed", chosen)).rejects.toThrow(
      MANAGED_MEMORY_WAKE_SKIPPED,
    );
    expect(
      await f.database
        .selectFrom("threadInputs")
        .select("messageId")
        .where("threadId", "=", worker.id)
        .execute(),
    ).toEqual([]);

    // The next resolution sees the endpoint as it is now, and that one can admit.
    const current = (await s.instance.admissionSelection(occurrence.id, worker))!;
    expect(current.harnessRevision).toBe(chosen.harnessRevision + 1);
    // Admission holds the account, then stops here until the worker's row frees. The
    // change waits behind it, and finds a queued Run that holds the endpoint from then on.
    await holdingRow(f, "threads", worker.id, async (release) => {
      const admission = wake(f, light.trigger, occurrence.id, "current", current);
      await lockWaiters(f, 1);
      const change = moveEndpoint("https://c.example/v1");
      const refused = expect(change).rejects.toMatchObject({
        code: "conflict",
        retryable: true,
      });
      await lockWaiters(f, 2);
      release();
      await refused;
      expect((await admission).run).toMatchObject({
        harnessInstanceId: claude.id,
        status: "queued",
      });
    });
  });
  it("resolves each pass's role when admitted, waits without pausing, and never resumes a pause", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "resolution", {
      light: false,
    });
    const { account: claude, catalog: claudeCatalog } = await claudeAccount(f, base);
    // The remembered model retains the person's explicit options.
    const chatModel = ModelSelectionSchema.parse({
      providerId: "openai",
      modelId: base.thread.modelSelection.modelId,
      options: {},
    });
    await f.database
      .updateTable("threads")
      .set({
        modelSelection: sql`${JSON.stringify(chatModel)}::jsonb`,
      })
      .where("id", "=", base.thread.id)
      .execute();
    const s = service(f);
    const onChanged = vi.fn();
    const instance = new MemoryPassService({
      store: f.store,
      runners: s.runners,
      readAgentInstructions: s.preview,
      onChanged,
      onError: vi.fn(),
    });
    await instance.ensureForPersonal();
    const light = await role(f, base.userId);
    const nightly = await role(f, base.userId, "memory-nightly");
    const exclude = (...excludedAccounts: HarnessInstanceId[]) =>
      writeAgentHomeSettings(f.database, { backgroundModels: { excludedAccounts } });

    // The Trigger's creator, personal owner, is the principal. Light has no remembered
    // fallback: with Claude excluded by them, it waits.
    await exclude(claude.id);
    const lightTick = await tick(f, base, light.trigger);
    await expect(
      instance.admissionSelection(lightTick.occurrence.id, light.anchorThread!),
    ).rejects.toThrow(MANAGED_MEMORY_WAKE_SKIPPED);
    expect(onChanged).toHaveBeenCalledWith();
    expect((await role(f, base.userId)).trigger).toMatchObject({
      status: "active",
      pauseReason: null,
      waitingReason: memoryPassWaitingReason,
    });
    expect(
      (
        await f.triggers.listForOwner({
          reader: personTaskReader,
          ownerId: base.userId,
          systemRole: "memory-light",
        })
      )[0]?.waitingReason,
    ).toBe(memoryPassWaitingReason);

    // The person pauses it; a model becoming usable never resumes it.
    await f.triggers.setStatus({
      actorThreadId: null,
      ownerId: base.userId,
      triggerId: light.trigger.id,
      status: "paused",
    });
    await exclude();
    expect(await instance.admissionSelection(lightTick.occurrence.id, light.anchorThread!)).toEqual(
      {
        harnessInstanceId: claude.id,
        harnessRevision: claude.runtimeRevision,
        modelSelection: expect.objectContaining({
          providerId: "anthropic",
          modelId: "claude-haiku-5-5",
          options: {
            effort: "high",
          },
        }),
      },
    );
    expect((await role(f, base.userId)).trigger).toMatchObject({
      status: "paused",
      pauseReason: null,
      waitingReason: null,
    });
    await expect(
      wake(f, light.trigger, lightTick.occurrence.id, "paused-wake", {
        harnessInstanceId: claude.id,
        harnessRevision: claude.runtimeRevision,
        modelSelection: light.anchorThread!.modelSelection,
      }),
    ).rejects.toThrow(MANAGED_MEMORY_WAKE_SKIPPED);

    // Nightly uses Claude's catalog default at high effort before the remembered choice.
    const nightlyTick = await tick(f, base, nightly.trigger);
    expect(
      await instance.admissionSelection(nightlyTick.occurrence.id, nightly.anchorThread!),
    ).toEqual({
      harnessInstanceId: claude.id,
      harnessRevision: claude.runtimeRevision,
      modelSelection: {
        providerId: "anthropic",
        modelId: "claude-haiku-5-5",
        nativeModelId: "claude-haiku-5-5",
        options: { effort: "high" },
      },
    });
    await exclude(claude.id);
    expect(
      await instance.admissionSelection(nightlyTick.occurrence.id, nightly.anchorThread!),
    ).toEqual({
      harnessInstanceId: base.thread.harnessInstanceId,
      harnessRevision: base.harnessInstance.runtimeRevision,
      modelSelection: chatModel,
    });
    expect((await role(f, base.userId, "memory-nightly")).trigger.waitingReason).toBeNull();
    // the remembered model is an original, never an override: excluding its account drops it.
    await exclude(claude.id, base.thread.harnessInstanceId);
    await expect(
      instance.admissionSelection(nightlyTick.occurrence.id, nightly.anchorThread!),
    ).rejects.toThrow(MANAGED_MEMORY_WAKE_SKIPPED);
    expect((await role(f, base.userId, "memory-nightly")).trigger.waitingReason).toBe(
      memoryPassWaitingReason,
    );
    await exclude();
    // A person's deep list comes before the recommended order and the remembered choice.
    await writeAgentHomeSettings(f.database, {
      backgroundModels: {
        deep: [
          {
            engine: HarnessIdSchema.parse("claude"),
            model: ModelSelectionSchema.shape.modelId.parse("claude-haiku-5-5"),
          },
        ],
      },
    });
    expect(
      await instance.admissionSelection(nightlyTick.occurrence.id, nightly.anchorThread!),
    ).toEqual({
      harnessInstanceId: claude.id,
      harnessRevision: claude.runtimeRevision,
      // Options left out stay out, so the engine's default applies at dispatch.
      modelSelection: {
        providerId: "anthropic",
        modelId: "claude-haiku-5-5",
        nativeModelId: "claude-haiku-5-5",
        options: {},
      },
    });
    // An explicit deep entry matching Chat's remembered model stays ahead of built-in deep defaults.
    await f.store.recordHarnessCatalogs({
      environmentId: base.environmentId,
      expectedRevisions: new Map([[claude.id, claude.runtimeRevision]]),
      catalogs: [
        {
          ...claudeCatalog,
          models: [
            ...claudeCatalog.models.map((model) => ({ ...model, isDefault: false })),
            {
              ...claudeCatalog.models[0]!,
              displayName: "Claude Opus 5.5",
              isDefault: true,
              modelId: ModelSelectionSchema.shape.modelId.parse("claude-opus-5-5"),
              nativeModelId: "claude-opus-5-5",
            },
          ],
        },
      ],
    });
    await f.store.rememberExecutionChoice(base.userId, {
      selection: {
        environmentId: base.environmentId,
        harnessInstanceId: claude.id,
        modelSelection: ModelSelectionSchema.parse({
          providerId: "anthropic",
          modelId: "claude-haiku-5-5",
          options: {},
        }),
      },
    });
    expect(
      await instance.admissionSelection(nightlyTick.occurrence.id, nightly.anchorThread!),
    ).toEqual({
      harnessInstanceId: claude.id,
      harnessRevision: claude.runtimeRevision,
      modelSelection: {
        providerId: "anthropic",
        modelId: "claude-haiku-5-5",
        nativeModelId: "claude-haiku-5-5",
        options: {},
      },
    });
    // A healthy remembered model beats an exhausted deep default instead of running on a spent account.
    await writeAgentHomeSettings(f.database, {});
    await f.store.recordHarnessCatalogs({
      environmentId: base.environmentId,
      expectedRevisions: new Map([[claude.id, claude.runtimeRevision]]),
      catalogs: [
        {
          ...claudeCatalog,
          connections: [
            {
              connectionSlot: "primary",
              label: "Subscription",
              status: "connected",
              usage: {
                limitReached: true,
                observedAt: "2026-11-01T00:00:00.000Z",
                windows: [{ label: "weekly", resetsAt: null, usedPercent: 100 }],
              },
            },
          ],
          models: [
            ...claudeCatalog.models,
            {
              ...claudeCatalog.models[0]!,
              displayName: "Claude Opus 5.5",
              isDefault: false,
              modelId: ModelSelectionSchema.shape.modelId.parse("claude-opus-5-5"),
              nativeModelId: "claude-opus-5-5",
            },
          ],
        },
      ],
    });
    await f.store.rememberExecutionChoice(base.userId, {
      selection: {
        environmentId: base.environmentId,
        harnessInstanceId: base.harnessInstance.id,
        modelSelection: chatModel,
      },
    });
    expect(
      await instance.admissionSelection(nightlyTick.occurrence.id, nightly.anchorThread!),
    ).toEqual({
      harnessInstanceId: base.harnessInstance.id,
      harnessRevision: base.harnessInstance.runtimeRevision,
      modelSelection: chatModel,
    });
    // Settings preview follows a provisioned worker's persisted accessMode, matching admission.
    await f.store.recordHarnessCatalogs({
      environmentId: base.environmentId,
      expectedRevisions: new Map([[claude.id, claude.runtimeRevision]]),
      catalogs: [claudeCatalog],
    });
    await f.database
      .updateTable("threads")
      .set({ accessMode: "approval-required" })
      .where("id", "=", light.anchorThread!.id)
      .execute();
    const fullAccessOnly = {
      ...s.runners,
      identityForEnvironment: () => ({ capabilities: ["background-text-v1"] }),
      harnessAccessModes: () => ["full-access" as const],
    };
    const { readAutomaticModelPreview } = await import("./automatic-models.js");
    const restricted = await readAutomaticModelPreview(
      {
        store: f.store,
        runners: fullAccessOnly as unknown as Parameters<
          typeof readAutomaticModelPreview
        >[0]["runners"],
      },
      base.userId,
    );
    expect(restricted.light).toBeNull();
    expect(restricted.deep?.harnessInstanceId).toBe(claude.id);
    const restrictedService = new MemoryPassService({
      store: f.store,
      runners: fullAccessOnly,
      readAgentInstructions: s.preview,
      onChanged: vi.fn(),
      onError: vi.fn(),
    });
    const restrictedLight = (await role(f, base.userId)).anchorThread!;
    await expect(
      restrictedService.admissionSelection(lightTick.occurrence.id, restrictedLight),
    ).rejects.toThrow(MANAGED_MEMORY_WAKE_SKIPPED);
    expect(
      await restrictedService.admissionSelection(nightlyTick.occurrence.id, nightly.anchorThread!),
    ).toMatchObject({ harnessInstanceId: claude.id });
    await f.database
      .updateTable("threads")
      .set({ accessMode: "full-access" })
      .where("id", "=", light.anchorThread!.id)
      .execute();
    await writeAgentHomeSettings(f.database, {});

    // Memory turned off stays off while models come and go.
    await f.database
      .updateTable("triggers")
      .set({
        pauseReason: "Memory is off at your request.",
        status: "paused",
        nextFireAt: null,
      })
      .where("id", "=", nightly.trigger.id)
      .execute();
    await f.store.recordHarnessCatalogs({
      environmentId: base.environmentId,
      expectedRevisions: new Map([
        [base.harnessInstance.id, base.harnessInstance.runtimeRevision],
        [claude.id, claude.runtimeRevision],
      ]),
      catalogs: [
        { ...claudeCatalog, models: [] },
        {
          ...base.catalog,
          models: [],
        },
      ],
    });
    await expect(
      instance.admissionSelection(nightlyTick.occurrence.id, nightly.anchorThread!),
    ).rejects.toThrow(MANAGED_MEMORY_WAKE_SKIPPED);
    await f.store.recordHarnessCatalogs({
      environmentId: base.environmentId,
      expectedRevisions: new Map([
        [base.harnessInstance.id, base.harnessInstance.runtimeRevision],
        [claude.id, claude.runtimeRevision],
      ]),
      catalogs: [base.catalog, claudeCatalog],
    });
    await instance.admissionSelection(nightlyTick.occurrence.id, nightly.anchorThread!);
    expect((await role(f, base.userId, "memory-nightly")).trigger).toMatchObject({
      status: "paused",
      pauseReason: "Memory is off at your request.",
    });
  });

  it.for([
    ["a missing account", 0, "managed", true],
    ["a missing account on self-host", 0, "local", false],
    ["a model error", 1, "managed", true],
    ["repeated model errors", 2, "managed", true],
    ["a model error on self-host", 1, "local", false],
  ] as const)(
    "starts no quiet light pass on a computer that sleeps for two hours after %s",
    async ([, failures, target, quiet], { storeFixture: f }) => {
      const base = await fixture(f, "managed-retries");
      const s = service(f);
      await s.instance.ensureForPersonal();
      const { trigger: light, anchorThread } = await role(f, base.userId);
      if (failures === 0) {
        const { occurrence } = await tick(f, base, light);
        await writeAgentHomeSettings(f.database, {
          backgroundModels: { excludedAccounts: [base.harnessInstance.id] },
        });
        await expect(s.instance.admissionSelection(occurrence.id, anchorThread!)).rejects.toThrow(
          MANAGED_MEMORY_WAKE_SKIPPED,
        );
      } else {
        for (let attempt = 0; attempt < failures; attempt++) {
          const { occurrence } = await tick(f, base, light);
          const accepted = await wake(f, light, occurrence.id, "failed-" + attempt);
          await finish(f, accepted.run!, "failed");
        }
      }
      await completeRunningTicks(f, base, light);
      const store =
        target === "local" ? f.triggers : new TriggerStore(f.database, { computerSleeps: true });
      const claim = async (at: Date) => {
        await f.database
          .updateTable("triggers")
          .set({ nextFireAt: at })
          .where("id", "=", light.id)
          .execute();
        const result = await store.claimDueSchedules(at);
        expect(result.failures).toEqual([]);
        return result.occurrences.filter((o) => o.triggerId === light.id);
      };
      // The person asked for one more and canceled it before it began: that is no start.
      const person = { actorThreadId: null, ownerId: base.userId, triggerId: light.id };
      await store.enqueueManual(person);
      await store.cancelPendingOccurrences(base.userId, person);
      const now = new Date();
      expect(await claim(now)).toHaveLength(quiet ? 0 : 1);
      if (!quiet) return;
      if (failures === 0) {
        // The Home tries again at a bounded interval even if personal tasks are quiet.
        expect(await claim(new Date(now.getTime() + 2 * 60 * 60 * 1000))).toHaveLength(1);
      } else {
        const task = await f.startRunFixture("new-after-failure");
        await finish(f, task.run, "completed");
        expect(await claim(new Date())).toHaveLength(1);
      }
    },
  );

  it("keeps all unread work through a failed pass and reads it on new activity", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "managed-retry-history");
    await service(f).instance.ensureForPersonal();
    const { trigger: light } = await role(f, base.userId);
    const managed = new TriggerStore(f.database, { computerSleeps: true });
    const baseline = await wake(
      f,
      light,
      (await tick(f, base, light)).occurrence.id,
      "before-errors",
    );
    await finish(f, baseline.run!, "completed");
    await delivered(f, base, base.thread.id, "before-retry");
    const attempt = await wake(f, light, (await tick(f, base, light)).occurrence.id, "failure");
    await finish(f, attempt.run!, "failed");
    await completeRunningTicks(f, base, light);
    const due = async () => {
      const now = new Date();
      await f.database
        .updateTable("triggers")
        .set({ nextFireAt: now })
        .where("id", "=", light.id)
        .execute();
      const result = await managed.claimDueSchedules(now);
      expect(result.failures).toEqual([]);
      return result.occurrences.filter((o) => o.triggerId === light.id);
    };
    expect(await due()).toEqual([]);
    await delivered(f, base, base.thread.id, "after-retry");
    const claims = await due();
    expect(claims).toHaveLength(1);
    const occurrence = claims[0]!;
    await f.store.claimCommand(occurrence.commandId, "retry-dispatch");
    await managed.startExecution({
      commandId: occurrence.commandId,
      runnerBootId: "retry-boot",
      runnerId: base.runnerId,
    });
    const resumed = await wake(f, light, occurrence.id, "after-errors");
    const text = wakeText(resumed).join("\n");
    expect(text).toContain(`Run ${baseline.run!.id}`);
    expect(text).toContain(`taskId ${base.thread.id}, 2 new messages`);
  });

  it("queues a quiet light pass and the nightly pass for when the computer is awake, and wakes it for neither", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "managed-quiet");
    const s = service(f);
    await s.instance.ensureForPersonal();
    const light = (await role(f, base.userId, "memory-light")).trigger;
    const nightly = (await role(f, base.userId, "memory-nightly")).trigger;
    const first = await tick(f, base, light);
    const firstWake = await wake(f, light, first.occurrence.id, "initial-wake");
    await finish(f, firstWake.run!, "completed");
    await completeRunningTicks(f, base, light);
    const managed = new TriggerStore(f.database, { computerSleeps: true });
    const due = (trigger: Trigger, now: Date) =>
      f.database
        .updateTable("triggers")
        .set({ nextFireAt: now })
        .where("id", "=", trigger.id)
        .execute();
    const now = new Date();
    await due(light, now);
    const claims = await Promise.all([
      managed.claimDueSchedules(now),
      managed.claimDueSchedules(now),
    ]);
    expect(claims.flatMap((claim) => claim.failures)).toEqual([]);
    expect(claims.flatMap((claim) => claim.occurrences)).toEqual([]);
    expect(claims.filter((claim) => claim.changed)).toHaveLength(1);
    expect(
      (
        await f.database
          .selectFrom("triggers")
          .select("nextFireAt")
          .where("id", "=", light.id)
          .executeTakeFirstOrThrow()
      ).nextFireAt!.getTime(),
    ).toBeGreaterThan(now.getTime());
    const later = new Date(now.getTime() + 2 * 60 * 60 * 1000);
    await due(light, later);
    await due(nightly, later);
    const check = await managed.claimDueSchedules(later);
    expect(check.failures).toEqual([]);
    expect(check.occurrences.map((occurrence) => occurrence.triggerId).sort()).toEqual(
      [light.id, nightly.id].sort(),
    );
    expect(
      await environmentsToWake(
        f.database,
        check.occurrences.map(({ commandId }) => commandId),
      ),
    ).toEqual([]);
    // Another night asleep queues no second pass behind the first.
    const nextNight = new Date(later.getTime() + 24 * 60 * 60 * 1000);
    await due(nightly, nextNight);
    expect((await managed.claimDueSchedules(nextNight)).occurrences).toEqual([]);
  });

  it.for([true, false])(
    "lets the person run a pass that waits for a sleeping computer (computer sleeps %s)",
    async (sleeps, { storeFixture: f }) => {
      const base = await fixture(f, "run-a-waiting-pass");
      await service(f).instance.ensureForPersonal();
      const nightly = (await role(f, base.userId, "memory-nightly")).trigger;
      const triggers = new TriggerStore(f.database, { computerSleeps: sleeps });
      const queue = async () => {
        const now = new Date(nextTickAt++);
        await f.database
          .updateTable("triggers")
          .set({ nextFireAt: now })
          .where("id", "=", nightly.id)
          .execute();
        const [waiting] = (await triggers.claimDueSchedules(now)).occurrences;
        return waiting!;
      };
      const waiting = await queue();
      expect(await environmentsToWake(f.database, [waiting.commandId])).toEqual([]);
      const run = (idempotencyKey: string) =>
        triggers.enqueueManual({
          actorThreadId: null,
          idempotencyKey,
          ownerId: base.userId,
          triggerId: nightly.id,
        });
      const inProgress = { message: "This automation already has a firing in progress." };
      if (!sleeps) {
        // On a Mac nothing waits for a wake: a queued pass is about to start, as before.
        await expect(run("run-now")).rejects.toMatchObject(inProgress);
        return;
      }
      // The pass that waited is the person's now, and wakes the computer.
      const taken = await run("run-now");
      expect(taken).toMatchObject({
        id: waiting.id,
        commandId: waiting.commandId,
        status: "pending",
        event: { id: waiting.id, payload: null, source: { kind: "manual" } },
      });
      expect(await environmentsToWake(f.database, [taken.commandId])).toEqual([base.environmentId]);
      // Asked again it is the same pass, and theirs is in progress like any other they start.
      expect((await run("run-now")).id).toBe(waiting.id);
      await expect(run("run-again")).rejects.toMatchObject(inProgress);
      const firings = () =>
        f.database
          .selectFrom("triggerOccurrences")
          .select("id")
          .where("triggerId", "=", nightly.id)
          .execute();
      expect(await firings()).toEqual([{ id: waiting.id }]);

      // One already on its way to the computer is not waiting any more.
      await triggers.cancelPendingOccurrences(base.userId, {
        actorThreadId: null,
        triggerId: nightly.id,
      });
      const leaving = await queue();
      await f.store.claimCommand(leaving.commandId, "claim-leaving");
      await expect(run("too-late")).rejects.toMatchObject(inProgress);
    },
  );

  it("wakes the computer for a pass the person ran and all other work, never for a scheduled pass", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "who-wakes");
    await service(f).instance.ensureForPersonal();
    const light = (await role(f, base.userId, "memory-light")).trigger;
    const nightly = (await role(f, base.userId, "memory-nightly")).trigger;
    const wakes = (...commands: CommandId[]) => environmentsToWake(f.database, commands);
    // A scheduled pass's Run waits as its program did, also when its Runner is lost first.
    const scheduled = await wake(
      f,
      light,
      (await tick(f, base, light)).occurrence.id,
      "scheduled-pass",
    );
    expect(await wakes(scheduled.command!.id)).toEqual([]);
    const manual = await f.triggers.enqueueManual({
      actorThreadId: null,
      ownerId: base.userId,
      triggerId: nightly.id,
    });
    expect(await wakes(manual.commandId)).toEqual([base.environmentId]);
    const written = await f.enqueueHumanTrigger({
      content: [{ type: "text", text: "Remember the dinner" }],
      idempotencyKey: "person-writes-to-a-pass",
      requestedBy: base.userId,
      threadId: nightly.anchorThreadId,
    });
    expect(await wakes(written.command!.id)).toEqual([base.environmentId]);
    const ordinary = await f.triggers.create({
      actorThreadId: null,
      anchorThreadId: base.thread.id,
      createdBy: base.userId,
      idempotencyKey: "ordinary-schedule",
      name: "Ordinary",
      script: { interpreter: null, text: "process.exit(0);" },
      source: {
        kind: "schedule",
        schedule: { kind: "cron", expression: "0 3 * * *", timezone: "UTC" },
      },
    });
    const now = new Date();
    await f.database
      .updateTable("triggers")
      .set({ nextFireAt: now })
      .where("id", "=", ordinary.trigger.id)
      .execute();
    const [fired] = (await f.triggers.claimDueSchedules(now)).occurrences.filter(
      ({ triggerId }) => triggerId === ordinary.trigger.id,
    );
    expect(await wakes(fired!.commandId)).toEqual([base.environmentId]);
    const task = await f.enqueueHumanTrigger({
      content: [{ type: "text", text: "Continue" }],
      idempotencyKey: "person-task",
      requestedBy: base.userId,
      threadId: base.thread.id,
    });
    expect(await wakes(task.command!.id)).toEqual([base.environmentId]);
    expect(await wakes(scheduled.command!.id, task.command!.id)).toEqual([base.environmentId]);
  });

  it("dispatches a managed light pass as soon as a private task changes", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "managed-active");
    await service(f).instance.ensureForPersonal();
    const light = (await role(f, base.userId, "memory-light")).trigger;
    const first = await tick(f, base, light);
    const firstWake = await wake(f, light, first.occurrence.id, "first-activity");
    await finish(f, firstWake.run!, "completed");
    await completeRunningTicks(f, base, light);
    const changed = await f.startRunFixture("managed-new");
    await finish(f, changed.run, "completed");
    const now = new Date();
    await f.database
      .updateTable("triggers")
      .set({ nextFireAt: now })
      .where("id", "=", light.id)
      .execute();
    const claim = await new TriggerStore(f.database, {
      computerSleeps: true,
    }).claimDueSchedules(now);
    expect(claim.failures).toEqual([]);
    expect(claim.occurrences.map((o) => o.triggerId)).toContain(light.id);
  });

  it("bypasses the 2-hour quiet skip on manual run_now and returns skipped on quiet scheduled wakes (T13)", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "manual-bypass");
    const s = service(f);
    await s.instance.ensureForPersonal();
    const light = await role(f, base.userId, "memory-light");
    const first = await tick(f, base, light.trigger);
    const firstWake = await wake(f, light.trigger, first.occurrence.id, "first-light");
    await finish(f, firstWake.run!, "completed");

    // Scheduled tick right after completion is quiet and skipped.
    const scheduled = await tick(f, base, light.trigger);
    await expect(
      wake(f, light.trigger, scheduled.occurrence.id, "quiet-scheduled"),
    ).rejects.toThrow(MANAGED_MEMORY_WAKE_SKIPPED);
    await completeRunningTicks(f, base, light.trigger);

    // Manual run_now right after completion bypasses the 2-hour quiet skip.
    const manualOcc = await f.triggers.enqueueManual({
      actorThreadId: null,
      ownerId: base.userId,
      triggerId: light.trigger.id,
    });
    await f.store.claimCommand(manualOcc.commandId, `claim-${manualOcc.id}`);
    const manualBoot = `boot-${manualOcc.id}`;
    await f.triggers.startExecution({
      commandId: manualOcc.commandId,
      runnerBootId: manualBoot,
      runnerId: base.runnerId,
    });
    const manualWake = await wake(f, light.trigger, manualOcc.id, "manual-wake");
    expect(manualWake.run).not.toBeNull();
    expect(wakeText(manualWake).join("\n")).toContain(
      "No new tasks since your last completed pass",
    );
  });

  it("wakes light passes on dismissed questions and person-marked Done, but not on visits or quiet auto-Done", async ({
    storeFixture: f,
  }) => {
    const base = await fixture(f, "wake-signals");
    await service(f).instance.ensureForPersonal();
    const light = (await role(f, base.userId)).trigger;

    // Complete an initial pass so subsequent ticks test quiet vs active wake rules.
    const firstTick = await tick(f, base, light);
    const firstWake = await wake(f, light, firstTick.occurrence.id, "wake-initial");
    await finish(f, firstWake.run!, "completed");

    // Visiting a task alone must NOT wake the light pass.
    await f.store.recordThreadVisit({
      threadId: base.thread.id,
      userId: base.userId,
      visitedAt: new Date(Date.now() + 1_000).toISOString(),
    });
    const visitTick = await tick(f, base, light);
    await expect(wake(f, light, visitTick.occurrence.id, "wake-visit")).rejects.toThrow(
      MANAGED_MEMORY_WAKE_SKIPPED,
    );

    // Quiet auto-Done must NOT wake the light pass either.
    const quietTarget = await f.startRunFixture("wake-quiet-done");
    await finish(f, quietTarget.run, "completed");
    const fourDaysAgo = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    await f.database.updateTable("personalSettings").set({ quietTaskDays: 1 }).execute();
    await f.database
      .updateTable("runs")
      .set({ completedAt: fourDaysAgo })
      .where("threadId", "=", quietTarget.thread.id)
      .execute();
    await f.database
      .updateTable("messages")
      .set({ createdAt: fourDaysAgo })
      .where("threadId", "=", quietTarget.thread.id)
      .execute();
    await f.database
      .updateTable("threadInputs")
      .set({ updatedAt: fourDaysAgo, deliveredAt: fourDaysAgo })
      .where("threadId", "=", quietTarget.thread.id)
      .execute();
    await f.store.recordThreadVisit({
      threadId: quietTarget.thread.id,
      userId: base.userId,
      visitedAt: threeDaysAgo.toISOString(),
    });
    await f.database
      .updateTable("threadVisits")
      .set({ lastVisitedAt: threeDaysAgo, updatedAt: threeDaysAgo })
      .where("threadId", "=", quietTarget.thread.id)
      .execute();
    await f.database
      .updateTable("threads")
      .set({ status: "idle", updatedAt: threeDaysAgo })
      .where("id", "=", quietTarget.thread.id)
      .execute();
    await f.store.setThreadDone({
      done: true,
      quiet: true,
      idempotencyKey: "quiet-done-target",
      requestedBy: base.userId,
      threadId: quietTarget.thread.id,
    });
    const quietThread = await f.store.getThreadForOwner(quietTarget.thread.id, base.userId);
    expect(quietThread?.doneAt).not.toBeNull();
    expect(quietThread?.doneBy).toBe("quiet");
    const quietTick = await tick(f, base, light);
    await expect(wake(f, light, quietTick.occurrence.id, "wake-quiet")).rejects.toThrow(
      MANAGED_MEMORY_WAKE_SKIPPED,
    );

    const oldTime = new Date(Date.now() - 60 * 60 * 1000);

    // Dismissing a person.question on a task MUST wake the light pass even with zero new messages.
    const questionTask = await f.startRunFixture("wake-dismissed-question");
    await f.database
      .updateTable("messages")
      .set({ createdAt: oldTime })
      .where("threadId", "=", questionTask.thread.id)
      .execute();
    await f.database
      .updateTable("threadInputs")
      .set({ updatedAt: oldTime, deliveredAt: oldTime })
      .where("threadId", "=", questionTask.thread.id)
      .execute();
    const created = await f.store.requests.create({
      callId: "wake-q",
      kind: "person.question",
      mode: "durable",
      originatingRunId: questionTask.run.id,
      originatingThreadId: questionTask.thread.id,
      payload: { kind: "person.question" },
      presentation: {
        kind: "form",
        title: "Card payment",
        detail: "Statement due Monday.",
        fields: [
          {
            id: "action",
            prompt: "Check the account?",
            choices: [{ label: "No", value: "no" }],
            custom: true,
            multiSelect: false,
            secret: false,
          },
        ],
      },
      requestedBy: base.userId,
      requiredActor: "requester",
    });
    const revision = (await f.store.requests.revision(created.request.id))!;
    await f.store.requests.answerPersonQuestion({
      expectedRevision: revision,
      requestId: created.request.id,
      resolvedBy: base.userId,
      response: { kind: "external", value: { decision: "declined" } },
    });
    const dismissedTick = await tick(f, base, light);
    const dismissedWake = await wake(f, light, dismissedTick.occurrence.id, "wake-dismissed");
    expect(wakeText(dismissedWake).join("\n")).toContain(
      `taskId ${questionTask.thread.id}, 1 question dismissed by person`,
    );
    await finish(f, dismissedWake.run!, "completed");

    // Marking a task Done as the person MUST wake the light pass and report doneBy person.
    await f.store.setThreadDone({
      done: true,
      idempotencyKey: "wake-person-done",
      requestedBy: base.userId,
      threadId: questionTask.thread.id,
    });
    const doneTick = await tick(f, base, light);
    const doneWake = await wake(f, light, doneTick.occurrence.id, "wake-person-done");
    expect(wakeText(doneWake).join("\n")).toContain(`taskId ${questionTask.thread.id},`);
    expect(wakeText(doneWake).join("\n")).toContain("marked Done by person at");
  });
});
