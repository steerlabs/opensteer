import { createId, ModelSelectionSchema } from "@opensteer/core";
import * as PgClient from "@effect/sql-pg/PgClient";
import {
  companyElsewhere,
  companyFromElsewhere,
  SharedCompany,
  createDatabase,
  PluginStore,
  type DatabaseSchema,
} from "@opensteer/database";
import { sql, type Kysely } from "kysely";
import {
  commitPersonalMutation,
  deliverPersonalCommits,
  installPersonalMutationHooks,
  type CommitNotice,
  type PersonalCommit,
  type PersonalCommitReaction,
} from "@opensteer/database/personal-mutation";
import {
  ofNoCompany,
  putCompanyInForce,
  withoutCompany,
} from "@opensteer/database/test-support/company";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { Effect, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, it } from "vitest";
import { engineHomeTransaction, HomeCommits, HomeCompany } from "./engine-home-transaction.js";
import { EngineMessageSchema, parseIpcMessage } from "./engine-protocol.js";

/** A Home store's personal mutation in the engine's transaction, and what the Host hears of it. */

let database: Kysely<DatabaseSchema>;
let engine: ManagedRuntime.ManagedRuntime<SqlClient.SqlClient, unknown>;
let seeded: Awaited<ReturnType<typeof seedPersonalFixture>>;
/** What the Host's own hooks were told. */
let woken: CommitNotice[];
let reactions: PersonalCommitReaction[];

beforeEach(async (context) => {
  const clone = await cloneTestDatabase("host");
  database = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  engine = ManagedRuntime.make(
    PgClient.layer({ url: Redacted.make(clone.url), maxConnections: 1 }),
  );
  context.onTestFinished(async () => {
    try {
      await engine.dispose();
      await database.destroy();
    } finally {
      await clone.drop();
    }
  });
  seeded = await seedPersonalFixture(database, "/tmp/engine-home-transaction");
  woken = [];
  reactions = [];
  installPersonalMutationHooks(database, {
    wake: (notice) => woken.push(notice),
    react: (reaction) => {
      reactions.push(reaction);
    },
    onFailure: (error) => {
      throw error;
    },
  });
});

/** The engine's transaction around a settings change, its commits crossing IPC to the Host. */
function settingsChangeInEngine(afterHome: Effect.Effect<void, Error>) {
  return engine.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* engineHomeTransaction(sql, (home) =>
            commitPersonalMutation(home, async (_tx, mutation) => {
              mutation.bumpResource("settings");
            }),
          );
          yield* afterHome;
        }),
      );
    }).pipe(
      Effect.provideService(HomeCompany, withoutCompany()),
      Effect.provideService(HomeCommits, (commits: readonly PersonalCommit[]) => {
        const message = parseIpcMessage(
          EngineMessageSchema,
          JSON.parse(JSON.stringify({ type: "homeCommitted", commits })),
        );
        if (message.type !== "homeCommitted") throw new Error("Not a Home commit");
        deliverPersonalCommits(database, message.commits as readonly PersonalCommit[]);
      }),
    ),
  );
}

const settingsRevision = async () =>
  (
    await database
      .selectFrom("clientSyncState")
      .select("resourceRevisions")
      .executeTakeFirstOrThrow()
  ).resourceRevisions;

it("tells the Host what a Home store changed once the engine's transaction commits", async () => {
  await settingsChangeInEngine(
    // Nothing is told before the engine commits, though the store's savepoint is released.
    Effect.sync(() => expect(woken).toEqual([])),
  );
  expect(woken).toHaveLength(1);
  expect([...woken[0]!.resourceKinds]).toEqual(["settings"]);
  expect((await settingsRevision())?.settings).toBe(woken[0]!.head);
});

it("tells the Host nothing when the engine's transaction rolls back after the Home store's change", async () => {
  const before = await settingsRevision();
  await expect(
    settingsChangeInEngine(Effect.fail(new Error("The engine's own write failed"))),
  ).rejects.toThrow("The engine's own write failed");
  expect(woken).toEqual([]);
  expect(await settingsRevision()).toEqual(before);
});

it("delivers transcript card changes from settlePageDeclaration on commit and nothing on rollback", async () => {
  const threadId = createId("thread");
  const harnessInstanceId = createId("harnessInstance");
  const pluginId = `app_${crypto.randomUUID()}`;
  const deploymentId = "dpl_settle_tx";
  const cardId = `app:${pluginId}`;
  const now = new Date();
  const modelSelection = ModelSelectionSchema.parse({
    modelId: "test-model",
    nativeModelId: "test-model",
    providerId: "test-provider",
    options: {},
  });
  const { id: principalId } = await database
    .selectFrom("principals")
    .select("id")
    .where("userId", "=", seeded.userId)
    .executeTakeFirstOrThrow();
  await database.transaction().execute(async (tx) => {
    await sql`insert into harness_instances(id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id) values(${harnessInstanceId},${seeded.environmentId},'codex','Codex','{}',1,'ready',true,true,'native')`.execute(
      tx,
    );
    await sql`insert into threads(id,lineage_root_thread_id,purpose,parent_thread_id,title,icon_source,color,environment_id,harness_instance_id,model_selection,created_by,created_by_principal_id) values(${threadId},${threadId},'task',null,'Settle thread','default','blue',${seeded.environmentId},${harnessInstanceId},${JSON.stringify(modelSelection)}::jsonb,${seeded.userId},${principalId})`.execute(
      tx,
    );
    await tx
      .insertInto("plugins")
      .values({
        id: pluginId,
        ownerId: seeded.userId,
        name: "Legacy Settle",
        namespace: null,
        description: null,
        source: { origin: "agent" },
        originConnectionId: null,
        creationKey: null,
        runId: null,
        threadId,
        activeVersion: 1,
        activeVersionBase: 1,
        latestVersion: 1,
        createdAt: now,
        updatedAt: now,
      })
      .execute();
    await tx
      .insertInto("pluginVersions")
      .values({
        pluginId,
        version: 1,
        sandbox: {
          deploymentId,
          buildId: "build-settle",
          sourceCommit: "0".repeat(40),
          sourceRef: `deployments/${deploymentId}/source.json`,
          hasPage: null,
        } as never,
        pages: null,
        server: null,
        pageSource: null,
        packageDigest: null,
        packageFormat: null,
        packageManifest: null,
        createdByRun: null,
        publishCallerKey: null,
        publishKey: null,
        prunedAt: null,
        createdAt: now,
      })
      .execute();
    await tx
      .insertInto("transcriptItems")
      .values({
        id: cardId,
        threadId,
        runId: null,
        attemptId: null,
        nodeId: null,
        kind: "plugin",
        position: "50",
        revision: "1",
        visible: true,
        isTurnStart: false,
        createdAt: now,
        pluginId,
        view: { title: "Legacy Settle", version: 1 },
      })
      .execute();
  });

  const runSettle = (afterHome: Effect.Effect<void, Error>) =>
    engine.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* engineHomeTransaction(sql, (home) =>
              new PluginStore(home).settlePageDeclaration(pluginId, deploymentId, false),
            );
            yield* afterHome;
          }),
        );
      }).pipe(
        Effect.provideService(HomeCompany, withoutCompany()),
        Effect.provideService(HomeCommits, (commits: readonly PersonalCommit[]) => {
          const message = parseIpcMessage(
            EngineMessageSchema,
            JSON.parse(JSON.stringify({ type: "homeCommitted", commits })),
          );
          if (message.type !== "homeCommitted") throw new Error("Not a Home commit");
          deliverPersonalCommits(database, message.commits as readonly PersonalCommit[]);
        }),
      ),
    );

  // Rollback leaves the card visible and wakes nothing.
  await expect(runSettle(Effect.fail(new Error("abort settle")))).rejects.toThrow("abort settle");
  expect(woken).toEqual([]);
  expect(reactions).toEqual([]);
  expect(
    await database
      .selectFrom("transcriptItems")
      .select("visible")
      .where("id", "=", cardId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ visible: true });

  // Commit hides the card, delivers the PersonalCommit, and emits pluginPageChanged so clients refresh.
  await runSettle(Effect.void);
  expect(woken).toHaveLength(1);
  expect(reactions).toContainEqual({
    type: "pluginPageChanged",
    ownerUserId: seeded.userId,
    pluginId,
  });
  expect(
    await database
      .selectFrom("transcriptItems")
      .select("visible")
      .where("id", "=", cardId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ visible: false });
});

it("asks what is in force once it holds the plugin, which the rules may have taken over meanwhile", async () => {
  ofNoCompany(database);
  const pluginId = `app_${crypto.randomUUID()}`;
  const now = new Date();
  await database.transaction().execute(async (tx) => {
    await tx
      .insertInto("plugins")
      .values({
        id: pluginId,
        ownerId: seeded.userId,
        name: "Mail",
        namespace: null,
        description: null,
        source: { origin: "catalog", id: "mail", installed: { version: 1, digest: "one" } },
        originConnectionId: null,
        creationKey: null,
        runId: null,
        threadId: null,
        activeVersion: 1,
        activeVersionBase: 1,
        latestVersion: 2,
        createdAt: now,
        updatedAt: now,
      } as never)
      .execute();
    for (const version of [1, 2])
      await tx
        .insertInto("pluginVersions")
        .values({
          pluginId,
          version,
          sandbox: {
            deploymentId: `deployment-${version}`,
            buildId: "build",
            sourceCommit: "0".repeat(40),
            sourceRef: "source",
            hasPage: false,
          },
          createdAt: now,
        } as never)
        .execute();
  });
  const heard = new SharedCompany();
  heard.set(null);
  /** The Host's side of new rules: the engine hears of them, and then the plugin changes hands. */
  const rulesCome = async () => {
    const plugins = { mail: { catalog: "mail", required: true } };
    const said = companyElsewhere(putCompanyInForce(database, { name: "Acme", plugins }));
    heard.set(companyFromElsewhere(said));
    expect(await new PluginStore(database).followCompany(seeded.userId)).toEqual([pluginId]);
  };
  const activated = engine.runPromise(
    Effect.gen(function* () {
      const client = yield* SqlClient.SqlClient;
      yield* client.withTransaction(
        engineHomeTransaction(client, async (home, stores) => {
          // It is under way, and holds nothing yet.
          await rulesCome();
          return stores.commitPersonalMutation(home, (tx) =>
            new stores.PluginStore(tx).activateVersion(tx, {
              ownerId: seeded.userId,
              pluginId,
              version: 2,
              expectedVersion: 1,
              binding: { originConnectionId: null, subject: { kind: "person" }, widening: "none" },
            }),
          );
        }),
      );
    }).pipe(
      Effect.provideService(HomeCompany, heard),
      Effect.provideService(HomeCommits, () => {}),
    ),
  );
  await expect(activated).rejects.toThrow("Acme manages this plugin, so it can't be changed here.");
  const { activeVersion } = await database
    .selectFrom("plugins")
    .select("activeVersion")
    .where("id", "=", pluginId)
    .executeTakeFirstOrThrow();
  expect(activeVersion).toBe(1);
});
