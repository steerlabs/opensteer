import { randomUUID } from "node:crypto";
import { presenceRequiredReason, type AgentGrant } from "@opensteer/core";
import { sql } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { createDatabase } from "./connection.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { PluginAgentStore } from "./plugin-agent-store.js";
import { setPluginRule } from "./plugin-rule-store.js";
import { PluginStore } from "./plugin-store.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";

// What widens asks the person present (`widens`), decided under the row the change writes;
// what narrows never calls it.
let clone: TestDatabase;
let db: ReturnType<typeof createDatabase>;
let owner: Awaited<ReturnType<typeof seedPrivatePublisher>>["userId"];
beforeEach(async () => {
  clone = await cloneTestDatabase("host");
  db = createDatabase({ connectionString: clone.url });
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
    source: { origin: "files" },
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

it("keeps newer rules on a legacy round trip and compares revisions and inherited accounts before widening", async () => {
  const pluginId = await seedPlugin(db);
  const settings = new PluginAgentStore(db);
  const widens = vi.fn(async () => undefined);
  const writer = { ownerUserId: owner, widens };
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
  const old = await read();
  await settings.setAccess(owner, pluginId, old.access, widens, old.accountAccess);
  expect(await read()).toMatchObject({
    decision: "ask",
    revision: 2,
    accountRules: [{ accountId, decision: "allow", tools }],
  });
  expect(widens).not.toHaveBeenCalled();
  expect(await save("allow", "2")).toMatchObject({ decision: "allow", revision: "3" });
  expect(widens).toHaveBeenCalledTimes(1);
  await settings.setAccess(owner, pluginId, "all", widens, [
    { accountId, access: "read" },
    { accountId: "acc_other", access: "read" },
  ]);
  expect((await read()).accountRules).toContainEqual({ accountId, decision: "allow", tools });
});

it.each(["ask", "allow"] as const)(
  "requires presence to set one account to %s while Off",
  async (rule) => {
    const pluginId = await seedPlugin(db);
    const settings = new PluginAgentStore(db);
    await settings.setAccess(owner, pluginId, "all", undefined, [
      { accountId: "acc_stored", access: "read" },
    ]);
    await settings.setAccess(owner, pluginId, "off");
    const widens = vi.fn(async () => undefined);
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
      { ownerUserId: owner, widens },
    );
    expect(widens).toHaveBeenCalledTimes(1);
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

it("compares the reviewed plugin accounts under the same lock as the write", async () => {
  const settings = new PluginAgentStore(db);
  const personal = { accountId: "acc_personal", access: "read-write" as const };
  const work = { accountId: "acc_work", access: "read-write" as const };
  const initial = [personal, work];
  const changed = [personal, { ...work, access: "read" as const }];
  await settings.setAccess(owner, "mail", "all", undefined, initial, null);
  await settings.setAccess(owner, "mail", "all", undefined, changed, initial);
  await expect(
    settings.setAccess(owner, "mail", "all", undefined, [], initial),
  ).rejects.toMatchObject({ code: "conflict" });
  expect(await settings.settings(owner)).toContainEqual(
    expect.objectContaining({ pluginId: "mail", accountAccess: changed }),
  );
  await settings.setAccess(owner, "mail", "off");
  await expect(
    settings.setAccess(owner, "mail", "all", undefined, [], changed),
  ).rejects.toMatchObject({ code: "conflict" });
});

it("raising what agents may do with a plugin asks; lowering it never does", async () => {
  const settings = new PluginAgentStore(db);
  const widens = vi.fn(async () => undefined);
  // No setting reads `all`: setting it again widens nothing.
  await settings.setAccess(owner, "gmail", "all", widens);
  expect(widens).not.toHaveBeenCalled();
  await settings.setAccess(owner, "gmail", "off", widens);
  expect(widens).not.toHaveBeenCalled();
  await settings.setAccess(owner, "gmail", "all", widens);
  expect(widens).toHaveBeenCalledTimes(1);
  await settings.setAccess(owner, "gmail", "all", widens);
  expect(widens).toHaveBeenCalledTimes(1);

  // A refusal to confirm writes nothing.
  await settings.setAccess(owner, "gmail", "off", widens);
  const refuse = vi.fn(async () => {
    throw new Error("Confirm it’s you to continue.");
  });
  await expect(settings.setAccess(owner, "gmail", "all", refuse)).rejects.toThrow("Confirm");
  expect(await settings.settings(owner)).toEqual([
    expect.objectContaining({ pluginId: "gmail", access: "off" }),
  ]);
});

it("creating or widening a plugin connection asks; narrowing, rebinding unchanged, and removing never do", async () => {
  const pluginId = await seedPlugin(db);
  const connections = new AgentConnectionStore(db);
  const widens = vi.fn(async () => undefined);
  const refuse = vi.fn(async () => {
    throw new Error("Confirm it’s you to continue.");
  });
  const bind = (
    connection: {
      grant: AgentGrant;
      accessMode: "approval-required" | "auto" | "full-access";
    } | null,
    check = widens,
  ) =>
    connections.bindPlugin({
      userId: owner,
      pluginId,
      subject: { kind: "person" },
      connection,
      widens: check,
    });

  // Removing when no binding exists never asks.
  await bind(null);
  expect(widens).not.toHaveBeenCalled();

  // Creating a binding asks; refusing writes nothing.
  await expect(bind({ grant: tasksOnly, accessMode: "approval-required" }, refuse)).rejects.toThrow(
    "Confirm",
  );
  expect(await connections.pluginBinding(owner, pluginId, 1)).toBeUndefined();
  await bind({ grant: tasksOnly, accessMode: "approval-required" });
  expect(widens).toHaveBeenCalledTimes(1);

  // Unchanged rebind never asks.
  await bind({ grant: tasksOnly, accessMode: "approval-required" });
  expect(widens).toHaveBeenCalledTimes(1);

  // Raising access mode asks.
  await bind({ grant: tasksOnly, accessMode: "full-access" });
  expect(widens).toHaveBeenCalledTimes(2);

  // Widening grant asks.
  await bind({ grant: everything, accessMode: "full-access" });
  expect(widens).toHaveBeenCalledTimes(3);

  // Narrowing grant never asks; lowering mode never asks.
  await bind({ grant: tasksOnly, accessMode: "full-access" });
  await bind({ grant: tasksOnly, accessMode: "auto" });
  await bind({ grant: nothing, accessMode: "approval-required" });
  expect(widens).toHaveBeenCalledTimes(3);

  // Removing an existing binding never asks.
  await bind(null);
  expect(widens).toHaveBeenCalledTimes(3);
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
    widening: "presence-confirmed",
  });

  // TX1 locks the binding and narrows it to `tasksOnly` / `approval-required`, pausing before commit.
  const locked = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const other = createDatabase({ connectionString: clone.url, maxConnections: 1 });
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
    const refuse = vi.fn(async () => {
      throw new Error("Confirm it’s you to continue.");
    });
    const racing = connections.bindPlugin({
      userId: owner,
      pluginId,
      subject: { kind: "person" },
      connection: { grant: tasksOnly, accessMode: "full-access" },
      widens: refuse,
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
    await expect(racing).rejects.toThrow("Confirm");
    expect(refuse).toHaveBeenCalledTimes(1);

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
  const widens = vi.fn(async () => undefined);

  // Initial binding under `wideParent` creates a binding (asks if `widens` is passed).
  await connections.bindPlugin({
    userId: owner,
    pluginId,
    subject: { kind: "connection", agentConnectionId: wideParent.id },
    connection: { grant: everything, accessMode: "full-access" },
    widens,
  });
  expect(widens).toHaveBeenCalledTimes(1);

  // Same parent, unchanged stored values: not asked.
  await connections.bindPlugin({
    userId: owner,
    pluginId,
    subject: { kind: "connection", agentConnectionId: wideParent.id },
    connection: { grant: everything, accessMode: "full-access" },
    widens,
  });
  expect(widens).toHaveBeenCalledTimes(1);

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
    widens,
  });
  expect(widens).toHaveBeenCalledTimes(1);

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
    widens,
  });
  expect(widens).toHaveBeenCalledTimes(2);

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
    widens,
  });
  expect(widens).toHaveBeenCalledTimes(3);

  // Parent to none (even with a narrower grant `tasksOnly` than `secondWide`'s `everything`):
  // losing the parent means Disconnect no longer ends it, so it asks.
  await connections.bindPlugin({
    userId: owner,
    pluginId,
    subject: { kind: "person" },
    connection: { grant: tasksOnly, accessMode: "full-access" },
    widens,
  });
  expect(widens).toHaveBeenCalledTimes(4);
});

it("fails closed when a create or widening commits with neither widens nor explicit authorization", async () => {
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
  ).rejects.toMatchObject({ code: "forbidden", reason: presenceRequiredReason });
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
  ).rejects.toMatchObject({ code: "forbidden", reason: presenceRequiredReason });
  expect(await connections.pluginBinding(owner, pluginId, 1)).toBeUndefined();

  // Confirm creation explicitly; then narrowing with `widening: "none"` succeeds.
  await connections.bindPlugin({
    userId: owner,
    pluginId,
    subject: { kind: "person" },
    connection: { grant: tasksOnly, accessMode: "auto" },
    widening: "presence-confirmed",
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
  ).rejects.toMatchObject({ code: "forbidden", reason: presenceRequiredReason });

  const live = await db
    .selectFrom("agentConnections")
    .select(["grant", "accessMode"])
    .where("pluginId", "=", pluginId)
    .where("revokedAt", "is", null)
    .executeTakeFirstOrThrow();
  expect(live).toEqual({ grant: tasksOnly, accessMode: "approval-required" });
});
