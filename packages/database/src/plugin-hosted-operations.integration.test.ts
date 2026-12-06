import { randomUUID } from "node:crypto";
import type { AppHostedDeploymentId, AppId } from "@opensteer/core";
import type { Kysely } from "kysely";
import { beforeEach, expect, it } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { AppStore } from "./app-store.js";
import { createDatabase } from "./connection.js";
import { installPersonalMutationHooks } from "./personal-mutation.js";
import {
  openHostedAttempts,
  recordHostedHandoff,
  referencedHostedDigests,
  settleHostedOperation,
} from "./plugin-hosted-operations.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import type { DatabaseSchema } from "./schema.js";
import { cloneTestDatabase } from "./test-database.test-support.js";

/** The Home's hosted attempt record: written under the connection lock, settled only exactly. */

const digestA = "a".repeat(64);
const digestB = "b".repeat(64);
const digestC = "c".repeat(64);

let database: Kysely<DatabaseSchema>;
let p: Awaited<ReturnType<typeof seedPrivatePublisher>>;
let store: AppStore;

beforeEach(async (context) => {
  const clone = await cloneTestDatabase("host");
  const seed = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  database = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  installPersonalMutationHooks(database, {
    wake() {},
    suspend: () => ({ committed() {}, rolledBack() {} }),
    onFailure(error) {
      throw error;
    },
  });
  context.onTestFinished(async () => {
    try {
      await seed.destroy();
      await database.destroy();
    } finally {
      await clone.drop();
    }
  });
  p = await seedPrivatePublisher(seed);
  store = new AppStore(database);
});

async function hostedPlugin(): Promise<AppId> {
  const { appId } = await store.commit({
    scope: {
      threadId: p.threadId,
      runId: p.runId,
      userId: p.userId,
      environmentId: p.environmentId,
    },
    name: "Notes",
    publishKey: randomUUID(),
    html: { sha256: digestA, sizeBytes: 10 },
  });
  await hostedState(appId, { status: "draft", liveVersion: null });
  return appId;
}

/** The legacy writer's hosted row, which the stage 1 adapter projects. */
function hostedState(
  appId: AppId,
  state: { readonly status: "draft" | "live"; readonly liveVersion: number | null },
) {
  const at = new Date();
  return store.upsertHostedDeployment(p.userId, appId, {
    deploymentId: `had_${appId.slice(4)}` as AppHostedDeploymentId,
    kind: "static",
    status: state.status,
    url: "https://hosted.example.invalid",
    live: state.liveVersion === null ? null : { sourceVersion: state.liveVersion, deployedAt: at },
    operation: null,
    failure: null,
    persistentData: false,
    envKeys: [],
    unsharedAt: null,
    cleanupAt: null,
    archivedAt: null,
    updatedAt: at,
  });
}

async function connection() {
  const id = `mcn_${randomUUID()}`;
  await new AgentConnectionStore(database).createToken({
    userId: p.userId,
    connectionId: id,
    label: "Publisher",
    accessMode: "approval-required",
    grant: { scope: "selected", tasks: true, resources: [] },
    tokenHash: randomUUID().replaceAll("-", "").repeat(2),
  });
  const row = await database
    .selectFrom("agentConnections")
    .select("grantRevision")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  return { id, grantRevision: row.grantRevision };
}

const hostedRow = (pluginId: string) =>
  database
    .selectFrom("pluginHostedDeployments")
    .select([
      "operationId",
      "operationSourceDigest",
      "operationConnectionId",
      "liveSourceDigest",
      "failureSourceDigest",
    ])
    .where("pluginId", "=", pluginId)
    .executeTakeFirstOrThrow();

it("records one attempt per plugin, replays it exactly, and refuses a second or a different archive", async () => {
  const pluginId = await hostedPlugin();
  const agent = await connection();
  const operationId = randomUUID();
  const handoff = { pluginId, operationId, sourceDigest: digestA, connection: agent };

  expect(await recordHostedHandoff(database, handoff)).toBe("recorded");
  expect(await recordHostedHandoff(database, handoff)).toBe("replayed");
  await expect(
    recordHostedHandoff(database, { ...handoff, sourceDigest: digestB }),
  ).rejects.toMatchObject({ code: "conflict" });
  await expect(
    recordHostedHandoff(database, { ...handoff, connection: null }),
  ).rejects.toMatchObject({ code: "conflict" });
  await expect(
    recordHostedHandoff(database, { ...handoff, operationId: randomUUID() }),
  ).rejects.toMatchObject({ code: "conflict" });
  await expect(
    recordHostedHandoff(database, { ...handoff, pluginId: `app_${randomUUID()}` }),
  ).rejects.toMatchObject({ code: "not_found" });

  expect(await openHostedAttempts(database, agent.id)).toEqual([
    { pluginId, operationId, sourceDigest: digestA },
  ]);
  // The legacy writer's own progress keeps passing through the adapter without touching it.
  await hostedState(pluginId, { status: "draft", liveVersion: null });
  expect(await hostedRow(pluginId)).toEqual({
    operationId,
    operationSourceDigest: digestA,
    operationConnectionId: agent.id,
    liveSourceDigest: null,
    failureSourceDigest: null,
  });
});

it("hands nothing off for a connection that is no longer live or whose grant moved", async () => {
  const pluginId = await hostedPlugin();
  const agent = await connection();
  const handoff = { pluginId, operationId: randomUUID(), sourceDigest: digestA };

  await expect(
    recordHostedHandoff(database, {
      ...handoff,
      connection: { id: agent.id, grantRevision: agent.grantRevision + 1 },
    }),
  ).rejects.toThrow("The agent connection changed before this publish could be sent");
  await database
    .updateTable("agentConnections")
    .set({ revokedAt: new Date() })
    .where("id", "=", agent.id)
    .execute();
  await expect(recordHostedHandoff(database, { ...handoff, connection: agent })).rejects.toThrow(
    "The agent connection changed before this publish could be sent",
  );
  await expect(
    recordHostedHandoff(database, {
      ...handoff,
      connection: { id: `mcn_${randomUUID()}`, grantRevision: 1 },
    }),
  ).rejects.toThrow("The agent connection changed before this publish could be sent");
  expect(await hostedRow(pluginId)).toMatchObject({ operationId: null });

  // The person's own publish needs no connection.
  expect(await recordHostedHandoff(database, { ...handoff, connection: null })).toBe("recorded");
  expect(await hostedRow(pluginId)).toMatchObject({
    operationId: handoff.operationId,
    operationConnectionId: null,
  });
});

it("settles only the named attempt and keeps every digest a hosted row still names", async () => {
  const pluginId = await hostedPlugin();
  const agent = await connection();
  const first = randomUUID();
  await recordHostedHandoff(database, {
    pluginId,
    operationId: first,
    sourceDigest: digestA,
    connection: agent,
  });

  expect(
    await settleHostedOperation(database, { pluginId, operationId: randomUUID(), outcome: "live" }),
  ).toBe(false);
  expect(await hostedRow(pluginId)).toMatchObject({ operationId: first, liveSourceDigest: null });
  expect(
    await settleHostedOperation(database, { pluginId, operationId: first, outcome: "live" }),
  ).toBe(true);
  expect(
    await settleHostedOperation(database, { pluginId, operationId: first, outcome: "live" }),
  ).toBe(false);
  expect(await openHostedAttempts(database, agent.id)).toEqual([]);
  expect(await hostedRow(pluginId)).toEqual({
    operationId: null,
    operationSourceDigest: null,
    operationConnectionId: null,
    liveSourceDigest: digestA,
    failureSourceDigest: null,
  });

  // A failed replacement keeps what links serve and names its own archive as the failure.
  const second = randomUUID();
  await recordHostedHandoff(database, {
    pluginId,
    operationId: second,
    sourceDigest: digestB,
    connection: agent,
  });
  expect(await referencedHostedDigests(database)).toEqual(new Set([digestA, digestB]));
  await settleHostedOperation(database, { pluginId, operationId: second, outcome: "failed" });
  expect(await hostedRow(pluginId)).toMatchObject({
    operationId: null,
    liveSourceDigest: digestA,
    failureSourceDigest: digestB,
  });

  // A cancelled attempt changes nothing it did not name.
  const third = randomUUID();
  await recordHostedHandoff(database, {
    pluginId,
    operationId: third,
    sourceDigest: digestC,
    connection: null,
  });
  expect(await referencedHostedDigests(database)).toEqual(new Set([digestA, digestB, digestC]));
  await settleHostedOperation(database, { pluginId, operationId: third, outcome: "cancelled" });
  expect(await hostedRow(pluginId)).toMatchObject({
    operationId: null,
    liveSourceDigest: digestA,
    failureSourceDigest: digestB,
  });
  expect(await referencedHostedDigests(database)).toEqual(new Set([digestA, digestB]));
});
