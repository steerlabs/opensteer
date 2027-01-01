import { withPersonalReadTransaction } from "./personal-transaction.js";
import "./connection.js";
import { sidebarTaskSql } from "./sidebar-task.js";
import {
  MessageIdSchema,
  OpensteerError,
  SequenceSchema,
  compareSequence,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import type { ThreadMessagePage } from "@opensteer/protocol";
import { sql, type Kysely } from "kysely";
import { z } from "zod";
import type { DatabaseSchema } from "./schema.js";
import { messageMatches, messageExcerpt, originalMessageText } from "./message-search-index.js";
import { keptMessageSql, messageViewFromRow } from "./thread-row-mappers.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import { boundedSerializedPrefix, serializedArrayBytes } from "./message-window.js";
const historyCursorSchema = z.strictObject({
  threadId: z.string(),
  sequence: SequenceSchema,
  query: z.string().nullable(),
});
export function isThreadHistoryCursor(cursor: string): boolean {
  try {
    return historyCursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
    ).success;
  } catch {
    return false;
  }
}
export function encodeThreadHistoryCursor(
  threadId: ThreadId,
  sequence: import("@opensteer/core").Sequence,
  query?: string,
) {
  return Buffer.from(
    JSON.stringify({
      threadId,
      sequence,
      query: query?.trim() || null,
    }),
  ).toString("base64url");
}
export interface ThreadHistoryQuery {
  readonly threadId: ThreadId;
  readonly ownerId: UserId;
  readonly before?: string;
  readonly query?: string;
  readonly aroundMessageId?: z.infer<typeof MessageIdSchema>;
  readonly maxItems?: number;
  readonly maxBytes?: number;
}

/** Published reports are visible before consumption; waiting work is not conversation history. */
export async function readThreadHistory(
  database: Kysely<DatabaseSchema>,
  input: ThreadHistoryQuery,
): Promise<ThreadMessagePage | null> {
  const limit = Math.min(100, Math.max(1, input.maxItems ?? 100));
  const maxBytes = Math.min(640 * 1024, Math.max(1, input.maxBytes ?? 640 * 1024));
  const search = input.query?.trim() || null;
  if (search && search.length > 256)
    throw new OpensteerError({
      code: "bad_request",
      message: "Search is limited to 256 characters",
    });
  if (input.aroundMessageId && (input.before || search))
    throw new OpensteerError({
      code: "bad_request",
      message: "An anchored read cannot also search or page",
    });
  const anchor = (() => {
    if (!input.before) return null;
    try {
      const parsed = historyCursorSchema.parse(
        JSON.parse(Buffer.from(input.before, "base64url").toString("utf8")),
      );
      if (parsed.threadId !== input.threadId || parsed.query !== search)
        throw new Error("different history");
      return parsed;
    } catch {
      throw new OpensteerError({
        code: "bad_request",
        message: "History cursor does not match this conversation and search",
      });
    }
  })();
  return withPersonalReadTransaction(
    database,
    async (transaction) => {
      await requirePersonalOwner(transaction, input.ownerId);
      const thread = await transaction
        .selectFrom("threads")
        .select("threads.id")
        .where("threads.id", "=", input.threadId)
        .where("threads.removedAt", "is", null)
        .where("threads.createdBy", "=", input.ownerId)
        .executeTakeFirst();
      if (!thread) return null;
      let visible = transaction
        .selectFrom("messages")
        .leftJoin("threadInputs", "threadInputs.messageId", "messages.id")
        .where("messages.threadId", "=", input.threadId)
        .where(sql<boolean>`messages.published`)
        .where(keptMessageSql());
      if (search) visible = visible.where(messageMatches(database, search));
      const listed = visible.selectAll("messages").select("threadInputs.policy");
      let rows;
      if (input.aroundMessageId) {
        const target = await listed
          .where("messages.id", "=", input.aroundMessageId)
          .executeTakeFirst();
        if (!target)
          throw new OpensteerError({
            code: "not_found",
            message: "Message is unavailable in this conversation",
          });
        const [earlier, later] = await Promise.all([
          listed
            .where("messages.sequence", "<", target.sequence)
            .orderBy("messages.sequence", "desc")
            .limit(Math.floor((limit - 1) / 2))
            .execute(),
          listed
            .where("messages.sequence", ">", target.sequence)
            .orderBy("messages.sequence", "asc")
            .limit(Math.ceil((limit - 1) / 2))
            .execute(),
        ]);
        rows = [target, ...earlier, ...later];
      } else {
        const page = anchor ? listed.where("messages.sequence", "<", anchor.sequence) : listed;
        rows = await page
          .orderBy("messages.sequence", "desc")
          .limit(limit + 1)
          .execute();
      }
      const window = boundedSerializedPrefix(
        rows.map(({ policy, ...row }) => ({
          ...messageViewFromRow(row),
          ...(row.addressedToUserId
            ? {
                addressedToUserId: row.addressedToUserId,
              }
            : {}),
          ...(policy
            ? {
                policy,
              }
            : {}),
        })),
        limit,
        maxBytes,
      );
      if (rows.length && !window.items.length)
        throw new OpensteerError({
          code: "bad_request",
          message: "History byte limit is too small for this message",
        });
      const messages = [...window.items].sort((a, b) => compareSequence(a.sequence, b.sequence));
      const oldest = messages[0];
      const earlier =
        input.aroundMessageId && oldest
          ? await visible
              .select("messages.id")
              .where("messages.sequence", "<", oldest.sequence)
              .limit(1)
              .executeTakeFirst()
          : undefined;
      const hasMore = input.aroundMessageId ? Boolean(earlier) : rows.length > messages.length;
      return {
        messages,
        threadId: input.threadId,
        window: {
          threadId: input.threadId,
          byteCount: serializedArrayBytes(messages),
          itemCount: messages.length,
          hasMore,
          nextBefore:
            oldest && hasMore
              ? encodeThreadHistoryCursor(input.threadId, oldest.sequence, search ?? undefined)
              : null,
        },
      };
    },
    "repeatable read",
  );
}

/** How many of the 40 hits may be tasks found by their name, the most recently asked first. */
const maxNamedTasks = 20;

/**
 * The person's tasks that a search finds: those whose name holds every word, each at its newest
 * message, then messages that say the words.
 */
// Limit before extracting text. In particular a common word needn't rank a million messages: the
// newest 10,000 are searched for their newest hits, and older ones only fill up what is missing.
export function searchTaskMessages(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  query: string,
) {
  return withPersonalReadTransaction(database, async (tx) => {
    await requirePersonalOwner(tx, ownerId);
    const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
    // Order the matching tasks before looking up their newest message. The limit stays
    // after the join so a task with no published message doesn't take a place on the page.
    const matchingTasks = tx
      .selectFrom("threads")
      .select(["id", "title", "askedAt"])
      .where("threads.createdBy", "=", ownerId)
      .where("threads.removedAt", "is", null)
      .where(sidebarTaskSql())
      .where((eb) =>
        eb.and(words.map((word) => sql<boolean>`strpos(lower(threads.title), ${word}) > 0`)),
      )
      .orderBy("threads.askedAt", (order) => order.desc().nullsLast())
      .orderBy("threads.id", "desc")
      .as("threads");
    const named = await tx
      .selectFrom(matchingTasks)
      .innerJoinLateral(
        (eb) =>
          eb
            .selectFrom("messages")
            .whereRef("messages.threadId", "=", "threads.id")
            .where(sql<boolean>`messages.published and messages.kind <> 'continuation'`)
            .where(keptMessageSql())
            .orderBy("messages.sequence", "desc")
            .limit(1)
            .select([
              "messages.id as messageId",
              sql<string>`left(${originalMessageText}, 320)`.as("excerpt"),
            ])
            .as("newest"),
        (join) => join.onTrue(),
      )
      .orderBy("threads.askedAt", (order) => order.desc().nullsLast())
      .orderBy("threads.id", "desc")
      .limit(maxNamedTasks)
      .select(["threads.id as threadId", "threads.title", "newest.messageId", "newest.excerpt"])
      .execute();
    const window = await tx
      .selectFrom("messages")
      .select("createdAt")
      .orderBy("createdAt", "desc")
      .offset(9_999)
      .limit(1)
      .executeTakeFirst();
    const saying = (side: ">=" | "<", limit: number) =>
      tx
        // The hits keep the table's name, for the words the excerpt is made of.
        .selectFrom(
          tx
            .selectFrom("messages")
            .innerJoin("threads", "threads.id", "messages.threadId")
            .where("threads.createdBy", "=", ownerId)
            .where("threads.removedAt", "is", null)
            .where(sidebarTaskSql())
            .where(sql<boolean>`messages.published and messages.kind <> 'continuation'`)
            .where(keptMessageSql())
            .where(messageMatches(database, query))
            .where("messages.createdAt", side, window?.createdAt ?? new Date(0))
            // By the bare column PostgreSQL would read message after message back from the newest;
            // this way it sorts what the word's index finds. Older ones come as they lie.
            .$if(side === ">=", (hits) =>
              hits.orderBy(sql`messages.created_at + interval '0'`, "desc"),
            )
            .limit(limit)
            .select([
              "threads.title",
              "messages.threadId",
              "messages.id as messageId",
              "messages.content",
              "messages.createdAt",
            ])
            .as("messages"),
        )
        .select([
          "messages.title",
          "messages.threadId",
          "messages.messageId",
          messageExcerpt(database, query).as("excerpt"),
        ])
        .orderBy("messages.createdAt", "desc")
        .execute();
    const said = await saying(">=", 40);
    if (said.length < 40) said.push(...(await saying("<", 40 - said.length)));
    const shown = new Set(named.map(({ messageId }) => messageId));
    return [
      ...named.map((hit) => ({ ...hit, byTitle: true as const })),
      ...said
        .filter(({ messageId }) => !shown.has(messageId))
        .map((hit) => ({ ...hit, byTitle: undefined })),
    ].slice(0, 40);
  });
}
