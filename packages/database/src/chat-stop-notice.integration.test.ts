import { sql } from "kysely";
import { expect } from "vitest";
import { chatNotices, recordBridgeIngress } from "./bridge-ingress.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { threadPathLinks } from "./store-primitives.js";
import { describeStore } from "./store.integration.test-support.js";
import { stopTask } from "./task-stop.js";

describeStore("chat after Stop", (it) => {
  it("tells the chat once when the first message waits for Stop to commit", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const { bridge, decide, fixture } = await storeFixture.createBridgeFixture("stop-notice");
    const { threadId, userId } = fixture;
    await database
      .updateTable("threads")
      .set({ originConnectionId: bridge.id })
      .where("id", "=", threadId)
      .execute();
    const message = async (eventId: string) => {
      const { claimed, decision } = await decide({ eventId });
      if (decision.kind !== "work") throw new Error("Expected a chat message");
      return {
        ingressId: claimed.id,
        claimToken: claimed.claimToken,
        conversationId: decision.conversationId,
        taskId: threadId,
      };
    };
    const notices = async () =>
      (
        await database
          .selectFrom("bridgeDeliveries")
          .select(sql<string>`content->0->>'text'`.as("text"))
          .where("bridgeId", "=", bridge.id)
          .where("kind", "=", "status")
          .execute()
      ).map(({ text }) => text);

    const first = await message("first");
    // The Stop holds the Home's write lock while the first message starts its own transaction.
    const locked = Promise.withResolvers<void>();
    const stopping = commitPersonalMutation(database, async (tx) => {
      locked.resolve();
      await expect
        .poll(
          async () =>
            (
              await sql`select 1 from pg_locks where not granted
              and transactionid = pg_current_xact_id()::xid`.execute(tx)
            ).rows.length,
          { timeout: 5_000 },
        )
        .toBeGreaterThan(0);
      await stopTask(
        tx,
        threadPathLinks,
        {
          type: "thread.stop",
          threadId,
          requestedBy: userId,
          idempotencyKey: "stop",
          subject: { kind: "person" },
          authoritySource: { kind: "user-session", userId },
        },
        new Set([threadId]),
      );
    });
    await Promise.race([locked.promise, stopping]);
    await Promise.all([stopping, recordBridgeIngress(database, first)]);
    expect(await notices()).toEqual([chatNotices.stopped]);
    await recordBridgeIngress(database, await message("second"));
    expect(await notices()).toEqual([chatNotices.stopped]);
  });
});
