import { createId } from "@opensteer/core";
import { OpensteerStore } from "@opensteer/database";
import {
  createStoreFixture,
  pendingEvent,
  testContinuationIdentity,
} from "@opensteer/database/test-support/store";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HomeAddressBook } from "../browser/home-addresses.js";

const canonicalOrigin = "https://private.home.test";

/**
 * A chat is told how its task ended, with a link to the task, in the same transaction that records
 * the end. A Cloud Computer has no address to dial until its Account answers for the first time
 * and while its Connect link is off: the task ends all the same.
 */
describe("a chat's task on a Cloud Computer that has no Connect address yet", () => {
  let fixtures: Awaited<ReturnType<typeof createStoreFixture>>;
  let store: OpensteerStore;

  beforeAll(async () => {
    fixtures = await createStoreFixture();
    const addresses = new HomeAddressBook({
      canonicalOrigin: new URL(canonicalOrigin),
      personalRemoteAccess: true,
      listenPort: 4310,
      readRoute: async () => null,
    });
    await addresses.refresh();
    expect(() => addresses.connectionOrigin()).toThrow(/Connect/);
    // As the Host makes its store.
    store = new OpensteerStore(fixtures.database, {
      links: { threadUrl: (threadId) => `${addresses.linkOrigin()}/tasks/${threadId}` },
    });
  }, 120_000);

  afterAll(async () => {
    await fixtures?.close();
  }, 60_000);

  /** A running task that answers into a chat, and what the Home recorded of it. */
  async function chatTask(suffix: string) {
    const { database } = fixtures;
    const { conversationId, fixture } = await fixtures.createChannelDeliveryFixture(suffix);
    const turn = await fixtures.enqueueHumanTrigger({
      content: [{ type: "text", text: "Check the deploy" }],
      idempotencyKey: `${suffix}-input`,
      requestedBy: fixture.userId,
      threadId: fixture.thread.id,
    });
    await store.claimCommand(turn.command.id, `${suffix}-dispatcher`);
    const runnerBootId = `${suffix}-boot`;
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: fixture.harnessInstance.id,
      leaseTokenHash: `${suffix}-lease`,
      runnerBootId,
      runnerId: fixture.runnerId,
      runId: turn.run.id,
      threadId: fixture.thread.id,
    });
    await database
      .updateTable("runs")
      .set({
        replyTarget: sql`${JSON.stringify({ kind: "channel", conversationId })}::jsonb`,
      })
      .where("id", "=", turn.run.id)
      .execute();
    let ordinal = 0;
    const report = (type: string, data: unknown) =>
      store.commitRunnerEvent({
        environmentId: fixture.environmentId,
        runnerBootId,
        runnerId: fixture.runnerId,
        event: pendingEvent({
          bindingGeneration: binding.bindingGeneration,
          environmentId: fixture.environmentId,
          runId: turn.run.id,
          threadId: fixture.thread.id,
          ordinal: ordinal++,
          type,
          data,
        } as never),
      });
    await report("run.started", { status: "running" });
    return {
      link: `${canonicalOrigin}/tasks/${fixture.thread.id}`,
      report,
      fixture,
      runId: turn.run.id,
      status: async () =>
        (
          await database
            .selectFrom("runs")
            .select("status")
            .where("id", "=", turn.run.id)
            .executeTakeFirstOrThrow()
        ).status,
      told: async () =>
        (
          await database
            .selectFrom("bridgeDeliveries")
            .select(["kind", "content"])
            .where("conversationId", "=", conversationId)
            .orderBy("createdAt")
            .execute()
        ).map(({ kind, content }) => ({ kind, text: JSON.stringify(content) })),
    };
  }

  it("records that the task completed, and its answer to the chat", async () => {
    const task = await chatTask("completes");
    await task.report("assistant.message", {
      content: [
        { text: "The deploy is healthy.", type: "text" },
        { artifactId: "art_1", mediaType: "text/csv", name: "checks.csv", type: "artifact" },
      ],
      messageId: createId("message"),
    });
    await task.report("run.completed", { status: "completed" });
    expect(await task.status()).toBe("completed");
    const told = await task.told();
    expect(told).toEqual([{ kind: "reply", text: expect.stringContaining("deploy is healthy") }]);
    expect(told[0]!.text).toContain(task.link);
  });

  it("records that the task failed, and says so in the chat", async () => {
    const task = await chatTask("fails");
    await task.report("run.failed", {
      code: "harness_error",
      message: "The provider failed",
      retryable: false,
      status: "failed",
    });
    expect(await task.status()).toBe("failed");
    expect(await task.told()).toEqual([
      { kind: "status", text: expect.stringContaining(`Open the task in Opensteer: ${task.link}`) },
    ]);
  });

  it("records a question to the person, and tells the chat that it waits", async () => {
    const task = await chatTask("asks");
    const { request } = await store.requests.create({
      callId: "choose-profile",
      kind: "browser.access",
      mode: "durable",
      originatingRunId: task.runId,
      originatingThreadId: task.fixture.thread.id,
      requestedBy: task.fixture.userId,
      requiredActor: "requester",
      payload: {
        kind: "browser.access",
        reason: "Read email",
        suggestion: { kind: "user_choice" },
      },
      presentation: {
        kind: "external",
        title: "Choose a profile",
        subject: { kind: "task", id: task.fixture.thread.id },
      },
    });
    expect(await store.requests.get(request.id)).toMatchObject({ status: "pending" });
    expect(await task.told()).toEqual([
      { kind: "status", text: expect.stringContaining(`Waiting for an answer: ${task.link}`) },
    ]);
  });
});
