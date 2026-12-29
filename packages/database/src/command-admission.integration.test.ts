import { randomUUID } from "node:crypto";
import {
  createId,
  type AgentGrant,
  type RequestId,
  type RunId,
  type ThreadAccessMode,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  commandFace,
  type Command,
  type CommandRow,
  type CommandType,
} from "@opensteer/protocol/command-table";
import { sampleCommand } from "@opensteer/protocol/test-support/command-samples";
import { expect, vi } from "vitest";
import pg from "pg";
import {
  commandAdmission,
  replayAdministrationCommand,
  withAdministrationTransaction,
  type CommandIdentity,
} from "./administration-command.js";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { openAgentWork } from "./agent-work-store.js";
import { PluginStore, type PluginParts } from "./plugin-store.js";
import { PluginServerStore } from "./plugin-server-store.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { savePluginRule } from "./plugin-agent-store.test-support.js";
import { publishTestPlugin, seedRetainedPackage } from "./plugin-publication.test-support.js";
import { admitCommand, commandSubject } from "./resource-access.js";
import { jsonValue } from "./store-primitives.js";
import { commandTable } from "@opensteer/protocol/command-table";
import {
  describeStore,
  testModelSelection,
  type StoreFixture,
} from "./store.integration.test-support.js";

/** The types an agent sends today through the administration service, which admits at commit. */
const otherConnection = (type: CommandType) => commandTable[type].scope === "other-connection";
const administrationTypes = [
  "settings.usageLimitRecovery.set",
  "viewer.quietTasks.update",
  "viewer.name.update",
  "settings.aiSetup.finish",
  "settings.idleCompaction.set",
  "execution.preferences.remember",
  "harness.model.configure",
  "harness.rename",
  "harness.enabled.set",
  "harness.default.set",
  "machine.revoke",
  "machine.rename",
  "iphone.screen.attach",
  "iphone.screen.detach",
  "machine.access.session.stop",
  "browser.profile.create",
  "browser.profile.rename",
  "browser.profile.delete",
  "browser.history.remove",
  "browser.history.clear",
  "browser.site.remove",
  "channel.connection.status.set",
] as const satisfies readonly CommandType[];
const connectScreen = new Set<CommandType>([
  "plugins.account.create",
  "plugin.authorization.prepare",
  "plugin.authorization.begin",
  "plugin.authorization.return",
  "plugin.authorization.cancel",
]);
/** These administration commands require human approval even at Full access. */
const refusedToEveryAgent = new Set<CommandType>([
  "viewer.name.update",
  "iphone.screen.attach",
  "machine.revoke",
]);

/** A real profile of the fixture's person, made in each test's setup. */
let profileId = createId("browserProfile");

/** Retarget real command samples so admission checks reach with each command's own fields. */
function taskScopedRows() {
  const rows: { type: CommandType; onTask: (threadId: ThreadId) => Command }[] = [];
  for (const type of Object.keys(commandTable) as CommandType[]) {
    const row = commandTable[type];
    if (row.scope !== "task" || !row.governsKinds.includes("task")) continue;
    const { command, valid } = sampleCommand(type);
    expect(valid, type).toBe(true);
    if (command.type === "trigger.create") {
      rows.push({
        type,
        onTask: (anchorThreadId) => ({ ...command, input: { ...command.input, anchorThreadId } }),
      });
    } else if ("threadId" in command) {
      rows.push({ type, onTask: (threadId) => ({ ...command, threadId }) });
    }
  }
  return rows;
}
/** A question the Run's own task asked: a Request in the Run's reach. */
async function ownQuestion(
  storeFixture: StoreFixture,
  f: { readonly run: { readonly id: RunId }; readonly threadId: ThreadId; readonly userId: UserId },
): Promise<RequestId> {
  const created = await storeFixture.store.requests.create({
    callId: `command-face-${randomUUID()}`,
    kind: "person.question",
    mode: "durable",
    originatingRunId: f.run.id,
    originatingThreadId: f.threadId,
    payload: { kind: "person.question" },
    presentation: {
      kind: "form",
      title: "Which one?",
      fields: [
        {
          id: "answer",
          prompt: "Which one?",
          choices: [{ label: "This", value: "this" }],
          custom: false,
          multiSelect: false,
          secret: false,
        },
      ],
    },
    requestedBy: f.userId,
    requiredActor: "requester",
  } as never);
  return created.request.id;
}
function personViewOnly(type: CommandType): boolean {
  return commandTable[type].faces.every((face) => face.class === "person-view");
}
function identityOnly(type: CommandType): boolean {
  return commandTable[type].faces.every((face) => face.class === "identity");
}
/** Every field a row reads to tell its face or what it governs. */
function sample<K extends CommandType>(type: K): Command<K> & { readonly idempotencyKey: string } {
  return {
    type,
    idempotencyKey: randomUUID(),
    profileId,
    machineId: createId("device"),
    deviceId: createId("device"),
    harnessInstanceId: createId("harnessInstance"),
    connectionId: `ic_${randomUUID()}`,
    grantId: `ig_${randomUUID()}`,
    pluginId: "plugin",
    sessionId: "session",
    setting: { kind: "proxy", source: "managed" },
    target: { kind: "new", name: "iPhone" },
    status: "paused",
    enabled: false,
  } as unknown as Command<K> & { readonly idempotencyKey: string };
}

/**
 * What the commit says once the change has landed: an ended lineage is refused as before, a mode
 * that no longer reaches asks (`authority-changed`, which the agent tools map), and a grant that
 * no longer names the Home's settings reads as not found, the fixed reply.
 */
const refusalAfter = {
  ended: { code: "forbidden", message: "Task authority is no longer available" },
  disconnected: { code: "forbidden" },
  lowered: { code: "forbidden", reason: "authority-changed" },
  narrowed: { code: "not_found", message: "That item is unavailable." },
} as const;

describeStore("one admission for Home commands", (it) => {
  function agentConnections(database: StoreFixture["database"], userId: UserId) {
    const connections = new AgentConnectionStore(database);
    const connect = async (grant: AgentGrant, accessMode: ThreadAccessMode = "full-access") => {
      const connection = await connections.create({
        userId,
        label: "Agent",
        clientName: "Agent",
        accessMode,
        resource: "http://localhost/mcp",
        expiresAt: new Date(Date.now() + 60_000),
        grant,
      });
      await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
      return connection;
    };
    return { connections, connect };
  }

  async function setup(storeFixture: StoreFixture) {
    const f = await storeFixture.startRunFixture(`command-${randomUUID().slice(0, 8)}`);
    const { database } = storeFixture;
    const { connections, connect } = agentConnections(database, f.userId);
    const setMode = async (mode: ThreadAccessMode) => {
      await database
        .updateTable("threads")
        .set({ accessMode: mode })
        .where("id", "=", f.threadId)
        .execute();
      await database
        .updateTable("runs")
        .set({ accessMode: mode })
        .where("id", "=", f.run.id)
        .execute();
    };
    const workFor = (connectionId: string | null) =>
      database.updateTable("runs").set({ connectionId }).where("id", "=", f.run.id).execute();
    await setMode("full-access");
    const home = await storeFixture.enrollBrowserRunner(
      f.userId,
      `Home ${randomUUID().slice(0, 4)}`,
    );
    profileId = (
      await storeFixture.store.createBrowserProfile({
        name: `Setup ${randomUUID().slice(0, 4)}`,
        ownerId: f.userId,
        homeRunnerId: home,
        idempotencyKey: randomUUID(),
      })
    ).id;
    return { f, database, connections, setMode, connect, workFor };
  }

  it("lets each agent change exactly what the administration service let it change", async ({
    storeFixture,
  }) => {
    const { f, database, setMode, connect, workFor } = await setup(storeFixture);
    const everything = await connect({ scope: "everything" });
    const supervised = await connect({ scope: "everything" }, "approval-required");
    const selected = await connect({
      scope: "selected",
      tasks: true,
      resources: [{ kind: "browser-profile", profileId }],
    });
    const answer = async (callerKey: string, type: CommandType) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(callerKey),
          command: sample(type),
        })
      ).answer;
    const run = `run:${f.run.id}`;
    const namedBySelected = (type: CommandType) => type === "browser.profile.rename";
    // Full access, and for a connection's work `everything`; except where human approval is required.
    const allowedDirectly = (type: CommandType) => !refusedToEveryAgent.has(type);
    for (const type of administrationTypes) {
      expect([type, await answer(run, type)]).toEqual([
        type,
        allowedDirectly(type) ? "now" : "ask",
      ]);
      // A chat account is another connection: not there for any connected agent (X13).
      expect([type, await answer(`connection:${everything.id}`, type)]).toEqual([
        type,
        otherConnection(type) ? "not_found" : allowedDirectly(type) ? "now" : "ask",
      ]);
      expect([type, await answer(`connection:${supervised.id}`, type)]).not.toContainEqual("now");
      // A selected grant changes only what it names: here its one profile, renamed now.
      if (namedBySelected(type))
        expect([type, await answer(`connection:${selected.id}`, type)]).toEqual([type, "now"]);
      else
        expect([type, await answer(`connection:${selected.id}`, type)]).not.toContainEqual("now");
    }
    await workFor(everything.id);
    for (const type of administrationTypes)
      expect([type, await answer(run, type)]).toEqual([
        type,
        otherConnection(type) ? "not_found" : allowedDirectly(type) ? "now" : "ask",
      ]);
    await workFor(selected.id);
    for (const type of administrationTypes)
      if (namedBySelected(type)) expect([type, await answer(run, type)]).toEqual([type, "now"]);
      else expect([type, await answer(run, type)]).not.toContainEqual("now");
    await workFor(null);
    await setMode("auto");
    for (const type of administrationTypes) expect(await answer(run, type)).not.toBe("now");
  });

  it("reads a selected grant's outside, and other connections, exactly like nothing", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const selected = await connect({
      scope: "selected",
      tasks: true,
      resources: [{ kind: "browser-profile", profileId }],
    });
    const other = await connect({ scope: "everything" });
    const admit = (callerKey: string, command: Command) =>
      admitCommand(database, {
        ownerUserId: f.userId,
        subject: commandSubject(callerKey),
        command,
      });
    const self = `connection:${selected.id}`;
    // Its own profile: at Full access it renames it now.
    expect(await admit(self, sample("browser.profile.rename"))).toMatchObject({ answer: "now" });
    // Another profile, the Home's engines, another connection: not there at all.
    for (const command of [
      { ...sample("browser.profile.rename"), profileId: createId("browserProfile") },
      sample("harness.rename"),
      { ...sample("connection.revoke"), connectionId: other.id },
      { ...sample("connection.revoke"), connectionId: "unknown" },
    ] as Command[])
      expect([command.type, (await admit(self, command)).answer]).toEqual([
        command.type,
        "not_found",
      ]);
    // `everything` sees no other connection either; its own it ends now, which only narrows.
    const wide = `connection:${other.id}`;
    expect(
      (await admit(wide, { ...sample("connection.revoke"), connectionId: selected.id } as Command))
        .answer,
    ).toBe("not_found");
    expect(
      (await admit(wide, { ...sample("connection.revoke"), connectionId: other.id } as Command))
        .answer,
    ).toBe("now");
  });

  it("never lets a connected agent's lineage take a task to a mode the agent may not hold", async ({
    storeFixture,
  }) => {
    const { f, database, setMode, connect, workFor } = await setup(storeFixture);
    const agent = await connect({ scope: "everything" }, "auto");
    const admit = (callerKey: string, command: Command) =>
      admitCommand(database, {
        ownerUserId: f.userId,
        subject: commandSubject(callerKey),
        command,
      });
    const create = (accessMode: ThreadAccessMode) =>
      ({ ...sample("thread.start"), execution: { accessMode } }) as Command;
    const change = (accessMode: ThreadAccessMode) =>
      ({ ...sample("thread.access.update"), threadId: f.threadId, accessMode }) as Command;
    const refused = {
      code: "forbidden",
      reason: "connection-mode-unavailable",
      message: "A connected agent’s tasks can be Supervised, Auto or Full access.",
    };
    const self = `connection:${agent.id}`;
    const run = `run:${f.run.id}`;
    // The agent itself: neither a new task nor its task's mode, not even to ask the person. A mode
    // below its own would otherwise be its own task work.
    await expect(admit(self, create("auto-accept-edits"))).rejects.toMatchObject(refused);
    await expect(admit(self, change("auto-accept-edits"))).rejects.toMatchObject(refused);
    expect((await admit(self, create("approval-required"))).answer).toBe("now");
    expect((await admit(self, change("approval-required"))).answer).toBe("ask");
    // A Run working for it, in a Full access task: the lowest mode of the lineage is the agent's.
    await workFor(agent.id);
    await expect(admit(run, create("auto-accept-edits"))).rejects.toMatchObject(refused);
    await expect(admit(run, change("auto-accept-edits"))).rejects.toMatchObject(refused);
    expect((await admit(run, create("auto"))).answer).toBe("now");
    // A task from before keeps its mode, and what its work starts may keep it with it.
    await setMode("auto-accept-edits");
    expect((await admit(run, create("auto-accept-edits"))).answer).toBe("now");
    // A new task that names no mode inherits its parent's: the agent itself may not take one into
    // it that way either, while the work already in that task may.
    const child = {
      ...sample("thread.start"),
      parentThreadId: f.threadId,
      execution: undefined,
    } as Command;
    await expect(admit(self, child)).rejects.toMatchObject(refused);
    expect((await admit(run, child)).answer).toBe("now");
    // A mode change is compared with the task it changes, never with the caller's own mode: the
    // work in that task may leave it as it is, and never moves another task into it.
    const sibling = (await storeFixture.createTaskForOwner(f.userId, `sibling-${randomUUID()}`)).id;
    await expect(
      admit(run, { ...change("auto-accept-edits"), threadId: sibling } as Command),
    ).rejects.toMatchObject(refused);
    await expect(admit(run, change("auto-accept-edits"))).resolves.toMatchObject({
      answer: expect.any(String),
    });
    // The person's own agents and the person keep every mode.
    await workFor(null);
    await setMode("full-access");
    expect((await admit(run, create("auto-accept-edits"))).answer).toBe("now");
    expect(
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: { kind: "person" },
          command: change("auto-accept-edits"),
        })
      ).answer,
    ).toBe("now");
  });

  it("asks a connection about each change to the person's task, keeping its own tasks in reach", async ({
    storeFixture,
  }) => {
    const { f, database, setMode, connect, workFor } = await setup(storeFixture);
    await setMode("approval-required");
    const agent = await connect({ scope: "everything" }, "approval-required");
    const auto = await connect({ scope: "everything" }, "auto");
    const full = await connect({ scope: "everything" });
    const selected = await connect({ scope: "selected", tasks: true, resources: [] });
    const noTasks = await connect({
      scope: "selected",
      tasks: false,
      resources: [{ kind: "browser-profile", profileId }],
    });
    const base = () => ({ idempotencyKey: randomUUID(), threadId: f.threadId });
    const commands: Command[] = [
      {
        ...base(),
        type: "thread.sendMessage",
        content: [{ type: "text", text: "Continue" }],
        delivery: "queue",
      },
      { ...base(), type: "thread.stop" },
      { ...base(), type: "thread.done.set", done: true },
      { ...base(), type: "thread.done.set", done: false },
      { ...base(), type: "thread.rename", title: "Updated" },
      { ...base(), type: "thread.group.set", groupId: null },
      { ...base(), type: "run.interrupt", runId: f.run.id },
    ];
    const check = async (key: string, expected: "ask" | "now" | "not_found") => {
      for (const command of commands) {
        const admission = await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(key),
          command,
        });
        expect(admission.answer, command.type).toBe(expected);
      }
    };
    await check(`connection:${agent.id}`, "ask");
    await check(`connection:${auto.id}`, "ask");
    await check(`connection:${full.id}`, "now");
    await check(`connection:${selected.id}`, "not_found");
    await check(`connection:${noTasks.id}`, "not_found");
    await check(`run:${f.run.id}`, "now");
    await workFor(agent.id);
    for (const command of commands) {
      const admission = await admitCommand(database, {
        ownerUserId: f.userId,
        subject: commandSubject(`run:${f.run.id}`),
        command,
      });
      expect(admission.answer, command.type).toBe(command.type === "run.interrupt" ? "now" : "ask");
    }
    await database
      .updateTable("threads")
      .set({ originConnectionId: agent.id })
      .where("id", "=", f.threadId)
      .execute();
    await check(`connection:${agent.id}`, "now");
    await check(`connection:${auto.id}`, "not_found");
    await check(`connection:${full.id}`, "not_found");
  });

  it("lets a Supervised connection queue into its own Full access task, and asks before it picks its AI or steers", async ({
    storeFixture,
  }) => {
    const { f, database, setMode, connect } = await setup(storeFixture);
    const agent = await connect({ scope: "everything" }, "approval-required");
    await setMode("full-access");
    const send = async (more: object) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(`connection:${agent.id}`),
          command: { ...sample("thread.sendMessage"), threadId: f.threadId, ...more } as Command,
        })
      ).answer;
    const execution = {
      harnessInstanceId: createId("harnessInstance"),
      modelSelection: { modelId: "m", providerId: "openai", options: {} },
    };
    expect(await send({ delivery: "queue", execution: undefined })).toBe("ask");
    expect(await send({ delivery: "auto", execution: undefined })).toBe("ask");
    expect(await send({ delivery: "steer", execution: undefined })).toBe("ask");
    expect(await send({ delivery: "queue", execution })).toBe("ask");
    await database
      .updateTable("threads")
      .set({ originConnectionId: agent.id })
      .where("id", "=", f.threadId)
      .execute();
    expect(await send({ delivery: "queue", execution: undefined })).toBe("now");
    expect(await send({ delivery: "auto", execution: undefined })).toBe("now");
    expect(await send({ delivery: "auto", execution })).toBe("ask");
    expect(await send({ delivery: "queue", execution })).toBe("ask");
    expect(await send({ delivery: "steer", execution: undefined })).toBe("ask");
  });

  it("decides a task row's reach before it answers: inside, outside and missing", async ({
    storeFixture,
  }) => {
    const { f, database, setMode, connect, workFor } = await setup(storeFixture);
    const selected = await connect({ scope: "selected", tasks: true, resources: [] });
    const noTasks = await connect({
      scope: "selected",
      tasks: false,
      resources: [{ kind: "browser-profile", profileId }],
    });
    const everything = await connect({ scope: "everything" });
    const other = await connect({ scope: "everything" });
    const ownersTask = f.threadId;
    const lineageTask = (await storeFixture.createTaskForOwner(f.userId, `lineage-${randomUUID()}`))
      .id;
    const othersTask = (await storeFixture.createTaskForOwner(f.userId, `others-${randomUUID()}`))
      .id;
    await database
      .updateTable("threads")
      .set({ originConnectionId: selected.id })
      .where("id", "=", lineageTask)
      .execute();
    await database
      .updateTable("threads")
      .set({ originConnectionId: other.id })
      .where("id", "=", othersTask)
      .execute();
    const missing = createId("thread");
    const admission = async (callerKey: string, command: Command) => {
      const { answer, reason, face } = await admitCommand(database, {
        ownerUserId: f.userId,
        subject: commandSubject(callerKey),
        command,
      });
      return { answer, reason, face };
    };
    const taskRows = taskScopedRows();
    expect(taskRows.length).toBeGreaterThan(10);
    const nf = expect.objectContaining({ answer: "not_found", reason: undefined });
    for (const { type, onTask } of taskRows) {
      // A connection: its own lineage is in reach; the person's task (selected), another
      // connection's work (even with everything) and nothing at all read exactly alike.
      for (const [connection, inside, outside] of [
        [selected, lineageTask, ownersTask],
        [everything, ownersTask, othersTask],
      ] as const) {
        const key = `connection:${connection.id}`;
        const inReach = await admission(key, onTask(inside));
        const outOfReach = await admission(key, onTask(outside));
        const absent = await admission(key, onTask(missing));
        // These samples name neither a real Run nor a waiting message.
        if (
          type === "thread.input.steer" ||
          type === "node.stop" ||
          personViewOnly(type) ||
          (connection === selected && identityOnly(type))
        )
          expect(inReach.answer, type).toBe("not_found");
        else expect(inReach.answer, `${type} inside`).not.toBe("not_found");
        expect(outOfReach, `${type} outside`).toEqual(nf);
        expect(JSON.stringify(outOfReach), `${type} outside = missing`).toBe(
          JSON.stringify(absent),
        );
      }
      // A grant without tasks reaches no task at all.
      expect((await admission(`connection:${noTasks.id}`, onTask(lineageTask))).answer, type).toBe(
        "not_found",
      );
    }
    // Your own agent below Full access: the person's task at a higher mode is not its own work.
    await setMode("auto");
    await database
      .updateTable("threads")
      .set({ accessMode: "full-access" })
      .where("id", "=", othersTask)
      .execute();
    await workFor(null);
    const run = `run:${f.run.id}`;
    for (const { type, onTask } of taskRows) {
      if (personViewOnly(type)) continue;
      expect([type, (await admission(run, onTask(othersTask))).answer]).toEqual([type, "ask"]);
      expect([type, (await admission(run, onTask(missing))).answer]).toEqual([type, "not_found"]);
    }
  });

  it("reaches a Request, an automation, a tab and an agent through what they belong to", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const selected = await connect({ scope: "selected", tasks: true, resources: [] });
    const other = await connect({ scope: "everything" });
    const admit = async (callerKey: string, command: Command) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(callerKey),
          command,
        })
      ).answer;
    const self = `connection:${selected.id}`;
    // The person's own automation is outside a selected grant; a made-up one is not there.
    const occurrence = await storeFixture.startTriggerOccurrence(f, `reach-${randomUUID()}`);
    const triggerId = occurrence.triggerId;
    for (const type of ["trigger.update", "trigger.cancel", "trigger.status.set"] as const) {
      const on = (id: string) =>
        ({ ...sample(type), triggerId: id, input: { name: "Renamed" } }) as Command;
      expect(await admit(self, on(triggerId)), type).toBe("not_found");
      expect(await admit(self, on(createId("trigger"))), type).toBe("not_found");
      expect(await admit(`run:${f.run.id}`, on(triggerId))).not.toBe("not_found");
    }
    // Tabs, browsers and delegations no selected grant names: not there.
    const withInput = (type: Parameters<typeof sample>[0], input: object): Command =>
      Object.assign(sample(type), input);
    const ungranted: readonly Command[] = [
      withInput("tab.close", { tabIds: ["tab_missing"] }),
      withInput("tab.group.update", { groupId: "group_missing" }),
      withInput("browser.session.close", { sessionId: `bsn_${randomUUID()}` }),
      withInput("assignment.cancel", { assignmentId: `asg_${randomUUID()}` }),
      withInput("request.respond", { requestId: createId("request") }),
    ];
    for (const command of ungranted)
      expect([command.type, await admit(self, command)]).toEqual([command.type, "not_found"]);
    // Stop and Resume are the person's: no connection reaches them, its own included.
    for (const type of ["agent.stop", "agent.resume"] as const)
      for (const connectionId of [selected.id, other.id])
        expect([type, await admit(self, { ...sample(type), connectionId } as Command)]).toEqual([
          type,
          "not_found",
        ]);
  });

  it("admits a program, and refuses an expired connection, as the administration service did", async ({
    storeFixture,
  }) => {
    const { f, database, connect, connections } = await setup(storeFixture);
    const occurrence = await storeFixture.startTriggerOccurrence(f, `program-${randomUUID()}`);
    const program = `trigger:${occurrence.event.id}`;
    for (const type of administrationTypes)
      expect([
        type,
        (
          await admitCommand(database, {
            ownerUserId: f.userId,
            subject: commandSubject(program),
            command: sample(type),
          })
        ).answer,
      ]).toEqual([type, refusedToEveryAgent.has(type) ? "ask" : "now"]);
    const expired = await connect({ scope: "everything" });
    await database
      .updateTable("agentConnections")
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where("id", "=", expired.id)
      .execute();
    await expect(
      admitCommand(database, {
        ownerUserId: f.userId,
        subject: commandSubject(`connection:${expired.id}`),
        command: sample("harness.rename"),
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    void connections;
    // Resuming a chat account lets its senders reach the Home again: never now for an agent.
    expect(
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(`run:${f.run.id}`),
          command: { ...sample("channel.connection.status.set"), status: "connected" } as Command,
        })
      ).answer,
    ).toBe("ask");
  });

  it("refuses the work of a paused chat until the chat is back", async ({ storeFixture }) => {
    const { bridge, channels, configured, fixture } = await storeFixture.createBridgeFixture(
      `paused-${randomUUID().slice(0, 8)}`,
    );
    const admit = () =>
      admitCommand(storeFixture.database, {
        ownerUserId: fixture.userId,
        subject: commandSubject(`connection:${bridge.id}`),
        command: sample("thread.rename"),
      });
    await channels.setConnectionStatus(configured.connection.id, fixture.userId, "paused");
    await expect(admit()).rejects.toMatchObject({ code: "forbidden" });
  });

  /** A tab of the person's, or one a task opened, in a profile; and a browser using it. */
  async function browserFixtures(
    storeFixture: StoreFixture,
    f: Awaited<ReturnType<StoreFixture["startRunFixture"]>>,
  ) {
    const { database } = storeFixture;
    const browserRunner = await storeFixture.enrollBrowserRunner(
      f.userId,
      `Browser ${randomUUID().slice(0, 4)}`,
    );
    const newProfile = (name: string) =>
      storeFixture.store.createBrowserProfile({
        name,
        ownerId: f.userId,
        homeRunnerId: browserRunner,
        idempotencyKey: randomUUID(),
      });
    const profile = await newProfile(`Profile ${randomUUID().slice(0, 4)}`);
    const deviceId = await storeFixture.store.requireSelfDeviceId(f.runnerId);
    const tab = async (
      openedBy: "person" | { taskId: string } | { connectionId: string },
      profileId: typeof profile.id | null = profile.id,
    ) => {
      const id = createId("tab");
      await database
        .insertInto("personalTabs")
        .values({
          id,
          ownerId: f.userId,
          kind: "page",
          computerId: deviceId,
          title: "Bank",
          url: "https://bank.example",
          profileId,
          profileName: profileId === null ? null : "Profile",
          openedBy: JSON.stringify(openedBy) as never,
        } as never)
        .execute();
      return id;
    };
    const browserSession = async (threadId: string | null) => {
      const id = `bsn_${randomUUID()}`;
      await database
        .insertInto("browserSessions")
        .values({
          id,
          tabGroupId: id,
          origin: "agent",
          profileId: profile.id,
          placementKey: id,
          runnerId: f.runnerId,
          runtimeId: "runtime",
          state: "ready",
          createdAt: new Date(),
          updatedAt: new Date(),
        } as never)
        .execute();
      if (threadId)
        await database
          .insertInto("browserSessionUses")
          .values({
            id: randomUUID(),
            sessionId: id,
            threadId,
            runId: null,
            tabId: null,
            firstUsedAt: new Date(),
            lastUsedAt: new Date(),
          } as never)
          .execute();
      return id;
    };
    return { profile, newProfile, tab, browserSession };
  }

  it("checks a dedicated browser for every command and for work done by a task", async ({
    storeFixture,
  }) => {
    const { f, database, connect, workFor } = await setup(storeFixture);
    const { profile, newProfile, tab, browserSession } = await browserFixtures(storeFixture, f);
    const profileId = profile.id;
    const other = await newProfile("Other");
    const deviceId = await storeFixture.store.requireSelfDeviceId(profile.homeRunnerId!);
    const tabId = await tab("person");
    const sessionId = await browserSession(f.threadId);
    const groupId = `tgr_${randomUUID()}`;
    await database
      .insertInto("tabLayouts")
      .values({
        ownerId: f.userId,
        items: JSON.stringify([
          {
            kind: "group",
            group: { groupId, name: "Pages", color: "blue", collapsed: false, tabIds: [tabId] },
          },
        ]) as never,
      })
      .onConflict((c) =>
        c.column("ownerId").doUpdateSet((eb) => ({ items: eb.ref("excluded.items") })),
      )
      .execute();
    const maker = await connect({ scope: "everything" });
    const commands = [
      { type: "tab.open", target: { kind: "page", url: "https://a.example", profileId } },
      { type: "tab.close", tabIds: [tabId] },
      { type: "tab.group.close", groupId },
      { type: "browser.session.start", input: { threadId: f.threadId, profileId } },
      { type: "browser.session.close", sessionId },
      { type: "browser.profile.rename", profileId, name: "Another" },
      { type: "browser.sign-in.copy", from: profileId, to: other.id },
      { type: "browser.sign-in.copy", from: other.id, to: profileId },
    ];
    const check = async (key: string, allowed: boolean) => {
      for (const command of commands) {
        const { answer } = await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(key),
          command: { idempotencyKey: randomUUID(), ...command } as never,
        });
        expect.soft(answer !== "not_found", key + " " + command.type).toBe(allowed);
      }
    };
    await database
      .updateTable("browserProfiles")
      .set({ madeForConnectionId: maker.id })
      .where("id", "=", profileId)
      .execute();
    await check("connection:" + maker.id, true);
    await workFor(maker.id);
    await check("run:" + f.run.id, true);
    for (const grant of [
      { scope: "everything" },
      { scope: "selected", tasks: true, resources: [{ kind: "device", deviceId }] },
    ] as const) {
      const agent = await connect(grant);
      await check("connection:" + agent.id, false);
      await workFor(agent.id);
      await check("run:" + f.run.id, false);
    }
    await workFor(null);
    await check("run:" + f.run.id, true);
  });

  it("reaches a tab group only when every tab in it is reached: tab.group.close (K)", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const { profile, newProfile, tab } = await browserFixtures(storeFixture, f);
    const other = await newProfile(`Other ${randomUUID().slice(0, 4)}`);
    const inProfile = await tab("person");
    const alsoInProfile = await tab("person");
    const elsewhere = await tab("person", other.id);
    const group = (groupId: string, tabIds: readonly string[]) => ({
      kind: "group",
      group: { groupId, name: groupId, color: "blue", collapsed: false, tabIds },
    });
    const held = `tgr_${randomUUID()}`;
    const mixed = `tgr_${randomUUID()}`;
    const none = `tgr_${randomUUID()}`;
    await database
      .insertInto("tabLayouts")
      .values({
        ownerId: f.userId,
        items: JSON.stringify([
          group(held, [inProfile, alsoInProfile]),
          group(mixed, [inProfile, elsewhere]),
          group(none, [elsewhere]),
        ]) as never,
      })
      .onConflict((conflict) =>
        conflict.column("ownerId").doUpdateSet((eb) => ({ items: eb.ref("excluded.items") })),
      )
      .execute();
    const close = (groupId: string) => ({ type: "tab.group.close", groupId });
    const admit = async (subject: Parameters<typeof admitCommand>[1]["subject"], groupId: string) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject,
          command: { idempotencyKey: randomUUID(), ...close(groupId) } as never,
        })
      ).answer;
    // The person: admitted, as every command of theirs.
    expect(await admit({ kind: "person" }, held)).toBe("now");
    // A connected agent holding the profile every tab of the group is in: admitted (the person's
    // handler still answers it, so the door asks them).
    const holder = await connect({
      scope: "selected",
      tasks: false,
      resources: [{ kind: "browser-profile", profileId: profile.id }],
    });
    expect(await admit(commandSubject(`connection:${holder.id}`), held)).not.toBe("not_found");
    // Holding only some of its tabs, or none: like a group that does not exist (rule 5).
    expect(await admit(commandSubject(`connection:${holder.id}`), mixed)).toBe("not_found");
    expect(await admit(commandSubject(`connection:${holder.id}`), none)).toBe("not_found");
    expect(await admit(commandSubject(`connection:${holder.id}`), `tgr_${randomUUID()}`)).toBe(
      "not_found",
    );
  });

  it("checks Guest and named starts like page opens and closes by opener in every mode", async ({
    storeFixture,
  }) => {
    const { f, database, connect, setMode, workFor } = await setup(storeFixture);
    const { profile, newProfile, browserSession } = await browserFixtures(storeFixture, f);
    const sessionId = await browserSession(f.threadId);
    const url = "https://bank.example/";
    const answer = async (command: Record<string, unknown>) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(`run:${f.run.id}`),
          command: { idempotencyKey: randomUUID(), ...command } as Command,
        })
      ).answer;
    const start = {
      type: "browser.session.start",
      input: { threadId: f.threadId, reuseExisting: true, initialUrl: url },
    };
    const named = { ...start, input: { ...start.input, profileId: profile.id } };
    const guest = { ...start, input: { ...start.input, fresh: true } };
    const page = { type: "tab.open", target: { kind: "page", profileId: profile.id, url } };
    const close = { type: "browser.session.close", sessionId };
    await setMode("approval-required");
    expect(await answer(named)).toBe("now");
    for (const mode of ["approval-required", "auto", "full-access"] as const) {
      const agent = await connect({ scope: "everything" }, mode);
      await setMode(mode);
      await workFor(agent.id);
      await database
        .updateTable("threads")
        .set({ originConnectionId: agent.id })
        .where("id", "=", f.threadId)
        .execute();
      for (const [command, id] of [
        [guest, null],
        [named, profile.id],
      ] as const) {
        expect(await answer(command), mode).toBe(await answer(page));
        await expect(
          answer({ ...command, input: { ...command.input, initialUrl: "file:///private" } }),
        ).rejects.toMatchObject({ code: "forbidden" });
        await database
          .updateTable("browserSessions")
          .set({ profileId: id, opener: jsonValue({ kind: "person", userId: f.userId }) })
          .where("id", "=", sessionId as never)
          .execute();
        expect(await answer(close), mode).toBe(mode === "full-access" ? "now" : "ask");
        await database
          .updateTable("browserSessions")
          .set({ opener: jsonValue({ kind: "task", threadId: f.threadId, runId: f.run.id }) })
          .where("id", "=", sessionId as never)
          .execute();
        expect(await answer(close), mode).toBe("now");
        await database
          .updateTable("browserSessions")
          .set({ opener: jsonValue({ kind: "agent", connectionId: agent.id }) })
          .where("id", "=", sessionId as never)
          .execute();
        expect(await answer(close), mode).toBe("now");
      }
      if (mode === "approval-required") {
        const dedicated = await newProfile("Task browser");
        await database
          .updateTable("browserProfiles")
          .set({ madeForConnectionId: agent.id })
          .where("id", "=", dedicated.id)
          .execute();
        expect(await answer({ ...named, input: { ...named.input, profileId: dedicated.id } })).toBe(
          "now",
        );
      }
    }
  });

  it("keeps a Home question out of reach on every connected response face", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const agent = await connect({ scope: "everything" });
    const created = await storeFixture.store.requests.create({
      callId: `direct-${randomUUID()}`,
      kind: "person.question",
      mode: "durable",
      originatingHomeKey: randomUUID(),
      originatingThreadId: null,
      payload: { kind: "person.question" },
      presentation: {
        kind: "form",
        title: "Which one?",
        fields: [{ id: "a", prompt: "Which?", custom: true, multiSelect: false, secret: false }],
      },
      requestedBy: f.userId,
      requiredActor: "requester",
    });
    const respond = async (callerKey: string) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(callerKey),
          command: {
            type: "request.respond",
            idempotencyKey: randomUUID(),
            requestId: created.request.id,
            response: { kind: "external", value: { decision: "declined" } },
          } as never,
        })
      ).answer;
    expect(await respond(`connection:${agent.id}`)).toBe("not_found");
    expect(await respond(`run:${f.run.id}`)).toBe("not_found");
    for (const response of [
      { type: "request.respond", response: { kind: "external", value: { decision: "allowed" } } },
      {
        type: "browser.sign-in.respond",
        decision: { decision: "allow", sourceId: `bsr_${randomUUID()}` },
      },
      { type: "browser.sign-in.respond", decision: { decision: "decline" } },
      { type: "browser.password-sign-in.respond", decision: { kind: "decline" } },
      {
        type: "browser.password-sign-in.respond",
        decision: {
          kind: "approve",
          loginId: randomUUID(),
          revision: 1,
          remember: false,
          permissionVersion: 6,
        },
      },
    ]) {
      const answer = async (requestId: RequestId) => {
        const { answer, reason, face } = await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(`connection:${agent.id}`),
          command: { ...response, requestId, idempotencyKey: randomUUID() } as never,
        });
        return { answer, reason, face };
      };
      const actual = await answer(created.request.id);
      expect(actual.answer, response.type).toBe("not_found");
      expect(actual).toEqual(await answer(createId("request")));
    }
  });

  it("distinguishes a connection's Run from the task that received it", async ({
    storeFixture,
  }) => {
    const { f, database, setMode, connect, workFor } = await setup(storeFixture);
    const agent = await connect({ scope: "everything" }, "approval-required");
    await setMode("approval-required");
    await workFor(agent.id);
    const answer = async (command: Record<string, unknown>) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(`run:${f.run.id}`),
          command: { idempotencyKey: randomUUID(), threadId: f.threadId, ...command } as Command,
        })
      ).answer;
    const changes = [
      { type: "thread.rename", title: "Updated" },
      { type: "thread.stop" },
      { type: "thread.done.set", done: true },
    ];
    for (const command of changes) expect(await answer(command), command.type).toBe("ask");
    expect(await answer({ type: "run.interrupt", runId: f.run.id })).toBe("now");
    expect(await answer({ type: "thread.start", parentThreadId: f.threadId })).toBe("now");
    await database
      .updateTable("threads")
      .set({ originConnectionId: agent.id })
      .where("id", "=", f.threadId)
      .execute();
    for (const command of changes) expect(await answer(command), command.type).toBe("now");
  });

  it("distinguishes its Run's subagent and its own delegation from another's", async ({
    storeFixture,
  }) => {
    const { f, database, setMode, connect, workFor } = await setup(storeFixture);
    const agent = await connect({ scope: "everything" }, "approval-required");
    await setMode("approval-required");
    const delegate = (title: string) =>
      storeFixture.store.delegateThread({
        accessMode: "approval-required",
        createdBy: f.userId,
        environmentId: f.environmentId,
        harnessInstanceId: f.harnessInstance.id,
        idempotencyKey: randomUUID(),
        modelSelection: testModelSelection,
        origin: { kind: "run", parentRunId: f.run.id, parentThreadId: f.thread.id },
        task: [{ type: "text", text: title }],
        title,
      });
    const previous = await delegate("First");
    const child = await delegate("Second");
    await Promise.all([
      workFor(agent.id),
      database
        .updateTable("runs")
        .set({ connectionId: agent.id })
        .where("id", "=", child.run.id)
        .execute(),
    ]);
    const direct = `connection:${agent.id}`;
    const answer = async (command: Command, key = `run:${f.run.id}`) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(key),
          command,
        })
      ).answer;
    const stop = { ...sample("node.stop"), threadId: f.threadId, runId: f.run.id };
    expect(await answer(stop)).toBe("now");
    const previousNode = { ...stop, threadId: previous.thread.id, runId: previous.run.id };
    expect(await answer(previousNode)).toBe("ask");
    const other = await connect({ scope: "everything" });
    await database
      .updateTable("runs")
      .set({ connectionId: other.id })
      .where("id", "=", previous.run.id)
      .execute();
    expect(await answer(previousNode)).toBe("not_found");
    expect(await answer(previousNode, direct)).toBe("not_found");
    const cancel = { ...sample("assignment.cancel"), assignmentId: child.assignment.id };
    expect(await answer(cancel)).toBe("now");
    expect(await answer(cancel, direct)).toBe("now");
    expect(await answer({ ...cancel, assignmentId: previous.assignment.id }, direct)).toBe("ask");
  });

  it("readmits an approved stop and leaves another connection's child running", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const agent = await connect({ scope: "everything" }, "approval-required");
    const other = await connect({ scope: "everything" });
    const child = await storeFixture.store.delegateThread({
      accessMode: f.thread.accessMode,
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: randomUUID(),
      modelSelection: testModelSelection,
      origin: { kind: "run", parentRunId: f.run.id, parentThreadId: f.thread.id },
      task: [{ type: "text", text: "Review" }],
      title: "Review",
    });
    await database
      .updateTable("threads")
      .set({ originConnectionId: other.id })
      .where("id", "=", child.thread.id)
      .execute();
    const stop = {
      type: "thread.stop",
      idempotencyKey: randomUUID(),
      threadId: f.threadId,
      requestedBy: f.userId,
      subject: commandSubject(`connection:${agent.id}`),
      authoritySource: { kind: "mcp" },
      readmit: vi.fn(async () => {}),
    } as const;
    const scope = await storeFixture.store.taskStopScope(stop);
    expect(scope.threadIds).toEqual([f.threadId]);
    const status = () =>
      database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", child.run.id)
        .executeTakeFirst();
    const before = await status();
    await storeFixture.store.stopTask(stop, new Set(scope.threadIds));
    expect(stop.readmit).toHaveBeenCalled();
    expect(await status()).toEqual(before);
  });

  it("lets an Auto connection close a tab its own direct work opened, and asks about the person's (G2d)", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const { profile, tab } = await browserFixtures(storeFixture, f);
    const auto = await connect(
      {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: profile.id }],
      },
      "auto",
    );
    const work = await openAgentWork(database, { userId: f.userId, connectionId: auto.id });
    const admit = async (tabIds: readonly string[]) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: { kind: "binding", bindingId: work.bindingId },
          command: { idempotencyKey: randomUUID(), type: "tab.close", tabIds } as never,
        })
      ).answer;
    expect(await admit([await tab({ connectionId: auto.id })])).toBe("now");
    expect(await admit([await tab("person")])).toBe("ask");
    // Another agent's tab is not its own work.
    expect(await admit([await tab({ connectionId: `mcn_${randomUUID()}` })])).toBe("ask");
  });

  it("asks a Supervised agent about tabs, browsers and setups it did not open (D3, D4)", async ({
    storeFixture,
  }) => {
    const { f, database, setMode, connect } = await setup(storeFixture);
    const { profile, tab, browserSession } = await browserFixtures(storeFixture, f);
    const admit = async (callerKey: string, command: Record<string, unknown>) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(callerKey),
          command: { idempotencyKey: randomUUID(), ...command } as never,
        })
      ).answer;
    // A Supervised connected agent holding only that profile, no Tasks.
    const supervised = await connect(
      {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: profile.id }],
      },
      "approval-required",
    );
    const key = `connection:${supervised.id}`;
    const persons = await tab("person");
    const session = await browserSession(null);
    expect(
      await admit(key, {
        type: "tab.open",
        target: { kind: "page", url: "https://bank.example", profileId: profile.id },
      }),
    ).toBe("ask");
    expect(await admit(key, { type: "tab.close", tabIds: [persons] })).toBe("ask");
    expect(
      await admit(key, { type: "tab.organize", tabIds: [persons], group: { kind: "none" } }),
    ).toBe("ask");
    expect(await admit(key, { type: "browser.session.close", sessionId: session })).toBe("ask");
    const everything = await connect({ scope: "everything" }, "approval-required");
    const work = await openAgentWork(database, { userId: f.userId, connectionId: everything.id });
    expect(await admit(work.bindingId, { type: "tab.reopen", tabId: persons })).toBe("ask");
    expect(await admit(work.bindingId, { type: "browser.session.close", sessionId: session })).toBe(
      "ask",
    );
    // Your own agent, Supervised: a full-access task's tab is not its own work; a missing group
    // and a missing setup are not there at all; a full-access task's setup is not its own work.
    await setMode("approval-required");
    const other = await storeFixture.createTaskForOwner(f.userId, `full-${randomUUID()}`);
    await database
      .updateTable("threads")
      .set({ accessMode: "full-access" })
      .where("id", "=", other.id)
      .execute();
    const run = `run:${f.run.id}`;
    expect(await admit(run, { type: "tab.close", tabIds: [await tab({ taskId: other.id })] })).toBe(
      "ask",
    );
    expect(
      await admit(run, { type: "tab.close", tabIds: [await tab({ taskId: f.threadId })] }),
    ).toBe("now");
    expect(
      await admit(run, { type: "tab.group.update", groupId: "tgr_missing", name: "Bank" }),
    ).toBe("not_found");
  });

  it("asks a connection before reopening an unnamed tab and checks the opener of a named tab", async ({
    storeFixture,
  }) => {
    const { f, database, connect, setMode, workFor } = await setup(storeFixture);
    const { tab } = await browserFixtures(storeFixture, f);
    const persons = await tab("person");
    const reopen = { type: "tab.reopen", idempotencyKey: randomUUID() } as const;
    const open: Command<"tab.open"> = {
      type: "tab.open",
      idempotencyKey: randomUUID(),
      target: { kind: "page", guest: true, url: "https://a.example" },
    };
    const answer = async (key: string, command: Command) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(key),
          command,
        })
      ).answer;
    for (const mode of ["approval-required", "auto", "full-access"] as const) {
      const agent = await connect({ scope: "everything" }, mode);
      const work = await openAgentWork(database, { userId: f.userId, connectionId: agent.id });
      const own = await tab({ connectionId: agent.id });
      const expected = mode === "full-access" ? "now" : "ask";
      expect(await answer(work.bindingId, reopen), mode).toBe(expected);
      expect(await answer(work.bindingId, { ...reopen, tabId: own }), mode).toBe("now");
      expect(await answer(work.bindingId, { ...reopen, tabId: persons }), mode).toBe(expected);
      expect(await answer(work.bindingId, open), mode).toBe(
        mode === "approval-required" ? "ask" : "now",
      );
    }
    const selected = await connect({ scope: "selected", tasks: true, resources: [] });
    expect(await answer(`connection:${selected.id}`, reopen)).toBe("not_found");
    await expect(
      admitCommand(database, {
        ownerUserId: f.userId,
        subject: { kind: "person" },
        command: reopen,
      }),
    ).resolves.toMatchObject({ answer: "now" });
    await setMode("auto");
    const run = `run:${f.run.id}`;
    expect(await answer(run, reopen)).toBe("now");
    const agent = await connect({ scope: "everything" }, "auto");
    await workFor(agent.id);
    expect(await answer(run, reopen)).toBe("ask");
    expect(await answer(run, { ...reopen, tabId: await tab({ taskId: f.threadId }) })).toBe("now");
    expect(await answer(run, { ...reopen, tabId: persons })).toBe("ask");
    expect(await answer(run, open)).toBe("now");
  });

  it("reads an existing thing out of reach exactly like a missing one", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const { profile, tab, browserSession } = await browserFixtures(storeFixture, f);
    const selected = await connect({ scope: "selected", tasks: true, resources: [] });
    const key = `connection:${selected.id}`;
    const answer = async (command: Record<string, unknown>) => {
      const {
        answer: a,
        reason,
        face,
      } = await admitCommand(database, {
        ownerUserId: f.userId,
        subject: commandSubject(key),
        command: { idempotencyKey: randomUUID(), ...command } as never,
      });
      return JSON.stringify({ a, reason, face });
    };
    const question = await ownQuestion(storeFixture, f);
    for (const [existing, missing] of [
      [
        { type: "tab.close", tabIds: [await tab("person")] },
        { type: "tab.close", tabIds: ["tab_missing"] },
      ],
      [
        { type: "browser.session.close", sessionId: await browserSession(f.threadId) },
        { type: "browser.session.close", sessionId: `bsn_${randomUUID()}` },
      ],
      [
        { type: "request.respond", requestId: question, response: { kind: "external" } },
        { type: "request.respond", requestId: createId("request"), response: { kind: "external" } },
      ],
      [
        {
          type: "tab.open",
          target: { kind: "page", url: "https://a.example", profileId: profile.id },
        },
        {
          type: "tab.open",
          target: { kind: "page", url: "https://a.example", profileId: createId("browserProfile") },
        },
      ],
      [
        { type: "browser.session.start", input: { threadId: f.threadId, profileId: profile.id } },
        {
          type: "browser.session.start",
          input: { threadId: f.threadId, profileId: createId("browserProfile") },
        },
      ],
    ] as const)
      expect(await answer(existing), existing.type).toBe(await answer(missing));
    expect(JSON.parse(await answer({ type: "tab.close", tabIds: ["tab_missing"] })).a).toBe(
      "not_found",
    );
  });

  it("asks a Supervised agent before it starts work above its mode, and reaches its own Requests (D9)", async ({
    storeFixture,
  }) => {
    const { f, database, setMode, connect } = await setup(storeFixture);
    await setMode("approval-required");
    const create = await admitCommand(database, {
      ownerUserId: f.userId,
      subject: commandSubject(`run:${f.run.id}`),
      command: {
        type: "thread.start" as const,
        content: [{ type: "text" as const, text: "Start task" }],
        execution: { accessMode: "full-access" },
        idempotencyKey: randomUUID(),
        input: {},
      } as never,
    });
    expect(create.answer).toBe("ask");
    // A direct-work connection (no Tasks switch) answers the Requests it asked itself; another
    // connection's are not there.
    const direct = await connect({ scope: "selected", tasks: false, resources: [] });
    const elsewhere = await connect({ scope: "selected", tasks: false, resources: [] });
    const work = await openAgentWork(database, { userId: f.userId, connectionId: direct.id });
    const created = await storeFixture.store.requests.create({
      callId: `direct-${randomUUID()}`,
      kind: "person.question",
      mode: "durable",
      originatingConnectionId: direct.id,
      originatingThreadId: null,
      payload: { kind: "person.question" },
      presentation: {
        kind: "form",
        title: "Which one?",
        fields: [{ id: "a", prompt: "Which?", custom: true, multiSelect: false, secret: false }],
      },
      requestedBy: f.userId,
      requiredActor: "requester",
    });
    const respond = async (callerKey: string) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(callerKey),
          command: {
            type: "request.respond",
            idempotencyKey: randomUUID(),
            requestId: created.request.id,
            response: { kind: "external", value: { decision: "declined" } },
          } as never,
        })
      ).answer;
    expect(await respond(work.bindingId)).not.toBe("not_found");
    expect(await respond(`connection:${elsewhere.id}`)).toBe("not_found");
  });

  it("holds an agent's default-mode change to what the store sees, and a plugin to the grant", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const callerKey = `run:${f.run.id}`;
    const remember = (accessMode: ThreadAccessMode) => {
      const command = {
        type: "execution.preferences.remember",
        idempotencyKey: randomUUID(),
        accessMode,
      } as unknown as Command & { readonly idempotencyKey: string };
      return storeFixture.store.rememberExecutionChoice(
        f.userId,
        { accessMode },
        {
          requestedBy: f.userId,
          idempotencyKey: command.idempotencyKey,
          type: command.type,
          request: { accessMode },
          authoritySource: { kind: "mcp", callerKey },
          ...commandAdmission({
            ownerUserId: f.userId,
            subject: commandSubject(callerKey),
            command,
          }),
        },
      );
    };
    // The person sets new tasks to start in Auto; an agent raising that is theirs to approve.
    await storeFixture.store.rememberExecutionChoice(f.userId, { accessMode: "auto" });
    await expect(remember("full-access")).rejects.toMatchObject({
      code: "forbidden",
      reason: "authority-changed",
    });
    expect(await remember("approval-required")).toMatchObject({ accessMode: "approval-required" });
    // A new version of a plugin: a selected grant without it reads nothing, with it asks.
    await seedRetainedPackage(database, {
      ownerId: f.userId,
      id: "github",
      name: "GitHub",
      digest: "a".repeat(64),
    });
    const without = await connect({ scope: "selected", tasks: true, resources: [] });
    const withIt = await connect({
      scope: "selected",
      tasks: true,
      resources: [
        { kind: "plugin", target: { kind: "installed", pluginId: "github" }, access: "read-write" },
      ],
    });
    const activate = async (key: string) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(key),
          command: {
            type: "plugins.version.activate",
            idempotencyKey: randomUUID(),
            pluginId: "github",
            versionId: "v2",
          } as never,
        })
      ).answer;
    expect(await activate(`connection:${without.id}`)).toBe("not_found");
    expect(await activate(`connection:${withIt.id}`)).toBe("ask");
  });

  it("admits a server start in another connection's task only with everything", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const publisher = await connect({ scope: "everything" });
    const other = await connect({ scope: "everything" });
    // A task in the other connection's lineage.
    const task = await storeFixture.createTaskForOwner(f.userId, `other-${randomUUID()}`);
    await database
      .updateTable("threads")
      .set({ originConnectionId: other.id })
      .where("id", "=", task.id)
      .execute();
    const computerId = await storeFixture.enrollBrowserRunner(f.userId, "Server computer");
    const deviceId = await storeFixture.store.requireSelfDeviceId(computerId);
    const { pluginId } = await publishTestPlugin(database, {
      ownerId: f.userId,
      name: "Task server",
      publishKey: randomUUID(),
      originConnectionId: publisher.id,
      computerId,
      server: {
        kind: "launch",
        launch: {
          type: "stdio",
          command: "node",
          args: ["server.js"],
          cwd: "/plugin",
          env: {},
          secrets: [],
        },
      },
      pageSource: null,
    });
    const start = () =>
      admitCommand(database, {
        ownerUserId: f.userId,
        subject: {
          kind: "connection",
          agentConnectionId: publisher.id,
          threadId: task.id,
        },
        command: { type: "plugins.server.start", pluginId, idempotencyKey: randomUUID() },
      });
    await expect(start()).resolves.toMatchObject({
      answer: "now",
      execution: { threadId: task.id },
    });
    await database
      .updateTable("agentConnections")
      .set({
        grant: jsonValue({
          scope: "selected",
          tasks: true,
          resources: [{ kind: "device", deviceId }],
        } satisfies AgentGrant),
      })
      .where("id", "=", publisher.id)
      .execute();
    await expect(start()).rejects.toMatchObject({
      code: "forbidden",
      message: "Task is unavailable",
    });
  });

  it("answers every plugin command for its Full-access publisher", async ({ storeFixture }) => {
    const { f, database, connect, workFor } = await setup(storeFixture);
    const publisher = await connect({ scope: "everything" });
    const computerId = await storeFixture.enrollBrowserRunner(f.userId, "Publisher's Home");
    const targetDeviceId = await storeFixture.store.requireSelfDeviceId(computerId);
    const { pluginId } = await publishTestPlugin(database, {
      ownerId: f.userId,
      name: "Own plugin",
      publishKey: randomUUID(),
      originConnectionId: publisher.id,
      computerId,
      server: {
        kind: "launch",
        launch: {
          type: "stdio",
          command: "node",
          args: ["server.js"],
          cwd: "/plugin",
          env: {},
          secrets: [],
        },
      },
      pageSource: null,
    });
    const recordEnabler = (id: string, enablerConnectionId: string | null) =>
      database
        .insertInto("pluginScheduleAuthority")
        .values({
          pluginId: id,
          scheduleName: "tick",
          enablerThreadId: null,
          enablerConnectionId,
          modeCeiling: "full-access",
          admittedGrantRevision: enablerConnectionId === null ? null : 1,
          updatedAt: new Date(),
        })
        .execute();
    await recordEnabler(pluginId, publisher.id);
    const alwaysAsk = new Set<CommandType>([
      "plugins.share.grant",
      "plugins.server.secrets.set",
      "plugins.account.link",
      "plugins.webhook.setup.complete",
      "plugin.oauthApp.save",
    ]);
    const commands: { command: Command; answer: "now" | "ask" | "not_found" }[] = [];
    for (const type of Object.keys(commandTable) as CommandType[]) {
      if (commandTable[type].family !== "plugins") continue;
      const { command: sample } = sampleCommand(type);
      const command =
        sample.type === "plugin.authorization.prepare"
          ? { ...sample, input: { ...sample.input, plugin: pluginId } }
          : sample.type === "plugins.server.install" || sample.type === "plugins.server.uninstall"
            ? { ...sample, pluginId, deviceId: targetDeviceId }
            : sample.type === "plugins.schedule.run"
              ? { ...sample, pluginId, schedule: "tick" }
              : sample.type === "plugins.publish" || "pluginId" in sample
                ? { ...sample, pluginId }
                : sample;
      const answer = connectScreen.has(type) ? "not_found" : alwaysAsk.has(type) ? "ask" : "now";
      commands.push({ command, answer });
    }
    const key = () => ({ idempotencyKey: randomUUID() });
    commands.push(
      {
        command: {
          type: "plugins.publish",
          name: "New",
          parts: { pages: { path: "x" } },
          ...key(),
        },
        answer: "now",
      },
      {
        command: {
          type: "plugins.install",
          source: { kind: "catalog", catalogId: "github" },
          ...key(),
        },
        answer: "now",
      },
      {
        command: {
          type: "skill.enabled.set",
          name: "notes",
          enabled: true,
          expectedRevision: 0,
          ...key(),
        },
        answer: "ask",
      },
      {
        command: { type: "plugins.connection.set", pluginId, connection: null, ...key() },
        answer: "now",
      },
      {
        command: {
          type: "plugins.connection.set",
          pluginId,
          connection: { grant: { scope: "everything" }, accessMode: "full-access" },
          ...key(),
        },
        answer: "now",
      },
      {
        command: {
          type: "plugins.schedule.configure",
          pluginId,
          schedule: "tick",
          enabled: true,
          ...key(),
        },
        answer: "now",
      },
      {
        command: { type: "ui.publish", platform: "web", path: "ui/dist", ...key() },
        answer: "now",
      },
    );
    const admit = (command: Command, callerKey = `connection:${publisher.id}`) =>
      admitCommand(database, {
        ownerUserId: f.userId,
        subject: commandSubject(callerKey),
        command,
      });
    for (const { command, answer } of commands)
      expect.soft((await admit(command)).answer, command.type).toBe(answer);

    const activate = { type: "plugins.version.activate", pluginId, version: 1, ...key() } as const;
    const work = await openAgentWork(database, { userId: f.userId, connectionId: publisher.id });
    await workFor(publisher.id);
    await expect(admit(activate, work.bindingId)).resolves.toMatchObject({
      answer: "now",
    });
    await expect(admit(activate, `run:${f.run.id}`)).resolves.toMatchObject({ answer: "now" });

    const other = await connect({ scope: "everything" });
    await expect(admit(activate, `connection:${other.id}`)).resolves.toMatchObject({
      answer: "ask",
      reason: "lineage",
    });

    const personalPlugin = "personal-schedules";
    await seedRetainedPackage(database, {
      ownerId: f.userId,
      id: personalPlugin,
      name: "Personal schedules",
      digest: "a".repeat(64),
    });
    const start = {
      type: "plugins.workflow.start",
      pluginId: personalPlugin,
      workflow: "flow",
      input: {},
      ...key(),
    } as const;
    const enable = {
      type: "plugins.schedule.configure",
      pluginId: personalPlugin,
      schedule: "tick",
      enabled: true,
      ...key(),
    } as const;
    const runSchedule = {
      type: "plugins.schedule.run",
      pluginId: personalPlugin,
      schedule: "tick",
      scheduleId: "copy",
      ...key(),
    } as const;
    await expect(admit(start)).resolves.toMatchObject({ answer: "now" });
    await expect(admit(enable)).resolves.toMatchObject({ answer: "now" });
    await recordEnabler(personalPlugin, publisher.id);
    await expect(admit(enable)).resolves.toMatchObject({ answer: "now" });
    await expect(admit(runSchedule)).resolves.toMatchObject({ answer: "now" });
    const otherKey = `connection:${other.id}`;
    await expect(admit(enable, otherKey)).resolves.toMatchObject({
      answer: "ask",
      reason: "lineage",
    });
    await expect(admit(runSchedule, otherKey)).resolves.toMatchObject({
      answer: "ask",
      reason: "lineage",
    });
  });

  it("admits personal Runs on plugins published by a connection, and any early run of a schedule nobody enabled", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const publisher = await connect({ scope: "everything" });
    const { pluginId } = await publishTestPlugin(database, {
      ownerId: f.userId,
      name: "Connection plugin",
      publishKey: randomUUID(),
      originConnectionId: publisher.id,
      pages: { sha256: "a".repeat(64), sizeBytes: 10 },
      pageSource: "pages",
    });
    const idempotencyKey = randomUUID();
    const runSchedule = {
      type: "plugins.schedule.run",
      pluginId,
      schedule: "unconfigured",
      scheduleId: "copy",
      idempotencyKey,
    } as const;
    const commands: Command[] = [
      { type: "plugins.version.activate", pluginId, version: 1, idempotencyKey },
      {
        type: "plugins.publish",
        pluginId,
        name: "Connection plugin",
        parts: { pages: { path: "site" } },
        idempotencyKey,
      },
      runSchedule,
    ];
    const admit = (key: string, command: Command) =>
      admitCommand(database, { ownerUserId: f.userId, subject: commandSubject(key), command });
    for (const command of commands)
      expect.soft(await admit(`run:${f.run.id}`, command), command.type).toMatchObject({
        answer: "now",
      });
    // Setup includes the provider's state and its signing secret, entered locally.
    const webhook = {
      type: "plugins.webhook.setup.complete",
      pluginId,
      webhookId: "hook",
      idempotencyKey,
    } as Command;
    expect(await admit(`run:${f.run.id}`, webhook)).toMatchObject({ answer: "ask" });
    // Nobody enabled this schedule, so its early run borrows no one's authority: the scheduler
    // declines the firing. Another connection has nothing to ask the person about.
    const other = await connect({ scope: "everything" });
    expect(await admit(`connection:${other.id}`, runSchedule)).toMatchObject({ answer: "now" });
  });

  for (const part of ["pages", "sandbox", "server"] as const)
    it(`checks the connection again at the maker's ${part} commit after the person takes over`, async ({
      storeFixture,
    }) => {
      const { f, database, connections, connect } = await setup(storeFixture);
      const maker = await connect({ scope: "everything" });
      const ownerId = f.userId;
      const subject = commandSubject(`connection:${maker.id}`);
      const name = "Calendar";
      const pages = { sha256: "a".repeat(64), sizeBytes: 10 };
      const { pluginId } = await publishTestPlugin(database, {
        ownerId,
        name,
        publishKey: randomUUID(),
        originConnectionId: maker.id,
        pages,
        pageSource: "pages",
      });
      const connection = { grant: { scope: "everything" }, accessMode: "full-access" } as const;
      const target = { userId: ownerId, pluginId, connection };
      await connections.bindPlugin({ ...target, subject, widening: "parent-delegation" });

      const plugins = new PluginStore(database);
      const publishKey = randomUUID();
      const launch = { command: "node", args: ["server.js"], cwd: "/plugin", env: {}, secrets: [] };
      const command: Command = {
        type: "plugins.publish",
        pluginId,
        name,
        idempotencyKey: publishKey,
        parts:
          part === "server"
            ? {
                server: {
                  kind: "launch",
                  targetDeviceId: await storeFixture.store.requireSelfDeviceId(f.runnerId),
                  launch,
                },
              }
            : part === "pages"
              ? { pages: { path: "site" } }
              : { sandbox: { path: "app" } },
      };
      const request = { ownerUserId: ownerId, subject, command };
      await expect(admitCommand(database, request)).resolves.toMatchObject({ answer: "now" });
      const selection = {
        ownerId,
        pluginId,
        name,
        publishKey,
        callerKey: `connection:${maker.id}`,
        originConnectionId: maker.id,
      };
      const reserved = await plugins.reserve(selection);
      if (reserved.kind === "replay") throw new Error("Unexpected replay");
      const { nextVersion } = reserved;
      const parts: PluginParts =
        part === "server"
          ? { pageSource: null, server: { kind: "launch", launch: { ...launch, type: "stdio" } } }
          : part === "sandbox"
            ? {
                pageSource: "sandbox",
                sandbox: {
                  deploymentId: randomUUID(),
                  buildId: randomUUID(),
                  sourceRef: "files",
                  sourceCommit: null,
                  hasPage: true,
                },
              }
            : { pages, pageSource: "pages" };
      const staged =
        parts.server &&
        (await new PluginServerStore(database).stage({
          ownerId,
          pluginId,
          computerId: f.runnerId,
          descriptor: parts.server,
          version: nextVersion,
        }));
      // Same grant, different authority. Disconnecting the maker no longer ends this connection.
      await connections.bindPlugin({ ...target, subject: { kind: "person" }, widening: "person" });
      const commit = () =>
        commitPersonalMutation(database, (tx) =>
          plugins.commitVersion(tx, {
            ...selection,
            ...parts,
            nextVersion,
            admit: commandAdmission(request).admit,
            ...(staged
              ? {
                  stagedServer: {
                    computerId: staged.computerId,
                    generation: staged.generation,
                    tools: [],
                  },
                }
              : {}),
          }),
        );
      await expect(commit()).rejects.toMatchObject({
        code: "forbidden",
        reason: "authority-changed",
      });
      expect((await plugins.get(ownerId, pluginId))?.activeVersion).toBe(1);
      expect(await connections.pluginBinding(ownerId, pluginId, 1)).toBeTruthy();

      // The same publish may proceed after the person removes their connection.
      await connections.bindPlugin({
        ...target,
        subject: { kind: "person" },
        connection: null,
        widening: "person",
      });
      await expect(commit()).resolves.toMatchObject({ version: nextVersion });
    });

  it("refuses a reserved publish when its maker disconnects before commit", async ({
    storeFixture,
  }) => {
    // Publication needs only the owner and connections. No Run uses an on-disk home.
    const { database } = storeFixture;
    const { userId: ownerId } = await seedPersonalFixture(database, "/fixture/home");
    const { connections, connect } = agentConnections(database, ownerId);
    // Leave the higher ID connected, so locking the disconnected maker last is observable.
    const first = await connect({ scope: "everything" });
    const second = await connect({ scope: "everything" });
    const maker = first.id < second.id ? first : second;
    const name = "Calendar";
    const pages = { sha256: "a".repeat(64), sizeBytes: 10 };
    const { pluginId } = await publishTestPlugin(database, {
      ownerId,
      name,
      publishKey: randomUUID(),
      originConnectionId: maker.id,
      pages,
      pageSource: "pages",
    });
    const plugins = new PluginStore(database);
    const selection = {
      pluginId,
      ownerId,
      name,
      publishKey: randomUUID(),
      originConnectionId: maker.id,
      callerKey: `connection:${maker.id}`,
    };
    const request = {
      ownerUserId: ownerId,
      subject: commandSubject(selection.callerKey),
      command: {
        type: "plugins.publish",
        pluginId,
        name,
        parts: { pages: { path: "site" } },
        idempotencyKey: selection.publishKey,
      },
    } as const;
    await expect(admitCommand(database, request)).resolves.toMatchObject({ answer: "now" });
    const version = await plugins.reserve(selection);
    if (version.kind === "replay") throw new Error("Unexpected replay");
    await connections.revoke(ownerId, maker.id);
    await expect(
      commitPersonalMutation(database, (tx) =>
        plugins.commitVersion(tx, {
          ...selection,
          nextVersion: version.nextVersion,
          pages,
          pageSource: "pages",
          admit: commandAdmission(request).admit,
        }),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect((await plugins.get(ownerId, pluginId))?.activeVersion).toBe(1);
  });

  it("asks before a maker changes a plugin that acts with access it did not give, and leaves that to who did", async ({
    storeFixture,
  }) => {
    const { f, database, connections, connect } = await setup(storeFixture);
    const maker = await connect({ scope: "everything" });
    const other = await connect({ scope: "everything" });
    const { pluginId } = await publishTestPlugin(database, {
      ownerId: f.userId,
      name: "Made plugin",
      publishKey: randomUUID(),
      originConnectionId: maker.id,
      pages: { sha256: "a".repeat(64), sizeBytes: 10 },
      pageSource: "pages",
    });
    const connection = { grant: { scope: "everything" }, accessMode: "full-access" } as const;
    const publish = {
      type: "plugins.publish",
      pluginId,
      name: "Made plugin",
      parts: { pages: { path: "site" } },
      idempotencyKey: randomUUID(),
    } as const;
    const activate = {
      type: "plugins.version.activate",
      pluginId,
      version: 1,
      idempotencyKey: randomUUID(),
    } as const;
    const deploy = {
      type: "plugins.hosted.deploy",
      pluginId,
      idempotencyKey: randomUUID(),
    } as const;
    const set = {
      type: "plugins.connection.set",
      pluginId,
      connection,
      idempotencyKey: randomUUID(),
    } as const;
    const refused = { code: "forbidden", reason: "caller-kind" };
    const admit = (command: Command, key = `connection:${maker.id}`) =>
      admitCommand(database, { ownerUserId: f.userId, subject: commandSubject(key), command });
    const now = { answer: "now" };
    const asks = { answer: "ask", reason: "lineage" };
    const bind = (subject: ReturnType<typeof commandSubject>, widening: "person" | "none") =>
      connections.bindPlugin({ userId: f.userId, pluginId, subject, connection, widening });

    // No connection, or one under the maker: its Disconnect ends whatever the new code may do.
    await expect(admit(publish)).resolves.toMatchObject(now);
    await connections.bindPlugin({
      userId: f.userId,
      pluginId,
      subject: commandSubject(`connection:${maker.id}`),
      connection,
      widening: "parent-delegation",
    });
    for (const command of [publish, activate, deploy, set])
      await expect(admit(command)).resolves.toMatchObject(now);

    // The person's own agent may set the connection too, once the person said yes.
    const run = commandSubject(`run:${f.run.id}`);
    await expect(bind(run, "none")).rejects.toMatchObject({
      code: "forbidden",
      reason: "authority-changed",
    });
    await bind(run, "person");
    await expect(
      database
        .selectFrom("agentConnections")
        .select("parentConnectionId")
        .where("pluginId", "=", pluginId)
        .where("revokedAt", "is", null)
        .execute(),
    ).resolves.toEqual([{ parentConnectionId: null }]);

    // Now what it does is the person's to give: whatever runs its code anew asks, for its maker as
    // for another agent, and neither sets the connection. No one is asked for a yes to that.
    const otherKey = `connection:${other.id}`;
    for (const key of [`connection:${maker.id}`, otherKey]) {
      for (const command of [publish, activate, deploy])
        await expect(admit(command, key)).resolves.toMatchObject(asks);
      await expect(admit(set, key)).resolves.toMatchObject({ answer: "not_found" });
      for (const its of [connection, null])
        await expect(admit({ ...publish, connection: its }, key)).rejects.toMatchObject(refused);
    }
    await expect(admit(publish, `run:${f.run.id}`)).resolves.toMatchObject(now);
    await expect(bind(commandSubject(otherKey), "person")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("limits read grants to reads and stops of their own plugin work", async ({ storeFixture }) => {
    const { f, database, connect } = await setup(storeFixture);
    await seedRetainedPackage(database, {
      ownerId: f.userId,
      id: "board",
      name: "Board",
      digest: "b".repeat(64),
    });
    const granted = (access: "read" | "read-write") =>
      connect(
        {
          scope: "selected",
          tasks: true,
          resources: [{ kind: "plugin", target: { kind: "installed", pluginId: "board" }, access }],
        },
        access === "read" ? "approval-required" : "full-access",
      );
    const reads = await granted("read");
    const writes = await granted("read-write");
    await database
      .updateTable("plugins")
      .set({ originConnectionId: reads.id })
      .where("id", "=", "board")
      .execute();
    await database
      .insertInto("pluginScheduleAuthority")
      .values({
        pluginId: "board",
        scheduleName: "daily",
        enablerThreadId: null,
        enablerConnectionId: reads.id,
        modeCeiling: "full-access",
        admittedGrantRevision: 1,
        updatedAt: new Date(),
      })
      .execute();
    const commands = (Object.keys(commandTable) as CommandType[]).flatMap((type) => {
      const row = commandTable[type] as CommandRow;
      if (row.scope !== "nameable") return [];
      const sample = sampleCommand(type).command;
      // Only the Connect screen supplies the chosen account and consent. Use
      // the offered proposal here so admission tests the grant, not those fields.
      const command =
        sample.type === "plugins.webhook.setup.complete"
          ? ({
              type: sample.type,
              pluginId: "board",
              webhookId: sample.webhookId,
              idempotencyKey: randomUUID(),
            } as Command)
          : sample.type === "plugins.account.link"
            ? ({
                type: sample.type,
                pluginId: "board",
                requirement: sample.requirement,
                scope: sample.scope,
                idempotencyKey: randomUUID(),
              } as Command)
            : ({
                ...sample,
                pluginId: "board",
                ...(sample.type === "plugin.authorization.prepare"
                  ? { input: { ...sample.input, plugin: "board" } }
                  : {}),
              } as Command);
      const governed = row.governs(command as never);
      return governed.kind === "plugin" && governed.id === "board" ? [command] : [];
    });
    const admit = (connectionId: string, command: Command) =>
      admitCommand(database, {
        ownerUserId: f.userId,
        subject: commandSubject(`connection:${connectionId}`),
        command,
      });
    const sharedNarrowing = [
      { type: "plugins.connection.set", connection: null },
      { type: "plugins.schedule.configure", schedule: "daily", enabled: false },
    ] as const;
    for (const fields of sharedNarrowing)
      commands.push({ ...fields, pluginId: "board", idempotencyKey: randomUUID() });
    expect(
      new Set(
        commands.flatMap((command) => {
          const face = commandFace(command);
          return face !== undefined && commandTable[command.type].faces[face]?.class === "narrow"
            ? [command.type]
            : [];
        }),
      ),
    ).toEqual(
      new Set(
        Object.entries(commandTable).flatMap(([type, entry]) => {
          const row = entry as CommandRow;
          return row.scope === "nameable" &&
            row.governsKinds.includes("plugin") &&
            row.faces.some((face) => face.class === "narrow")
            ? [type]
            : [];
        }),
      ),
    );
    const readOnlyRefusal = {
      code: "forbidden",
      message: "This plugin is shared for reading only.",
    };
    expect(commands.map(({ type }) => type)).toContain("plugins.share.grant");
    for (const command of commands) {
      const row = commandTable[command.type] as CommandRow;
      const face = commandFace(command);
      if (command.type === "plugins.account.link") {
        await expect(admit(writes.id, command)).resolves.toMatchObject({ answer: "ask" });
        await expect(admit(reads.id, command)).rejects.toMatchObject(readOnlyRefusal);
        const ownerForm = { ...sampleCommand(command.type).command, pluginId: "board" } as Command;
        for (const agent of [reads, writes])
          await expect(admit(agent.id, ownerForm)).resolves.toMatchObject({ answer: "not_found" });
      } else if (connectScreen.has(command.type)) {
        await expect(admit(writes.id, command), command.type).resolves.toMatchObject({
          answer: "not_found",
        });
        await expect(admit(reads.id, command), command.type).rejects.toMatchObject(readOnlyRefusal);
      } else if (command.type === "plugins.hosted.inspect") {
        // Build and runtime logs can contain private data from the cloud copy.
        await expect(admit(reads.id, command)).resolves.toMatchObject({ answer: "not_found" });
        await expect(admit(writes.id, command)).resolves.not.toMatchObject({ answer: "not_found" });
      } else if (face !== undefined && row.faces[face]?.class === "read") {
        await expect(admit(reads.id, command), command.type).resolves.toMatchObject({
          answer: "now",
        });
      } else {
        await expect
          .soft(admit(reads.id, command), command.type)
          .rejects.toMatchObject(readOnlyRefusal);
      }
    }
    const operation = randomUUID();
    const runId = `wfr_${randomUUID()}`;
    await database
      .insertInto("pluginServerAttempts")
      .values({
        id: operation,
        connectionId: reads.id,
        admittedGrantRevision: 1,
        admittedAccessMode: "full-access",
        threadId: null,
        backend: "hosted",
        resourceId: "board",
        generation: 1,
        runnerId: null,
        runnerBootId: null,
        runnerConnectionId: null,
        sourceDigest: "a".repeat(64),
      })
      .execute();
    await database
      .insertInto("pluginWorkflowAuthority")
      .values({
        id: randomUUID(),
        pluginId: "board",
        startKey: null,
        runId,
        starterConnectionId: reads.id,
        starterThreadId: null,
        modeCeiling: "full-access",
        admittedGrantRevision: 1,
        createdAt: new Date(),
      })
      .execute();
    const cancel = {
      type: "plugins.hosted.cancel",
      pluginId: "board",
      idempotencyKey: randomUUID(),
    } as const;
    const stop = {
      type: "plugins.workflow.stop",
      pluginId: "board",
      runId,
      idempotencyKey: randomUUID(),
    } as const;
    const otherReader = await granted("read");
    for (const [command, workId] of [
      [cancel, operation],
      [stop, runId],
    ] as const) {
      await expect
        .soft(admit(reads.id, command))
        .resolves.toMatchObject({ answer: "now", ownStopId: workId });
      await expect(admit(otherReader.id, command)).rejects.toMatchObject(readOnlyRefusal);
    }
    await expect(admit(reads.id, { ...cancel, removeIfNeverLive: true })).rejects.toMatchObject(
      readOnlyRefusal,
    );
    for (const type of ["plugins.rename", "plugins.share.grant", "plugins.share.revoke"] as const) {
      const command = commands.find((command) => command.type === type)!;
      await expect(admit(writes.id, command)).resolves.not.toMatchObject({ answer: "not_found" });
    }

    for (const pluginAccess of ["all", "off"] as const) {
      await savePluginRule(
        database,
        f.userId,
        "board",
        pluginAccess === "all" ? "allow" : "refuse",
      );
      for (const accessMode of ["approval-required", "auto", "full-access"] as const) {
        await database
          .updateTable("agentConnections")
          .set({ accessMode })
          .where("id", "in", [reads.id, writes.id])
          .execute();
        for (const [grant, connection] of [
          ["read", reads],
          ["read-write", writes],
        ] as const) {
          await database
            .updateTable("pluginServerAttempts")
            .set({ connectionId: connection.id })
            .where("id", "=", operation)
            .execute();
          await database
            .updateTable("pluginWorkflowAuthority")
            .set({ starterConnectionId: connection.id })
            .where("runId", "=", runId)
            .execute();
          for (const [command, workId] of [
            [cancel, operation],
            [stop, runId],
          ] as const) {
            await expect
              .soft(
                admit(connection.id, command),
                `${grant} ${accessMode} ${pluginAccess} ${command.type}`,
              )
              .resolves.toMatchObject({ answer: "now", ownStopId: workId });
          }
        }
      }
    }
  });

  it("refuses at commit when the governed task's mode rises or a tab moves out of the grant", async ({
    storeFixture,
  }) => {
    const { f, database, setMode, connect } = await setup(storeFixture);
    const { profile, tab, newProfile } = await browserFixtures(storeFixture, f);
    // (b) The governed task's mode rises between admission and commit.
    await setMode("auto");
    const target = await storeFixture.createTaskForOwner(f.userId, `target-${randomUUID()}`);
    await database
      .updateTable("threads")
      .set({ accessMode: "auto" })
      .where("id", "=", target.id)
      .execute();
    const rename = {
      type: "thread.rename",
      idempotencyKey: randomUUID(),
      threadId: target.id,
      title: "New",
    } as unknown as Command & { readonly idempotencyKey: string };
    const runKey = `run:${f.run.id}`;
    expect(
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(runKey),
          command: rename,
        })
      ).answer,
    ).toBe("now");
    await database
      .updateTable("threads")
      .set({ accessMode: "full-access" })
      .where("id", "=", target.id)
      .execute();
    await expect(
      database.transaction().execute((tx) =>
        commandAdmission({
          ownerUserId: f.userId,
          subject: commandSubject(runKey),
          command: rename,
        }).admit!(tx),
      ),
    ).rejects.toMatchObject({ code: "forbidden", reason: "authority-changed" });
    // (c) A tab moves to a profile the grant does not name.
    await setMode("full-access");
    const holder = await connect({
      scope: "selected",
      tasks: true,
      resources: [{ kind: "browser-profile", profileId: profile.id }],
    });
    const tabId = await tab("person");
    const close = {
      type: "tab.close",
      idempotencyKey: randomUUID(),
      tabIds: [tabId],
    } as unknown as Command & { readonly idempotencyKey: string };
    const key = `connection:${holder.id}`;
    expect(
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(key),
          command: close,
        })
      ).answer,
    ).not.toBe("not_found");
    const elsewhere = await newProfile("Elsewhere");
    await database
      .updateTable("personalTabs")
      .set({ profileId: elsewhere.id })
      .where("id", "=", tabId)
      .execute();
    await expect(
      database
        .transaction()
        .execute((tx) =>
          commandAdmission({ ownerUserId: f.userId, subject: commandSubject(key), command: close })
            .admit!(tx),
        ),
    ).rejects.toMatchObject({ code: "not_found", message: "That item is unavailable." });
  });

  it("fires nothing from a connection's webhook once the connection is Disconnected (D1)", async ({
    storeFixture,
  }) => {
    const { f, database, connect, connections } = await setup(storeFixture);
    const connection = await connect({ scope: "everything" });
    const routeKey = `wh_${randomUUID().replaceAll("-", "")}`;
    const created = await storeFixture.triggers.create({
      actorThreadId: null,
      anchorThreadId: f.threadId,
      createdBy: f.userId,
      idempotencyKey: randomUUID(),
      name: "Provider",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: { kind: "webhook" },
      webhookRouteKey: routeKey,
    });
    // It is the connection's automation: its lineage is the connection's.
    await database
      .updateTable("triggers")
      .set({ originConnectionId: connection.id })
      .where("id", "=", created.trigger.id)
      .execute();
    await database
      .updateTable("threads")
      .set({ originConnectionId: connection.id })
      .where("id", "=", f.threadId)
      .execute();
    const deliver = () =>
      storeFixture.triggers.enqueueWebhook({
        headers: {},
        method: "POST",
        payload: { ok: true },
        routeKey,
      });
    await connections.revoke(f.userId, connection.id);
    await expect(deliver()).rejects.toBeDefined();
    expect(
      await database
        .selectFrom("triggerOccurrences")
        .select("id")
        .where("triggerId", "=", created.trigger.id)
        .execute(),
    ).toEqual([]);
  });

  it("asks a connection before it runs, or changes what runs in, an automation not its own (X11)", async ({
    storeFixture,
  }) => {
    const { f, database, connect, setMode, workFor } = await setup(storeFixture);
    const connection = await connect({ scope: "everything" });
    const make = async (originConnectionId: string | null) => {
      const created = await storeFixture.triggers.create({
        actorThreadId: null,
        anchorThreadId: f.threadId,
        createdBy: f.userId,
        idempotencyKey: randomUUID(),
        name: "Daily",
        script: {
          interpreter: null,

          text: "console.log('ok')",
        },
        source: {
          kind: "schedule",
          schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
        },
      });
      await database
        .updateTable("triggers")
        .set({ originConnectionId })
        .where("id", "=", created.trigger.id)
        .execute();
      return created.trigger.id;
    };
    const admit = async (command: Record<string, unknown>, key = `connection:${connection.id}`) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(key),
          command: { idempotencyKey: randomUUID(), ...command } as Command,
        })
      ).answer;
    const script = { interpreter: null, text: "console.log('ok')" } as const;
    const commands = (triggerId: string) => ({
      run: { type: "trigger.run", triggerId },
      program: { type: "trigger.update", triggerId, input: { script } },
      rename: { type: "trigger.update", triggerId, input: { name: "Renamed" } },
      pause: { type: "trigger.status.set", triggerId, status: "paused" },
      archive: { type: "trigger.status.set", triggerId, status: "archived" },
      cancel: { type: "trigger.cancel", triggerId },
    });
    // The person's daily automation: what it starts is the person's, outside this Disconnect.
    const persons = commands(await make(null));
    expect(await admit(persons.run)).toBe("ask");
    expect(await admit(persons.program)).toBe("ask");
    expect(await admit(persons.rename)).toBe("now");
    expect(await admit(persons.pause)).toBe("now");
    expect(await admit(persons.archive)).toBe("now");
    expect(await admit(persons.cancel)).toBe("now");
    // Its own automation: what it starts is in its own Disconnect set.
    const own = commands(await make(connection.id));
    for (const command of Object.values(own))
      expect(await admit(command), command.type).toBe("now");

    await setMode("approval-required");
    const agent = await connect({ scope: "everything" }, "approval-required");
    const agents = commands(await make(agent.id));
    await workFor(agent.id);
    for (const action of ["rename", "pause", "archive", "cancel"] as const) {
      const key = `connection:${agent.id}`;
      expect(await admit(persons[action], key), action).toBe("ask");
      expect(await admit(agents[action], key), action).toBe("now");
      expect(await admit(own[action], key), action).toBe("not_found");
      expect(await admit(persons[action], `run:${f.run.id}`), action).toBe("ask");
    }
  });

  it("asks one of the person's own agents before it runs, or puts a program in, another lineage's automation (T1)", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const connection = await connect({ scope: "everything" });
    // A task the connected agent started: its lineage, not the person's.
    const { thread: theirs } = await storeFixture.store.createThread({
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: randomUUID(),
      modelSelection: testModelSelection,
      title: "The agent's task",
    } as never);
    await database
      .updateTable("threads")
      .set({ originConnectionId: connection.id, accessMode: "full-access" })
      .where("id", "=", theirs.id)
      .execute();
    const make = async (anchorThreadId: string, originConnectionId: string | null) => {
      const created = await storeFixture.triggers.create({
        actorThreadId: null,
        anchorThreadId: f.threadId,
        createdBy: f.userId,
        idempotencyKey: randomUUID(),
        name: "Daily",
        script: {
          interpreter: null,
          text: "console.log('ok')",
        },
        source: {
          kind: "schedule",
          schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
        },
      });
      await database
        .updateTable("triggers")
        .set({ anchorThreadId, originConnectionId } as never)
        .where("id", "=", created.trigger.id)
        .execute();
      return created.trigger.id;
    };
    // The person's own agent: a Full Run in the person's own task, with no connection.
    const admit = async (command: Record<string, unknown>) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(`run:${f.run.id}`),
          command: { idempotencyKey: randomUUID(), ...command } as Command,
        })
      ).answer;
    const script = {
      interpreter: null,
      text: "console.log(1)",
    };
    const source = {
      kind: "schedule",
      schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
    };
    const create = (anchorThreadId: string) => ({
      type: "trigger.create",
      input: { anchorThreadId, name: "New", script, source },
    });
    // The connected agent's automation: a script run unattended as its task is more than the
    // person's own agent holds there; the person is asked.
    const others = await make(theirs.id, connection.id);
    expect(await admit({ type: "trigger.run", triggerId: others })).toBe("ask");
    expect(await admit({ type: "trigger.update", triggerId: others, input: { script } })).toBe(
      "ask",
    );
    expect(await admit(create(theirs.id))).toBe("ask");
    // The person's own: its own work, at Full access, now.
    const persons = await make(f.threadId, null);
    expect(await admit({ type: "trigger.run", triggerId: persons })).toBe("now");
    expect(await admit({ type: "trigger.update", triggerId: persons, input: { script } })).toBe(
      "now",
    );
    expect(await admit(create(f.threadId))).toBe("now");
  });

  it("settles what a command answers in the effect's own transaction, or not at all", async ({
    storeFixture,
  }) => {
    const { f, database } = await setup(storeFixture);
    const settled: unknown[] = [];
    const identity = (settle: (result: unknown) => Promise<void>): CommandIdentity => ({
      requestedBy: f.userId,
      idempotencyKey: randomUUID(),
      type: "probe.settle",
      request: { probe: true },
      authoritySource: { kind: "person" },
      settle: async (_transaction, result) => settle(result),
    });
    const rename = (name: string, settle: (result: unknown) => Promise<void>) =>
      withAdministrationTransaction(database, identity(settle), async (transaction) => {
        await transaction
          .updateTable("runners")
          .set({ name })
          .where("id", "=", f.runnerId)
          .execute();
        return { renamed: name };
      });
    const name = async () =>
      (
        await database
          .selectFrom("runners")
          .select("name")
          .where("id", "=", f.runnerId)
          .executeTakeFirstOrThrow()
      ).name;
    await rename("Settled", async (result) => void settled.push(result));
    expect(settled).toEqual([{ renamed: "Settled" }]);
    expect(await name()).toBe("Settled");
    // A settlement that cannot be made takes the effect with it.
    await expect(
      rename("Unsettled", async () => {
        throw new Error("The Request moved on");
      }),
    ).rejects.toThrow("The Request moved on");
    expect(await name()).toBe("Settled");
  });

  it("admits the person without reading anything", async ({ storeFixture }) => {
    const { f } = await setup(storeFixture);
    const unread = new Proxy({} as never, {
      get: () => {
        throw new Error("The person's admission read the database");
      },
    });
    for (const type of administrationTypes)
      expect(
        await admitCommand(unread, {
          ownerUserId: f.userId,
          subject: { kind: "person" },
          command: sample(type),
        }),
      ).toEqual({ answer: "now", face: expect.anything(), execution: null });
  });

  for (const [change, label] of [
    ["ended", "the Run ended"],
    ["lowered", "the person lowered its mode"],
    ["disconnected", "its connection was Disconnected"],
    ["narrowed", "the person narrowed its grant"],
  ] as const)
    it(`refuses at commit, for every administration type, when ${label} after admission`, async ({
      storeFixture,
    }) => {
      const { f, database, connections, setMode, connect } = await setup(storeFixture);
      const before = await database
        .selectFrom("runners")
        .select("name")
        .where("id", "=", f.runnerId)
        .executeTakeFirstOrThrow();
      for (const type of administrationTypes) {
        if (refusedToEveryAgent.has(type)) continue;
        // Another connection's thing is never admitted for a connection in the first place.
        if ((change === "disconnected" || change === "narrowed") && otherConnection(type)) continue;
        // A fresh caller each time: a live Run at Full access, or a live `everything` connection.
        await setMode("full-access");
        await database
          .updateTable("runs")
          .set({ status: "running", completedAt: null })
          .where("id", "=", f.run.id)
          .execute();
        const connection =
          change === "disconnected" || change === "narrowed"
            ? await connect({ scope: "everything" })
            : null;
        const callerKey = connection ? `connection:${connection.id}` : `run:${f.run.id}`;
        const command = sample(type);
        const identity: CommandIdentity = {
          requestedBy: f.userId,
          idempotencyKey: command.idempotencyKey,
          type,
          request: { probe: type },
          authoritySource: { kind: "mcp", callerKey },
          ...commandAdmission({
            ownerUserId: f.userId,
            subject: commandSubject(callerKey),
            command,
          }),
        };
        // Admitted when it was sent.
        expect([
          type,
          (
            await admitCommand(database, {
              ownerUserId: f.userId,
              subject: commandSubject(callerKey),
              command,
            })
          ).answer,
        ]).toEqual([type, "now"]);
        // The change lands between admission and commit.
        if (change === "ended")
          await database
            .updateTable("runs")
            .set({ status: "completed", completedAt: new Date() })
            .where("id", "=", f.run.id)
            .execute();
        if (change === "lowered") await setMode("approval-required");
        if (connection && change === "disconnected")
          await connections.revoke(f.userId, connection.id);
        if (connection && change === "narrowed")
          await connections.update(f.userId, {
            connectionId: connection.id,
            expectedRevision: 1,
            grant: { scope: "selected", tasks: true, resources: [] },
          });
        await expect(
          withAdministrationTransaction(database, identity, (transaction) =>
            transaction
              .updateTable("runners")
              .set({ name: `changed by ${type}` })
              .where("id", "=", f.runnerId)
              .execute(),
          ),
          `${type} after ${label}`,
        ).rejects.toMatchObject(
          // A new thing has nothing to be outside of: a grant narrowed to a selection is asked
          // to make one (D1), so its commit is refused as a changed authority, not as absent.
          change === "narrowed" && commandTable[type].scope === "new"
            ? refusalAfter.lowered
            : refusalAfter[change],
        );
        expect(
          await database
            .selectFrom("commands")
            .select("id")
            .where("idempotencyKey", "=", command.idempotencyKey)
            .execute(),
        ).toEqual([]);
      }
      expect(
        await database
          .selectFrom("runners")
          .select("name")
          .where("id", "=", f.runnerId)
          .executeTakeFirstOrThrow(),
      ).toEqual(before);
    });

  it("replays the same command once, refuses another under its key, and rechecks before replaying", async ({
    storeFixture,
  }) => {
    const { f, database, setMode } = await setup(storeFixture);
    const callerKey = `run:${f.run.id}`;
    const command = sample("machine.rename");
    const identity = (request: Record<string, unknown>): CommandIdentity => ({
      requestedBy: f.userId,
      idempotencyKey: command.idempotencyKey,
      type: command.type,
      request,
      authoritySource: { kind: "mcp", callerKind: "run", callerKey },
      ...commandAdmission({ ownerUserId: f.userId, subject: commandSubject(callerKey), command }),
    });
    let writes = 0;
    const rename = (request: Record<string, unknown>) =>
      withAdministrationTransaction(database, identity(request), async (transaction) => {
        writes += 1;
        await transaction
          .updateTable("runners")
          .set({ name: "Renamed" })
          .where("id", "=", f.runnerId)
          .execute();
        return { renamed: true };
      });
    expect(await rename({ name: "Renamed" })).toEqual({ renamed: true });
    expect(await rename({ name: "Renamed" })).toEqual({ renamed: true });
    expect(writes).toBe(1);
    await expect(rename({ name: "Other" })).rejects.toMatchObject({ code: "conflict" });
    const ledger = await database
      .selectFrom("commands")
      .select(["type", "authoritySource"])
      .where("idempotencyKey", "=", command.idempotencyKey)
      .execute();
    // The record of who sent it.
    expect(ledger).toEqual([
      { type: "machine.rename", authoritySource: { kind: "mcp", callerKind: "run", callerKey } },
    ]);
    await setMode("approval-required");
    await expect(
      replayAdministrationCommand(database, identity({ name: "Renamed" })),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("decides a two-faced command's face at commit, from what the store sees", async ({
    storeFixture,
  }) => {
    const { f, database } = await setup(storeFixture);
    const callerKey = `run:${f.run.id}`;
    // A default mode above approval-required: only the stored default says whether it rises.
    const command = {
      type: "execution.preferences.remember",
      idempotencyKey: randomUUID(),
      accessMode: "auto",
    } as unknown as Command;
    // Admitted before the store has looked: some face of it could be now, so it may go on, and
    // only the Request (the store's view) says what the answer does.
    const admission = commandAdmission({
      ownerUserId: f.userId,
      subject: commandSubject(callerKey),
      command,
    });
    await database.transaction().execute(async (transaction) => {
      await admission.admit(transaction);
      await admission.face(transaction, { face: "preference" });
      // The stored default is lower: this raises it, which lifts a gate the person set.
      await expect(admission.face(transaction, { face: "approve" })).rejects.toMatchObject({
        code: "forbidden",
        reason: "authority-changed",
      });
    });
    // A caller cannot say which face it is: a face passed in is not the store's.
    expect(
      Object.keys(
        commandAdmission({
          ownerUserId: f.userId,
          subject: commandSubject(callerKey),
          command,
          face: 0,
        } as Parameters<typeof commandAdmission>[0]),
      ).sort(),
    ).toEqual(["admit", "face", "faced"]);
  });

  it("fails closed when a command only the store can tell commits without the store's view", async ({
    storeFixture,
  }) => {
    const { f, database } = await setup(storeFixture);
    const callerKey = `run:${f.run.id}`;
    // A default mode above approval-required: only the stored default says whether it rises.
    const command = {
      type: "execution.preferences.remember",
      idempotencyKey: randomUUID(),
      accessMode: "auto",
    } as unknown as Command & { readonly idempotencyKey: string };
    const identity = (): CommandIdentity => ({
      requestedBy: f.userId,
      idempotencyKey: command.idempotencyKey,
      // The ledger's label only: a real `request.respond` row belongs to a thread's commands.
      type: "probe.face",
      request: { requestId: "probe" },
      authoritySource: { kind: "mcp", callerKey },
      // Nothing claimed: only the store's report decides the face.
      ...commandAdmission({ ownerUserId: f.userId, subject: commandSubject(callerKey), command }),
    });
    const rename = (name: string, report: boolean) => {
      const admitted = identity();
      return withAdministrationTransaction(database, admitted, async (transaction) => {
        if (report) await admitted.face!(transaction, { face: "preference" });
        await transaction
          .updateTable("runners")
          .set({ name })
          .where("id", "=", f.runnerId)
          .execute();
      });
    };
    const before = await database
      .selectFrom("runners")
      .select("name")
      .where("id", "=", f.runnerId)
      .executeTakeFirstOrThrow();
    // The store wrote but never said what the command does against what it stores.
    await expect(rename("Unchecked", false)).rejects.toMatchObject({
      code: "forbidden",
      reason: "authority-changed",
    });
    expect(
      await database
        .selectFrom("runners")
        .select("name")
        .where("id", "=", f.runnerId)
        .executeTakeFirstOrThrow(),
    ).toEqual(before);
    expect(
      await database
        .selectFrom("commands")
        .select("id")
        .where("idempotencyKey", "=", command.idempotencyKey)
        .execute(),
    ).toEqual([]);
    // Once it reports the face it is admitted on, the same command commits.
    await rename("Checked", true);
    expect(
      await database
        .selectFrom("runners")
        .select("name")
        .where("id", "=", f.runnerId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ name: "Checked" });
  });

  it("refuses tab.open to chrome-extension: and URL-obfuscated extension addresses for a connected agent while admitting a native Run (2a, M4)", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const { profile } = await browserFixtures(storeFixture, f);
    const extId = "abcdefghijklmnopabcdefghijklmnop";
    const extUrl = `chrome-extension://${extId}/popup.html`;
    const everything = await connect({ scope: "everything" }, "full-access");
    for (const candidate of [
      extUrl,
      `chrome-ex\ttension://${extId}/options.html`,
      `\u0001chrome-extension://${extId}/options.html`,
      `  ChRoMe-ExTeNsIoN://${extId}/options.html`,
      `view-source:chrome-extension://${extId}/options.html`,
    ]) {
      const command = {
        idempotencyKey: randomUUID(),
        type: "tab.open",
        target: { kind: "page", url: candidate, profileId: profile.id },
      } as never;
      await expect(
        admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(`connection:${everything.id}`),
          command,
        }),
        JSON.stringify(candidate),
      ).rejects.toMatchObject({
        code: "forbidden",
        message: "Use about:blank or an HTTP(S) URL without credentials.",
      });
    }
    const ownRun = await admitCommand(database, {
      ownerUserId: f.userId,
      subject: commandSubject(`run:${f.run.id}`),
      command: {
        idempotencyKey: randomUUID(),
        type: "tab.open",
        target: { kind: "page", url: extUrl, profileId: profile.id },
      } as never,
    });
    expect(ownRun.answer).toBe("now");
  });

  it("refuses commands naming an archived browser profile or its tabs, groups and sessions across every agent while keeping Guest targets", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const { profile, tab, browserSession } = await browserFixtures(storeFixture, f);
    const tabId = await tab("person");
    const guestTabId = await tab({ taskId: f.threadId }, null);
    const privateGuest = await tab("person", null);
    const sessionId = await browserSession(null);
    const guestSessionId = `bsn_${randomUUID()}`;
    await database
      .insertInto("browserSessions")
      .values({
        id: guestSessionId,
        tabGroupId: guestSessionId,
        origin: "agent",
        profileId: null,
        placementKey: guestSessionId,
        runnerId: f.runnerId,
        runtimeId: "runtime",
        state: "ready",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never)
      .execute();
    const groupId = `tgr_${randomUUID()}`;
    const guestGroupId = `tgr_${randomUUID()}`;
    const layoutItems = [
      { kind: "group", group: { groupId, name: "Work", color: "blue", tabIds: [tabId] } },
      {
        kind: "group",
        group: { groupId: guestGroupId, name: "Guest", color: "gray", tabIds: [guestTabId] },
      },
    ];
    await database
      .insertInto("tabLayouts")
      .values({
        ownerId: f.userId,
        revision: 1,
        items: JSON.stringify(layoutItems) as never,
      })
      .onConflict((oc) =>
        oc.column("ownerId").doUpdateSet({
          revision: 1,
          items: JSON.stringify(layoutItems) as never,
        }),
      )
      .execute();
    const selected = await connect({
      scope: "selected",
      tasks: false,
      resources: [{ kind: "browser-profile", profileId: profile.id }],
    });
    const everything = await connect({ scope: "everything" });
    const countQueries = async <T>(
      action: () => Promise<T>,
    ): Promise<{ value: T; count: number }> => {
      let count = 0;
      const prototype: { query(...args: unknown[]): unknown } = pg.Client.prototype;
      const original = prototype.query;
      const spy = vi.spyOn(prototype, "query").mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        count++;
        return Reflect.apply(original, this, args);
      });
      try {
        return { value: await action(), count };
      } finally {
        spy.mockRestore();
      }
    };
    const admit = async (callerKey: string, command: Record<string, unknown>) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject: commandSubject(callerKey),
          command: { idempotencyKey: randomUUID(), ...command } as never,
        })
      ).answer;
    const rename = { type: "browser.profile.rename", profileId: profile.id, name: "Renamed" };
    const open = {
      type: "tab.open",
      target: { kind: "page", url: "https://bank.example", profileId: profile.id },
    };
    const closeTab = { type: "tab.close", tabIds: [tabId] };
    const closeGroup = { type: "tab.group.close", groupId };
    const closeSession = { type: "browser.session.close", sessionId };
    const closeGuestTab = { type: "tab.close", tabIds: [guestTabId] };
    const closeGuestGroup = { type: "tab.group.close", groupId: guestGroupId };
    const closeGuestSession = { type: "browser.session.close", sessionId: guestSessionId };
    // Before archiving: reachable, and record exact statement counts for each query.
    const countsBefore: Record<string, number> = {};
    for (const [label, callerKey, command] of [
      ["everything:tab.close", `connection:${everything.id}`, closeTab],
      ["everything:tab.group.close", `connection:${everything.id}`, closeGroup],
      ["everything:browser.session.close", `connection:${everything.id}`, closeSession],
      ["selected:tab.close", `connection:${selected.id}`, closeTab],
      ["selected:tab.group.close", `connection:${selected.id}`, closeGroup],
      ["selected:browser.session.close", `connection:${selected.id}`, closeSession],
    ] as const) {
      const measured = await countQueries(() => admit(callerKey, command));
      countsBefore[label] = measured.count;
      expect(measured.value, label).not.toBe("not_found");
    }
    expect(countsBefore).toEqual({
      "everything:tab.close": 7,
      "everything:tab.group.close": 7,
      "everything:browser.session.close": 7,
      "selected:tab.close": 7,
      "selected:tab.group.close": 7,
      "selected:browser.session.close": 7,
    });
    expect(await admit(`connection:${selected.id}`, rename)).not.toBe("not_found");
    expect(await admit(`connection:${selected.id}`, open)).not.toBe("not_found");
    expect(await admit(`connection:${everything.id}`, rename)).not.toBe("not_found");
    expect(await admit(`run:${f.run.id}`, open)).not.toBe("not_found");
    // Archive the profile directly so this tests command-admission authority even if stale rows exist.
    await database
      .updateTable("browserProfiles")
      .set({ archivedAt: new Date() })
      .where("id", "=", profile.id)
      .execute();
    // After archiving: not_found across every agent (selected, everything, native Run).
    expect(await admit(`connection:${selected.id}`, rename)).toBe("not_found");
    expect(await admit(`connection:${selected.id}`, open)).toBe("not_found");
    expect(await admit(`connection:${selected.id}`, closeTab)).toBe("not_found");
    expect(await admit(`connection:${selected.id}`, closeGroup)).toBe("not_found");
    expect(await admit(`connection:${selected.id}`, closeSession)).toBe("not_found");
    expect(await admit(`connection:${everything.id}`, rename)).toBe("not_found");
    expect(await admit(`connection:${everything.id}`, closeTab)).toBe("not_found");
    expect(await admit(`connection:${everything.id}`, closeGroup)).toBe("not_found");
    expect(await admit(`connection:${everything.id}`, closeSession)).toBe("not_found");
    expect(await admit(`run:${f.run.id}`, open)).toBe("not_found");
    expect(await admit(`run:${f.run.id}`, closeTab)).toBe("not_found");
    expect(await admit(`run:${f.run.id}`, closeGroup)).toBe("not_found");
    expect(await admit(`run:${f.run.id}`, closeSession)).toBe("not_found");
    // Guest pages opened by work remain reachable for Everything. The person's stay private.
    expect(
      await admit(`connection:${everything.id}`, { type: "tab.close", tabIds: [privateGuest] }),
    ).toBe("not_found");
    expect(await admit(`connection:${everything.id}`, closeGuestTab)).not.toBe("not_found");
    expect(await admit(`connection:${everything.id}`, closeGuestGroup)).not.toBe("not_found");
    expect(await admit(`connection:${everything.id}`, closeGuestSession)).not.toBe("not_found");
    expect(await admit(`connection:${selected.id}`, closeGuestTab)).toBe("not_found");
    expect(await admit(`connection:${selected.id}`, closeGuestGroup)).toBe("not_found");
    expect(await admit(`connection:${selected.id}`, closeGuestSession)).toBe("not_found");
  });

  it("limits archived-profile replay reach to the same caller's succeeded browser.profile.delete only", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const { profile } = await browserFixtures(storeFixture, f);
    const connA = await connect({ scope: "everything" });
    const connB = await connect({ scope: "everything" });
    const principal = await database
      .selectFrom("principals")
      .select("id")
      .where("userId", "=", f.userId)
      .executeTakeFirstOrThrow();
    const deleteKey = `delete-key-${randomUUID()}`;
    const failedDeleteKey = `failed-delete-key-${randomUUID()}`;
    await database
      .insertInto("commands")
      .values([
        {
          id: createId("command"),
          requestedBy: f.userId,
          actorPrincipalId: principal.id,
          authoritySource: jsonValue({
            kind: "mcp",
            callerKind: "connection",
            callerKey: `connection:${connA.id}`,
          }),
          idempotencyKey: deleteKey,
          type: "browser.profile.delete",
          payload: jsonValue({
            request: { profileId: profile.id },
            result: { deletion: null },
          }),
          status: "succeeded",
          environmentId: null,
          threadId: null,
          runId: null,
          dispatcherId: null,
          lastError: null,
        },
        {
          id: createId("command"),
          requestedBy: f.userId,
          actorPrincipalId: principal.id,
          authoritySource: jsonValue({
            kind: "mcp",
            callerKind: "connection",
            callerKey: `connection:${connA.id}`,
          }),
          idempotencyKey: failedDeleteKey,
          type: "browser.profile.delete",
          payload: jsonValue({
            request: { profileId: profile.id },
            result: null,
          }),
          status: "failed",
          environmentId: null,
          threadId: null,
          runId: null,
          dispatcherId: null,
          lastError: jsonValue({ message: "boom" }),
        },
      ])
      .execute();
    await database
      .updateTable("browserProfiles")
      .set({ archivedAt: new Date() })
      .where("id", "=", profile.id)
      .execute();

    const admit = async (
      subject: ReturnType<typeof commandSubject>,
      command: Record<string, unknown>,
    ) =>
      (
        await admitCommand(database, {
          ownerUserId: f.userId,
          subject,
          command: command as never,
        })
      ).answer;

    // True retry by the same caller with the succeeded delete's key is admitted.
    expect(
      await admit(commandSubject(`connection:${connA.id}`), {
        type: "browser.profile.delete",
        profileId: profile.id,
        idempotencyKey: deleteKey,
      }),
    ).toBe("now");

    // The same caller acting through its open work still matches its recorded callerKey.
    const work = await openAgentWork(database, { userId: f.userId, connectionId: connA.id });
    expect(
      await admit(commandSubject(work.bindingId), {
        type: "browser.profile.delete",
        profileId: profile.id,
        idempotencyKey: deleteKey,
      }),
    ).toBe("now");

    // Another command (rename, history clear) carrying the delete's key reads not_found.
    expect(
      await admit(commandSubject(`connection:${connA.id}`), {
        type: "browser.profile.rename",
        profileId: profile.id,
        name: "Renamed",
        idempotencyKey: deleteKey,
      }),
    ).toBe("not_found");
    expect(
      await admit(commandSubject(`connection:${connA.id}`), {
        type: "browser.history.clear",
        profileId: profile.id,
        idempotencyKey: deleteKey,
      }),
    ).toBe("not_found");

    // Another caller (another connection or a native Run) carrying the delete's key reads not_found.
    expect(
      await admit(commandSubject(`connection:${connB.id}`), {
        type: "browser.profile.delete",
        profileId: profile.id,
        idempotencyKey: deleteKey,
      }),
    ).toBe("not_found");
    expect(
      await admit(commandSubject(`run:${f.run.id}`), {
        type: "browser.profile.delete",
        profileId: profile.id,
        idempotencyKey: deleteKey,
      }),
    ).toBe("not_found");

    // A non-succeeded browser.profile.delete row does not keep the archived profile reachable.
    expect(
      await admit(commandSubject(`connection:${connA.id}`), {
        type: "browser.profile.delete",
        profileId: profile.id,
        idempotencyKey: failedDeleteKey,
      }),
    ).toBe("not_found");
  });
});
