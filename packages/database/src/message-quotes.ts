import { requirePersonalOwner } from "./personal-settings-store.js";
import { isPlaceContentPart } from "@opensteer/core";
import {
  placeContentLabel,
  MessageQuoteSchema,
  OpensteerError,
  surrogateSafeCut,
  type MessageId,
  type MessageQuote,
  type UserId,
} from "@opensteer/core";
import type { Transaction } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { isRetiredMessageRow, messageFromRow } from "./thread-row-mappers.js";
export async function resolveMessageQuote(
  transaction: Transaction<DatabaseSchema>,
  messageId: MessageId,
  userId: UserId,
): Promise<MessageQuote> {
  await requirePersonalOwner(transaction, userId);
  const row = await transaction
    .selectFrom("messages")
    .innerJoin("threads", "threads.id", "messages.threadId")
    .selectAll("messages")
    .where("messages.id", "=", messageId)
    .where("messages.published", "=", true)
    .executeTakeFirst();
  if (!row || isRetiredMessageRow(row))
    throw new OpensteerError({
      code: "not_found",
      message: "The quoted message is unavailable",
    });
  const source = messageFromRow(row);
  // Reference summaries carry labels, never addresses or control identifiers.
  const excerpt = source.content
    .flatMap((part) =>
      part.type === "text"
        ? [part.text]
        : isPlaceContentPart(part)
          ? [placeContentLabel(part)]
          : [],
    )
    .join("\n");
  return MessageQuoteSchema.parse({
    messageId: source.id,
    threadId: source.threadId,
    author: source.author,
    excerpt: excerpt.slice(0, surrogateSafeCut(excerpt, 4000)),
  });
}
