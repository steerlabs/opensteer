import { randomUUID } from "node:crypto";
import type {
  AuthenticatedSession,
  RequestId,
  ThreadAccessMode,
  TriggerId,
  UserId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  CommandRequestStore,
  TriggerStore,
  commandAdmission,
  commandNotFoundMessage,
} from "@opensteer/database";
import { describeStore, type StoreFixture } from "@opensteer/database/test-support/store";
import type { HostApiServerContext } from "@opensteer/protocol";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import type { AdministrationService } from "../administration/administration-service.js";
import { personActor } from "../commands/actor.js";
import { agentCommandRegistry } from "../commands/agent-door.js";
import { CommandRequestService, type ProposerLineageKey } from "../commands/requests.js";
import type { AgentCaller } from "../mcp/agent-caller.js";
import type { AdministrationToolHandlers } from "../mcp/handlers/administration.js";
import { CommandTools } from "../mcp/handlers/commands.js";
import { TriggerToolHandlers } from "../mcp/handlers/triggers.js";
import { handleTriggerCommand } from "./trigger-routes.js";
import { TriggerService } from "./trigger-service.js";

const script = {
  interpreter: null,
  text: "console.log('ok')",
} as const;

const scriptInput = {
  text: "console.log('ok')",
} as const;

const scheduleSource = {
  kind: "schedule" as const,
  cron: "0 9 * * *",
  timezone: "UTC",
};

describeStore("Track B: automation commands through the one door (brief section 10)", (it) => {
  async function setup(storeFixture: StoreFixture, mode: ThreadAccessMode = "full-access") {
    const f = await storeFixture.startRunFixture(`track-b-${randomUUID().slice(0, 8)}`);
    const { database, store } = storeFixture;
    await database
      .updateTable("runners")
      .set({
        kind: "main",
        capabilities: sql`(select jsonb_agg(distinct value) from jsonb_array_elements_text(capabilities || '["automation-script-v1"]'::jsonb))`,
      } as never)
      .where("id", "=", f.runnerId)
      .execute();
    for (const [table, id] of [
      ["threads", f.threadId],
      ["runs", f.run.id],
    ] as const) {
      await database
        .updateTable(table)
        .set({ accessMode: mode })
        .where("id", "=", id as never)
        .execute();
    }
    const triggerStore = new TriggerStore(database);
    const triggers = new TriggerService({
      onOccurrenceQueued: vi.fn(),
      publicUrl: new URL("https://track-b.opensteer.test"),
      runnerStore: store,
      store: triggerStore,
      threads: store,
    });
    const commandRequests = new CommandRequestService({
      store: new CommandRequestStore(database, store.requests),
      database,
      requests: store.requests,
      homeKind: "mac",
    });
    const handlers = new TriggerToolHandlers(triggers, store, {
      requests: () => commandRequests,
    });
    const commandTools = new CommandTools({
      database,
      registry: agentCommandRegistry({
        administration: {} as AdministrationService,
        automations: handlers,
      }),
      requests: () => commandRequests,
      administration: {} as AdministrationToolHandlers,
      secretDigestKey: Buffer.alloc(32, 0x33),
    });
    const sessionId = `ses_${randomUUID()}`;
    await database
      .insertInto("authSessions")
      .values({
        id: sessionId as never,
        userId: f.userId,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 60 * 60_000),
        absoluteExpiresAt: new Date(Date.now() + 60 * 60_000),
        createdAt: new Date(),
        updatedAt: new Date(),
        lastSeenAt: new Date(),
        deviceLabel: "Owner phone",
        ipAddress: null,
        userAgent: null,
      })
      .execute();
    const session = { id: sessionId, user: { id: f.userId } } as unknown as AuthenticatedSession;
    const context = { session } as unknown as HostApiServerContext;
    const runCaller = {
      kind: "run",
      key: `run:${f.run.id}`,
      userId: f.userId as UserId,
      accessMode: mode,
      claims: { runId: f.run.id, threadId: f.threadId },
      thread: { id: f.threadId, accessMode: mode },
    } as unknown as AgentCaller;
    const approveRequest = async (requestId: RequestId) => {
      const req = await store.requests.get(requestId);
      if (!req?.command) throw new Error(`Missing command Request ${requestId}`);
      const row = await database
        .selectFrom("requests")
        .select("revision")
        .where("id", "=", requestId)
        .executeTakeFirstOrThrow();
      const approved = await commandRequests.approve(
        personActor(context),
        {
          requestId,
          expectedRevision: String(row.revision),
          idempotencyKey: `approve-${requestId}`,
        },
        async (approver, command) =>
          handleTriggerCommand(
            triggers,
            command as never,
            context,
            approver,
            Buffer.alloc(32, 0x33),
          ),
        (proposal) => personActor(context, proposal),
      );
      return approved;
    };
    return {
      f,
      database,
      store,
      triggerStore,
      triggers,
      commandRequests,
      commandTools,
      handlers,
      runCaller,
      context,
      approveRequest,
    };
  }

  it("opens Requests with T4 script-place text for supervised create/update-script/run, allows pause, archive, and cancel now (narrow)", async ({
    storeFixture,
  }) => {
    const { f, database, store, triggerStore, triggers, handlers, runCaller, approveRequest } =
      await setup(storeFixture, "approval-required");

    // 1. Supervised create -> pending Request saying where the script runs (T4), nothing created yet.
    const createResult = await handlers.write({
      caller: runCaller,
      input: {
        taskId: f.threadId,
        name: "Supervised schedule",
        script: scriptInput,
        source: scheduleSource,
      },
      operationKey: "sup-create",
    });
    expect(createResult).toMatchObject({
      status: "pending",
      requestId: expect.any(String),
    });
    expect(
      (await store.requests.get((createResult as { requestId: RequestId }).requestId))?.command
        ?.gives,
    ).toBe("Its script runs on your Mac, as you.");
    expect(
      await database
        .selectFrom("triggers")
        .select("id")
        .where("createdBy", "=", f.userId)
        .execute(),
    ).toEqual([]);

    // Person approves -> automation exists.
    const approvedCreate = await approveRequest(
      (createResult as { requestId: RequestId }).requestId,
    );
    expect(approvedCreate.status).toBe("done");
    const createdTriggers = await database
      .selectFrom("triggers")
      .select(["id", "currentRevisionId", "originConnectionId"])
      .where("createdBy", "=", f.userId)
      .execute();
    expect(createdTriggers).toHaveLength(1);
    const triggerId = createdTriggers[0]!.id as TriggerId;
    const revisionId = createdTriggers[0]!.currentRevisionId!;
    expect(createdTriggers[0]!.originConnectionId).toBeNull();

    // 2. Supervised script update -> pending Request with T4 script-place sentence, revision unchanged.
    const updateResult = await handlers.write({
      caller: runCaller,
      input: {
        automationId: triggerId,
        expectedRevisionId: revisionId,
        script: { text: "console.log('changed')" },
      },
      operationKey: "sup-update-script",
    });
    expect(updateResult).toMatchObject({
      status: "pending",
      requestId: expect.any(String),
    });
    expect(
      (await store.requests.get((updateResult as { requestId: RequestId }).requestId))?.command
        ?.gives,
    ).toBe("Its script runs on your Mac, as you.");
    const afterUpdateAsk = await database
      .selectFrom("triggers")
      .select("currentRevisionId")
      .where("id", "=", triggerId)
      .executeTakeFirstOrThrow();
    expect(afterUpdateAsk.currentRevisionId).toBe(revisionId);

    // 3. Supervised run_now -> pending Request with T4 script-place sentence, no occurrence queued.
    const runResult = await handlers.write({
      caller: runCaller,
      input: {
        automationId: triggerId,
        action: "run_now",
      },
      operationKey: "sup-run-now",
    });
    expect(runResult).toMatchObject({
      status: "pending",
      requestId: expect.any(String),
    });
    expect(
      (await store.requests.get((runResult as { requestId: RequestId }).requestId))?.command?.gives,
    ).toBe("Its script runs on your Mac, as you.");
    expect(
      await database
        .selectFrom("triggerOccurrences")
        .select("id")
        .where("triggerId", "=", triggerId)
        .execute(),
    ).toEqual([]);

    // 4. Queue a firing as the person, then supervised Run cancels (`narrow` -> now), pauses (`narrow` -> now), and archives (T2 `narrow` -> now).
    const occurrence = await triggers.run(f.userId, triggerId, null, null, "person-run");
    const cancelResult = await handlers.write({
      caller: runCaller,
      input: {
        automationId: triggerId,
        action: "cancel_pending",
        occurrenceId: occurrence.id,
      },
      operationKey: "sup-cancel",
    });
    expect(cancelResult).toMatchObject({ canceledOccurrenceIds: [occurrence.id] });

    const pauseResult = await handlers.write({
      caller: runCaller,
      input: {
        automationId: triggerId,
        action: "pause",
      },
      operationKey: "sup-pause",
    });
    expect(pauseResult).toMatchObject({
      trigger: expect.objectContaining({ id: triggerId, status: "paused" }),
    });
    const pausedRow = await triggerStore.getForOwner(triggerId, f.userId, 5);
    expect(pausedRow?.trigger.status).toBe("paused");

    const archiveResult = await handlers.write({
      caller: runCaller,
      input: {
        automationId: triggerId,
        action: "archive",
      },
      operationKey: "sup-archive",
    });
    expect(archiveResult).toMatchObject({
      trigger: expect.objectContaining({ id: triggerId, status: "archived" }),
    });
    const archivedRow = await triggerStore.getForOwner(triggerId, f.userId, 5);
    expect(archivedRow?.trigger.status).toBe("archived");
  });

  it("returns not_found for invisible anchors, asks outside lineage for every caller (T1), and preserves proposing connection lineage on approval", async ({
    storeFixture,
  }) => {
    const { f, database, store, triggers, triggerStore, handlers, runCaller, approveRequest } =
      await setup(storeFixture, "full-access");
    const connections = new AgentConnectionStore(database);

    const makeConnection = async (
      label: string,
      grant:
        | { readonly scope: "everything" }
        | { readonly scope: "selected"; readonly tasks: boolean; readonly resources: readonly [] },
    ) => {
      const record = await connections.create({
        userId: f.userId,
        label,
        clientName: label,
        accessMode: "full-access",
        resource: "https://track-b.opensteer.test/mcp",
        expiresAt: new Date(Date.now() + 60 * 60_000),
        grant,
      });
      await connections.connect(record.id, { accessHash: `hash-${label}-${randomUUID()}` });
      return {
        id: record.id,
        caller: {
          kind: "connection",
          key: `connection:${record.id}`,
          connectionId: record.id,
          userId: f.userId as UserId,
          accessMode: "full-access",
          grant,
        } as unknown as AgentCaller,
      };
    };

    const selected = await makeConnection("Selected agent", {
      scope: "selected",
      tasks: true,
      resources: [],
    });
    const everything = await makeConnection("Everything agent", { scope: "everything" });

    // 1. Selected connection cannot see the person's anchor task -> identical not_found (rule 5).
    await expect(
      handlers.write({
        caller: selected.caller,
        input: {
          taskId: f.threadId,
          name: "Hidden anchor",
          script: scriptInput,
          source: scheduleSource,
        },
        operationKey: "sel-invisible",
      }),
    ).rejects.toMatchObject({ code: "not_found", message: commandNotFoundMessage });

    // 2. Selected connection on its OWN lineage task at full-access -> succeeds now with its lineage.
    const ownTask = await storeFixture.startRunFixture("selected-own-task");
    await database
      .updateTable("threads")
      .set({ accessMode: "full-access", originConnectionId: selected.id, createdBy: f.userId })
      .where("id", "=", ownTask.threadId)
      .execute();
    await database
      .updateTable("runners")
      .set({
        kind: "main",
        capabilities: sql`(select jsonb_agg(distinct value) from jsonb_array_elements_text(capabilities || '["automation-script-v1"]'::jsonb))`,
      } as never)
      .where("id", "=", ownTask.runnerId)
      .execute();
    const ownCreated = (await handlers.write({
      caller: selected.caller,
      input: {
        taskId: ownTask.threadId,
        name: "Own lineage schedule",
        script: scriptInput,
        source: scheduleSource,
      },
      operationKey: "sel-own-create",
    })) as { trigger: { id: TriggerId; currentRevisionId: string; name: string } };
    expect(ownCreated).toMatchObject({
      trigger: expect.objectContaining({ name: "Own lineage schedule" }),
    });
    const ownRow = await database
      .selectFrom("triggers")
      .select(["originConnectionId", "currentRevisionId"])
      .where("id", "=", ownCreated.trigger.id)
      .executeTakeFirstOrThrow();
    expect(ownRow.originConnectionId).toBe(selected.id);

    // 2b. T1: the person's own full-access agent targeting a connected agent's task/automation
    // is outside its own lineage -> asks the person (with T4's script-place sentence).
    const ownAgentOnConnCreate = await handlers.write({
      caller: runCaller,
      input: {
        taskId: ownTask.threadId,
        name: "Own agent on connected task",
        script: scriptInput,
        source: scheduleSource,
      },
      operationKey: "t1-own-on-conn-create",
    });
    expect(ownAgentOnConnCreate).toMatchObject({
      status: "pending",
      requestId: expect.any(String),
    });
    expect(
      (await store.requests.get((ownAgentOnConnCreate as { requestId: RequestId }).requestId))
        ?.command?.gives,
    ).toBe("Its script runs on your Mac, as you.");

    const ownAgentOnConnUpdate = await handlers.write({
      caller: runCaller,
      input: {
        automationId: ownCreated.trigger.id,
        expectedRevisionId: ownRow.currentRevisionId!,
        script: { text: "console.log('edited-across-lineage')" },
      },
      operationKey: "t1-own-on-conn-update",
    });
    expect(ownAgentOnConnUpdate).toMatchObject({
      status: "pending",
      requestId: expect.any(String),
    });

    const ownAgentOnConnRun = await handlers.write({
      caller: runCaller,
      input: {
        automationId: ownCreated.trigger.id,
        action: "run_now",
      },
      operationKey: "t1-own-on-conn-run",
    });
    expect(ownAgentOnConnRun).toMatchObject({
      status: "pending",
      requestId: expect.any(String),
    });

    const nextFireAt = "2040-01-02T08:30:00.000Z";
    const readClock = async () =>
      database
        .selectFrom("triggers")
        .select(["nextFireAt", "originConnectionId", "status"])
        .where("id", "=", ownCreated.trigger.id)
        .executeTakeFirstOrThrow();
    const before = await readClock();
    const change = await handlers.write({
      caller: runCaller,
      input: { automationId: ownCreated.trigger.id, action: "reschedule", nextFireAt },
      operationKey: "t1-own-on-conn-reschedule",
    });
    expect(change).toMatchObject({ status: "pending", requestId: expect.any(String) });
    const { requestId } = change as { requestId: RequestId };
    expect((await store.requests.get(requestId))?.command?.gives).toBe(
      "Its script runs on your Mac, as you.",
    );
    expect(await readClock()).toEqual(before);
    expect((await approveRequest(requestId)).status).toBe("done");
    expect(await readClock()).toEqual({ ...before, nextFireAt: new Date(nextFireAt) });

    // 3. Everything connection targeting the person's task (outside its lineage) -> asks the person!
    const foreignAsk = await handlers.write({
      caller: everything.caller,
      input: {
        taskId: f.threadId,
        name: "Proposed by connected agent",
        script: scriptInput,
        source: scheduleSource,
      },
      operationKey: "ev-foreign-create",
    });
    expect(foreignAsk).toMatchObject({
      status: "pending",
      requestId: expect.any(String),
    });

    // When the person approves, the automation preserves the proposing connection's lineage (T11).
    const approved = await approveRequest((foreignAsk as { requestId: RequestId }).requestId);
    expect(approved.status).toBe("done");
    const createdRow = await database
      .selectFrom("triggers")
      .select(["id", "originConnectionId"])
      .where("name", "=", "Proposed by connected agent")
      .executeTakeFirstOrThrow();
    expect(createdRow.originConnectionId).toBe(everything.id);

    // The automation belongs to the person. Disconnect only the proposer, after approval
    // has committed and before the store starts its own write transaction.
    const personal = await triggers.create(
      {
        anchorThreadId: f.threadId,
        idempotencyKey: "personal-clock",
        name: "Personal schedule",
        ownerId: f.userId,
        script,
        source: {
          kind: "schedule",
          schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
        },
      },
      null,
    );
    const readPersonal = () =>
      database
        .selectFrom("triggers")
        .select("nextFireAt")
        .where("id", "=", personal.trigger.id)
        .executeTakeFirstOrThrow();
    const original = await readPersonal();
    const proposed = await handlers.write({
      caller: everything.caller,
      input: { automationId: personal.trigger.id, action: "reschedule", nextFireAt },
      operationKey: "disconnect-before-reschedule",
    });
    expect(proposed).toMatchObject({ status: "pending" });
    const write = triggerStore.setNextFire.bind(triggerStore);
    let disconnected = false;
    vi.spyOn(triggerStore, "setNextFire").mockImplementationOnce(async (input) => {
      disconnected = await connections.revoke(f.userId, everything.id);
      return write(input);
    });
    const result = await approveRequest((proposed as { requestId: RequestId }).requestId);
    expect(disconnected).toBe(true);
    expect(await readPersonal()).toEqual(original);
    expect(result.status).toBe("failed");
  });

  it("admits a firing (trigger:<occurrenceId>) as its anchor task's live authority", async ({
    storeFixture,
  }) => {
    const { f, database, triggers, handlers } = await setup(storeFixture, "approval-required");

    // Person creates an automation anchored on f.threadId (currently approval-required) and starts a firing.
    const created = await triggers.create(
      {
        anchorThreadId: f.threadId,
        idempotencyKey: "anchor-auto",
        name: "Anchor automation",
        ownerId: f.userId,
        script,
        source: {
          kind: "schedule",
          schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
        },
      },
      null,
    );
    const occurrence = await triggers.run(f.userId, created.trigger.id, null, null, "firing-1");
    await database
      .updateTable("triggerOccurrences")
      .set({ status: "running", startedAt: new Date() })
      .where("id", "=", occurrence.id)
      .execute();
    const programCaller = {
      kind: "program",
      key: `trigger:${occurrence.id}`,
      userId: f.userId as UserId,
      accessMode: "approval-required",
      program: { kind: "trigger", occurrenceId: occurrence.id, triggerId: created.trigger.id },
      anchor: { id: f.threadId, accessMode: "approval-required" },
    } as unknown as AgentCaller;

    // Anchor is approval-required -> firing calling trigger.create asks the person.
    const askCreate = await handlers.write({
      caller: programCaller,
      input: {
        taskId: f.threadId,
        name: "Child from firing while supervised",
        script: scriptInput,
        source: scheduleSource,
      },
      operationKey: "firing-create-sup",
    });
    expect(askCreate).toMatchObject({
      status: "pending",
      requestId: expect.any(String),
    });

    // Upgrade anchor task to full-access -> the SAME firing now creates immediately without asking!
    await database
      .updateTable("threads")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.threadId)
      .execute();
    const nowCreate = await handlers.write({
      caller: programCaller,
      input: {
        taskId: f.threadId,
        name: "Child from firing at full access",
        script: scriptInput,
        source: scheduleSource,
      },
      operationKey: "firing-create-full",
    });
    expect(nowCreate).toMatchObject({
      trigger: expect.objectContaining({ name: "Child from firing at full access" }),
    });

    // Firing pausing its own automation is narrow -> now!
    const paused = await handlers.write({
      caller: programCaller,
      input: {
        automationId: created.trigger.id,
        action: "pause",
      },
      operationKey: "firing-pause-sup",
    });
    expect(paused).toMatchObject({
      trigger: expect.objectContaining({ id: created.trigger.id, status: "paused" }),
    });

    // Once paused, the still-running firing can no longer create automations.
    await expect(
      handlers.write({
        caller: programCaller,
        input: {
          taskId: f.threadId,
          name: "Child from paused firing",
          script: scriptInput,
          source: scheduleSource,
        },
        operationKey: "firing-create-paused",
      }),
    ).rejects.toMatchObject({ code: "not_found", message: commandNotFoundMessage });
    expect(
      await database
        .selectFrom("triggers")
        .select("id")
        .where("name", "=", "Child from paused firing")
        .execute(),
    ).toEqual([]);
  });

  it("refuses a Run's trigger.create after Stop with the same refusal an ended task gets", async ({
    storeFixture,
  }) => {
    const { f, database, store, triggerStore, handlers, runCaller } = await setup(
      storeFixture,
      "full-access",
    );
    await store.enqueueRunnerControl({
      idempotencyKey: `stop-${randomUUID()}`,
      requestedBy: f.userId,
      runId: f.run.id,
      threadId: f.threadId,
      type: "run.interrupt",
    });
    // Still running while its Runner winds it down, but its grant is revoked.
    expect(
      (
        await database
          .selectFrom("runs")
          .select("status")
          .where("id", "=", f.run.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("running");

    // 1. In-flight trigger.create reaching the store after Stop commits.
    const createSource = {
      kind: "schedule" as const,
      schedule: { kind: "cron" as const, expression: "0 9 * * *", timezone: "UTC" },
    };
    const createCommand = {
      type: "trigger.create" as const,
      idempotencyKey: `stopped-create-${randomUUID()}`,
      input: {
        anchorThreadId: f.threadId,
        name: "Created after Stop (in-flight)",
        script,
        source: createSource,
      },
    };
    await expect(
      triggerStore.create({
        actorThreadId: f.threadId,
        anchorThreadId: f.threadId,
        commandIdentity: commandAdmission({
          ownerUserId: f.userId,
          subject: { kind: "binding", bindingId: `run:${f.run.id}` },
          command: createCommand as never,
        }),
        idempotencyKey: createCommand.idempotencyKey,
        name: createCommand.input.name,
        createdBy: f.userId,
        script,
        source: createSource,
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
      message: "Task authority is no longer available",
    });

    // 2. Through the door after Stop.
    await expect(
      handlers.write({
        caller: runCaller,
        input: {
          taskId: f.threadId,
          name: "Created after Stop (door)",
          script: scriptInput,
          source: scheduleSource,
        },
        operationKey: "run-create-stopped",
      }),
    ).rejects.toMatchObject({ code: "not_found", message: commandNotFoundMessage });

    expect(
      await database
        .selectFrom("triggers")
        .select("id")
        .where("name", "in", ["Created after Stop (in-flight)", "Created after Stop (door)"])
        .execute(),
    ).toEqual([]);
  });

  it("runs trigger.status.set (pause) through opensteer_command when held and returns the door's answer otherwise", async ({
    storeFixture,
  }) => {
    const { f, database, store, triggerStore, triggers, commandTools, runCaller } = await setup(
      storeFixture,
      "approval-required",
    );

    const created = await triggers.create(
      {
        anchorThreadId: f.threadId,
        idempotencyKey: "cmd-door-auto",
        name: "Command door automation",
        ownerId: f.userId,
        script,
        source: {
          kind: "schedule",
          schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
        },
      },
      null,
    );

    // 1. Agent with what it needs (pause is narrow -> now) runs trigger.status.set through opensteer_command.
    const paused = await commandTools.opensteer_command({
      caller: runCaller,
      input: {
        command: {
          type: "trigger.status.set",
          triggerId: created.trigger.id,
          status: "paused",
        },
      },
      operationKey: "cmd-door-pause",
    });
    expect(paused).toMatchObject({
      status: "done",
      result: expect.objectContaining({
        trigger: expect.objectContaining({ id: created.trigger.id, status: "paused" }),
      }),
    });
    const pausedRow = await triggerStore.getForOwner(created.trigger.id, f.userId, 5);
    expect(pausedRow?.trigger.status).toBe("paused");

    // 2. Agent lacking Full access gets the door's ask (with T4's script-place sentence) on trigger.run.
    const askedRun = await commandTools.opensteer_command({
      caller: runCaller,
      input: {
        command: {
          type: "trigger.run",
          triggerId: created.trigger.id,
        },
      },
      operationKey: "cmd-door-run-ask",
    });
    expect(askedRun).toMatchObject({
      status: "pending",
      requestId: expect.any(String),
    });
    expect(
      (await store.requests.get((askedRun as { requestId: RequestId }).requestId))?.command?.gives,
    ).toBe("Its script runs on your Mac, as you.");
    expect(
      await database
        .selectFrom("triggerOccurrences")
        .select("id")
        .where("triggerId", "=", created.trigger.id)
        .execute(),
    ).toEqual([]);

    // 3. Connected agent outside its grant gets the door's identical not_found.
    const connections = new AgentConnectionStore(database);
    const record = await connections.create({
      userId: f.userId,
      label: "Selected outside automation",
      clientName: "Selected outside automation",
      accessMode: "full-access",
      resource: "https://track-b.opensteer.test/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    await connections.connect(record.id, { accessHash: `hash-cmd-door-${randomUUID()}` });
    const outsideCaller = {
      kind: "connection",
      key: `connection:${record.id}`,
      connectionId: record.id,
      userId: f.userId as UserId,
      accessMode: "full-access",
      grant: { scope: "selected", tasks: true, resources: [] },
    } as unknown as AgentCaller;

    await expect(
      commandTools.opensteer_command({
        caller: outsideCaller,
        input: {
          command: {
            type: "trigger.status.set",
            triggerId: created.trigger.id,
            status: "paused",
          },
        },
        operationKey: "cmd-door-outside",
      }),
    ).rejects.toMatchObject({ code: "not_found", message: commandNotFoundMessage });
  });

  it("shows the owner-authority sentence only when a connected agent changes, runs, reschedules, or activates the person's automation", async ({
    storeFixture,
  }) => {
    const {
      f,
      database,
      store,
      triggerStore,
      triggers,
      commandRequests,
      handlers,
      approveRequest,
    } = await setup(storeFixture, "approval-required");
    const connections = new AgentConnectionStore(database);
    const makeConnection = async (label: string, accessMode: ThreadAccessMode) => {
      const record = await connections.create({
        userId: f.userId,
        label,
        clientName: label,
        accessMode,
        resource: "https://track-b.opensteer.test/mcp",
        expiresAt: new Date(Date.now() + 60 * 60_000),
        grant: { scope: "everything" },
      });
      await connections.connect(record.id, { accessHash: `hash-${label}-${randomUUID()}` });
      return {
        id: record.id,
        grantRevision: record.grantRevision,
        caller: {
          kind: "connection",
          key: `connection:${record.id}`,
          connectionId: record.id,
          userId: f.userId as UserId,
          accessMode,
          grant: { scope: "everything" as const },
        } as unknown as AgentCaller,
      };
    };

    const conn = await makeConnection("Everything agent", "full-access");

    // Person's automation (originConnectionId === null).
    const personal = await triggers.create(
      {
        anchorThreadId: f.threadId,
        idempotencyKey: "person-auto-words",
        name: "Personal automation",
        ownerId: f.userId,
        script,
        source: {
          kind: "schedule",
          schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
        },
      },
      null,
    );
    const personalId = personal.trigger.id;
    let personalRev = personal.trigger.currentRevisionId!;

    // Connected agent's own automation (originConnectionId === conn.id).
    const ownTask = await storeFixture.startRunFixture("conn-own-auto-task");
    await database
      .updateTable("threads")
      .set({ accessMode: "full-access", originConnectionId: conn.id, createdBy: f.userId })
      .where("id", "=", ownTask.threadId)
      .execute();
    await database
      .updateTable("runners")
      .set({
        kind: "main",
        capabilities: sql`(select jsonb_agg(distinct value) from jsonb_array_elements_text(capabilities || '["automation-script-v1"]'::jsonb))`,
      } as never)
      .where("id", "=", ownTask.runnerId)
      .execute();
    const ownCreated = (await handlers.write({
      caller: conn.caller,
      input: {
        taskId: ownTask.threadId,
        name: "Agent own automation",
        script: scriptInput,
        source: scheduleSource,
      },
      operationKey: "conn-own-auto-create",
    })) as { trigger: { id: TriggerId } };
    const ownId = ownCreated.trigger.id;

    // Lower conn to approval-required so renames on personal and script/run on own also ask.
    await database
      .updateTable("agentConnections")
      .set({ accessMode: "approval-required" })
      .where("id", "=", conn.id)
      .execute();
    const connSupervised = {
      ...conn.caller,
      accessMode: "approval-required",
    } as unknown as AgentCaller;

    const askGives = async (
      result: unknown,
      action: "approve" | "withdraw",
      proposerConnId: string,
    ) => {
      expect(result).toMatchObject({ status: "pending", requestId: expect.any(String) });
      const requestId = (result as { requestId: RequestId }).requestId;
      const gives = (await store.requests.get(requestId))?.command?.gives ?? null;
      if (action === "approve") {
        expect((await approveRequest(requestId)).status).toBe("done");
      } else {
        await commandRequests.withdraw({
          ownerUserId: f.userId,
          requestId,
          proposerKey: `connection:${proposerConnId}` as ProposerLineageKey,
        });
      }
      return gives;
    };
    const latestRevision = async (triggerId: TriggerId) =>
      (
        await database
          .selectFrom("triggers")
          .select("currentRevisionId")
          .where("id", "=", triggerId)
          .executeTakeFirstOrThrow()
      ).currentRevisionId!;

    // 1. Connected agent changing script on the person's automation: sentence behind script place,
    // and approving the card succeeds without mistaking face 1 for face 0 (rename).
    expect(
      await askGives(
        await handlers.write({
          caller: connSupervised,
          input: {
            automationId: personalId,
            expectedRevisionId: personalRev,
            script: { text: "console.log('edited-by-conn')" },
          },
          operationKey: "conn-personal-update-script",
        }),
        "approve",
        conn.id,
      ),
    ).toBe("Its script runs on your Mac, as you. It will still use your access.");
    personalRev = await latestRevision(personalId);

    // 2. Changing schedule/source without script also carries the sentence and approves cleanly.
    expect(
      await askGives(
        await handlers.write({
          caller: connSupervised,
          input: {
            automationId: personalId,
            expectedRevisionId: personalRev,
            source: { kind: "schedule", cron: "0 10 * * *", timezone: "UTC" },
          },
          operationKey: "conn-personal-update-source",
        }),
        "approve",
        conn.id,
      ),
    ).toBe("Its script runs on your Mac, as you. It will still use your access.");
    personalRev = await latestRevision(personalId);

    // 3. Script edit on a personal automation with secrets puts the authority sentence last.
    await database
      .updateTable("triggers")
      .set({ secretNames: sql`'["API_KEY"]'::jsonb` as never })
      .where("id", "=", personalId)
      .execute();
    expect(
      await askGives(
        await handlers.write({
          caller: connSupervised,
          input: {
            automationId: personalId,
            expectedRevisionId: personalRev,
            script: { text: "console.log('with-secret')" },
          },
          operationKey: "conn-personal-update-secret-script",
        }),
        "approve",
        conn.id,
      ),
    ).toBe(
      "Its script runs on your Mac, as you. The new script receives this automation's 1 secret. It will still use your access.",
    );
    personalRev = await latestRevision(personalId);

    // 4. A mere rename shows no sentence.
    expect(
      await askGives(
        await handlers.write({
          caller: connSupervised,
          input: {
            automationId: personalId,
            expectedRevisionId: personalRev,
            name: "Renamed personal automation",
          },
          operationKey: "conn-personal-rename",
        }),
        "approve",
        conn.id,
      ),
    ).toBeNull();

    // 5. Starting (trigger.run) and rescheduling (trigger.reschedule) the person's automation.
    expect(
      await askGives(
        await handlers.write({
          caller: connSupervised,
          input: { automationId: personalId, action: "run_now" },
          operationKey: "conn-personal-run",
        }),
        "withdraw",
        conn.id,
      ),
    ).toBe("Its script runs on your Mac, as you. It will still use your access.");

    expect(
      await askGives(
        await handlers.write({
          caller: connSupervised,
          input: {
            automationId: personalId,
            action: "reschedule",
            nextFireAt: "2040-01-03T08:30:00.000Z",
          },
          operationKey: "conn-personal-reschedule",
        }),
        "withdraw",
        conn.id,
      ),
    ).toBe("Its script runs on your Mac, as you. It will still use your access.");

    // 6. Pausing shows no sentence; switching back on (active) shows the sentence alone.
    expect(
      await askGives(
        await handlers.write({
          caller: connSupervised,
          input: { automationId: personalId, action: "pause" },
          operationKey: "conn-personal-pause",
        }),
        "approve",
        conn.id,
      ),
    ).toBeNull();
    expect((await triggerStore.getForOwner(personalId, f.userId, 5))?.trigger.status).toBe(
      "paused",
    );

    expect(
      await askGives(
        await handlers.write({
          caller: connSupervised,
          input: { automationId: personalId, action: "resume" },
          operationKey: "conn-personal-resume",
        }),
        "approve",
        conn.id,
      ),
    ).toBe("It will still use your access.");
    expect((await triggerStore.getForOwner(personalId, f.userId, 5))?.trigger.status).toBe(
      "active",
    );

    // 7. Connected agent's own automation (originConnectionId !== null): never shows the sentence.
    expect(
      await askGives(
        await handlers.write({
          caller: connSupervised,
          input: {
            automationId: ownId,
            expectedRevisionId: await latestRevision(ownId),
            script: { text: "console.log('own-edited')" },
          },
          operationKey: "conn-own-update-script",
        }),
        "approve",
        conn.id,
      ),
    ).toBe("Its script runs on your Mac, as you.");

    expect(
      await askGives(
        await handlers.write({
          caller: connSupervised,
          input: { automationId: ownId, action: "run_now" },
          operationKey: "conn-own-run",
        }),
        "withdraw",
        conn.id,
      ),
    ).toBe("Its script runs on your Mac, as you.");

    const connProposer = {
      kind: "connection" as const,
      name: "Everything agent",
      taskTitle: null,
      key: `connection:${conn.id}` as ProposerLineageKey,
      connectionId: conn.id,
      grantRevision: conn.grantRevision,
    };
    expect(
      await askGives(
        await commandRequests.propose({
          ownerUserId: f.userId,
          command: {
            type: "trigger.reschedule",
            idempotencyKey: "conn-own-reschedule",
            triggerId: ownId,
            nextFireAt: "2040-01-04T08:30:00.000Z",
          },
          ask: { status: "ask", reason: "mode" },
          face: 0,
          proposer: connProposer,
          proposerCallerKey: `connection:${conn.id}`,
          origin: { connectionId: conn.id },
          callKey: "conn-own-reschedule",
        }),
        "withdraw",
        conn.id,
      ),
    ).toBe("Its script runs on your Mac, as you.");

    await triggers.setStatus(f.userId, { triggerId: ownId, status: "paused" }, null);
    expect(
      await askGives(
        await commandRequests.propose({
          ownerUserId: f.userId,
          command: {
            type: "trigger.status.set",
            idempotencyKey: "conn-own-resume",
            triggerId: ownId,
            status: "active",
          },
          ask: { status: "ask", reason: "mode" },
          face: 2,
          proposer: connProposer,
          proposerCallerKey: `connection:${conn.id}`,
          origin: { connectionId: conn.id },
          callKey: "conn-own-resume",
        }),
        "withdraw",
        conn.id,
      ),
    ).toBeNull();
  });
});
