import type { AdministrationCommandIdentity } from "./administration-command.js";
import { outsideName } from "@opensteer/shared/outsideName";
import { createId, OpensteerError, type BrowserProfileId, type UserId } from "@opensteer/core";
import {
  BrowserFaviconSchema,
  browserHistoryMaxEntries,
  browserHistoryRetentionMs,
  BrowserHistoryUrlSchema,
  type BrowserHistory,
  type BrowserHistoryIcons,
} from "@opensteer/protocol";
import type { Kysely, Transaction } from "kysely";
import { createHash } from "node:crypto";
import { z } from "zod";
import { withPersonalReadTransaction } from "./personal-transaction.js";
import { withDatabaseTransaction } from "./connection.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { databaseOperationOptions } from "./operation-budget.js";
import type { DatabaseSchema } from "./schema.js";
import {
  findCommandByIdempotency,
  idempotencyConflict,
  jsonValue,
  lockCommandIdempotency,
  principalIdForUser,
} from "./store-primitives.js";

export async function lockBrowserHistory(
  tx: Transaction<DatabaseSchema>,
  profileId: BrowserProfileId,
): Promise<void> {
  await tx
    .selectFrom("browserHistoryEntries")
    .select("url")
    .where("profileId", "=", profileId)
    .orderBy("profileId")
    .orderBy("url")
    // FOR UPDATE: Retention and explicit erasure delete entries.
    .forUpdate()
    .execute(databaseOperationOptions());
  await tx
    .selectFrom("browserHistoryIcons")
    .select("origin")
    .where("profileId", "=", profileId)
    .orderBy("profileId")
    .orderBy("origin")
    // FOR UPDATE: Removing the last entry of an origin deletes its icon.
    .forUpdate()
    .execute(databaseOperationOptions());
}

/** One profile's site, as a set key. */
function siteKey(profileId: string, origin: string): string {
  return `${profileId}\n${origin}`;
}

export class BrowserHistoryStore {
  readonly #database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.#database = database;
  }

  async #profile(
    tx: Transaction<DatabaseSchema>,
    profileId: BrowserProfileId,
    ownerId?: UserId,
    lock = true,
  ) {
    let query = tx
      .selectFrom("browserProfiles")
      .select("id")
      .where("id", "=", profileId)
      .where("archivedAt", "is", null);
    if (ownerId) query = query.where("ownerId", "=", ownerId);
    return (lock ? query.forNoKeyUpdate() : query).executeTakeFirst(databaseOperationOptions());
  }

  async #prune(tx: Transaction<DatabaseSchema>, profileId: BrowserProfileId, now: Date) {
    await tx
      .deleteFrom("browserHistoryEntries")
      .where("profileId", "=", profileId)
      .where("lastVisitAt", "<=", new Date(now.getTime() - browserHistoryRetentionMs))
      .execute(databaseOperationOptions());
    const excess = await tx
      .selectFrom("browserHistoryEntries")
      .select("url")
      .where("profileId", "=", profileId)
      .orderBy("lastVisitAt", "desc")
      .orderBy("url")
      .offset(browserHistoryMaxEntries)
      .execute(databaseOperationOptions());
    if (excess.length)
      await tx
        .deleteFrom("browserHistoryEntries")
        .where("profileId", "=", profileId)
        .where(
          "url",
          "in",
          excess.map(({ url }) => url),
        )
        .execute(databaseOperationOptions());
    return tx
      .deleteFrom("browserHistoryIcons")
      .where("profileId", "=", profileId)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("browserHistoryEntries")
              .select("url")
              .whereRef("browserHistoryEntries.profileId", "=", "browserHistoryIcons.profileId")
              .whereRef("browserHistoryEntries.origin", "=", "browserHistoryIcons.origin"),
          ),
        ),
      )
      .execute(databaseOperationOptions());
  }

  async #icon(
    tx: Transaction<DatabaseSchema>,
    profileId: BrowserProfileId,
    origin: string,
    favicon: string,
  ) {
    BrowserFaviconSchema.parse(favicon);
    const visited = await tx
      .selectFrom("browserHistoryEntries")
      .select("url")
      .where("profileId", "=", profileId)
      .where("origin", "=", origin)
      .limit(1)
      .executeTakeFirst(databaseOperationOptions());
    if (!visited) return false;
    const iconRef = createHash("sha256").update(favicon).digest("base64url");
    const result = await tx
      .insertInto("browserHistoryIcons")
      .values({ profileId, origin, favicon, iconRef })
      .onConflict((conflict) =>
        conflict
          .columns(["profileId", "origin"])
          .doUpdateSet({ favicon, iconRef })
          .where("browserHistoryIcons.iconRef", "!=", iconRef),
      )
      .executeTakeFirst(databaseOperationOptions());
    return (result.numInsertedOrUpdatedRows ?? 0n) > 0n;
  }

  async recordVisit(input: {
    profileId: BrowserProfileId;
    ownerId: UserId;
    url: string;
    title: string;
    typed: boolean;
    favicon?: string;
    now?: Date;
  }): Promise<boolean> {
    const url = BrowserHistoryUrlSchema.parse(input.url);
    const now = input.now ?? new Date();
    const title = outsideName(input.title, 200);
    return withDatabaseTransaction(this.#database, async (tx) => {
      if (!(await this.#profile(tx, input.profileId, input.ownerId))) return false;
      await lockBrowserHistory(tx, input.profileId);
      await tx
        .insertInto("browserHistoryEntries")
        .values({
          profileId: input.profileId,
          url,
          origin: new URL(url).origin,
          title,
          typedCount: input.typed ? 1 : 0,
          visitCount: 1,
          lastVisitAt: now,
        })
        .onConflict((conflict) =>
          conflict.columns(["profileId", "url"]).doUpdateSet((eb) => ({
            title,
            lastVisitAt: now,
            typedCount: eb("browserHistoryEntries.typedCount", "+", input.typed ? 1 : 0),
            visitCount: eb("browserHistoryEntries.visitCount", "+", 1),
          })),
        )
        .execute(databaseOperationOptions());
      await this.#prune(tx, input.profileId, now);
      if (input.favicon) await this.#icon(tx, input.profileId, new URL(url).origin, input.favicon);
      return true;
    });
  }

  async retitle(input: {
    profileId: BrowserProfileId;
    url: string;
    title: string;
  }): Promise<boolean> {
    return withDatabaseTransaction(this.#database, async (tx) => {
      if (!(await this.#profile(tx, input.profileId))) return false;
      await lockBrowserHistory(tx, input.profileId);
      const title = outsideName(input.title, 200);
      const result = await tx
        .updateTable("browserHistoryEntries")
        .set({ title })
        .where("profileId", "=", input.profileId)
        .where("url", "=", input.url)
        .where("title", "!=", title)
        .executeTakeFirst(databaseOperationOptions());
      return result.numUpdatedRows > 0n;
    });
  }

  async retainIcon(input: {
    profileId: BrowserProfileId;
    origin: string;
    favicon: string;
  }): Promise<boolean> {
    const origin = new URL(BrowserHistoryUrlSchema.parse(input.origin)).origin;
    return withDatabaseTransaction(this.#database, async (tx) => {
      if (!(await this.#profile(tx, input.profileId))) return false;
      await lockBrowserHistory(tx, input.profileId);
      return this.#icon(tx, input.profileId, origin, input.favicon);
    });
  }

  async prune(now = new Date()): Promise<{ ownerId: UserId; profileId: BrowserProfileId }[]> {
    return withDatabaseTransaction(this.#database, async (tx) => {
      const cutoff = new Date(now.getTime() - browserHistoryRetentionMs);
      await tx
        .selectFrom("browserHistoryEntries")
        .select("url")
        .where("lastVisitAt", "<=", cutoff)
        .orderBy("profileId")
        .orderBy("url")
        // FOR UPDATE: Global expiry takes the same row order as profile erasure.
        .forUpdate()
        .execute(databaseOperationOptions());
      const entries = await tx
        .deleteFrom("browserHistoryEntries")
        .where("lastVisitAt", "<=", cutoff)
        .returning("profileId")
        .execute(databaseOperationOptions());
      await tx
        .selectFrom("browserHistoryIcons")
        .select("origin")
        .orderBy("profileId")
        .orderBy("origin")
        // FOR UPDATE: Orphan cleanup can remove icons from several profiles.
        .forUpdate()
        .execute(databaseOperationOptions());
      const icons = await tx
        .deleteFrom("browserHistoryIcons")
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom("browserHistoryEntries")
                .select("url")
                .whereRef("browserHistoryEntries.profileId", "=", "browserHistoryIcons.profileId")
                .whereRef("browserHistoryEntries.origin", "=", "browserHistoryIcons.origin"),
            ),
          ),
        )
        .returning("profileId")
        .execute(databaseOperationOptions());
      const ids = [...new Set([...entries, ...icons].map(({ profileId }) => profileId))];
      if (!ids.length) return [];
      return tx
        .selectFrom("browserProfiles")
        .select(["id as profileId", "ownerId"])
        .where("id", "in", ids)
        .orderBy("id")
        .execute(databaseOperationOptions());
    });
  }

  /**
   * The person's newest pages: one profile's, or with no `profileId` every live profile they own,
   * each page naming its profile. Asking for a profile that is not theirs is refused.
   */
  async list(input: { ownerId: UserId; profileId?: BrowserProfileId }): Promise<BrowserHistory> {
    const { ownerId, profileId } = input;
    return withPersonalReadTransaction(this.#database, async (tx) => {
      if (profileId !== undefined && !(await this.#profile(tx, profileId, ownerId, false)))
        throw new OpensteerError({ code: "not_found", message: "Browser profile not found" });
      let query = tx
        .selectFrom("browserHistoryEntries")
        .innerJoin("browserProfiles", "browserProfiles.id", "browserHistoryEntries.profileId")
        .select([
          "browserHistoryEntries.profileId",
          "browserHistoryEntries.url",
          "browserHistoryEntries.origin",
          "browserHistoryEntries.title",
          "browserHistoryEntries.typedCount",
          "browserHistoryEntries.visitCount",
          "browserHistoryEntries.lastVisitAt",
        ])
        .where("browserProfiles.ownerId", "=", ownerId)
        .where("browserProfiles.archivedAt", "is", null)
        .where(
          "browserHistoryEntries.lastVisitAt",
          ">",
          new Date(Date.now() - browserHistoryRetentionMs),
        );
      if (profileId !== undefined)
        query = query.where("browserHistoryEntries.profileId", "=", profileId);
      const rows = await query
        .orderBy("browserHistoryEntries.lastVisitAt", "desc")
        .orderBy("browserHistoryEntries.profileId")
        .orderBy("browserHistoryEntries.url")
        .limit(browserHistoryMaxEntries)
        .execute(databaseOperationOptions());
      const sites = new Set(rows.map((row) => siteKey(row.profileId, row.origin)));
      const icons = sites.size
        ? (
            await tx
              .selectFrom("browserHistoryIcons")
              .select(["profileId", "origin", "iconRef"])
              .where("profileId", "in", [...new Set(rows.map((row) => row.profileId))])
              .where("origin", "in", [...new Set(rows.map((row) => row.origin))])
              .orderBy("profileId")
              .orderBy("origin")
              .execute(databaseOperationOptions())
          ).filter((icon) => sites.has(siteKey(icon.profileId, icon.origin)))
        : [];
      return {
        entries: rows.map((row) => ({
          profileId: row.profileId,
          url: row.url,
          title: row.title,
          typedCount: row.typedCount,
          visitCount: row.visitCount,
          lastVisitAt: row.lastVisitAt.toISOString(),
        })),
        icons,
      };
    });
  }

  /**
   * The asked icons that a page the person still keeps uses, in any live profile they own or in
   * `profileId` alone. A ref is its icon's hash, so it is one icon wherever it is kept.
   */
  async icons(input: {
    ownerId: UserId;
    iconRefs: readonly string[];
    profileId?: BrowserProfileId;
  }): Promise<BrowserHistoryIcons> {
    const { ownerId, iconRefs, profileId } = input;
    return withPersonalReadTransaction(this.#database, async (tx) => {
      if (profileId !== undefined && !(await this.#profile(tx, profileId, ownerId, false)))
        throw new OpensteerError({ code: "not_found", message: "Browser profile not found" });
      if (!iconRefs.length) return { icons: [] };
      let query = tx
        .selectFrom("browserHistoryIcons")
        .innerJoin("browserProfiles", "browserProfiles.id", "browserHistoryIcons.profileId")
        .select(["browserHistoryIcons.iconRef", "browserHistoryIcons.favicon"])
        .distinctOn("browserHistoryIcons.iconRef")
        .where("browserProfiles.ownerId", "=", ownerId)
        .where("browserProfiles.archivedAt", "is", null)
        .where("browserHistoryIcons.iconRef", "in", [...iconRefs])
        .where(({ exists, selectFrom }) =>
          exists(
            selectFrom("browserHistoryEntries")
              .select("url")
              .whereRef("browserHistoryEntries.profileId", "=", "browserHistoryIcons.profileId")
              .whereRef("browserHistoryEntries.origin", "=", "browserHistoryIcons.origin")
              .where("lastVisitAt", ">", new Date(Date.now() - browserHistoryRetentionMs)),
          ),
        );
      if (profileId !== undefined)
        query = query.where("browserHistoryIcons.profileId", "=", profileId);
      const icons = await query
        .orderBy("browserHistoryIcons.iconRef")
        .execute(databaseOperationOptions());
      return { icons };
    });
  }

  async remove(input: {
    profileId: BrowserProfileId;
    ownerId: UserId;
    administration?: AdministrationCommandIdentity | undefined;
    idempotencyKey: string;
    authoritySource?: Readonly<Record<string, unknown>>;
    url: string;
  }): Promise<boolean> {
    return this.#forget(input);
  }

  async clear(input: {
    profileId: BrowserProfileId;
    ownerId: UserId;
    administration?: AdministrationCommandIdentity | undefined;
    idempotencyKey: string;
    authoritySource?: Readonly<Record<string, unknown>>;
  }): Promise<boolean> {
    return this.#forget(input);
  }

  async #forget(input: {
    profileId: BrowserProfileId;
    ownerId: UserId;
    administration?: AdministrationCommandIdentity | undefined;
    idempotencyKey: string;
    authoritySource?: Readonly<Record<string, unknown>>;
    url?: string;
  }) {
    const type = input.url === undefined ? "browser.history.clear" : "browser.history.remove";
    const payload = {
      profileId: input.profileId,
      urlFingerprint:
        input.url === undefined
          ? null
          : createHash("sha256").update(`${input.profileId}\0${input.url}`).digest("base64url"),
    };
    // An agent's erasure is admitted where it commits (G3, K2), under the Personal commit fence
    // Stop takes too, so its admission and its write are ordered with a Stop as one. The person's
    // reads nothing more.
    const commit = input.administration?.admit
      ? (action: (tx: Transaction<DatabaseSchema>) => Promise<boolean>) =>
          commitPersonalMutation(this.#database, action)
      : (action: (tx: Transaction<DatabaseSchema>) => Promise<boolean>) =>
          withDatabaseTransaction(this.#database, action);
    return commit(async (tx) => {
      await lockCommandIdempotency(tx, input.ownerId, input.idempotencyKey);
      await input.administration?.admit?.(tx);
      if (!(await this.#profile(tx, input.profileId, input.ownerId)))
        throw new OpensteerError({ code: "not_found", message: "Browser profile not found" });
      const previous = await findCommandByIdempotency(tx, input.ownerId, input.idempotencyKey);
      if (previous) {
        const recorded = z
          .object({ profileId: z.string(), urlFingerprint: z.string().nullable() })
          .safeParse(previous.payload);
        if (
          previous.type !== type ||
          !recorded.success ||
          recorded.data.profileId !== payload.profileId ||
          recorded.data.urlFingerprint !== payload.urlFingerprint
        )
          throw idempotencyConflict(input.idempotencyKey);
        return false;
      }
      await lockBrowserHistory(tx, input.profileId);
      let query = tx.deleteFrom("browserHistoryEntries").where("profileId", "=", input.profileId);
      if (input.url !== undefined) query = query.where("url", "=", input.url);
      const removed = await query.executeTakeFirst(databaseOperationOptions());
      const pruned = await this.#prune(tx, input.profileId, new Date());
      await tx
        .insertInto("commands")
        .values({
          actorPrincipalId: await principalIdForUser(tx, input.ownerId),
          authoritySource: jsonValue(
            input.authoritySource ?? { kind: "user-session", userId: input.ownerId },
          ),
          dispatcherId: null,
          environmentId: null,
          id: createId("command"),
          idempotencyKey: input.idempotencyKey,
          lastError: null,
          payload: jsonValue({
            ...payload,
            ...(input.administration
              ? {
                  request: input.administration.request,
                  result: null,
                  output: await input.administration.output?.(null),
                }
              : {}),
          }),
          requestedBy: input.ownerId,
          runId: null,
          status: "succeeded",
          threadId: null,
          type,
        })
        .execute(databaseOperationOptions());
      return removed.numDeletedRows > 0n || pruned.some((result) => result.numDeletedRows > 0n);
    });
  }
}
