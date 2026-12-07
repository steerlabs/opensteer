import * as PgClient from "@effect/sql-pg/PgClient";
import { createDatabase, type DatabaseSchema } from "@opensteer/database";
import {
  commitPersonalMutation,
  deliverPersonalCommits,
  installPersonalMutationHooks,
  type CommitNotice,
  type PersonalCommit,
} from "@opensteer/database/personal-mutation";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { Effect, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import type { Kysely } from "kysely";
import { beforeEach, expect, it } from "vitest";
import { engineHomeTransaction, HomeCommits } from "./engine-home-transaction.js";
import { EngineMessageSchema, parseIpcMessage } from "./engine-protocol.js";

/** A Home store's personal mutation in the engine's transaction, and what the Host hears of it. */

let database: Kysely<DatabaseSchema>;
let engine: ManagedRuntime.ManagedRuntime<SqlClient.SqlClient, unknown>;
/** What the Host's own hooks were told. */
let woken: CommitNotice[];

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
  await seedPersonalFixture(database, "/tmp/engine-home-transaction");
  woken = [];
  installPersonalMutationHooks(database, {
    wake: (notice) => woken.push(notice),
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
