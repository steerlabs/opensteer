import { randomUUID } from "node:crypto";
import type { AgentGrant } from "@opensteer/core";
import { sql } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { createDatabase } from "./connection.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { PluginAgentStore } from "./plugin-agent-store.js";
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

async function seedPlugin(database: ReturnType<typeof createDatabase>, name = "Binding plugin") {
  const plugins = new PluginStore(database);
  const publishKey = randomUUID();
  const reserved = await plugins.reserve({
    ownerId: owner,
    name,
    callerKey: "person",
    publishKey,
    source: { origin: "files" },
  });
  if (reserved.kind !== "reserved") throw new Error("Expected reserved plugin");
  await commitPersonalMutation(database, (tx) =>
    plugins.commitVersion(tx, {
      ownerId: owner,
      pluginId: reserved.pluginId,
      nextVersion: reserved.nextVersion,
      callerKey: "person",
      publishKey,
      name,
      sandbox: null,
      pages: { sha256: "a".repeat(64), sizeBytes: 12 },
      server: null,
      pageSource: "pages",
    }),
  );
  return reserved.pluginId;
}

const everything: AgentGrant = { scope: "everything" };
const tasksOnly: AgentGrant = { scope: "selected", tasks: true, resources: [] };
const nothing: AgentGrant = { scope: "selected", tasks: false, resources: [] };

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
