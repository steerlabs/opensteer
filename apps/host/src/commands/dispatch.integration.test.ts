import { randomUUID } from "node:crypto";
import {
  DeviceIdSchema,
  workOwnerKey,
  type AgentGrant,
  type ThreadId,
  type TriggerOccurrenceId,
  type UserId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  CommandRequestStore,
  TriggerStore,
  TabStore,
  admitCommand,
  admitExecution,
  commandAdmission,
  commandUnavailable,
  commandNotFoundMessage,
  commandSubject,
  configurePluginSchedule,
  ensureMainComputerRow,
  homeWaitingReason,
  proposalSubject,
  recordLeaseRenewed,
  sealMainComputer,
  standingSubject,
  stillReaches,
  unsealMainComputer,
  type CommandStoredFace,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { describeStore, type StoreFixture } from "@opensteer/database/test-support/store";
import {
  retiredCommand,
  retiredCommandNames,
  retiredToolNames,
  type HostApiCommand,
} from "@opensteer/protocol";
import { commandTable, type CommandRow, type CommandType } from "@opensteer/protocol/command-table";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import type { AgentCaller, ProgramCaller } from "../mcp/agent-caller.js";
import { agentCommandDoor } from "./agent-door.js";
import { firingCallerOf, runCallerOf } from "./door-callers.test-support.js";
import {
  agentCommandAdmission,
  agentCommandReadmission,
  agentCommandScope,
  agentPluginBindingWidens,
  dispatchCommand,
  isCommandAuthority,
  type CommandAuthority,
} from "./dispatch.js";
import type { CommandRegistry } from "./registry.js";
import { CommandRequestService, proposedCommand, type ProposerLineageKey } from "./requests.js";
import {
  authorizeTabActor,
  authorizeTabTarget,
  canReadTab,
  tabComputer,
  tabReadAuthority,
} from "../tabs/tab-authority.js";
import { TabService } from "../tabs/tab-service.js";
import { sampleCommand } from "@opensteer/protocol/test-support/command-samples";

const types = Object.keys(commandTable) as CommandType[];

/** A command of each type as an agent would send it: its schema's shape, no secret in it. */
function sample(type: CommandType, _threadId: string): HostApiCommand {
  return {
    ...proposedCommand(commandTable[type] as CommandRow, sampleCommand(type).command),
    idempotencyKey: randomUUID(),
  } as unknown as HostApiCommand;
}

function spyRegistry() {
  const calls: CommandType[] = [];
  const registry = Object.fromEntries(
    types.map((type) => [
      type,
      {
        accepts: "person",
        run: vi.fn(async () => {
          calls.push(type);
          return { type } as never;
        }),
      },
    ]),
  ) as unknown as CommandRegistry;
  return { registry, calls };
}

describeStore("the door with the Home's own admission", (it) => {
  // Every command there is, for one caller at a time: each has the test's whole time to itself.
  it.for([
    "a task's Run",
    "an automation's program",
    "a connection to everything",
    "a connection to tasks",
  ] as const)(
    "never runs a person's handler for %s, and answers exactly what admitCommand does",
    async (who, { storeFixture }) => {
      const f = await storeFixture.startRunFixture(`door-${randomUUID().slice(0, 8)}`);
      const { database } = storeFixture;
      const connections = new AgentConnectionStore(database);
      const connect = async (grant: AgentGrant) => {
        const connection = await connections.create({
          userId: f.userId,
          label: "Agent",
          clientName: "Agent",
          accessMode: "full-access",
          resource: "http://localhost/mcp",
          expiresAt: new Date(Date.now() + 60_000),
          grant,
        });
        await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
        return connection;
      };
      await database
        .updateTable("threads")
        .set({ accessMode: "full-access" })
        .where("id", "=", f.threadId)
        .execute();
      await database
        .updateTable("runs")
        .set({ accessMode: "full-access" })
        .where("id", "=", f.run.id)
        .execute();
      const everything = await connect({ scope: "everything" });
      const selected = await connect({ scope: "selected", tasks: true, resources: [] });
      const occurrence = await storeFixture.startTriggerOccurrence(f, `door-${randomUUID()}`);
      const grants = new Map<string, AgentGrant>([
        [`connection:${everything.id}`, { scope: "everything" }],
        [`connection:${selected.id}`, { scope: "selected", tasks: true, resources: [] }],
      ]);
      const caller = (key: string, kind: AgentCaller["kind"]): AgentCaller =>
        ({
          kind,
          key,
          userId: f.userId as UserId,
          accessMode: "full-access",
          ...(grants.has(key) ? { grant: grants.get(key), connectionId: key.slice(11) } : {}),
        }) as AgentCaller;
      const agent = {
        "a task's Run": caller(`run:${f.run.id}`, "run"),
        "an automation's program": caller(`trigger:${occurrence.event.id}`, "program"),
        "a connection to everything": caller(`connection:${everything.id}`, "connection"),
        "a connection to tasks": caller(`connection:${selected.id}`, "connection"),
      }[who];
      const { registry, calls } = spyRegistry();
      const door = {
        registry,
        admit: agentCommandAdmission(database),
        scope: agentCommandScope(database),
        pluginBindingWidens: agentPluginBindingWidens(database),
        secretDigestKey: Buffer.alloc(32, 0x33),
      };
      // The caller's commands at once: the Home's pool runs them side by side.
      await Promise.all(
        types.map(async (type) => {
          const command = sample(type, f.threadId);
          const { answer } = await admitCommand(database, {
            ownerUserId: f.userId,
            subject: commandSubject(agent.key),
            command: command as never,
          });
          const holder = await door.scope(agent);
          if (holder === "gone") throw new Error("Expected a live caller");
          const unavailable = commandUnavailable(type, holder);
          const outcome = dispatchCommand(agent, command, door);
          if (unavailable)
            await expect(outcome, `${agent.key} ${type}`).rejects.toMatchObject({
              code: "forbidden",
              reason:
                type === "backup.run" || type === "connection.authorize"
                  ? "person-only"
                  : type === "harness.rename"
                    ? "selected-grant"
                    : unavailable,
            });
          else if (!sampleCommand(type).valid)
            await expect(outcome, `${agent.key} ${type}`).rejects.toMatchObject({
              code: "bad_request",
            });
          else if (answer === "not_found")
            await expect(outcome, `${agent.key} ${type}`).rejects.toMatchObject({
              code: "not_found",
              message: "That item is unavailable.",
            });
          else if (answer === "now")
            // Run at once, by a handler written for agents: here there is none, and the door never
            // falls back to the person's.
            await expect(outcome, `${agent.key} ${type}`).rejects.toMatchObject({
              code: "internal",
              message: `No agent handler for ${type}`,
            });
          else
            await expect(outcome, `${agent.key} ${type}`).resolves.toMatchObject({ status: "ask" });
        }),
      );
      expect(calls).toEqual([]);
    },
  );

  it("points an agent's answer to a Request the person has at that Request (D6)", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture(`door-ask-${randomUUID().slice(0, 8)}`);
    const { database } = storeFixture;
    const { request } = await storeFixture.store.requests.create({
      callId: `door-ask-${randomUUID()}`,
      kind: "person.question",
      mode: "durable",
      originatingRunId: f.run.id,
      originatingThreadId: f.threadId,
      payload: { kind: "person.question" },
      presentation: {
        kind: "form",
        title: "Which one?",
        fields: [{ id: "a", prompt: "Which?", custom: true, multiSelect: false, secret: false }],
      },
      requestedBy: f.userId,
      requiredActor: "requester",
    } as never);
    const run = {
      kind: "run",
      key: `run:${f.run.id}`,
      userId: f.userId,
      accessMode: "full-access",
    } as unknown as AgentCaller;
    const { registry } = spyRegistry();
    const opened: string[] = [];
    const door = {
      registry,
      admit: agentCommandAdmission(database),
      scope: agentCommandScope(database),
      secretDigestKey: Buffer.alloc(32, 0x33),
      propose: async () => {
        opened.push("opened");
        return {
          status: "pending" as const,
          requestId: "req_new" as never,
          existing: false,
          onPending: "hold" as const,
          waitingFor: "approval" as const,
        };
      },
    };
    await expect(
      dispatchCommand(
        run,
        {
          type: "request.respond",
          idempotencyKey: randomUUID(),
          requestId: request.id,
          response: { kind: "form", answers: { a: ["This one"] } },
        } as unknown as HostApiCommand,
        door,
      ),
    ).resolves.toMatchObject({ status: "pending", requestId: request.id, existing: true });
    expect(opened).toEqual([]);
  });

  it("runs a handler written for agents with an authority the store admits again", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture(`door-any-${randomUUID().slice(0, 8)}`);
    const { database } = storeFixture;
    await database
      .updateTable("threads")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.threadId)
      .execute();
    await database
      .updateTable("runs")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.run.id)
      .execute();
    const { registry } = spyRegistry();
    const seen: CommandAuthority[] = [];
    const any = {
      accepts: "any" as const,
      run: async (_actor: unknown, command: HostApiCommand, on: { authority: unknown }) => {
        if (isCommandAuthority(on.authority)) seen.push(on.authority);
        return { type: command.type } as never;
      },
    };
    const door = {
      registry: { ...registry, "machine.rename": any } as unknown as CommandRegistry,
      admit: agentCommandAdmission(database),
      scope: agentCommandScope(database),
      secretDigestKey: Buffer.alloc(32, 0x33),
    };
    const run = {
      kind: "run",
      key: `run:${f.run.id}`,
      userId: f.userId,
      accessMode: "full-access",
    } as unknown as AgentCaller;
    const command = sample("machine.rename", f.threadId);
    await expect(dispatchCommand(run, command, door)).resolves.toEqual({
      status: "done",
      output: { type: "machine.rename" },
    });
    expect(seen).toHaveLength(1);
    // The identity it carries is admitted again where the store commits, inside its transaction.
    await database.transaction().execute(async (transaction) => {
      await seen[0]!.identity.admit!(transaction);
    });
    await database
      .updateTable("runs")
      .set({ status: "completed", completedAt: new Date() })
      .where("id", "=", f.run.id)
      .execute();
    await expect(
      database.transaction().execute((transaction) => seen[0]!.identity.admit!(transaction)),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("changes nothing for an agent while the Home is sealed for a move, and again once unsealed", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture(`door-sealed-${randomUUID().slice(0, 8)}`);
    const { database } = storeFixture;
    await database
      .updateTable("threads")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.threadId)
      .execute();
    await database
      .updateTable("runs")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.run.id)
      .execute();
    const { registry } = spyRegistry();
    let ran = 0;
    const any = {
      accepts: "any" as const,
      run: async (_actor: unknown, command: HostApiCommand) => {
        ran += 1;
        return { type: command.type } as never;
      },
    };
    const door = {
      registry: { ...registry, "machine.rename": any } as unknown as CommandRegistry,
      admit: agentCommandAdmission(database),
      scope: agentCommandScope(database),
      readmit: agentCommandReadmission(),
      secretDigestKey: Buffer.alloc(32, 0x33),
    };
    const run = {
      kind: "run",
      key: `run:${f.run.id}`,
      userId: f.userId,
      accessMode: "full-access",
    } as unknown as AgentCaller;
    await ensureMainComputerRow(database);
    await recordLeaseRenewed(database, {
      leaseUntil: new Date(Date.now() + 3_600_000),
      renewedAt: new Date(),
    });
    await sealMainComputer(database, { transferId: "trf_door", at: new Date() });
    await expect(
      dispatchCommand(run, sample("machine.rename", f.threadId), door),
    ).rejects.toMatchObject({ code: "conflict", reason: homeWaitingReason, retryable: true });
    expect(ran).toBe(0);
    await unsealMainComputer(database, "trf_door");
    await expect(
      dispatchCommand(run, sample("machine.rename", f.threadId), door),
    ).resolves.toMatchObject({ status: "done" });
    expect(ran).toBe(1);
  });

  const endedRefusal = {
    code: "forbidden",
    message: "Task authority is no longer available",
  } as const;

  async function fullAccess(
    storeFixture: StoreFixture,
    f: { readonly threadId: ThreadId; readonly runId: import("@opensteer/core").RunId },
  ) {
    await storeFixture.database
      .updateTable("threads")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.threadId)
      .execute();
    await storeFixture.database
      .updateTable("runs")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.runId)
      .execute();
  }

  /**
   * A Run's command in flight when the person presses Stop. Stop takes the Run's tools away at
   * once (its grant), while the Run itself stays `running` until its Runner winds it down.
   */
  async function stoppedInFlight(storeFixture: StoreFixture, suffix: string) {
    const f = await storeFixture.startRunFixture(`${suffix}-${randomUUID().slice(0, 8)}`);
    const { database, store } = storeFixture;
    await fullAccess(storeFixture, f);
    const caller = runCallerOf(f);
    await store.assertActiveGrant(caller.claims);
    const stop = async () => {
      await store.enqueueRunnerControl({
        idempotencyKey: `stop-${randomUUID()}`,
        requestedBy: f.userId,
        runId: f.runId,
        threadId: f.threadId,
        type: "run.interrupt",
      });
      // The window: the Run still runs, its tools have ended.
      const { status } = await database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", f.runId)
        .executeTakeFirstOrThrow();
      expect(status).toBe("running");
      await expect(store.assertActiveGrant(caller.claims)).rejects.toMatchObject({
        code: "forbidden",
        message: "Run tool authority has ended",
      });
    };
    const title = async () =>
      (
        await database
          .selectFrom("threads")
          .select("title")
          .where("id", "=", f.threadId)
          .executeTakeFirstOrThrow()
      ).title;
    return { f, database, caller, stop, title };
  }

  /** A handler that, while the command is in flight, lets `during` happen, then writes. */
  function writesAfter(
    database: StoreFixture["database"],
    threadId: ThreadId,
    title: string,
    during: () => Promise<void>,
  ) {
    return {
      accepts: "any" as const,
      run: async (
        _actor: unknown,
        command: HostApiCommand,
        on: { authority: CommandAuthority | null },
      ) => {
        await during();
        await commitPersonalMutation(database, async (transaction) => {
          await on.authority!.identity.admit!(transaction);
          await transaction
            .updateTable("threads")
            .set({ title })
            .where("id", "=", threadId)
            .execute();
        });
        return { type: command.type } as never;
      },
    };
  }

  /** Waits until another transaction waits on a row lock. */
  async function waitsOnLock(database: StoreFixture["database"]) {
    await vi.waitFor(
      async () => {
        const { rows } = await sql<{ waiting: boolean }>`
          select exists (
            select 1 from pg_stat_activity
            where datname = current_database()
              and wait_event_type = 'Lock'
              and state = 'active'
          ) as waiting
        `.execute(database);
        expect(rows[0]?.waiting).toBe(true);
      },
      { timeout: 10_000, interval: 25 },
    );
  }

  it("refuses a Run's administration command after Stop with the same refusal an ended task gets", async ({
    storeFixture,
  }) => {
    const { database, caller, stop, title, f } = await stoppedInFlight(storeFixture, "door-stop");
    const before = await title();
    const door = agentCommandDoor({
      database,
      registry: {
        ...spyRegistry().registry,
        "machine.rename": writesAfter(database, f.threadId, "Written after Stop", stop),
      } as unknown as CommandRegistry,
      secretDigestKey: Buffer.alloc(32, 0x33),
    });
    await expect(
      dispatchCommand(caller, sample("machine.rename", f.threadId), door),
    ).rejects.toMatchObject(endedRefusal);
    expect(await title()).toBe(before);
  });

  it("refuses an outside effect's readmit after Stop and records no attempt", async ({
    storeFixture,
  }) => {
    const { database, caller, stop, f } = await stoppedInFlight(storeFixture, "door-outside");
    let ran = false;
    const base = agentCommandDoor({
      database,
      registry: {
        ...spyRegistry().registry,
        "tab.open": {
          accepts: "any" as const,
          record: true,
          run: async (_actor: unknown, command: HostApiCommand) => {
            ran = true;
            return { type: command.type } as never;
          },
        },
      } as unknown as CommandRegistry,
      secretDigestKey: Buffer.alloc(32, 0x33),
    });
    const door: typeof base = {
      ...base,
      admit: async (...args) => {
        const admission = await base.admit(...args);
        await stop();
        return admission;
      },
    };
    await expect(
      dispatchCommand(caller, sample("tab.open", f.threadId), door),
    ).rejects.toMatchObject(endedRefusal);
    expect(ran).toBe(false);
    const attempts = await database
      .selectFrom("commandAttempts")
      .select("id")
      .where("callerKey", "=", caller.key)
      .execute();
    expect(attempts).toEqual([]);
  });

  it("keeps human approval on narrowing changes even after Stop", async ({ storeFixture }) => {
    const { f, database, stop } = await stoppedInFlight(storeFixture, "door-faces");
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
    const request = async (kind: string, hint: string) =>
      (
        await storeFixture.store.requests.create({
          callId: `door-faces-${randomUUID()}`,
          kind,
          mode: kind === "harness.input" ? "live" : "durable",
          originatingRunId: f.run.id,
          originatingThreadId: f.threadId,
          payload: { kind },
          presentation: {
            kind: "choice",
            title: "Go on?",
            options: [{ id: "it", label: "It", hint }],
          },
          requestedBy: f.userId,
          requiredActor: "requester",
        } as never)
      ).request.id;
    const answered = await request("harness.input", "allow-once");
    const declined = await request("person.question", "reject-once");
    const pluginId = `plg_${randomUUID()}`;
    const now = new Date();
    await database.transaction().execute(async (transaction) => {
      await transaction
        .insertInto("plugins")
        .values({
          id: pluginId,
          ownerId: f.userId,
          source: { kind: "app", computerId: f.runnerId },
          namespace: null,
          description: null,
          activeVersion: 1,
          activeVersionBase: null,
          originConnectionId: null,
          name: "Door faces",
          createdAt: now,
          updatedAt: now,
          threadId: null,
          runId: null,
          creationKey: null,
          latestVersion: 1,
        } as never)
        .execute();
      await transaction
        .insertInto("pluginVersions")
        .values({
          pluginId,
          version: 1,
          pages: { sha256: "0".repeat(64), sizeBytes: 10 },
          pageSource: "pages",
          server: null,
          sandbox: null,
          packageDigest: null,
          packageFormat: null,
          packageManifest: null,
          createdByRun: null,
          publishCallerKey: null,
          publishKey: null,
          createdAt: now,
        } as never)
        .execute();
    });
    const key = () => randomUUID();
    const told = {
      "thread.access.update": {
        type: "thread.access.update",
        threadId: f.threadId,
        accessMode: "full-access",
        idempotencyKey: key(),
      },
      "machine.access.update": { ...sample("machine.access.update", f.threadId) },
      "connection.update": {
        type: "connection.update",
        connectionId: connection.id,
        expectedRevision: 1,
        idempotencyKey: key(),
      },
      "plugins.access.set": {
        type: "plugins.access.set",
        pluginId,
        access: "all",
        idempotencyKey: key(),
      },
    } as const;
    const answer = {
      type: "request.respond",
      requestId: answered,
      response: { kind: "choice", optionId: "it" },
      idempotencyKey: key(),
    } as const;
    const subject = commandSubject(`run:${f.runId}`);
    const atCommit = (command: unknown, stored?: CommandStoredFace) =>
      database.transaction().execute(async (transaction) => {
        const identity = commandAdmission({
          ownerUserId: f.userId,
          subject,
          command: command as never,
        });
        await (stored ? identity.face(transaction, stored) : identity.admit(transaction));
      });
    const thread = told["thread.access.update"];
    const requiresApproval = [
      told["machine.access.update"],
      told["connection.update"],
      told["plugins.access.set"],
    ];
    const approvalRefusal = { code: "forbidden", reason: "authority-changed" };
    for (const command of [thread, answer])
      await expect(atCommit(command), command.type).resolves.toBeUndefined();
    for (const command of requiresApproval) {
      await expect(atCommit(command), command.type).rejects.toMatchObject(approvalRefusal);
      await expect(atCommit(command, { face: "narrow" }), command.type).rejects.toMatchObject(
        approvalRefusal,
      );
    }
    await stop();
    for (const command of [...Object.values(told), answer])
      await expect(atCommit(command), command.type).rejects.toMatchObject(endedRefusal);
    await expect(atCommit(thread, { face: "narrow" })).resolves.toBeUndefined();
    for (const command of requiresApproval)
      await expect(atCommit(command, { face: "narrow" }), command.type).rejects.toMatchObject(
        approvalRefusal,
      );
    for (const command of Object.values(told))
      await expect(
        atCommit(command, {
          face: command.type === "connection.update" ? "widen-other" : "approve",
        }),
        command.type,
      ).rejects.toMatchObject(endedRefusal);
    await expect(
      admitCommand(database, {
        ownerUserId: f.userId,
        subject,
        command: {
          type: "request.respond",
          requestId: declined,
          response: { kind: "choice", optionId: "it" },
          idempotencyKey: key(),
        } as never,
        awaitingStore: true,
      }),
    ).resolves.toMatchObject({ answer: "ask" });
  });

  it("refuses plugins.schedule.configure enabling a schedule after Stop", async ({
    storeFixture,
  }) => {
    const { f, database, stop } = await stoppedInFlight(storeFixture, "door-schedule");
    const pluginId = `plg_${randomUUID()}`;
    const now = new Date();
    await database.transaction().execute(async (tx) => {
      await tx
        .insertInto("plugins")
        .values({
          id: pluginId,
          ownerId: f.userId,
          source: { kind: "app", computerId: f.runnerId },
          namespace: null,
          description: null,
          activeVersion: 1,
          activeVersionBase: null,
          originConnectionId: null,
          name: "Scheduled plugin",
          createdAt: now,
          updatedAt: now,
          threadId: null,
          runId: null,
          creationKey: null,
          latestVersion: 1,
        } as never)
        .execute();
      await tx
        .insertInto("pluginVersions")
        .values({
          pluginId,
          version: 1,
          pages: { sha256: "0".repeat(64), sizeBytes: 10 },
          pageSource: "pages",
          server: null,
          sandbox: null,
          packageDigest: null,
          packageFormat: null,
          packageManifest: null,
          createdByRun: null,
          publishCallerKey: null,
          publishKey: null,
          createdAt: now,
        } as never)
        .execute();
    });
    await stop();
    await expect(
      configurePluginSchedule(
        database,
        f.userId,
        { kind: "binding", bindingId: `run:${f.runId}` },
        pluginId,
        "daily",
        true,
      ),
    ).rejects.toMatchObject(endedRefusal);
    const saved = await database
      .selectFrom("pluginScheduleAuthority")
      .select("pluginId")
      .where("pluginId", "=", pluginId)
      .execute();
    expect(saved).toEqual([]);
  });

  it("refuses a firing's command after the person paused its automation", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture(`door-firing-${randomUUID().slice(0, 8)}`);
    const { database } = storeFixture;
    await fullAccess(storeFixture, f);
    const occurrence = await storeFixture.startTriggerOccurrence(f, `door-firing-${randomUUID()}`);
    const occurrenceId = occurrence.event.id as TriggerOccurrenceId;
    const firing = await firingCallerOf(database, {
      userId: f.userId,
      threadId: f.threadId,
      occurrenceId,
    });
    const { program } = firing as ProgramCaller;
    if (program.kind !== "trigger") throw new Error("Expected a firing");
    const triggers = new TriggerStore(database);
    await triggers.assertActiveExecutionBinding(program);
    const before = (
      await database
        .selectFrom("threads")
        .select("title")
        .where("id", "=", f.threadId)
        .executeTakeFirstOrThrow()
    ).title;
    const pause = async () => {
      const { triggerId } = await database
        .selectFrom("triggerOccurrences")
        .select("triggerId")
        .where("id", "=", occurrenceId)
        .executeTakeFirstOrThrow();
      await triggers.setStatus({
        actorThreadId: null,
        ownerId: f.userId,
        status: "paused",
        triggerId,
      });
      const { status } = await database
        .selectFrom("triggerOccurrences")
        .select("status")
        .where("id", "=", occurrenceId)
        .executeTakeFirstOrThrow();
      expect(status).toBe("running");
      await expect(triggers.assertActiveExecutionBinding(program)).rejects.toMatchObject({
        code: "forbidden",
      });
    };
    const door = agentCommandDoor({
      database,
      registry: {
        ...spyRegistry().registry,
        "machine.rename": writesAfter(database, f.threadId, "Written after pause", pause),
      } as unknown as CommandRegistry,
      secretDigestKey: Buffer.alloc(32, 0x33),
    });
    await expect(
      dispatchCommand(firing, sample("machine.rename", f.threadId), door),
    ).rejects.toMatchObject(endedRefusal);
    expect(
      (
        await database
          .selectFrom("threads")
          .select("title")
          .where("id", "=", f.threadId)
          .executeTakeFirstOrThrow()
      ).title,
    ).toBe(before);
  });

  it("refuses a firing's tab.open after its automation is paused", async ({ storeFixture }) => {
    const f = await storeFixture.startRunFixture(`door-tab-firing-${randomUUID().slice(0, 8)}`);
    const { database } = storeFixture;
    await fullAccess(storeFixture, f);
    const occurrence = await storeFixture.startTriggerOccurrence(f, `door-tab-${randomUUID()}`);
    const occurrenceId = occurrence.event.id as TriggerOccurrenceId;
    const { triggerId } = await database
      .selectFrom("triggerOccurrences")
      .select("triggerId")
      .where("id", "=", occurrenceId)
      .executeTakeFirstOrThrow();
    const triggers = new TriggerStore(database);
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: f.userId,
      status: "paused",
      triggerId,
    });
    const { status } = await database
      .selectFrom("triggerOccurrences")
      .select("status")
      .where("id", "=", occurrenceId)
      .executeTakeFirstOrThrow();
    expect(status).toBe("running");

    const openPage = vi.fn(async (): Promise<never> => {
      throw new Error("tab.open should not reach pages.open after pause");
    });
    const unused = async (): Promise<never> => {
      throw new Error("Unexpected tab call");
    };
    const tabService = new TabService({
      store: new TabStore(database),
      devices: storeFixture.store,
      pages: {
        open: openPage,
        state: async () => ({ state: "asleep", usedBy: [] }),
        activate: unused,
        bind: unused,
        closeViewers: async () => {},
      },
      nativeTargets: {
        resolveWindow: unused,
        windowState: async () => ({ state: "asleep", usedBy: [] }),
        phoneState: async () => ({ state: "asleep", usedBy: [] }),
        openOwnerView: unused,
        closeOwnerViews: async () => {},
        onTargetAcquired: () => () => {},
      },
      plugins: { page: unused },
      computer: async (owner, id, db) => ({
        ...(await tabComputer(owner, id, db)),
        connected: true,
      }),
      canRead: canReadTab,
      readAuthority: tabReadAuthority,
      readableWork: async (_actor, owners) => new Set(owners.map(workOwnerKey)),
      authorize: authorizeTabTarget,
      authorizeMembership: authorizeTabActor,
      onError: (error) => {
        throw error;
      },
    });
    await expect(
      tabService.executeCommand(
        {
          kind: "browser-binding",
          authority: {
            ownerId: f.userId,
            agentBindingId: `trigger:${occurrenceId}`,
          },
          owner: { kind: "task", threadId: f.threadId },
        },
        {
          type: "tab.open",
          idempotencyKey: randomUUID(),
          target: {
            kind: "page",
            url: "https://example.com",
            computerId: DeviceIdSchema.parse(f.runnerId),
            guest: true,
          },
        },
      ),
    ).rejects.toMatchObject(endedRefusal);
    expect(openPage).not.toHaveBeenCalled();
  });

  it("refuses a Run opening a Request to the person after Stop", async ({ storeFixture }) => {
    const f = await storeFixture.startRunFixture(`door-ask-stop-${randomUUID().slice(0, 8)}`);
    const { database, store } = storeFixture;
    const caller = runCallerOf(f, "approval-required");
    const connections = new AgentConnectionStore(database);
    const agent = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "approval-required",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(agent.id, { accessHash: `hash-${randomUUID()}` });
    await database
      .updateTable("runs")
      .set({ connectionId: agent.id })
      .where("id", "=", f.runId)
      .execute();

    await store.enqueueRunnerControl({
      idempotencyKey: `stop-${randomUUID()}`,
      requestedBy: f.userId,
      runId: f.runId,
      threadId: f.threadId,
      type: "run.interrupt",
    });

    const command = sample("machine.rename", f.threadId);
    // 1. The ask path's credential-less proposalSubject check (`stillReaches`) sees Stop.
    const subject = proposalSubject({ originatingRunId: f.runId, connectionId: agent.id })!;
    expect(await stillReaches(database, f.userId, subject, command)).toBe(false);

    // 2. CommandRequestService.propose refuses at stillAsks without opening a Request.
    const commandRequests = new CommandRequestService({
      store: new CommandRequestStore(database, store.requests),
      database,
      requests: store.requests,
    });
    await expect(
      commandRequests.propose({
        ownerUserId: f.userId,
        command,
        ask: { status: "ask", reason: "mode" },
        face: 0,
        proposer: {
          kind: "run",
          name: "Agent",
          taskTitle: "Task",
          key: `connection:${agent.id}` as ProposerLineageKey,
          connectionId: agent.id,
          grantRevision: 1,
        },
        origin: { runId: f.runId, threadId: f.threadId },
        callKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "not_found", message: commandNotFoundMessage });

    // 3. Through dispatchCommand, the door refuses before propose is ever called.
    const propose = vi.fn();
    const door = agentCommandDoor({
      database,
      registry: spyRegistry().registry,
      secretDigestKey: Buffer.alloc(32, 0x33),
      propose,
    });
    await expect(dispatchCommand(caller, command, door)).rejects.toMatchObject({
      code: "not_found",
      message: commandNotFoundMessage,
    });
    expect(propose).not.toHaveBeenCalled();

    const opened = await database
      .selectFrom("requests")
      .select("id")
      .where("originatingRunId", "=", f.runId)
      .where("status", "=", "pending")
      .execute();
    expect(opened).toEqual([]);
  });

  it("refuses a command when Stop commits after its door read and before its commit (held transaction)", async ({
    storeFixture,
  }) => {
    const { f, database, caller, title } = await stoppedInFlight(storeFixture, "door-race-stop");
    const before = await title();
    let releaseHold!: () => void;
    const holdReleased = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let heldFence!: () => void;
    const fenceHeld = new Promise<void>((resolve) => {
      heldFence = resolve;
    });

    // Hold client_sync_state so Stop queues behind us, then the command queues behind Stop.
    const holder = commitPersonalMutation(database, async () => {
      heldFence();
      await holdReleased;
    });
    await withTimeout(fenceHeld, 10_000, {
      timeoutError: () => new Error("Holder did not take client_sync_state"),
    });

    const door = agentCommandDoor({
      database,
      registry: {
        ...spyRegistry().registry,
        "machine.rename": writesAfter(
          database,
          f.threadId,
          "Written after raced Stop",
          async () => {
            // Stop enters first while the holder keeps client_sync_state locked.
            stopPromise = storeFixture.store.enqueueRunnerControl({
              idempotencyKey: `stop-${randomUUID()}`,
              requestedBy: f.userId,
              runId: f.runId,
              threadId: f.threadId,
              type: "run.interrupt",
            });
            await waitsOnLock(database);
            // Release holder -> Stop commits before this handler's commitPersonalMutation runs.
            releaseHold();
            await holder;
            await stopPromise;
          },
        ),
      } as unknown as CommandRegistry,
      secretDigestKey: Buffer.alloc(32, 0x33),
    });
    let stopPromise: Promise<unknown> | undefined;
    await expect(
      dispatchCommand(caller, sample("machine.rename", f.threadId), door),
    ).rejects.toMatchObject(endedRefusal);
    expect(await title()).toBe(before);
  });

  it("holds Stop only until a Run's command that read its standing first commits, never losing Stop", async ({
    storeFixture,
  }) => {
    const { f, database, caller, title } = await stoppedInFlight(storeFixture, "door-held-cmd");
    let released!: () => void;
    const release = new Promise<void>((resolve) => {
      released = resolve;
    });
    let reading!: () => void;
    const read = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const door = agentCommandDoor({
      database,
      registry: {
        ...spyRegistry().registry,
        "machine.rename": {
          accepts: "any" as const,
          run: async (
            _actor: unknown,
            command: HostApiCommand,
            on: { authority: CommandAuthority | null },
          ) => {
            await commitPersonalMutation(database, async (transaction) => {
              await on.authority!.identity.admit!(transaction);
              reading();
              await release;
              await transaction
                .updateTable("threads")
                .set({ title: "Written before the Stop" })
                .where("id", "=", f.threadId)
                .execute();
            });
            return { type: command.type } as never;
          },
        },
      } as unknown as CommandRegistry,
      secretDigestKey: Buffer.alloc(32, 0x33),
    });
    const outcome = dispatchCommand(caller, sample("machine.rename", f.threadId), door);
    await withTimeout(read, 10_000, { timeoutError: () => new Error("The command did not read") });
    const stop = storeFixture.store.enqueueRunnerControl({
      idempotencyKey: `stop-${randomUUID()}`,
      requestedBy: f.userId,
      runId: f.runId,
      threadId: f.threadId,
      type: "run.interrupt",
    });
    await waitsOnLock(database);
    released();
    await expect(outcome).resolves.toMatchObject({ status: "done" });
    await stop;
    expect(await title()).toBe("Written before the Stop");
    await expect(storeFixture.store.assertActiveGrant(caller.claims)).rejects.toMatchObject({
      message: "Run tool authority has ended",
    });
  });

  it("admits a starting Run, a waiting Run, a reattached Run, and the Home's delivery of a committed answer as before", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const f = await storeFixture.startRunFixture(`door-legit-${randomUUID().slice(0, 8)}`);

    // 1. A starting Run with no active grant yet (queued, then claimed/starting before binding).
    const task = await store.createThread({
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      modelSelection: f.run.modelSelection,
      idempotencyKey: `legit-task-${randomUUID()}`,
      title: "Starting task",
    });
    const queued = await store.enqueueThreadInput({
      requestedBy: f.userId,
      threadId: task.thread.id,
      content: [{ type: "text", text: "Hello" }],
      source: { kind: "human" },
      policy: "queue",
      idempotencyKey: `legit-start-${randomUUID()}`,
    });
    const startingRunId = queued.run!.id;
    await expect(
      admitExecution(database, {
        ownerUserId: f.userId,
        subject: { kind: "binding", bindingId: `run:${startingRunId}` },
      }),
    ).resolves.toMatchObject({ actor: "native", runId: startingRunId });
    await store.claimCommand(queued.command!.id, `dispatcher-${randomUUID()}`);
    await expect(
      admitExecution(database, {
        ownerUserId: f.userId,
        subject: { kind: "binding", bindingId: `run:${startingRunId}` },
      }),
    ).resolves.toMatchObject({ actor: "native", runId: startingRunId });

    // 2. A waiting Run (has an active grant and status = waiting).
    await database
      .updateTable("runs")
      .set({ status: "waiting" })
      .where("id", "=", f.runId)
      .execute();
    await expect(
      admitExecution(database, {
        ownerUserId: f.userId,
        subject: { kind: "binding", bindingId: `run:${f.runId}` },
      }),
    ).resolves.toMatchObject({ actor: "native", runId: f.runId });

    // 3. A reattached Run (reattachExecutions extends its lease on the same bindingGeneration).
    await database
      .updateTable("runs")
      .set({ status: "running" })
      .where("id", "=", f.runId)
      .execute();
    const reattached = await store.attachRunnerExecutions({
      runnerId: f.runnerId,
      runnerBootId: f.runnerBootId,
      leaseExpiresAt: new Date(Date.now() + 120_000),
      dispatchingRunIds: [],
      executions: [
        {
          bindingGeneration: f.bindingGeneration,
          environmentId: f.environmentId,
          nextOrdinal: 1,
          runId: f.runId,
          threadId: f.threadId,
        },
      ],
    });
    expect(reattached.results).toEqual([{ nextOrdinal: 1, runId: f.runId, status: "attached" }]);
    await expect(
      admitExecution(database, {
        ownerUserId: f.userId,
        subject: { kind: "binding", bindingId: `run:${f.runId}` },
      }),
    ).resolves.toMatchObject({ actor: "native", runId: f.runId });

    // 4. The Home's own delivery of a committed answer (standingSubject after the proposing Run is stopped).
    await store.enqueueRunnerControl({
      idempotencyKey: `stop-${randomUUID()}`,
      requestedBy: f.userId,
      runId: f.runId,
      threadId: f.threadId,
      type: "run.interrupt",
    });
    const standing = standingSubject({ originatingThreadId: f.threadId })!;
    await expect(
      admitExecution(database, { ownerUserId: f.userId, subject: standing }),
    ).resolves.toMatchObject({ actor: "native", threadId: f.threadId });
  });

  it("still lets a Run stop its own task after Stop took its tools", async ({ storeFixture }) => {
    const { database, caller, stop, title, f } = await stoppedInFlight(
      storeFixture,
      "door-stop-own",
    );
    // 1. In-flight thread.stop through the command door.
    const door = agentCommandDoor({
      database,
      registry: {
        ...spyRegistry().registry,
        "thread.stop": writesAfter(database, f.threadId, "Stopped by its own Run", async () => {
          await stop();
        }),
      } as unknown as CommandRegistry,
      secretDigestKey: Buffer.alloc(32, 0x33),
    });
    await expect(
      dispatchCommand(
        caller,
        { type: "thread.stop", threadId: f.threadId, idempotencyKey: randomUUID() },
        door,
      ),
    ).resolves.toMatchObject({ status: "done" });
    expect(await title()).toBe("Stopped by its own Run");

    // 2. Real stopTask store call from the stopped Run's binding.
    const stopped = await storeFixture.store.stopTask(
      {
        type: "thread.stop",
        threadId: f.threadId,
        idempotencyKey: `self-stop-${randomUUID()}`,
        requestedBy: f.userId,
        subject: { kind: "binding", bindingId: `run:${f.runId}` },
        authoritySource: { kind: "mcp", callerKind: "run", callerKey: `run:${f.runId}` },
      },
      new Set([f.threadId]),
    );
    expect(stopped).not.toBeNull();
  });

  it("answers retired command types only to callers that hold the replacement, and never retired tool names (kept for 0.1.808)", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture(`door-retired-${randomUUID().slice(0, 8)}`);
    const { database } = storeFixture;
    const connections = new AgentConnectionStore(database);
    const connect = async (grant: AgentGrant) => {
      const connection = await connections.create({
        userId: f.userId,
        label: "Agent",
        clientName: "Agent",
        accessMode: "full-access",
        resource: "http://localhost/mcp",
        expiresAt: new Date(Date.now() + 60_000),
        grant,
      });
      await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
      return connection;
    };
    await database
      .updateTable("threads")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.threadId)
      .execute();
    await database
      .updateTable("runs")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.run.id)
      .execute();
    const narrow = await connect({ scope: "selected", tasks: true, resources: [] });
    const pluginId = `plg_${randomUUID()}`;
    const pluginOnly = await connect({
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "plugin", target: { kind: "installed", pluginId }, access: "read-write" },
      ],
    });
    const lineage = await storeFixture.startRunFixture(
      `door-retired-lineage-${randomUUID().slice(0, 8)}`,
    );
    await database
      .updateTable("threads")
      .set({ accessMode: "full-access", originConnectionId: narrow.id } as never)
      .where("id", "=", lineage.threadId)
      .execute();
    await database
      .updateTable("runs")
      .set({ accessMode: "full-access" })
      .where("id", "=", lineage.run.id)
      .execute();

    const { registry } = spyRegistry();
    const door = {
      registry,
      admit: agentCommandAdmission(database),
      scope: agentCommandScope(database),
      pluginBindingWidens: agentPluginBindingWidens(database),
      secretDigestKey: Buffer.alloc(32, 0x33),
    };
    const wholeHome = {
      kind: "run",
      key: `run:${f.run.id}`,
      userId: f.userId,
      accessMode: "full-access",
    } as unknown as AgentCaller;
    const narrowConnection = {
      kind: "connection",
      key: `connection:${narrow.id}`,
      connectionId: narrow.id,
      userId: f.userId,
      accessMode: "full-access",
      grant: { scope: "selected", tasks: true, resources: [] },
    } as unknown as AgentCaller;
    const narrowLineageRun = {
      kind: "run",
      key: `run:${lineage.run.id}`,
      userId: f.userId,
      accessMode: "full-access",
    } as unknown as AgentCaller;
    const pluginConnection = {
      kind: "connection",
      key: `connection:${pluginOnly.id}`,
      connectionId: pluginOnly.id,
      userId: f.userId,
      accessMode: "full-access",
      grant: {
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "plugin", target: { kind: "installed", pluginId }, access: "read-write" },
        ],
      },
    } as unknown as AgentCaller;

    const send = async (caller: AgentCaller, type: string) => {
      try {
        await dispatchCommand(
          caller,
          { type, idempotencyKey: randomUUID() } as unknown as HostApiCommand,
          door,
        );
        throw new Error(`Expected ${type} to reject`);
      } catch (error) {
        return JSON.stringify(
          error instanceof Error
            ? {
                name: error.name,
                message: error.message,
                ...("code" in error ? { code: error.code } : {}),
                ...("reason" in error ? { reason: error.reason } : {}),
                ...("next" in error ? { next: error.next } : {}),
              }
            : error,
        );
      }
    };

    const retiredCommands = Object.keys(retiredCommandNames);
    const retiredTools = Object.keys(retiredToolNames);

    // Whole-Home caller: holds every retired command's replacement, never a retired tool name.
    const wholeHomeUnknown = await send(wholeHome, "never.existed");
    for (const type of retiredCommands) {
      await expect(
        dispatchCommand(
          wholeHome,
          { type, idempotencyKey: randomUUID() } as unknown as HostApiCommand,
          door,
        ),
        `wholeHome ${type}`,
      ).rejects.toMatchObject({ code: "bad_request", message: retiredCommand(type)!.message });
    }
    for (const toolName of retiredTools) {
      expect(await send(wholeHome, toolName), `wholeHome ${toolName}`).toBe(wholeHomeUnknown);
    }

    // Narrowly granted connection and a Run in its lineage: every retired command type and tool
    // name must equal, byte for byte, the answer for a name that never existed.
    for (const [label, caller] of [
      ["narrowConnection", narrowConnection],
      ["narrowLineageRun", narrowLineageRun],
    ] as const) {
      const unknown = await send(caller, "never.existed");
      for (const name of [...retiredCommands, ...retiredTools]) {
        expect(await send(caller, name), `${label} ${name}`).toBe(unknown);
      }
    }

    // A narrow connection that holds plugin commands (including schedule commands) gets named for
    // `plugins.schedule.answer` and `app.rename`, but still gets not_found for `app.start` (needs
    // a device grant).
    const pluginUnknown = await send(pluginConnection, "never.existed");
    await expect(
      dispatchCommand(
        pluginConnection,
        {
          type: "plugins.schedule.answer",
          idempotencyKey: randomUUID(),
        } as unknown as HostApiCommand,
        door,
      ),
    ).rejects.toMatchObject({
      code: "bad_request",
      message: retiredCommand("plugins.schedule.answer")!.message,
    });
    await expect(
      dispatchCommand(
        pluginConnection,
        { type: "app.rename", idempotencyKey: randomUUID() } as unknown as HostApiCommand,
        door,
      ),
    ).rejects.toMatchObject({
      code: "bad_request",
      message: retiredCommand("app.rename")!.message,
    });
    expect(await send(pluginConnection, "app.start")).toBe(pluginUnknown);
    expect(await send(pluginConnection, "app_start")).toBe(pluginUnknown);
  });
});
