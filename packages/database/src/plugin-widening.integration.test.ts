import { ofNoCompany } from "./company.test-support.js";
import { savePluginRule } from "./plugin-agent-store.test-support.js";
import { randomUUID } from "node:crypto";
import { type AgentGrant } from "@opensteer/core";
import { sql } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { createDatabase } from "./connection.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { PluginAgentStore } from "./plugin-agent-store.js";
import { admitCommand } from "./resource-access.js";
import type { AccessChange } from "@opensteer/protocol";
import { accessRuleChange } from "./access-rule-store.js";
import { setPluginRule } from "./plugin-rule-store.js";
import { PluginStore } from "./plugin-store.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";

let clone: TestDatabase;
let db: ReturnType<typeof createDatabase>;
let owner: Awaited<ReturnType<typeof seedPrivatePublisher>>["userId"];
beforeEach(async () => {
  clone = await cloneTestDatabase("host");
  db = ofNoCompany(createDatabase({ connectionString: clone.url }));
  owner = (await seedPrivatePublisher(db)).userId;
});
afterEach(async () => {
  await db.destroy();
  await clone.drop();
});

async function seedPlugin(
  database: ReturnType<typeof createDatabase>,
  name = "Binding plugin",
  originConnectionId: string | null = null,
) {
  const plugins = new PluginStore(database);
  const publishKey = randomUUID();
  const reserved = await plugins.reserve({
    ownerId: owner,
    name,
    callerKey: originConnectionId ? `connection:${originConnectionId}` : "person",
    publishKey,
    originConnectionId,
  });
  if (reserved.kind !== "reserved") throw new Error("Expected reserved plugin");
  await commitPersonalMutation(database, (tx) =>
    plugins.commitVersion(tx, {
      ownerId: owner,
      pluginId: reserved.pluginId,
      nextVersion: reserved.nextVersion,
      callerKey: originConnectionId ? `connection:${originConnectionId}` : "person",
      publishKey,
      name,
      sandbox: null,
      pages: { sha256: "a".repeat(64), sizeBytes: 12 },
      server: null,
      pageSource: "pages",
      binding: {
        originConnectionId,
        subject: originConnectionId
          ? { kind: "connection", agentConnectionId: originConnectionId }
          : { kind: "person" },
        widening: "none",
      },
    }),
  );
  return reserved.pluginId;
}

async function createConnectedAgent(
  connections: AgentConnectionStore,
  label: string,
  grant: AgentGrant,
  accessMode: "approval-required" | "auto" | "full-access" = "full-access",
) {
  const created = await connections.create({
    userId: owner,
    label,
    clientName: label,
    accessMode,
    resource: "local",
    grant,
  });
  await connections.connect(created.id, { accessHash: randomUUID() });
  return created;
}

const everything: AgentGrant = { scope: "everything" };
const tasksOnly: AgentGrant = { scope: "selected", tasks: true, resources: [] };
const nothing: AgentGrant = { scope: "selected", tasks: false, resources: [] };

it("checks limits saved after admission, including a different connection's exception", async () => {
  const pluginId = await seedPlugin(db);
  const connections = new AgentConnectionStore(db);
  const agent = await createConnectedAgent(connections, "Installer", everything);
  const command = { type: "plugins.remove", pluginId, idempotencyKey: randomUUID() } as const;
  const check = () =>
    admitCommand(db, {
      ownerUserId: owner,
      subject: { kind: "connection", agentConnectionId: agent.id },
      command,
    });
  await expect(check()).resolves.toMatchObject({ answer: "now" });
  await savePluginRule(db, owner, pluginId, "refuse");
  await expect(check()).resolves.toMatchObject({ answer: "ask" });
  await savePluginRule(db, owner, pluginId, "allow");
  await expect(check()).resolves.toMatchObject({ answer: "now" });
  await createConnectedAgent(connections, "Reader", {
    ...nothing,
    resources: [{ kind: "plugin", target: { kind: "installed", pluginId }, access: "read" }],
  });
  await expect(check()).resolves.toMatchObject({ answer: "ask" });
});

it("keeps named tools when editing another account and compares revisions before widening", async () => {
  const pluginId = await seedPlugin(db);
  const settings = new PluginAgentStore(db);
  const writer = { ownerUserId: owner };
  const source = { kind: "plugin" } as const;
  const save = (rule: "ask" | "allow", expectedRevision: string) =>
    setPluginRule(
      db,
      {
        type: "access.set",
        idempotencyKey: randomUUID(),
        expectedRevision,
        change: { kind: "plugin", pluginId, source, rule },
      },
      writer,
    );
  const accountId = "acc_work";
  const tools = { kind: "selected" as const, names: ["list"] };
  await setPluginRule(
    db,
    {
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: {
        kind: "plugin",
        pluginId,
        source: { kind: "account", accountId },
        tools,
        rule: "allow",
      },
    },
    writer,
  );
  expect(await save("ask", "1")).toMatchObject({ decision: "ask", revision: "2" });
  expect(await save("allow", "1")).toMatchObject({ outcome: "conflict" });
  const read = async () =>
    (await settings.settings(owner)).find((row) => row.pluginId === pluginId)!;
  expect(await save("ask", "2")).toMatchObject({ revision: "2" });
  expect(await read()).toMatchObject({
    decision: "ask",
    revision: 2,
    accountRules: [{ accountId, decision: "allow", tools }],
  });
  expect(await save("allow", "2")).toMatchObject({ decision: "allow", revision: "3" });
  await savePluginRule(db, owner, pluginId, "allow", "acc_other", { kind: "readOnly" });
  expect((await read()).accountRules).toContainEqual({ accountId, decision: "allow", tools });
});

it.each(["ask", "allow"] as const)(
  "allows the owner to set one account to %s while Off",
  async (rule) => {
    const pluginId = await seedPlugin(db);
    const settings = new PluginAgentStore(db);
    await savePluginRule(db, owner, pluginId, "allow", "acc_stored", { kind: "readOnly" });
    await savePluginRule(db, owner, pluginId, "refuse");
    await setPluginRule(
      db,
      {
        type: "access.set",
        idempotencyKey: randomUUID(),
        change: {
          kind: "plugin",
          pluginId,
          source: { kind: "account", accountId: "acc_chosen" },
          rule,
        },
      },
      { ownerUserId: owner },
    );
    expect((await settings.settings(owner)).find((row) => row.pluginId === pluginId)).toMatchObject(
      {
        decision: "ask",
        accountRules: [
          { accountId: "acc_chosen", decision: rule },
          { accountId: "acc_stored", decision: "refuse", tools: { kind: "readOnly" } },
        ],
      },
    );
  },
);

it("tells what a change of a plugin's rule gives by the comparison that saves it", async () => {
  const pluginId = await seedPlugin(db);
  const work = { kind: "account", accountId: "acc_work" } as const;
  const other = { kind: "account", accountId: "acc_other" } as const;
  const every = { kind: "plugin" } as const;
  const only = (name: string) => ({ kind: "selected" as const, names: [name] });
  type Change = Extract<AccessChange, { kind: "plugin" }>;
  const changes: [
    Pick<Change, "source"> & Partial<Pick<Change, "rule" | "tools">>,
    gives: boolean,
    differs?: false,
  ][] = [
    [{ source: every, rule: "ask" }, false],
    [{ source: work, rule: "allow" }, true],
    [{ source: work, rule: "refuse" }, false],
    [{ source: work, rule: "allow", tools: only("list") }, true],
    // Another tool instead of the one before gives and takes.
    [{ source: work, tools: only("read") }, true],
    [{ source: work, tools: { kind: "readOnly" } }, true],
    [{ source: every, rule: "refuse" }, false],
    // It counts once the plugin is on again.
    [{ source: work, tools: { kind: "all" } }, true, false],
    [{ source: other, rule: "allow" }, true],
  ];
  for (const [sent, gives, differs = true] of changes) {
    const change: AccessChange = { kind: "plugin", pluginId, ...sent };
    const said = JSON.stringify(sent);
    const found = await accessRuleChange(db, owner, change);
    expect(found?.gives, said).toBe(gives);
    expect(JSON.stringify(found?.before) !== JSON.stringify(found?.after), said).toBe(differs);
    const faces: string[] = [];
    await setPluginRule(
      db,
      { type: "access.set", idempotencyKey: randomUUID(), change },
      { ownerUserId: owner, identity: { face: async (_, { face }) => void faces.push(face) } },
    );
    expect(faces, said).toEqual([gives ? "approve" : "narrow"]);
  }
  // A limit that goes while the plugin or an account is turned off is gone once it is on again. This
  // plugin runs on no computer.
  const bare = await seedPlugin(db, "Without a computer");
  for (const source of [every, work]) {
    await savePluginRule(db, owner, bare, "allow", undefined, { kind: "readOnly" });
    const off = { kind: "plugin", pluginId: bare, source, rule: "refuse" } as const;
    expect((await accessRuleChange(db, owner, off))?.gives).toBe(false);
    expect(
      (await accessRuleChange(db, owner, { ...off, tools: { kind: "all" } }))?.gives,
      source.kind,
    ).toBe(true);
  }
  // An account that chooses no tools itself gets the plugin's, and what is off stays off beside it.
  const inherit = async (sent: Pick<Change, "source" | "rule">) =>
    accessRuleChange(db, owner, { kind: "plugin", pluginId, ...sent });
  await savePluginRule(db, owner, pluginId, "refuse", undefined, { kind: "readOnly" });
  const later = { kind: "account", accountId: "acc_later" } as const;
  const thing = (source: Change["source"]) => ({ kind: "plugin", pluginId, source }) as const;
  const lifted = await inherit({ source: later, rule: "allow" });
  for (const [source, decision, ...tools] of [
    [later, "allow", { kind: "readOnly" }],
    // So the plugin asks, where it did not even do that.
    [every, "ask", { kind: "readOnly" }],
    [work, "refuse"],
    [other, "refuse"],
  ] as const)
    expect(lifted?.after).toContainEqual({ thing: thing(source), decision, tools });
  const kept = await inherit({ source: later, rule: "refuse" });
  expect(kept?.after).toEqual(kept?.before);
});

it("compares the reviewed plugin accounts under the same lock as the write", async () => {
  const pluginId = await seedPlugin(db);
  const settings = new PluginAgentStore(db);
  const save = (rule: "allow" | "refuse", revision?: string) =>
    savePluginRule(db, owner, pluginId, rule, "acc_work", { kind: "readOnly" }, revision);
  const initial = await save("allow");
  const changed = await save("refuse", initial.result.revision!);
  expect(changed.result.outcome).toBe("saved");
  expect((await save("allow", initial.result.revision!)).result.outcome).toBe("conflict");
  expect(await settings.settings(owner)).toContainEqual(
    expect.objectContaining({
      pluginId,
      accountRules: [{ accountId: "acc_work", decision: "refuse", tools: { kind: "readOnly" } }],
    }),
  );
  await savePluginRule(db, owner, pluginId, "refuse");
  expect((await save("allow", changed.result.revision!)).result.outcome).toBe("conflict");
});

it("creating or widening a plugin connection asks; narrowing, rebinding unchanged, and removing never do", async () => {
  const pluginId = await seedPlugin(db);
  const connections = new AgentConnectionStore(db);
  const bind = (
    connection: {
      grant: AgentGrant;
      accessMode: "approval-required" | "auto" | "full-access";
    } | null,
    widening: "person" | "none" = "none",
  ) =>
    connections.bindPlugin({
      userId: owner,
      pluginId,
      subject: { kind: "person" },
      connection,
      widening,
    });

  // Removing when no binding exists never asks.
  await bind(null);

  // Creating a binding asks; refusing writes nothing.
  await expect(bind({ grant: tasksOnly, accessMode: "approval-required" })).rejects.toThrow(
    "requires approval",
  );
  expect(await connections.pluginBinding(owner, pluginId, 1)).toBeUndefined();
  await bind({ grant: tasksOnly, accessMode: "approval-required" }, "person");

  // Unchanged rebind never asks.
  await bind({ grant: tasksOnly, accessMode: "approval-required" });

  // Raising access mode asks.
  await bind({ grant: tasksOnly, accessMode: "full-access" }, "person");

  // Widening grant asks.
  await bind({ grant: everything, accessMode: "full-access" }, "person");

  // Narrowing grant never asks; lowering mode never asks.
  await bind({ grant: tasksOnly, accessMode: "full-access" });
  await bind({ grant: tasksOnly, accessMode: "auto" });
  await bind({ grant: nothing, accessMode: "approval-required" });

  // Removing an existing binding never asks.
  await bind(null);
  expect(await connections.pluginBinding(owner, pluginId, 1)).toBeUndefined();
});

it("decides a plugin connection widening under the binding lock against a concurrent narrowing", async () => {
  const pluginId = await seedPlugin(db, "Raced binding");
  const connections = new AgentConnectionStore(db);
  await connections.bindPlugin({
    userId: owner,
    pluginId,
    subject: { kind: "person" },
    connection: { grant: everything, accessMode: "full-access" },
    widening: "person",
  });

  // TX1 locks the binding and narrows it to `tasksOnly` / `approval-required`, pausing before commit.
  const locked = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const other = ofNoCompany(createDatabase({ connectionString: clone.url, maxConnections: 1 }));
  try {
    const narrowing = commitPersonalMutation(other, async (tx) => {
      const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx);
      const commit = await new AgentConnectionStore(tx).preparePluginBindingCommit(tx, {
        userId: owner,
        pluginId,
        originConnectionId: null,
        subject: { kind: "person" },
        connection: { grant: tasksOnly, accessMode: "approval-required" },
        widening: "none",
      });
      await commit?.(pluginId, 1);
      locked.resolve(rows[0]!.pid);
      await release.promise;
    });
    const holderPid = await locked.promise;

    // TX2 starts while TX1 holds the lock: against the old row (`everything` / `full-access`) this
    // would be a narrowing, but against TX1's committed row (`approval-required`) it raises mode.
    const racing = connections.bindPlugin({
      userId: owner,
      pluginId,
      subject: { kind: "person" },
      connection: { grant: tasksOnly, accessMode: "full-access" },
      widening: "none",
    });
    // Wait until TX2 is blocked on TX1's lock before TX1 commits.
    await vi.waitFor(
      async () => {
        await sql`select pg_stat_clear_snapshot()`.execute(db);
        const { rows } = await sql<{ waiting: boolean }>`
          select exists (
            select 1 from pg_stat_activity
            where datname = current_database()
              and ${holderPid} = any(pg_blocking_pids(pid))
          ) as waiting
        `.execute(db);
        expect(rows[0]?.waiting).toBe(true);
      },
      { timeout: 10_000 },
    );
    release.resolve();
    await narrowing;
    await expect(racing).rejects.toThrow("requires approval");

    // TX1's narrowed binding stayed intact.
    const live = await db
      .selectFrom("agentConnections")
      .select(["grant", "accessMode"])
      .where("pluginId", "=", pluginId)
      .where("revokedAt", "is", null)
      .executeTakeFirstOrThrow();
    expect(live).toEqual({ grant: tasksOnly, accessMode: "approval-required" });
  } finally {
    release.resolve();
    await other.destroy();
  }
});

it("counts effective authority through the parent chain and losing a parent as widening", async () => {
  const connections = new AgentConnectionStore(db);
  const wideParent = await createConnectedAgent(connections, "Wide agent", everything);
  const narrowParent = await createConnectedAgent(connections, "Narrow agent", tasksOnly);
  const pluginId = await seedPlugin(db, "Parented binding", wideParent.id);

  await connections.bindPlugin({
    userId: owner,
    pluginId,
    subject: { kind: "connection", agentConnectionId: wideParent.id },
    connection: { grant: everything, accessMode: "full-access" },
    widening: "parent-delegation",
  });

  // Same parent, unchanged stored values: not asked.
  await connections.bindPlugin({
    userId: owner,
    pluginId,
    subject: { kind: "connection", agentConnectionId: wideParent.id },
    connection: { grant: everything, accessMode: "full-access" },
  });

  // Parent to another connected agent whose grant is narrower: not asked.
  await db
    .updateTable("plugins")
    .set({ originConnectionId: narrowParent.id })
    .where("id", "=", pluginId)
    .execute();
  await connections.bindPlugin({
    userId: owner,
    pluginId,
    subject: { kind: "connection", agentConnectionId: narrowParent.id },
    connection: { grant: tasksOnly, accessMode: "full-access" },
  });

  // Parent to a wider connected agent (effective grant grows `tasksOnly` -> `everything`): asked.
  await db
    .updateTable("plugins")
    .set({ originConnectionId: wideParent.id })
    .where("id", "=", pluginId)
    .execute();
  await connections.bindPlugin({
    userId: owner,
    pluginId,
    subject: { kind: "connection", agentConnectionId: wideParent.id },
    connection: { grant: everything, accessMode: "full-access" },
    widening: "parent-delegation",
  });

  // Narrow `wideParent` to `tasksOnly` while binding still stores `everything`; moving to a wider
  // parent with the same stored grant widens effective authority (`tasksOnly` -> `everything`): asked.
  await connections.update(owner, {
    connectionId: wideParent.id,
    expectedRevision: 1,
    grant: tasksOnly,
  });
  const secondWide = await createConnectedAgent(connections, "Second wide", everything);
  await db
    .updateTable("plugins")
    .set({ originConnectionId: secondWide.id })
    .where("id", "=", pluginId)
    .execute();
  await connections.bindPlugin({
    userId: owner,
    pluginId,
    subject: { kind: "connection", agentConnectionId: secondWide.id },
    connection: { grant: everything, accessMode: "full-access" },
    widening: "parent-delegation",
  });

  // Parent to none (even with a narrower grant `tasksOnly` than `secondWide`'s `everything`):
  // Losing the parent means Disconnect no longer ends it.
  await expect(
    connections.bindPlugin({
      userId: owner,
      pluginId,
      subject: { kind: "person" },
      connection: { grant: tasksOnly, accessMode: "full-access" },
      widening: "none",
    }),
  ).rejects.toMatchObject({ code: "forbidden" });
});

it("tells what an ask would change by the comparison that decides it", async () => {
  const connections = new AgentConnectionStore(db);
  const agent = await createConnectedAgent(connections, "Agent", everything);
  const pluginId = await seedPlugin(db, "Compared binding", agent.id);
  const connection = { grant: everything, accessMode: "full-access" } as const;
  const change = (agentId?: string) =>
    connections.pluginConnectionChange({ userId: owner, pluginId, connection, agentId });
  const widens = () => connections.wouldPluginBindingWiden({ userId: owner, pluginId, connection });
  expect(await change()).toMatchObject({ before: undefined, after: connection, freedFrom: null });

  await connections.bindPlugin({
    userId: owner,
    pluginId,
    subject: { kind: "connection", agentConnectionId: agent.id },
    connection,
    widening: "parent-delegation",
  });
  expect(await change(agent.id)).toMatchObject({
    before: connection,
    after: connection,
    freedFrom: null,
  });
  // The same without its agent: only that agent's Disconnect is lost, and that asks.
  expect(await change()).toMatchObject({
    before: connection,
    after: connection,
    freedFrom: agent.id,
  });
  expect(await widens()).toBe(true);

  // Its agent has less now: so has the plugin, and under that agent it gets no more.
  await connections.update(owner, {
    connectionId: agent.id,
    expectedRevision: 1,
    grant: tasksOnly,
    accessMode: "auto",
  });
  const left = { grant: tasksOnly, accessMode: "auto" };
  expect(await change(agent.id)).toMatchObject({ before: left, after: left, freedFrom: null });
  expect(await change()).toMatchObject({ before: left, after: connection, freedFrom: agent.id });
  expect(await widens()).toBe(true);

  // Disconnected, nothing acts for the plugin any more: there is no agent to be freed from.
  await connections.revoke(owner, agent.id);
  expect(await change()).toMatchObject({ before: undefined, after: connection, freedFrom: null });
  expect(await widens()).toBe(true);
});

it("brings back no connection the person took away since saying yes, nor for another version", async () => {
  const pluginId = await seedPlugin(db, "Compared again");
  const connections = new AgentConnectionStore(db);
  const connection = { grant: everything, accessMode: "full-access" } as const;
  const read = async () =>
    (await connections.pluginConnectionChange({ userId: owner, pluginId, connection })).compared;
  const bind = (to: typeof connection | null, compared?: string) =>
    connections.bindPlugin({
      userId: owner,
      pluginId,
      subject: { kind: "person" },
      connection: to,
      widening: "person",
      compared,
    });
  await bind(connection);
  const before = await read();
  await bind(null);
  const gone = { reason: "authority-changed" };
  await expect(bind(connection, before)).rejects.toMatchObject(gone);
  expect(await connections.pluginBinding(owner, pluginId, 1)).toBeUndefined();

  const version = await read();
  await sql`update plugins set activation_generation = activation_generation + 1
    where id = ${pluginId}`.execute(db);
  await expect(bind(connection, version)).rejects.toMatchObject(gone);
  await bind(connection, await read());
  expect(await connections.pluginBinding(owner, pluginId, 1)).toBeDefined();
});

it("fails closed when a create or widening commits without explicit authorization", async () => {
  const pluginId = await seedPlugin(db, "Fail closed binding");
  const connections = new AgentConnectionStore(db);

  // Creating with nothing passed is refused and writes nothing.
  await expect(
    connections.bindPlugin({
      userId: owner,
      pluginId,
      subject: { kind: "person" },
      connection: { grant: tasksOnly, accessMode: "approval-required" },
    }),
  ).rejects.toMatchObject({ code: "forbidden", reason: "authority-changed" });
  expect(await connections.pluginBinding(owner, pluginId, 1)).toBeUndefined();

  // `parent-delegation` with no parent connection (`originConnectionId: null`) is also refused.
  await expect(
    connections.bindPlugin({
      userId: owner,
      pluginId,
      subject: { kind: "person" },
      connection: { grant: tasksOnly, accessMode: "approval-required" },
      widening: "parent-delegation",
    }),
  ).rejects.toMatchObject({ code: "forbidden", reason: "authority-changed" });
  expect(await connections.pluginBinding(owner, pluginId, 1)).toBeUndefined();

  // Confirm creation explicitly; then narrowing with `widening: "none"` succeeds.
  await connections.bindPlugin({
    userId: owner,
    pluginId,
    subject: { kind: "person" },
    connection: { grant: tasksOnly, accessMode: "auto" },
    widening: "person",
  });
  await connections.bindPlugin({
    userId: owner,
    pluginId,
    subject: { kind: "person" },
    connection: { grant: tasksOnly, accessMode: "approval-required" },
    widening: "none",
  });

  // Direct `preparePluginBindingCommit` widening with nothing passed is refused and writes nothing.
  await expect(
    commitPersonalMutation(db, async (tx) => {
      const commit = await new AgentConnectionStore(tx).preparePluginBindingCommit(tx, {
        userId: owner,
        pluginId,
        originConnectionId: null,
        subject: { kind: "person" },
        connection: { grant: everything, accessMode: "full-access" },
      });
      await commit?.(pluginId, 1);
    }),
  ).rejects.toMatchObject({ code: "forbidden", reason: "authority-changed" });

  const live = await db
    .selectFrom("agentConnections")
    .select(["grant", "accessMode"])
    .where("pluginId", "=", pluginId)
    .where("revokedAt", "is", null)
    .executeTakeFirstOrThrow();
  expect(live).toEqual({ grant: tasksOnly, accessMode: "approval-required" });
});

// The lock-order check of the integration run fails this when an agent is taken out of turn.
it.each(["first", "last"] as const)(
  "locks every agent in one order when the %s of them publishes",
  async (place) => {
    const connections = new AgentConnectionStore(db);
    const agents: string[] = [];
    for (const label of ["One", "Two", "Three"])
      agents.push((await createConnectedAgent(connections, label, everything)).id);
    agents.sort();
    const publisher = agents[place === "first" ? 0 : 2]!;
    const pluginId = await seedPlugin(db, "Published by an agent", publisher);
    await sql`update agent_connections set "grant" = '{"scope":"selected","tasks":true,"resources":[]}'::jsonb
      where id = ${agents[1]!}`.execute(db);
    const command = {
      type: "plugins.version.activate",
      pluginId,
      version: 1,
      idempotencyKey: randomUUID(),
    } as const;
    const subject = { kind: "connection", agentConnectionId: publisher } as const;
    const receipt = await commitPersonalMutation(db, (tx) =>
      new PluginStore(db).activateVersion(tx, {
        ownerId: owner,
        pluginId,
        version: 1,
        expectedVersion: 1,
        admit: async (inner) =>
          void (await admitCommand(inner, { ownerUserId: owner, subject, command })),
      }),
    );
    expect(receipt).toMatchObject({ pluginId, version: 1 });
    // Removing it takes the same agents in the same order.
    await new PluginStore(db).markDeleting(
      owner,
      pluginId,
      async (inner) =>
        void (await admitCommand(inner, {
          ownerUserId: owner,
          subject,
          command: { type: "plugins.remove", pluginId, idempotencyKey: randomUUID() },
        })),
    );
  },
);
