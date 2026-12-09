import { randomUUID } from "node:crypto";
import type { AgentGrant, UserId } from "@opensteer/core";
import {
  AgentConnectionStore,
  admitCommand,
  commandHolds,
  commandSubject,
  ensureMainComputerRow,
  homeWaitingReason,
  recordLeaseRenewed,
  sealMainComputer,
  unsealMainComputer,
} from "@opensteer/database";
import { describeStore } from "@opensteer/database/test-support/store";
import {
  retiredCommand,
  retiredCommandNames,
  retiredToolNames,
  type HostApiCommand,
} from "@opensteer/protocol";
import { commandTable, type CommandRow, type CommandType } from "@opensteer/protocol/command-table";
import { expect, vi } from "vitest";
import type { AgentCaller } from "../mcp/agent-caller.js";
import {
  agentCommandAdmission,
  agentCommandReadmission,
  agentCommandScope,
  dispatchCommand,
  isCommandAuthority,
  type CommandAuthority,
} from "./dispatch.js";
import type { CommandRegistry } from "./registry.js";
import { proposedCommand } from "./requests.js";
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
  it("never runs a person's handler for any agent, and answers exactly what admitCommand does", async ({
    storeFixture,
  }) => {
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
    const callers = [
      caller(`run:${f.run.id}`, "run"),
      caller(`trigger:${occurrence.event.id}`, "program"),
      caller(`connection:${everything.id}`, "connection"),
      caller(`connection:${selected.id}`, "connection"),
    ];
    const { registry, calls } = spyRegistry();
    const door = {
      registry,
      admit: agentCommandAdmission(database),
      scope: agentCommandScope(database),
      secretDigestKey: Buffer.alloc(32, 0x33),
    };
    // Each caller's commands at once: the Home's pool runs them side by side.
    for (const agent of callers)
      await Promise.all(
        types.map(async (type) => {
          const command = sample(type, f.threadId);
          const { answer } = await admitCommand(database, {
            ownerUserId: f.userId,
            subject: commandSubject(agent.key),
            command: command as never,
          });
          // The listing's own answer, from the caller's grant and execution (AD1).
          const holder = await door.scope(agent);
          const held = holder !== "gone" && commandHolds(type, holder);
          const outcome = dispatchCommand(agent, command, door);
          if (!held)
            await expect(outcome, `${agent.key} ${type}`).rejects.toMatchObject({
              code: "not_found",
              message: "That item is unavailable.",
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
          else if (answer === "now" && (commandTable[type] as CommandRow).presence === undefined)
            // Run at once, by a handler written for agents: here there is none, and the door never
            // falls back to the person's.
            await expect(outcome, `${agent.key} ${type}`).rejects.toMatchObject({
              code: "internal",
              message: `No agent handler for ${type}`,
            });
          else if (answer === "now")
            await expect(outcome, `${agent.key} ${type}`).resolves.toMatchObject({
              status: "ask",
              reason: "presence",
            });
          else
            await expect(outcome, `${agent.key} ${type}`).resolves.toMatchObject({ status: "ask" });
        }),
      );
    expect(calls).toEqual([]);
  });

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
        return { status: "pending" as const, requestId: "req_new" as never, existing: false };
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
