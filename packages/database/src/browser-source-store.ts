import { outsideName } from "@opensteer/shared/outsideName";
import { commitPersonalMutation } from "./personal-mutation.js";
import {
  administrationCommand,
  type AdministrationCommandIdentity,
} from "./administration-command.js";

import { requestSettlementActor } from "./request-settlement.js";

import { assertHomeOwner, assertPersonalOwner } from "./private-resource-owner.js";
import { randomUUID } from "node:crypto";
import {
  OpensteerError,
  createId,
  type AuthSessionId,
  type BrowserSourceId,
  type DeviceId,
  type RequestId,
  type UserId,
  type DeploymentId,
} from "@opensteer/core";
import type {
  BrowserExtensionInstallType,
  BrowserSignInRequestResponse,
} from "@opensteer/protocol/browser-sources";
import { sql, type Kysely, type Transaction } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { deviceLendsToAgents } from "./resource-access.js";
import {
  browserSignInRequestDeliverableInTransaction,
  fulfilBrowserSignInRequestInTransaction,
} from "./request-store.js";

const maxActiveSources = 64;
const maxPendingPairings = 5;
const maxActiveSiteGrants = 1_024;

export interface BrowserSourceRecord {
  readonly id: BrowserSourceId;
  readonly ownerId: UserId;
  readonly name: string;
  readonly generation: number;
  readonly createdAt: Date;
  readonly revokedAt: Date | null;
  readonly lastSeenAt: Date | null;
  readonly deviceId?: DeviceId | null;
  readonly pairedOrigin: string | null;
  readonly pairedRouteGeneration: number | null;
  readonly extensionVersion: string | null;
  readonly extensionInstallType: BrowserExtensionInstallType | null;
  readonly unsupportedVersionAt: Date | null;
  readonly pairingId: string | null;
}

export interface BrowserSiteGrantRecord {
  readonly id: string;
  readonly ownerId: UserId;
  readonly deploymentId: DeploymentId;
  readonly site: string;
  readonly preferredSourceId: BrowserSourceId | null;
  readonly createdAt: Date;
  readonly lastSignedInAt: Date | null;
}

export type BrowserSignInActor = "agent" | "owner" | "request";

/**
 * What the Home verified about whoever asks for a Chrome connection, and nothing the caller
 * chose: the sign-in it presented, and whether the request reached a Home on this same Mac
 * through its loopback origin.
 */
export interface BrowserSourcePairingCaller {
  readonly sessionId: AuthSessionId | null;
  readonly onThisMac: boolean;
}

export interface BrowserSignInReceipt {
  readonly id: string;
  readonly ownerId: UserId;
  readonly site: string;
  readonly sourceId: BrowserSourceId;
  readonly sourceName: string;
  readonly sessionId: string;
  readonly profileName: string | null;
  readonly requestId: RequestId | null;
  readonly actor: BrowserSignInActor;
  readonly createdAt: Date;
}

/** Why a sign-in that was exported must not be imported. */
export type BrowserSignInFence =
  "source-changed" | "grant-removed" | "deployment-unavailable" | "request-closed";

const sourceColumns = [
  "browserSources.id",
  "browserSources.ownerId",
  "browserSources.name",
  "browserSources.generation",
  "browserSources.createdAt",
  "browserSources.revokedAt",
  "browserSources.lastSeenAt",
  "browserSources.deviceId",
  "browserSources.pairedOrigin",
  "browserSources.pairedRouteGeneration",
  "browserSources.extensionVersion",
  "browserSources.extensionInstallType",
  "browserSources.unsupportedVersionAt",
  "browserSources.pairingId",
] as const;
const grantColumns = [
  "id",
  "ownerId",
  "deploymentId",
  "site",
  "preferredSourceId",
  "createdAt",
  "lastSignedInAt",
] as const;
const receiptColumns = [
  "id",
  "ownerId",
  "site",
  "sourceId",
  "sourceName",
  "sessionId",
  "profileName",
  "requestId",
  "actor",
  "createdAt",
] as const;

/**
 * Durable authority for Chrome sign-ins: which Chrome profiles are connected
 * (sources), which sites the person may sign in to without asking (site
 * grants), and what was signed in (receipts). A grant is not bound to a source,
 * so reconnecting Chrome keeps every site the person allowed.
 */
export class BrowserSourceStore {
  readonly #database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.#database = database;
  }

  async createPairing(input: {
    readonly codeHash: string;
    readonly ownerId: UserId;
    readonly expiresAt: Date;
    readonly canonicalOrigin: string;
    readonly caller: BrowserSourcePairingCaller;
    readonly remoteOrigin: string | null;
    readonly remoteGeneration: number | null;
    readonly replaceSourceId?: BrowserSourceId | null;
    readonly pairingId?: string | null;
  }): Promise<{ readonly deviceId: DeviceId }> {
    return commitPersonalMutation(this.#database, async (transaction) => {
      await lockPairings(transaction, input.ownerId);
      const now = new Date();
      const deviceId = await pairingDevice(transaction, input.ownerId, input.caller);
      if (input.replaceSourceId) {
        const target = await transaction
          .selectFrom("browserSources")
          .select("id")
          .where("id", "=", input.replaceSourceId)
          .where("ownerId", "=", input.ownerId)
          .where("revokedAt", "is", null)
          .executeTakeFirst();
        if (!target) {
          throw new OpensteerError({
            code: "not_found",
            message: "That Chrome is no longer connected.",
          });
        }
      }
      const stale = await transaction
        .selectFrom("browserSourcePairings")
        .select("codeHash")
        .where("expiresAt", "<", new Date(now.getTime() - 24 * 60 * 60_000))
        .orderBy("codeHash", "asc")
        // FOR UPDATE: these expired rows are deleted below.
        .forUpdate()
        .execute();
      if (stale.length > 0)
        await transaction
          .deleteFrom("browserSourcePairings")
          .where(
            "codeHash",
            "in",
            stale.map(({ codeHash }) => codeHash),
          )
          .execute();
      const active = await transaction
        .selectFrom("browserSourcePairings")
        .select("codeHash")
        .where("ownerId", "=", input.ownerId)
        .where("consumedAt", "is", null)
        .where("expiresAt", ">", now)
        .limit(maxPendingPairings)
        .execute();
      if (active.length >= maxPendingPairings) {
        throw new OpensteerError({
          code: "resource_exhausted",
          message: "Too many Chrome connection links are open. Wait a few minutes and try again.",
        });
      }
      await transaction
        .insertInto("browserSourcePairings")
        .values({
          codeHash: input.codeHash,
          ownerId: input.ownerId,
          expiresAt: input.expiresAt,
          consumedAt: null,
          canonicalOrigin: input.canonicalOrigin,
          deviceId,
          remoteOrigin: input.remoteOrigin,
          remoteGeneration: input.remoteGeneration,
          replaceSourceId: input.replaceSourceId ?? null,
          pairingId: input.pairingId ?? null,
        })
        .executeTakeFirstOrThrow();
      return { deviceId };
    });
  }

  /**
   * Consumes a pairing code once, through any destination its invitation listed.
   * The raw code and bearer never enter durable state. A verified `replaces`
   * token or an owner-authorized `replaceSourceId` on the pairing retires the
   * previous connection in the same transaction and moves grant preferences to
   * the new one; when both are present they must name the same source, and a
   * targeted reconnect link fails cleanly if its target was already retired.
   */
  async consumePairing(input: {
    readonly codeHash: string;
    readonly tokenHash: string;
    readonly name: string;
    readonly origin: string;
    readonly routeGeneration: number | null;
    readonly replaces: { readonly sourceId: BrowserSourceId; readonly tokenHash: string } | null;
  }): Promise<BrowserSourceRecord & { readonly replacedSourceIds: readonly BrowserSourceId[] }> {
    return commitPersonalMutation(this.#database, async (transaction, mutation) => {
      const now = new Date();
      // The extension's side of the person's `browser.source.pair` (AD10): it stands only on
      // that pairing, unconsumed, unexpired and for this destination, consumed here as the new
      // source is written. This is the one check; nothing else admits a source.
      const prospective = await transaction
        .selectFrom("browserSourcePairings")
        .select("ownerId")
        .where("codeHash", "=", input.codeHash)
        .where("consumedAt", "is", null)
        .where("expiresAt", ">", now)
        .executeTakeFirst();
      if (!prospective) throw invalidPairing();
      await lockPairings(transaction, prospective.ownerId);
      const pairing = await transaction
        .updateTable("browserSourcePairings")
        .set({ consumedAt: now })
        .where("codeHash", "=", input.codeHash)
        .where("consumedAt", "is", null)
        .where("expiresAt", ">", now)
        .where((eb) =>
          input.routeGeneration === null
            ? eb("canonicalOrigin", "=", input.origin)
            : eb.and([
                eb("remoteOrigin", "=", input.origin),
                eb("remoteGeneration", "=", input.routeGeneration),
              ]),
        )
        .returning(["ownerId", "deviceId", "replaceSourceId", "pairingId"])
        .executeTakeFirst();
      if (!pairing) throw invalidPairing();
      if (pairing.ownerId !== prospective.ownerId) throw new Error("Pairing owner changed");
      await assertPersonalOwner(transaction, pairing.ownerId);
      // Every connection belongs to the device its pairing was made for, while it is one.
      if (!pairing.deviceId) throw invalidPairing();
      const device = await transaction
        .selectFrom("devices")
        .select("removedAt")
        .where("id", "=", pairing.deviceId)
        .executeTakeFirst();
      if (!device || device.removedAt !== null) throw invalidPairing();
      await sql`select pg_advisory_xact_lock(hashtextextended(${`browser-sources-owner:${pairing.ownerId}`}, 0))`.execute(
        transaction,
      );
      const verified = input.replaces
        ? await transaction
            .selectFrom("browserSources")
            .select(["id", "revokedAt"])
            .where("id", "=", input.replaces.sourceId)
            .where("ownerId", "=", pairing.ownerId)
            .where("tokenHash", "=", input.replaces.tokenHash)
            .forNoKeyUpdate()
            .executeTakeFirst()
        : undefined;
      let retiredId: BrowserSourceId | null = null;
      if (pairing.replaceSourceId) {
        // Targeted reconnects must never merge two profiles or revive a retired target.
        if (verified && verified.id !== pairing.replaceSourceId && verified.revokedAt === null) {
          throw new OpensteerError({
            code: "conflict",
            reason: "wrong-browser-profile",
            message:
              "That browser profile is already connected separately. Open the reconnect link in the browser profile you want to reconnect.",
          });
        }
        const targeted =
          verified?.id === pairing.replaceSourceId
            ? verified
            : await transaction
                .selectFrom("browserSources")
                .select(["id", "revokedAt"])
                .where("id", "=", pairing.replaceSourceId)
                .where("ownerId", "=", pairing.ownerId)
                .forNoKeyUpdate()
                .executeTakeFirst();
        if (!targeted || targeted.revokedAt !== null) {
          throw new OpensteerError({
            code: "conflict",
            reason: "stale-pairing",
            message:
              "This reconnect link is no longer valid because that browser was already reconnected or disconnected.",
          });
        }
        await transaction
          .updateTable("browserSources")
          .set({ revokedAt: now, generation: sql<number>`generation + 1`, updatedAt: now })
          .where("id", "=", targeted.id)
          .executeTakeFirstOrThrow();
        retiredId = targeted.id;
      } else if (verified) {
        if (verified.revokedAt === null) {
          await transaction
            .updateTable("browserSources")
            .set({ revokedAt: now, generation: sql<number>`generation + 1`, updatedAt: now })
            .where("id", "=", verified.id)
            .executeTakeFirstOrThrow();
        } else {
          // A replaced pre-Devices record must not authorize another automatic replacement.
          await transaction
            .updateTable("browserSources")
            .set({ reconnectAfterUpgrade: false })
            .where("id", "=", verified.id)
            .where("reconnectAfterUpgrade", "=", true)
            .execute();
        }
        // Desktop pairings can prove the replacement with the old profile
        // at redemption time. Retain only the verified relation for recovery.
        await transaction
          .updateTable("browserSourcePairings")
          .set({ replaceSourceId: verified.id })
          .where("codeHash", "=", input.codeHash)
          .executeTakeFirstOrThrow();
        retiredId = verified.id;
      }
      const retiredIds: readonly BrowserSourceId[] = retiredId ? [retiredId] : [];
      const active = await transaction
        .selectFrom("browserSources")
        .select("id")
        .where("ownerId", "=", pairing.ownerId)
        .where("revokedAt", "is", null)
        .limit(maxActiveSources)
        .execute();
      if (active.length >= maxActiveSources) {
        throw new OpensteerError({
          code: "resource_exhausted",
          message: "Disconnect a Chrome profile before connecting another.",
        });
      }
      const source = await transaction
        .insertInto("browserSources")
        .values({
          id: createId("browserSource"),
          ownerId: pairing.ownerId,
          // Use the same Home clock as consumption, reconnects and the original
          // pairing request. The database can run on a different computer.
          createdAt: now,
          // The Chrome profile's name as the extension reports it: a name from outside.
          name: outsideName(input.name, 120) || "Chrome",
          tokenHash: input.tokenHash,
          revokedAt: null,
          lastSeenAt: null,
          pairedOrigin: input.origin,
          pairedRouteGeneration: input.routeGeneration,
          deviceId: pairing.deviceId,
          extensionVersion: null,
          extensionInstallType: null,
          unsupportedVersionAt: null,
          pairingId: pairing.pairingId,
        })
        .returning([
          "id",
          "ownerId",
          "name",
          "generation",
          "createdAt",
          "revokedAt",
          "lastSeenAt",
          "deviceId",
          "pairedOrigin",
          "pairedRouteGeneration",
          "extensionVersion",
          "extensionInstallType",
          "unsupportedVersionAt",
          "pairingId",
        ])
        .executeTakeFirstOrThrow();
      if (retiredIds.length > 0) {
        const preferring = await transaction
          .selectFrom("browserSiteGrants")
          .select("id")
          .where("ownerId", "=", pairing.ownerId)
          .where("preferredSourceId", "in", retiredIds)
          .orderBy("id", "asc")
          .forNoKeyUpdate()
          .execute();
        if (preferring.length > 0) {
          await transaction
            .updateTable("browserSiteGrants")
            .set({ preferredSourceId: source.id })
            .where(
              "id",
              "in",
              preferring.map(({ id }) => id),
            )
            .execute();
        }
      }
      mutation.bumpResource("browser-profile");
      return { ...source, replacedSourceIds: retiredIds };
    });
  }

  async authenticate(tokenHash: string): Promise<BrowserSourceRecord | null> {
    return (
      (await this.#database
        .selectFrom("browserSources")
        .innerJoin("users", "users.id", "browserSources.ownerId")
        .select(sourceColumns)
        .where("browserSources.tokenHash", "=", tokenHash)
        .where("browserSources.revokedAt", "is", null)
        .where("users.disabledAt", "is", null)
        .executeTakeFirst()) ?? null
    );
  }

  /**
   * Whether this token's connection was ended only because it belonged to no device (0153):
   * such a Chrome may connect again through its Mac's app by itself.
   */
  async retiredWithoutDevice(sourceId: BrowserSourceId, tokenHash: string): Promise<boolean> {
    const row = await this.#database
      .selectFrom("browserSources")
      .select("id")
      .where("id", "=", sourceId)
      .where("tokenHash", "=", tokenHash)
      .where("reconnectAfterUpgrade", "=", true)
      .where("revokedAt", "is not", null)
      .where("deviceId", "is", null)
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Whether the source is bound to the destination its token was presented on.
   * A source paired before binding existed binds to the first one; concurrent
   * first connections race on one conditional write, so only one can win.
   */
  async claimDestination(input: {
    readonly sourceId: BrowserSourceId;
    readonly origin: string;
    readonly routeGeneration: number | null;
  }): Promise<boolean> {
    const binding =
      (await this.#database
        .updateTable("browserSources")
        .set({ pairedOrigin: input.origin, pairedRouteGeneration: input.routeGeneration })
        .where("id", "=", input.sourceId)
        .where("pairedOrigin", "is", null)
        .returning(["pairedOrigin", "pairedRouteGeneration"])
        .executeTakeFirst()) ??
      (await this.#database
        .selectFrom("browserSources")
        .select(["pairedOrigin", "pairedRouteGeneration"])
        .where("id", "=", input.sourceId)
        .executeTakeFirst());
    return (
      binding?.pairedOrigin === input.origin &&
      binding.pairedRouteGeneration === input.routeGeneration
    );
  }

  /**
   * The owner's live connections. `forAgents` keeps only those whose device lends to agents
   * (`deviceLendsToAgents`): any other reads to an agent's sign-in as if it were not connected.
   */
  async list(
    ownerId: UserId,
    options?: { readonly forAgents?: boolean },
  ): Promise<readonly BrowserSourceRecord[]> {
    return this.#database
      .selectFrom("browserSources")
      .innerJoin("users", "users.id", "browserSources.ownerId")
      .select(sourceColumns)
      .where("browserSources.ownerId", "=", ownerId)
      .where("browserSources.revokedAt", "is", null)
      .where("users.disabledAt", "is", null)
      .$if(options?.forAgents === true, (query) =>
        query.where(deviceLendsToAgents(sql.ref("browserSources.deviceId"))),
      )
      .orderBy("browserSources.createdAt", "asc")
      .orderBy("browserSources.id", "asc")
      .execute();
  }

  async get(
    sourceId: BrowserSourceId,
    ownerId: UserId,
    options?: { readonly forAgents?: boolean },
  ): Promise<BrowserSourceRecord | null> {
    return (
      (await this.#database
        .selectFrom("browserSources")
        .innerJoin("users", "users.id", "browserSources.ownerId")
        .select(sourceColumns)
        .where("browserSources.id", "=", sourceId)
        .where("browserSources.ownerId", "=", ownerId)
        .where("browserSources.revokedAt", "is", null)
        .where("users.disabledAt", "is", null)
        .$if(options?.forAgents === true, (query) =>
          query.where(deviceLendsToAgents(sql.ref("browserSources.deviceId"))),
        )
        .executeTakeFirst()) ?? null
    );
  }

  async rename(input: {
    readonly sourceId: BrowserSourceId;
    readonly ownerId: UserId;
    readonly name: string;
  }): Promise<boolean> {
    return commitPersonalMutation(this.#database, async (tx, mutation) => {
      await assertPersonalOwner(tx, input.ownerId);
      const result = await tx
        .updateTable("browserSources")
        .set({ name: outsideName(input.name, 120) || "Chrome", updatedAt: new Date() })
        .where("id", "=", input.sourceId)
        .where("ownerId", "=", input.ownerId)
        .where("revokedAt", "is", null)
        .executeTakeFirst();
      if (result.numUpdatedRows) mutation.bumpResource("browser-profile");
      return result.numUpdatedRows === 1n;
    });
  }

  async markSeen(sourceId: BrowserSourceId): Promise<void> {
    await this.#database
      .updateTable("browserSources")
      .set({ lastSeenAt: new Date() })
      .where("id", "=", sourceId)
      .where("revokedAt", "is", null)
      .execute();
  }

  /**
   * Records authenticated extension metadata when a socket becomes ready, and
   * clears any earlier version refusal.
   */
  async recordAuthenticatedHello(input: {
    readonly sourceId: BrowserSourceId;
    readonly extensionVersion?: string | undefined;
    readonly extensionInstallType?: BrowserExtensionInstallType | undefined;
  }): Promise<void> {
    const now = new Date();
    await this.#database
      .updateTable("browserSources")
      .set({
        lastSeenAt: now,
        unsupportedVersionAt: null,
        extensionVersion: input.extensionVersion ?? null,
        extensionInstallType: input.extensionInstallType ?? null,
      })
      .where("id", "=", input.sourceId)
      .where("revokedAt", "is", null)
      .execute();
  }

  /** Recorded only after token authentication succeeds, so an unauthenticated peer changes nothing. */
  async recordUnsupportedVersion(sourceId: BrowserSourceId): Promise<void> {
    await this.#database
      .updateTable("browserSources")
      .set({ unsupportedVersionAt: new Date() })
      .where("id", "=", sourceId)
      .where("revokedAt", "is", null)
      .execute();
  }

  /**
   * Ends a connection. Grants stay: they belong to the person, and a
   * preference for a revoked source is simply skipped when choosing one.
   */
  async revoke(input: {
    readonly sourceId: BrowserSourceId;
    readonly ownerId: UserId;
  }): Promise<boolean> {
    return commitPersonalMutation(this.#database, async (tx, mutation) => {
      await assertPersonalOwner(tx, input.ownerId);
      const now = mutation.state.now;
      const result = await tx
        .updateTable("browserSources")
        .set({ revokedAt: now, generation: sql<number>`generation + 1`, updatedAt: now })
        .where("id", "=", input.sourceId)
        .where("ownerId", "=", input.ownerId)
        .where("revokedAt", "is", null)
        .executeTakeFirst();
      if (result.numUpdatedRows) mutation.bumpResource("browser-profile");
      return result.numUpdatedRows === 1n;
    });
  }

  async listGrants(ownerId: UserId): Promise<readonly BrowserSiteGrantRecord[]> {
    await assertHomeOwner(this.#database, ownerId);
    return this.#database
      .selectFrom("browserSiteGrants")
      .select(grantColumns)
      .where("ownerId", "=", ownerId)
      .where("revokedAt", "is", null)
      .orderBy("createdAt", "asc")
      .limit(maxActiveSiteGrants)
      .execute();
  }

  async getGrant(input: {
    readonly ownerId: UserId;
    readonly deploymentId: DeploymentId;
    readonly site: string;
  }): Promise<BrowserSiteGrantRecord | null> {
    return (
      (await this.#database
        .selectFrom("browserSiteGrants")
        .select(grantColumns)
        .where("ownerId", "=", input.ownerId)
        .where("deploymentId", "=", input.deploymentId)
        .where("site", "=", input.site)
        .where("revokedAt", "is", null)
        .executeTakeFirst()) ?? null
    );
  }

  /** Remembers a site for the person, preferring one Chrome profile for it. */
  async upsertGrant(input: {
    readonly ownerId: UserId;
    readonly deploymentId: DeploymentId;
    readonly site: string;
    readonly preferredSourceId: BrowserSourceId;
    readonly requestReview?: {
      readonly requestId: RequestId;
      readonly revision: string;
      readonly browserSessionId: string;
      readonly settlementSessionId?: string;
    };
  }): Promise<BrowserSiteGrantRecord> {
    return commitPersonalMutation(this.#database, async (transaction, mutation) => {
      await lockSiteGrants(transaction, input.ownerId);
      const source = await transaction
        .selectFrom("browserSources")
        .select("id")
        .where("id", "=", input.preferredSourceId)
        .where("ownerId", "=", input.ownerId)
        .where("revokedAt", "is", null)
        .executeTakeFirst();
      if (!source) {
        throw new OpensteerError({
          code: "not_found",
          message: "That Chrome is no longer connected.",
        });
      }
      if (
        input.requestReview &&
        !(await browserSignInRequestDeliverableInTransaction(transaction, {
          ownerId: input.ownerId,
          requestId: input.requestReview.requestId,
          expectedRevision: input.requestReview.revision,
          scope: { sessionId: input.requestReview.browserSessionId, site: input.site },
        }))
      )
        throw new OpensteerError({
          code: "conflict",
          reason: "request-changed",
          message: "The sign-in Request changed.",
        });
      const grant = await upsertGrantInTransaction(transaction, input, null);
      await requestSettlementActor(
        transaction,
        input.ownerId,
        input.requestReview?.settlementSessionId,
      );
      mutation.bumpResource("browser-profile");
      return grant;
    });
  }

  async removeGrant(input: {
    readonly administration?: AdministrationCommandIdentity | undefined;
    readonly ownerId: UserId;
    readonly deploymentId: DeploymentId;
    readonly site: string;
  }): Promise<boolean> {
    return commitPersonalMutation(this.#database, (transaction, mutation) =>
      administrationCommand(transaction, input.administration, async () => {
        const result = await transaction
          .updateTable("browserSiteGrants")
          .set({ revokedAt: new Date() })
          .where("ownerId", "=", input.ownerId)
          .where("deploymentId", "=", input.deploymentId)
          .where("site", "=", input.site)
          .where("revokedAt", "is", null)
          .executeTakeFirst();
        if (result.numUpdatedRows) mutation.bumpResource("browser-profile");
        return result.numUpdatedRows === 1n;
      }),
    );
  }

  /**
   * The last check between exporting a sign-in and importing it, made
   * immediately before the import so every later commit step is expected to
   * succeed: the source must be the same live connection that exported, the
   * personal deployment must still be available, a standing sign-in must still be allowed,
   * a Request must still be pending with its authority intact, a sign-in
   * for an agent's session must still come from a device that lends to agents,
   * and a sign-in that remembers a new site must fit the owner's limit of
   * allowed sites.
   */
  async fence(input: {
    readonly ownerId: UserId;
    readonly sourceId: BrowserSourceId;
    readonly sourceGeneration: number;
    readonly deploymentId: DeploymentId;
    readonly site: string;
    readonly sessionId: string;
    /** Anything but the owner's own sign-in: the source's device must lend to agents. */
    readonly forAgents: boolean;
    readonly requireGrant: boolean;
    readonly rememberSite: boolean;
    readonly requestId: RequestId | null;
    readonly expectedRequestRevision?: string;
    readonly settlementSessionId?: string;
  }): Promise<BrowserSignInFence | null> {
    return commitPersonalMutation(this.#database, async (transaction) => {
      const source = await transaction
        .selectFrom("browserSources")
        .innerJoin("users", "users.id", "browserSources.ownerId")
        .select("browserSources.generation")
        .where("browserSources.id", "=", input.sourceId)
        .where("browserSources.ownerId", "=", input.ownerId)
        .where("browserSources.revokedAt", "is", null)
        .where("users.disabledAt", "is", null)
        .$if(input.forAgents, (query) =>
          query.where(deviceLendsToAgents(sql.ref("browserSources.deviceId"))),
        )
        .executeTakeFirst();
      if (!source || source.generation !== input.sourceGeneration) return "source-changed";
      if (!(await personalDeploymentUsable(transaction, input.ownerId, input.deploymentId))) {
        return "deployment-unavailable";
      }
      const grant = await transaction
        .selectFrom("browserSiteGrants")
        .select("id")
        .where("ownerId", "=", input.ownerId)
        .where("deploymentId", "=", input.deploymentId)
        .where("site", "=", input.site)
        .where("revokedAt", "is", null)
        .executeTakeFirst();
      if (input.requireGrant && !grant) return "grant-removed";
      if (
        input.requestId &&
        !(await browserSignInRequestDeliverableInTransaction(transaction, {
          ownerId: input.ownerId,
          requestId: input.requestId,
          ...(input.expectedRequestRevision
            ? { expectedRevision: input.expectedRequestRevision }
            : {}),
          scope: { sessionId: input.sessionId, site: input.site },
        }))
      ) {
        return "request-closed";
      }
      if (input.rememberSite && !grant) await assertGrantCapacity(transaction, input.ownerId);
      await requestSettlementActor(transaction, input.ownerId, input.settlementSessionId);
      return null;
    });
  }

  async getSignIn(input: {
    readonly ownerId: UserId;
    readonly invocationId: string;
  }): Promise<BrowserSignInReceipt | null> {
    return (
      (await this.#database
        .selectFrom("browserSignIns")
        .select(receiptColumns)
        .where("ownerId", "=", input.ownerId)
        .where("id", "=", input.invocationId)
        .executeTakeFirst()) ?? null
    );
  }

  /**
   * Records a sign-in that already reached the live browser, together with the
   * Request it answers and the grant it used or created. One invocation maps to
   * one receipt: a replay with the same scope returns it, any other scope is a
   * conflict.
   */
  async commitSignIn(input: {
    readonly invocationId: string;
    readonly ownerId: UserId;
    readonly deploymentId: DeploymentId;
    readonly site: string;
    readonly sourceId: BrowserSourceId;
    readonly sourceName: string;
    readonly sessionId: string;
    readonly profileName: string | null;
    readonly actor: BrowserSignInActor;
    readonly requestId: RequestId | null;
    readonly settlementSessionId?: string;
    /** An owner's own click remembers the site. A one-time approval leaves its grant untouched. */
    readonly rememberSite: boolean;
  }): Promise<{
    readonly receipt: BrowserSignInReceipt;
    readonly replayed: boolean;
  }> {
    return commitPersonalMutation(this.#database, async (transaction, mutation) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${`browser-sign-in:${input.ownerId}:${input.invocationId}`}, 0))`.execute(
        transaction,
      );
      const replay = await transaction
        .selectFrom("browserSignIns")
        .select(receiptColumns)
        .where("ownerId", "=", input.ownerId)
        .where("id", "=", input.invocationId)
        .executeTakeFirst();
      if (replay) {
        assertSameSignIn(replay, input);
        return { receipt: replay, replayed: true };
      }
      await lockSiteGrants(transaction, input.ownerId);
      const request = input.requestId
        ? await fulfilBrowserSignInRequestInTransaction(transaction, {
            requestId: input.requestId,
            ...(input.settlementSessionId
              ? { settlementSessionId: input.settlementSessionId }
              : {}),
            ownerId: input.ownerId,
            response: {
              outcome: "applied",
              profileName: input.profileName,
              sourceName: input.sourceName,
            } satisfies BrowserSignInRequestResponse,
            scope: {
              sessionId: input.sessionId,
              site: input.site,
            },
          })
        : null;
      const now = new Date();
      if (input.rememberSite) {
        await upsertGrantInTransaction(
          transaction,
          { ...input, preferredSourceId: input.sourceId },
          now,
        );
      } else if (input.actor !== "owner") {
        // Only a delivery using the site's existing grant updates its last use and preference.
        await transaction
          .updateTable("browserSiteGrants")
          .set({ lastSignedInAt: now, preferredSourceId: input.sourceId })
          .where("ownerId", "=", input.ownerId)
          .where("deploymentId", "=", input.deploymentId)
          .where("site", "=", input.site)
          .where("revokedAt", "is", null)
          .execute();
      }
      const receipt = await transaction
        .insertInto("browserSignIns")
        .values({
          id: input.invocationId,
          ownerId: input.ownerId,
          site: input.site,
          sourceId: input.sourceId,
          sourceName: input.sourceName,
          sessionId: input.sessionId,
          profileName: input.profileName,
          requestId: request ? request.request.id : null,
          actor: input.actor,
          createdAt: now,
        })
        .returning(receiptColumns)
        .executeTakeFirstOrThrow();
      await requestSettlementActor(transaction, input.ownerId, input.settlementSessionId);
      mutation.bumpResource("browser-profile");
      return { receipt, replayed: false };
    });
  }
}

function invalidPairing(): OpensteerError {
  return new OpensteerError({
    code: "forbidden",
    message: "This connection link was already used or has expired.",
  });
}

/**
 * The device a new Chrome connection belongs to, from what the Home verified about the caller:
 * the device its sign-in is bound to (by that device's key, `bindDeviceSession`), or, for a
 * sign-in bound to none, the main computer when the request reached a Home on this same Mac
 * through its loopback origin. Anything else has no device, and is refused.
 */
async function pairingDevice(
  transaction: Transaction<DatabaseSchema>,
  ownerId: UserId,
  caller: BrowserSourcePairingCaller,
): Promise<DeviceId> {
  const session = caller.sessionId
    ? await transaction
        .selectFrom("authSessions")
        .select("deviceId")
        .where("id", "=", caller.sessionId)
        .where("userId", "=", ownerId)
        .executeTakeFirst()
    : undefined;
  // A sign-in the Home no longer has (ended, or its device removed) lends no device at all.
  if (caller.sessionId && !session) throw chromeDeviceUnknown();
  const device = session?.deviceId
    ? await transaction
        .selectFrom("devices")
        .select("id")
        .where("id", "=", session.deviceId)
        .where("removedAt", "is", null)
        .where((eb) =>
          eb.or([
            eb.and([eb("ownerKind", "=", "user"), eb("ownerUserId", "=", ownerId)]),
            eb("ownerKind", "=", "deployment"),
          ]),
        )
        .executeTakeFirst()
    : caller.onThisMac
      ? await transaction
          .selectFrom("devices")
          .select("id")
          .where("kind", "=", "home")
          .where("removedAt", "is", null)
          .executeTakeFirst()
      : undefined;
  if (!device) throw chromeDeviceUnknown();
  return device.id;
}

function chromeDeviceUnknown(): OpensteerError {
  return new OpensteerError({
    code: "forbidden",
    reason: "chrome-device-unknown",
    message: "Connect Chrome from the Opensteer app on the Mac where Chrome is.",
  });
}

async function lockPairings(transaction: Transaction<DatabaseSchema>, ownerId: UserId) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`browser-source-pairing:${ownerId}`}, 0))`.execute(
    transaction,
  );
}

/**
 * Serializes grant creation per owner so the owner-wide limit holds. Taken
 * after the deployment event allocator, matching sign-in commits.
 */
async function lockSiteGrants(transaction: Transaction<DatabaseSchema>, ownerId: UserId) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`browser-site-grants:${ownerId}`}, 0))`.execute(
    transaction,
  );
}

async function personalDeploymentUsable(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  ownerId: UserId,
  deploymentId: DeploymentId,
): Promise<boolean> {
  try {
    return (await assertPersonalOwner(database, ownerId)).deploymentId === deploymentId;
  } catch (error) {
    if (error instanceof OpensteerError) return false;
    throw error;
  }
}

async function assertGrantCapacity(
  transaction: Transaction<DatabaseSchema>,
  ownerId: UserId,
): Promise<void> {
  const active = await transaction
    .selectFrom("browserSiteGrants")
    .select("id")
    .where("ownerId", "=", ownerId)
    .where("revokedAt", "is", null)
    .limit(maxActiveSiteGrants)
    .execute();
  if (active.length >= maxActiveSiteGrants) {
    throw new OpensteerError({
      code: "resource_exhausted",
      message: "Remove an allowed site before allowing another.",
    });
  }
}

/** Callers hold the owner's grant lock. */
async function upsertGrantInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly ownerId: UserId;
    readonly deploymentId: DeploymentId;
    readonly site: string;
    readonly preferredSourceId: BrowserSourceId;
  },
  signedInAt: Date | null,
): Promise<BrowserSiteGrantRecord> {
  if (!(await personalDeploymentUsable(transaction, input.ownerId, input.deploymentId))) {
    throw new OpensteerError({ code: "forbidden", message: "Opensteer is unavailable right now" });
  }
  const existing = await transaction
    .updateTable("browserSiteGrants")
    .set({
      preferredSourceId: input.preferredSourceId,
      ...(signedInAt ? { lastSignedInAt: signedInAt } : {}),
    })
    .where("ownerId", "=", input.ownerId)
    .where("deploymentId", "=", input.deploymentId)
    .where("site", "=", input.site)
    .where("revokedAt", "is", null)
    .returning(grantColumns)
    .executeTakeFirst();
  if (existing) return existing;
  await assertGrantCapacity(transaction, input.ownerId);
  return transaction
    .insertInto("browserSiteGrants")
    .values({
      id: randomUUID(),
      ownerId: input.ownerId,
      deploymentId: input.deploymentId,
      site: input.site,
      preferredSourceId: input.preferredSourceId,
      lastSignedInAt: signedInAt,
      revokedAt: null,
    })
    .returning(grantColumns)
    .executeTakeFirstOrThrow();
}

function assertSameSignIn(
  receipt: BrowserSignInReceipt,
  input: {
    readonly deploymentId: DeploymentId;
    readonly site: string;
    readonly sessionId: string;
  },
): void {
  if (receipt.site !== input.site || receipt.sessionId !== input.sessionId) {
    throw new OpensteerError({
      code: "conflict",
      message: "This sign-in invocation belongs to a different site or session",
    });
  }
}
