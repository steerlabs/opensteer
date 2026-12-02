import { randomUUID } from "node:crypto";
import { createId, type ThreadAccessMode, type UserId } from "@opensteer/core";
import type { Kysely } from "kysely";
import { expect } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { admitAgentOperation, beginAgentSession } from "./agent-session-store.js";
import { connectedAgentModesMigrationName } from "./connected-agent-modes-migration.js";
import { connectionAttempts } from "./connection-disconnect.js";
import { replayMigrations } from "./migration-replay.test-support.js";
import { admitExecution } from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";
import { describeStore } from "./store.integration.test-support.js";

/** A connected agent as the person made it, then held at `accessMode` as a Home before this held it. */
async function connected(
  database: Kysely<DatabaseSchema>,
  userId: UserId,
  accessMode: ThreadAccessMode,
  options: { readonly signedIn?: boolean } = {},
) {
  const connections = new AgentConnectionStore(database);
  const agent = await connections.create({
    userId,
    label: "Agent",
    clientName: "Agent",
    accessMode: "approval-required",
    resource: "http://localhost/mcp",
    expiresAt: new Date(Date.now() + 60 * 60_000),
    grant: { scope: "everything" },
  });
  if (options.signedIn !== false)
    await connections.connect(agent.id, { accessHash: `hash-${agent.id}` });
  await database
    .updateTable("agentConnections")
    .set({ accessMode })
    .where("id", "=", agent.id)
    .execute();
  return agent.id;
}

function row(database: Kysely<DatabaseSchema>, id: string) {
  return database
    .selectFrom("agentConnections")
    .select([
      "accessMode",
      "grantRevision",
      "revokedAt",
      "expiresAt",
      "cleanupReason",
      "cleanupMinimumGrantRevision",
      "cleanupMaximumMode",
      "cleanupCompletedAt",
    ])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
}

describeStore("a connected agent on Auto-accept edits becomes Supervised", (it) => {
  it("lowers a live one as an edit does, changes only the mode of one that admits nothing, and leaves chats and tasks", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const { bridgeId } = await storeFixture.createChannelDeliveryFixture("agent-modes");
    const f = await storeFixture.createRunFixture("agent-modes-task");
    const userId = f.userId;
    const live = await connected(database, userId, "auto-accept-edits");
    const auto = await connected(database, userId, "auto");
    const signingIn = await connected(database, userId, "auto-accept-edits", { signedIn: false });
    const ended = await connected(database, userId, "auto-accept-edits");
    await new AgentConnectionStore(database).revoke(userId, ended);
    await database
      .updateTable("agentConnections")
      .set({ accessMode: "auto-accept-edits" })
      .where("id", "in", [bridgeId!, ended])
      .execute();
    // A task the agent started on that mode, and a write of its own admitted at it.
    await database
      .updateTable("threads")
      .set({ originConnectionId: live, accessMode: "auto-accept-edits" })
      .where("id", "=", f.threadId)
      .execute();
    const profileId = (
      await database
        .insertInto("browserProfiles")
        .values({
          archivedAt: null,
          id: createId("browserProfile"),
          name: "Work",
          ownerId: userId,
          homeRunnerId: f.runnerId,
          purpose: "person",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const { session } = await beginAgentSession(database, { userId, agentConnectionId: live });
    const target = { kind: "browser-profile", profileId } as const;
    const { operation } = await admitAgentOperation(database, {
      userId,
      agentConnectionId: live,
      sessionId: session.id,
      operationKey: `op-${randomUUID()}`,
      tool: "browser_use",
      argumentDigest: "digest",
      target: { grant: target, name: "Work", device: null },
      grantTarget: target,
      targetGeneration: null,
      grantRevision: (await row(database, live)).grantRevision,
      mode: "auto-accept-edits",
      effect: "write",
      calls: "await page.goto('https://example.com')",
      agentReason: null,
    });
    expect(await connectionAttempts(database, live)).toEqual([]);
    const before = {
      live: await row(database, live),
      auto: await row(database, auto),
      signingIn: await row(database, signingIn),
      ended: await row(database, ended),
      chat: await row(database, bridgeId!),
    };

    await replayMigrations(database, connectedAgentModesMigrationName);

    // Supervised, lowered as the person's own edit lowers it: a new revision, the floor at it, and
    // the write admitted below it in the set the first start's cleanup stops.
    expect(await row(database, live)).toEqual({
      ...before.live,
      accessMode: "approval-required",
      grantRevision: before.live.grantRevision + 1,
      cleanupReason: "narrowed",
      cleanupMinimumGrantRevision: before.live.grantRevision + 1,
      cleanupMaximumMode: "approval-required",
      cleanupCompletedAt: null,
    });
    expect(
      (await connectionAttempts(database, live)).map(({ kind, id }) => `${kind}:${id}`),
    ).toEqual([`operation:${operation.id}`]);
    expect(
      await admitExecution(database, {
        ownerUserId: userId,
        subject: { kind: "connection", agentConnectionId: live },
      }),
    ).toMatchObject({
      mode: "approval-required",
      agentConnection: { accessMode: "approval-required" },
    });
    // One that admits nothing only reads as a mode a connected agent may hold.
    expect(await row(database, signingIn)).toEqual({
      ...before.signingIn,
      accessMode: "approval-required",
    });
    expect(await row(database, ended)).toEqual({
      ...before.ended,
      accessMode: "approval-required",
    });
    // Another mode, a chat and the task the agent started keep theirs.
    expect(await row(database, auto)).toEqual(before.auto);
    expect(await row(database, bridgeId!)).toEqual(before.chat);
    expect(
      await database
        .selectFrom("threads")
        .select("accessMode")
        .where("id", "=", f.threadId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ accessMode: "auto-accept-edits" });
  });
});
