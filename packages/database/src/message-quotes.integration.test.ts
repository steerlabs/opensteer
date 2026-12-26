import { expect } from "vitest";
import { resolveMessageQuote } from "./message-quotes.js";
import { describeStore } from "./store.integration.test-support.js";

describeStore("a quoted message", (it) => {
  it("ends a long excerpt before an emoji that doesn't fit, never inside it", async ({
    storeFixture: { createRunFixture, database, store },
  }) => {
    const fixture = await createRunFixture("long-quote");
    const kept = "a".repeat(3_999);
    await store.enqueueThreadInput({
      content: [{ text: `${kept}😀 and more`, type: "text" }],
      idempotencyKey: "long-quote-input",
      policy: "queue",
      requestedBy: fixture.userId,
      source: { kind: "human" },
      threadId: fixture.thread.id,
    });
    const { id } = await database
      .updateTable("messages")
      .set({ published: true })
      .where("threadId", "=", fixture.thread.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    // Half an emoji is refused by the jsonb the quote is stored in, and the message with it.
    const quote = await database
      .transaction()
      .execute((tx) => resolveMessageQuote(tx, id, fixture.userId));
    expect(quote.excerpt).toBe(kept);
  });
});
