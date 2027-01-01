import { randomBytes } from "node:crypto";
import {
  ControlPlaneAccountIdSchema,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import type { AccountSignInProvider } from "@opensteer/core";
import type { Kysely } from "kysely";
import { hashCredential } from "../auth/credentials.js";
import { parseSignInProvider, resolveSessionSignInProvider } from "../auth/sign-in-provider.js";
import type { BrowserStopActor } from "../cloud-computers/config.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";

/** Sliding lifetime of a portal browser session, matched to the Account session. */
export const portalSessionLifetimeMilliseconds = 30 * 24 * 60 * 60 * 1_000;
/** A read older than this extends the row; younger reads stay write-free. */
const portalSessionSlideMilliseconds = 24 * 60 * 60 * 1_000;

export interface PortalSession {
  readonly accountId: ControlPlaneAccountId;
  /** When the person last proved themselves; a portal row can be far younger. */
  readonly accountSessionCreatedAt: Date;
  readonly accountSessionId: string;
  readonly displayName: string;
  readonly email: string;
  readonly expiresAt: Date;
  /** Provider this Account session signed in with, when known. */
  readonly signInProvider?: AccountSignInProvider;
}

/** Verified actor for `/stop`: read purely from the session's own row and `auth_accounts`. */
export interface BrowserStopSession {
  readonly accountId: ControlPlaneAccountId;
  readonly accountSessionCreatedAt: Date;
  readonly accountSessionId: string;
  readonly email: string;
  readonly portalSessionId: string;
  readonly provider: AccountSignInProvider;
}

interface IssuedPortalSession {
  readonly expiresAt: Date;
  readonly token: string;
}

/**
 * Durable portal browser sessions. The portal proves identity once through the
 * Account authorization server and then reads the control-plane database
 * directly, so the only thing that survives an authorization is this row. Every
 * read re-checks that the proving Account session is still live, which keeps a
 * portal session strictly no longer-lived than the Account session behind it.
 */
export class PortalSessionStore {
  readonly #database: Kysely<ControlPlaneDatabaseSchema>;

  constructor(database: Kysely<ControlPlaneDatabaseSchema>) {
    this.#database = database;
  }

  /**
   * Signs this browser in, in one transaction. A live sign-in proved by the same Account
   * session stays in place. A new Account session ends the earlier one and replaces the
   * browser's sign-in. The Opensteer tabs it opened move to the new Account session
   * when the same person signed in again, and close when it was someone else. A failure anywhere
   * changes nothing, so the browser's next attempt still finds the sign-in it held.
   */
  async signIn(input: {
    readonly accountId: ControlPlaneAccountId;
    readonly accountSessionId: string;
    readonly replacing?: string | undefined;
    readonly now?: Date;
  }): Promise<IssuedPortalSession> {
    const accountId = ControlPlaneAccountIdSchema.parse(input.accountId);
    const later = input.accountSessionId;
    const replacing = input.replacing ? hashCredential(input.replacing) : undefined;
    const now = input.now ?? new Date();
    return this.#database.transaction().execute(async (transaction) => {
      const earlier = replacing
        ? await transaction
            .selectFrom("portalSessions")
            .select(["accountId", "accountSessionId", "expiresAt"])
            .where("tokenHash", "=", replacing)
            .executeTakeFirst()
        : undefined;
      // Account sessions first, in id order, as every revocation takes them; the portal and grant
      // rows that hang off them come after. A sign-out or another sign-in racing this one waits
      // here instead of deadlocking with it.
      const held = await transaction
        .selectFrom("authSessions")
        .select(["id", "userId", "expiresAt"])
        .where("id", "in", earlier ? [earlier.accountSessionId, later] : [later])
        .orderBy("id", "asc")
        // FOR UPDATE: the earlier session is deleted, and its tabs move to the later one.
        .forUpdate()
        .execute();
      if (replacing && earlier) {
        const proof = held.find(({ id, userId }) => id === later && userId === accountId);
        // Another tab may already be following its redirect with this cookie. Replacing it
        // would make that page sign the whole browser out when it arrives.
        if (
          input.replacing &&
          earlier.accountId === accountId &&
          earlier.accountSessionId === later &&
          earlier.expiresAt > now &&
          proof &&
          proof.expiresAt > now
        ) {
          return { token: input.replacing, expiresAt: earlier.expiresAt };
        }
        await transaction.deleteFrom("portalSessions").where("tokenHash", "=", replacing).execute();
        if (earlier.accountSessionId !== later) {
          if (earlier.accountId === accountId && proof) {
            await transaction
              .selectFrom("accountHostBrowserGrants")
              .select("grantId")
              .where("accountSessionId", "=", earlier.accountSessionId)
              .orderBy("grantId", "asc")
              // FOR UPDATE: in id order, before they move.
              .forUpdate()
              .execute();
            await transaction
              .updateTable("accountHostBrowserGrants")
              .set({ accountSessionId: later })
              .where("accountSessionId", "=", earlier.accountSessionId)
              .execute();
          }
          await transaction
            .deleteFrom("authSessions")
            .where("id", "=", earlier.accountSessionId)
            .where("userId", "=", earlier.accountId)
            .execute();
        }
      }
      const expiresAt = new Date(now.getTime() + portalSessionLifetimeMilliseconds);
      const token = `ops_${randomBytes(32).toString("base64url")}`;
      await transaction
        .insertInto("portalSessions")
        .values({
          accountId,
          accountSessionId: later,
          createdAt: now,
          expiresAt,
          id: `pss_${crypto.randomUUID()}`,
          tokenHash: hashCredential(token),
          updatedAt: now,
        })
        .executeTakeFirstOrThrow();
      return { expiresAt, token };
    });
  }

  /** Reads a live session and slides its expiry at most once a day. */
  async read(
    token: string,
    now = new Date(),
    recordedOnly = false,
  ): Promise<PortalSession | undefined> {
    const tokenHash = hashCredential(token);
    const row = await this.#database
      .selectFrom("portalSessions")
      .innerJoin("users", "users.id", "portalSessions.accountId")
      .innerJoin("authSessions", "authSessions.id", "portalSessions.accountSessionId")
      .select([
        "portalSessions.accountId as accountId",
        "authSessions.createdAt as accountSessionCreatedAt",
        "authSessions.signInProvider as sessionSignInProvider",
        "portalSessions.accountSessionId as accountSessionId",
        "portalSessions.expiresAt as expiresAt",
        "users.displayName as displayName",
        "users.email as email",
      ])
      .where("portalSessions.tokenHash", "=", tokenHash)
      .where("portalSessions.expiresAt", ">", now)
      .where("authSessions.expiresAt", ">", now)
      .executeTakeFirst();
    if (!row) return undefined;
    const { sessionSignInProvider, ...sessionRow } = row;
    const signInProvider = recordedOnly
      ? parseSignInProvider(sessionSignInProvider)
      : await resolveSessionSignInProvider(this.#database, {
          accountId: row.accountId,
          sessionId: row.accountSessionId,
          sessionSignInProvider,
        });
    const resolved = { ...sessionRow, ...(signInProvider ? { signInProvider } : {}) };
    const slid = new Date(now.getTime() + portalSessionLifetimeMilliseconds);
    if (slid.getTime() - row.expiresAt.getTime() < portalSessionSlideMilliseconds) {
      return { ...resolved, expiresAt: row.expiresAt };
    }
    await this.#database
      .updateTable("portalSessions")
      .set({ expiresAt: slid, updatedAt: now })
      .where("tokenHash", "=", tokenHash)
      .execute();
    return { ...resolved, expiresAt: slid };
  }

  /**
   * Pure authorization read for `/stop`: writes nothing, touches no expiry, and never falls back
   * to `resolveSessionSignInProvider`. All three facts (Account, session row's own provider, and
   * the sole `auth_accounts` row for that Account and provider) are read freshly each time.
   */
  async readBrowserStopActor(
    token: string,
    allowed: readonly BrowserStopActor[],
    now = new Date(),
  ): Promise<BrowserStopSession | undefined> {
    const tokenHash = hashCredential(token);
    const row = await this.#database
      .selectFrom("portalSessions")
      .innerJoin("users", "users.id", "portalSessions.accountId")
      .innerJoin("authSessions", (join) =>
        join
          .onRef("authSessions.id", "=", "portalSessions.accountSessionId")
          .onRef("authSessions.userId", "=", "portalSessions.accountId"),
      )
      .select([
        "portalSessions.id as portalSessionId",
        "portalSessions.accountId as accountId",
        "portalSessions.accountSessionId as accountSessionId",
        "authSessions.createdAt as accountSessionCreatedAt",
        "authSessions.signInProvider as sessionSignInProvider",
        "users.email as email",
      ])
      .where("portalSessions.tokenHash", "=", tokenHash)
      .where("portalSessions.expiresAt", ">", now)
      .where("authSessions.expiresAt", ">", now)
      .executeTakeFirst();
    if (!row) return undefined;
    const provider = parseSignInProvider(row.sessionSignInProvider);
    if (!provider) return undefined;
    const match = allowed.find(
      (entry) => entry.accountId === row.accountId && entry.provider === provider,
    );
    if (allowed.length && !match) return undefined;
    const accounts = await this.#database
      .selectFrom("authAccounts")
      .select(["id", "accountId"])
      .where("userId", "=", row.accountId)
      .where("providerId", "=", provider)
      .execute();
    if (accounts.length !== 1) return undefined;
    if (match) {
      if (accounts[0]!.accountId !== match.providerAccountId) return undefined;
    } else {
      const actor = await this.#database
        .selectFrom("browserStopActors")
        .select("identityId")
        .where("accountId", "=", row.accountId)
        .where("provider", "=", provider)
        .where("identityId", "=", accounts[0]!.id)
        .executeTakeFirst();
      if (!actor) return undefined;
    }
    return {
      accountId: row.accountId,
      accountSessionCreatedAt: row.accountSessionCreatedAt,
      accountSessionId: row.accountSessionId,
      email: row.email,
      portalSessionId: row.portalSessionId,
      provider,
    };
  }

  /**
   * Signs this browser out: ends the Account session that proved its sign-in. It is one
   * statement, so it happens whole or not at all, and the database's cascade takes with it every
   * portal sign-in that session proved and every Opensteer tab it opened.
   */
  async signOut(token: string): Promise<boolean> {
    const tokenHash = hashCredential(token);
    const ended = await this.#database
      .deleteFrom("authSessions")
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("portalSessions")
            .select("portalSessions.id")
            .whereRef("portalSessions.accountSessionId", "=", "authSessions.id")
            .whereRef("portalSessions.accountId", "=", "authSessions.userId")
            .where("portalSessions.tokenHash", "=", tokenHash),
        ),
      )
      .executeTakeFirst();
    return ended.numDeletedRows > 0n;
  }

  async purgeExpired(now = new Date()): Promise<number> {
    const result = await this.#database
      .deleteFrom("portalSessions")
      .where("expiresAt", "<=", now)
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0n);
  }
}
