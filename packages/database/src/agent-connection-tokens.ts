import type { Transaction } from "kysely";
import type { DatabaseSchema } from "./schema.js";

/** A connected agent ends after this long unused: its idle deadline. */
export const agentConnectionIdleMilliseconds = 90 * 24 * 60 * 60_000;
/** How long one access token lasts; the agent refreshes it with its refresh token. */
export const agentConnectionAccessTokenMilliseconds = 60 * 60_000;
/** How long an approved agent has to finish signing in (exchange its code). */
export const agentConnectionSignInWindowMilliseconds = 10 * 60_000;
/**
 * How stale `last_used_at` may get before a use writes it again, moving the idle deadline with
 * it, so calls do not each write the row.
 */
export const agentConnectionUseResolutionMilliseconds = 5 * 60_000;
/**
 * How long the refresh token just exchanged is still taken back, while its successor is unused:
 * an agent that lost the answer and asks again gets the same successor, and is not disconnected.
 */
export const agentConnectionRefreshRetryMilliseconds = 30_000;
/**
 * Retired refresh tokens kept per connection to recognise reuse. One older than the idle deadline
 * could not have been used anyway; the count bounds a client that refreshes in a loop.
 */
const retiredRefreshTokensKept = 1_000;

/** The tokens a connection is given at sign-in and at each refresh, as hashes. */
export interface AgentConnectionTokenHashes {
  readonly accessHash: string;
  /** Absent only for a connection signed in without one, which ends with its access token. */
  readonly refreshHash?: string;
}

export async function insertConnectionTokens(
  tx: Transaction<DatabaseSchema>,
  connectionId: string,
  tokens: AgentConnectionTokenHashes,
  now: Date,
): Promise<void> {
  await tx
    .insertInto("agentConnectionTokens")
    .values([
      {
        tokenHash: tokens.accessHash,
        connectionId,
        kind: "access",
        createdAt: now,
        expiresAt: new Date(now.getTime() + agentConnectionAccessTokenMilliseconds),
        retiredAt: null,
      },
      ...(tokens.refreshHash
        ? [
            {
              tokenHash: tokens.refreshHash,
              connectionId,
              kind: "refresh" as const,
              createdAt: now,
              expiresAt: null,
              retiredAt: null,
            },
          ]
        : []),
    ])
    .execute();
}

/** Every token of a connection whose row the caller holds: nothing of it works again. */
export async function dropConnectionTokens(
  tx: Transaction<DatabaseSchema>,
  connectionId: string,
): Promise<void> {
  await deleteTokens(tx, connectionId, () => true);
}

/**
 * Expired access tokens, and retired refresh tokens too old or too many to be worth recognising,
 * of a connection whose row the caller holds.
 */
export async function pruneConnectionTokens(
  tx: Transaction<DatabaseSchema>,
  connectionId: string,
  now: Date,
): Promise<void> {
  const oldest = now.getTime() - agentConnectionIdleMilliseconds;
  let retired = 0;
  await deleteTokens(tx, connectionId, (token) => {
    if (token.kind === "access") return token.expiresAt!.getTime() <= now.getTime();
    if (token.retiredAt === null) return false;
    retired += 1;
    return token.retiredAt.getTime() <= oldest || retired > retiredRefreshTokensKept;
  });
}

async function deleteTokens(
  tx: Transaction<DatabaseSchema>,
  connectionId: string,
  drop: (token: {
    readonly kind: "access" | "refresh" | "direct";
    readonly expiresAt: Date | null;
    readonly retiredAt: Date | null;
  }) => boolean,
): Promise<void> {
  const tokens = await tx
    .selectFrom("agentConnectionTokens")
    .select(["tokenHash", "kind", "expiresAt", "retiredAt"])
    .where("connectionId", "=", connectionId)
    .orderBy("retiredAt", (order) => order.desc().nullsFirst())
    .orderBy("tokenHash")
    .execute();
  const dropped = tokens.filter(drop).map(({ tokenHash }) => tokenHash);
  if (!dropped.length) return;
  await tx
    .selectFrom("agentConnectionTokens")
    .select("tokenHash")
    .where("tokenHash", "in", dropped)
    .orderBy("tokenHash")
    // FOR UPDATE: Deletes these rows.
    .forUpdate()
    .execute();
  await tx.deleteFrom("agentConnectionTokens").where("tokenHash", "in", dropped).execute();
}
