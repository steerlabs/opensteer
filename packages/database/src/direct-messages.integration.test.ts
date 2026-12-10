import { createHash, randomUUID } from "node:crypto";
import { createId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { expect } from "vitest";
import { applyDirectMessages } from "./direct-messages-migration.js";
import { NotificationStore } from "./notification-store.js";
import {
  installPersonMessageWake,
  publishProgramPersonMessage,
  type PersonMessageReady,
} from "./person-message-store.js";
import { readPersonalScopeCut, readTranscriptPage } from "./personal-sync-store.js";
import { describeStore } from "./store.integration.test-support.js";
import { recordThreadVisit } from "./thread-visits.js";

describeStore("direct messages (send_to_person)", (it) => {
  it("projects direct: true onto wire TranscriptItems, updates unread mid-run, and backfills legacy rows", async ({
    storeFixture,
  }) => {
    const { createRunFixture, enqueueHumanTrigger, bindAgentControlRun, database, store } =
      storeFixture;
    const fixture = await createRunFixture("direct-wire");
    const source = await enqueueHumanTrigger({
      content: [{ type: "text", text: "Run the 6:00 PM scan" }],
      idempotencyKey: randomUUID(),
      requestedBy: fixture.userId,
      threadId: fixture.thread.id,
    });
    await store.claimCommand(source.command.id, "direct-wire-dispatcher");
    const binding = await bindAgentControlRun(fixture, source.run.id, "direct-wire");
    const scope = { kind: "thread" as const, threadId: fixture.thread.id };

    const beforeCut = await readPersonalScopeCut(database, {
      viewerId: fixture.userId,
      scope,
      snapshot: async () => ({ ok: true }),
    });

    const sent = await store.publishPersonMessage({
      admission: {
        ...binding,
        action: "person.message",
        requestFingerprint: createHash("sha256").update("murat-draft").digest("hex"),
        requestId: randomUUID(),
        runId: source.run.id,
        sourceThreadId: fixture.thread.id,
      },
      message: "Murat Genc accepted — here is the draft.",
    });

    // Live change feed carries `direct: true` on the wire TranscriptItem.
    const replay = await readPersonalScopeCut(database, {
      viewerId: fixture.userId,
      scope,
      cursor: {
        deploymentId: beforeCut.state.deploymentId,
        epoch: beforeCut.state.epoch,
        viewerId: fixture.userId,
        scopeKey: `thread:${fixture.thread.id}`,
        afterSequence: beforeCut.state.sequence,
      },
      snapshot: async () => ({ ok: true }),
    });
    expect(replay.kind).toBe("replay");
    if (replay.kind === "replay") {
      const upserted = replay.commits
        .flatMap((commit) => commit.changes)
        .find((change) => change.entityKind === "item" && change.entityId === sent.message.id);
      expect(upserted?.value).toMatchObject({
        kind: "message",
        messageId: sent.message.id,
        direct: true,
        text: "Murat Genc accepted — here is the draft.",
      });
    }

    // Page read carries `direct: true` on the wire TranscriptItem.
    const page = await readTranscriptPage(database, {
      viewerId: fixture.userId,
      scope,
      limit: 50,
    });
    expect(page.kind).toBe("page");
    if (page.kind === "page") {
      const card = page.items.find(
        (item) => item.kind === "message" && item.messageId === sent.message.id,
      );
      expect(card).toMatchObject({
        kind: "message",
        messageId: sent.message.id,
        direct: true,
        text: "Murat Genc accepted — here is the draft.",
      });
    }

    // Mid-run direct message marks the task unread without spoofing latestRunCompletedAt.
    const threadRow = await database
      .selectFrom("threads")
      .select(["latestRunCompletedAt", "latestDirectMessageAt", "lastReplyPreview"])
      .where("id", "=", fixture.thread.id)
      .executeTakeFirstOrThrow();
    expect(threadRow.latestRunCompletedAt).toBeNull();
    expect(threadRow.latestDirectMessageAt).not.toBeNull();
    expect(threadRow.lastReplyPreview).toContain("Murat Genc accepted");

    const syncRow = await database
      .selectFrom("clientSyncState")
      .select(["unreadTaskCount", "epoch"])
      .executeTakeFirstOrThrow();
    expect(syncRow.unreadTaskCount).toBeGreaterThanOrEqual(1);

    // Simulate a pre-migration row with Postgres microseconds missing `direct` in view
    // and `latest_direct_message_at`.
    await sql`
      update messages
        set created_at = date_trunc('milliseconds', created_at) + interval '789 microseconds'
        where id = ${sent.message.id}
    `.execute(database);
    await sql`
      update transcript_items
        set view = view - 'direct'
        where id = ${sent.message.id}
    `.execute(database);
    await database
      .updateTable("threads")
      .set({ latestDirectMessageAt: null })
      .where("id", "=", fixture.thread.id)
      .execute();
    await database.updateTable("clientSyncState").set({ unreadTaskCount: 0 }).execute();

    await applyDirectMessages(database as unknown as Kysely<unknown>);

    const backfilledPage = await readTranscriptPage(database, {
      viewerId: fixture.userId,
      scope,
      limit: 50,
    });
    expect(backfilledPage.kind).toBe("page");
    if (backfilledPage.kind === "page") {
      const card = backfilledPage.items.find(
        (item) => item.kind === "message" && item.messageId === sent.message.id,
      );
      expect(card).toMatchObject({
        kind: "message",
        messageId: sent.message.id,
        direct: true,
      });
    }
    const afterThread = await database
      .selectFrom("threads")
      .select("latestDirectMessageAt")
      .where("id", "=", fixture.thread.id)
      .executeTakeFirstOrThrow();
    expect(afterThread.latestDirectMessageAt).not.toBeNull();
    const afterSync = await database
      .selectFrom("clientSyncState")
      .select(["unreadTaskCount", "epoch"])
      .executeTakeFirstOrThrow();
    expect(afterSync.unreadTaskCount).toBeGreaterThanOrEqual(1);
    expect(afterSync.epoch).not.toBe(syncRow.epoch);

    // A millisecond visit at the backfilled timestamp clears unread_task_count cleanly
    // (microseconds on messages.created_at must not keep news > visit).
    await recordThreadVisit(database, {
      threadId: fixture.thread.id,
      userId: fixture.userId,
      visitedAt: afterThread.latestDirectMessageAt!.toISOString(),
    });
    const clearedSync = await database
      .selectFrom("clientSyncState")
      .select("unreadTaskCount")
      .executeTakeFirstOrThrow();
    expect(clearedSync.unreadTaskCount).toBe(0);
  });

  it("notifies, marks unread, and projects direct: true for program send_to_person without a Run", async ({
    storeFixture,
  }) => {
    const { createRunFixture, database, store } = storeFixture;
    const fixture = await createRunFixture("program-direct");
    const notices: PersonMessageReady[] = [];
    const stopWake = installPersonMessageWake(database, (notice) => {
      notices.push(notice);
    });
    const triggerId = createId("trigger");
    const occurrenceId = createId("triggerOccurrence");
    try {
      const sent = await publishProgramPersonMessage(database, {
        ownerId: fixture.userId,
        threadId: fixture.thread.id,
        requestId: randomUUID(),
        message: "Price dropped below $100.",
        author: {
          kind: "trigger",
          triggerId,
          occurrenceId,
          source: "schedule",
          displayName: "Price monitor",
        },
      });
      expect(sent.wasDuplicate).toBe(false);
      expect(notices).toEqual([
        {
          type: "replyPublished",
          messageId: sent.message.id,
          threadId: fixture.thread.id,
          runId: null,
          addressedToUserId: fixture.userId,
        },
      ]);

      const page = await readTranscriptPage(database, {
        viewerId: fixture.userId,
        scope: { kind: "thread", threadId: fixture.thread.id },
        limit: 50,
      });
      expect(page.kind).toBe("page");
      if (page.kind === "page") {
        const card = page.items.find(
          (item) => item.kind === "message" && item.messageId === sent.message.id,
        );
        expect(card).toMatchObject({
          kind: "message",
          messageId: sent.message.id,
          messageKind: "input",
          direct: true,
          text: "Price dropped below $100.",
        });
      }

      const notifications = new NotificationStore(database);
      const decided = await notifications.decide(notices[0]!);
      expect(decided).toHaveLength(1);
      expect(decided[0]?.view).toMatchObject({
        kind: "reply-published",
        messageId: sent.message.id,
        runId: null,
        threadId: fixture.thread.id,
        body: "Price dropped below $100.",
      });
      expect(decided[0]?.connectionId).toBeNull();

      // Visiting the task clears the unread count and suppresses subsequent notifications.
      const threadRow = await database
        .selectFrom("threads")
        .select("latestDirectMessageAt")
        .where("id", "=", fixture.thread.id)
        .executeTakeFirstOrThrow();
      expect(threadRow.latestDirectMessageAt).not.toBeNull();
      await store.recordThreadVisit({
        threadId: fixture.thread.id,
        userId: fixture.userId,
        visitedAt: new Date(threadRow.latestDirectMessageAt!.getTime() + 1000).toISOString(),
      });
      expect(await notifications.decide(notices[0]!)).toEqual([]);
    } finally {
      stopWake();
    }
  });

  it("notifies for send_to_person from a Home-started Run while keeping routine completion quiet", async ({
    storeFixture,
  }) => {
    const { createRunFixture, bindAgentControlRun, database, store } = storeFixture;
    const fixture = await createRunFixture("home-started-direct");
    const source = await store.enqueueThreadInput({
      content: [{ type: "text", text: "Run the 6:00 PM heartbeat" }],
      idempotencyKey: randomUUID(),
      policy: "queue",
      requestedBy: fixture.userId,
      source: { kind: "platform", cause: "heartbeat" },
      threadId: fixture.thread.id,
    });
    if (!source.run || !source.command) throw new Error("Expected Home-started run");
    await store.claimCommand(source.command.id, "home-started-dispatcher");
    const binding = await bindAgentControlRun(fixture, source.run.id, "home-started-direct");
    const sent = await store.publishPersonMessage({
      admission: {
        ...binding,
        action: "person.message",
        requestFingerprint: createHash("sha256").update("urgent-lead").digest("hex"),
        requestId: randomUUID(),
        runId: source.run.id,
        sourceThreadId: fixture.thread.id,
      },
      message: "Urgent inbound lead from Simon Ooley.",
    });
    const notifications = new NotificationStore(database);
    const decided = await notifications.decide({
      type: "replyPublished",
      messageId: sent.message.id,
      threadId: fixture.thread.id,
      runId: source.run.id,
      addressedToUserId: fixture.userId,
    });
    expect(decided).toHaveLength(1);
    expect(decided[0]?.view).toMatchObject({
      kind: "reply-published",
      messageId: sent.message.id,
      runId: source.run.id,
      threadId: fixture.thread.id,
      body: "Urgent inbound lead from Simon Ooley.",
    });
  });
});
