import { AsyncResource } from "node:async_hooks";
import { outsideName } from "@opensteer/shared/outsideName";
import { requireNoBrowserStandardCdpLease } from "./browser-standard-cdp-lease.js";
import {
  BrowserPoolAdmissionClosed,
  bindBrowserPoolSession,
  requireBrowserPoolAdmission,
  type BrowserPoolTargetIdentity,
} from "./browser-pool-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { publishThreadSummary } from "./thread-status.js";
import { itemView } from "./personal-sync-store.js";
import { transcriptIdentity, transcriptPreview } from "./transcript-store.js";
import { findPersonalSettings } from "./personal-settings-store.js";
import { lockBrowserHomeRunner } from "./browser-home-store.js";
import {
  administrationCommand,
  type AdministrationCommandIdentity,
} from "./administration-command.js";
import { assertPersonalOwner } from "./private-resource-owner.js";
import { removeProfileTabs } from "./tab-store.js";
import { eventDataSchemas, type EventData } from "@opensteer/core";
import { storableText } from "./storable-json.js";
import {
  type AgentConnectionId,
  type BrowserProfileId,
  BrowserProfileIdSchema,
  type BrowserPageContentPart,
  type TabId,
  type ContentPart,
  OpensteerError,
  raisedBeforeEffect,
  type RunId,
  RunIdSchema,
  type RunnerId,
  type ThreadId,
  type UserId,
  type WorkOwner,
  createId,
  noBrowserSessionId,
  nonTerminalRunStatuses,
  utf8Prefix,
  workOwnerKey,
  type WorkOwnerKey,
} from "@opensteer/core";
import type { LocalProfileBinding } from "@opensteer/protocol";
import {
  type BrowserSessionId,
  type BrowserSessionOpenerRecord,
  type BrowserSessionUsageProjection,
  BrowserSurfaceIdSchema,
  type BrowserTabOpenBinding,
  BrowserTabOpenBindingSchema,
  type HostedBrowserSessionState,
  browserPageSite,
  browserSessionMaxAttachedRuns,
  browserSessionMaxThreads,
  browserTabOpenReplayWindowMs,
  browserUsageRunBatchSize,
  browserUsageSessionsPerRead,
  browserUsageTabsPerRun,
} from "@opensteer/protocol";
import { type ExpressionBuilder, type Kysely, type Transaction, sql } from "kysely";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { lockBrowserHistory } from "./browser-history-store.js";
import {
  lockBrowserProfile,
  type NativeProfileDeletionResult,
  profileStorage,
  publicProfileDeletion,
  recordBrowserProfileDeletion,
} from "./browser-profile-storage-store.js";

import { databaseOperationOptions, withoutDatabaseOperationSignal } from "./operation-budget.js";
import { withPersonalReadTransaction } from "./personal-transaction.js";
import { agentWorkBinding, parseAgentWorkBinding } from "./agent-work-store.js";
import { executionEnvironmentAdmitted } from "./resource-access.js";
import { type DatabaseSchema } from "./schema.js";
import { sidebarTaskSql } from "./sidebar-task.js";
import {
  findCommandByIdempotency,
  idempotencyConflict,
  jsonValue,
  lockCommandIdempotency,
  principalIdForUser,
} from "./store-primitives.js";

export interface BrowserProfileRecord {
  readonly homeRunnerId: RunnerId | null;
  readonly id: BrowserProfileId;
  readonly name: string;
  readonly ownerId: UserId;
  /** `engine-sign-in`: where an AI engine signs in; no connected agent's grant may name it. */
  readonly purpose?: "person" | "engine-sign-in";
}

export interface BrowserSessionRecord {
  readonly opener?: BrowserSessionOpenerRecord | null;
  readonly createdAt: Date;
  readonly runnerId: RunnerId;
  readonly id: BrowserSessionId;
  readonly origin: "agent" | "trigger" | "person";
  readonly placementKey: string;
  /** Null for a fresh session. */
  readonly profileId: BrowserProfileId | null;
  readonly runtimeId: string;
  readonly state: HostedBrowserSessionState;
  /** W15: Stop never got its replaced browser's word; kept closing honestly (Rule 4). */
  readonly closeUnconfirmed?: true;
  readonly updatedAt: Date;
}

export interface BrowserSessionWithAttachmentCountRecord extends BrowserSessionRecord {
  readonly activeAttachmentCount: number;
}

export function ownedBrowserSession(
  expression: ExpressionBuilder<DatabaseSchema, "browserProfiles" | "browserSessions">,
  ownerId: UserId,
  forAgent = false,
) {
  return expression.and([
    expression.exists(
      expression
        .selectFrom("personalSettings")
        .innerJoin("users", "users.id", "personalSettings.ownerId")
        .select("personalSettings.ownerId")
        .where("personalSettings.ownerId", "=", ownerId)
        .where("users.disabledAt", "is", null),
    ),
    expression.or([
      expression.and([
        expression("browserProfiles.ownerId", "=", ownerId),
        expression("browserProfiles.archivedAt", "is", null),
        ...(forAgent ? [expression("browserProfiles.purpose", "=", "person")] : []),
      ]),
      expression("browserSessions.profileId", "is", null),
    ]),
  ]);
}

async function lockOwnerProfiles(transaction: Transaction<DatabaseSchema>, ownerId: UserId) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`browser-profile:${ownerId}`}, 0))`.execute(
    transaction,
    databaseOperationOptions(),
  );
}

export async function ensureEngineSignInProfile(
  database: Kysely<DatabaseSchema>,
  input: { readonly ownerId: UserId; readonly runnerId: RunnerId; readonly name: string },
  onInserted?: (ownerId: UserId) => Promise<void>,
): Promise<BrowserProfileRecord> {
  const { ownerId, runnerId, name } = input;
  const result = await commitPersonalMutation(database, async (tx) => {
    const homeRunnerId = await lockBrowserHomeRunner(tx, ownerId, runnerId);
    await lockOwnerProfiles(tx, ownerId);
    const existing = await tx
      .selectFrom("browserProfiles")
      .select(["id", "name", "ownerId", "homeRunnerId", "purpose"])
      .where("ownerId", "=", ownerId)
      .where("homeRunnerId", "=", homeRunnerId)
      .where("purpose", "=", "engine-sign-in")
      .where("archivedAt", "is", null)
      .orderBy("createdAt")
      .executeTakeFirst(databaseOperationOptions());
    if (existing) return { profile: existing, inserted: false };
    const profile = await insertLockedBrowserProfile(tx, {
      ownerId,
      homeRunnerId,
      name,
      purpose: "engine-sign-in",
    });
    return { profile, inserted: true };
  });
  if (result.inserted) await onInserted?.(ownerId);
  return result.profile;
}

export async function seedPersonalBrowserProfile(
  database: Kysely<DatabaseSchema>,
  name: string,
  onInserted?: (ownerId: UserId) => Promise<void>,
): Promise<"settled" | "waiting"> {
  // Before initial setup there may be no mutation state to lock yet. Re-read the
  // actual owner and computer inside the fence in case the Home moved meanwhile.
  if (
    !(await database
      .selectFrom("personalSettings")
      .select("singletonKey")
      .where("singletonKey", "=", "personal")
      .executeTakeFirst(databaseOperationOptions()))
  )
    return "waiting";
  const result = await commitPersonalMutation(database, async (tx) => {
    const settings = await findPersonalSettings(tx);
    if (!settings) return "waiting" as const;
    const { ownerId, agentHome } = settings;
    let homeRunnerId: RunnerId;
    try {
      homeRunnerId = await lockBrowserHomeRunner(tx, ownerId, agentHome.computerId);
    } catch (error) {
      if (error instanceof OpensteerError && error.code === "forbidden") return "waiting" as const;
      throw error;
    }
    await lockOwnerProfiles(tx, ownerId);
    // An archived profile is the durable record that the person already had one.
    const { existed } = await tx
      .selectNoFrom(
        sql<boolean>`exists (
          select 1 from browser_profiles where owner_id = ${ownerId} and purpose = 'person'
        )`.as("existed"),
      )
      .executeTakeFirstOrThrow(databaseOperationOptions());
    if (existed) return "settled" as const;
    return insertLockedBrowserProfile(tx, { ownerId, homeRunnerId, name, purpose: "person" });
  });
  if (typeof result === "string") return result;
  await onInserted?.(result.ownerId);
  return "settled";
}

/**
 * Adds one profile within the owner's slots: the person's own command and an
 * approved browser-access Request both create profiles through here.
 */
export async function insertBrowserProfileOnLockedHome(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly name: string;
    readonly ownerId: UserId;
    readonly homeRunnerId: RunnerId | null;
  },
): Promise<BrowserProfileRecord> {
  await assertPersonalOwner(transaction, input.ownerId);
  await lockOwnerProfiles(transaction, input.ownerId);
  return insertLockedBrowserProfile(transaction, { ...input, purpose: "person" });
}

/** The caller has checked the owner and holds the Home runner and owner profile locks. */
async function insertLockedBrowserProfile(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly name: string;
    readonly ownerId: UserId;
    readonly homeRunnerId: RunnerId | null;
    readonly purpose: "person" | "engine-sign-in";
  },
): Promise<BrowserProfileRecord> {
  const existing = await transaction
    .selectFrom("browserProfiles")
    .select("id")
    .where("ownerId", "=", input.ownerId)
    // Pending erasure retains a slot until the owning computer confirms it.
    .where((eb) =>
      eb.or([
        eb("archivedAt", "is", null),
        eb.exists(
          eb
            .selectFrom("browserProfileDeletions")
            .select("profileId")
            .whereRef("profileId", "=", "browserProfiles.id")
            .where("state", "in", ["pending-computer", "pending-restart"]),
        ),
      ]),
    )
    .limit(128)
    .execute(databaseOperationOptions());
  if (existing.length >= 128) {
    throw new OpensteerError({ code: "conflict", message: "Browser profile limit reached" });
  }
  return commitPersonalMutation(transaction, async (tx, mutation) => {
    mutation.bumpResource("browser-profile");
    return tx
      .insertInto("browserProfiles")
      .values({
        archivedAt: null,
        id: createId("browserProfile"),
        name: outsideName(input.name, 120) || "Browser profile",
        ownerId: input.ownerId,
        homeRunnerId: input.homeRunnerId,
        purpose: input.purpose,
      })
      .returning(["id", "name", "ownerId", "homeRunnerId", "purpose"])
      .executeTakeFirstOrThrow(databaseOperationOptions());
  });
}

export async function createBrowserProfile(
  database: Kysely<DatabaseSchema>,
  input: {
    /** An agent's: admitted again here, and recorded as its command, in this transaction. */
    readonly administration?: AdministrationCommandIdentity | undefined;
    readonly idempotencyKey: string;
    readonly homeRunnerId?: RunnerId | null;
    readonly name: string;
    readonly ownerId: UserId;
  },
): Promise<BrowserProfileRecord> {
  const { administration } = input;
  if (administration)
    return commitPersonalMutation(database, async (transaction) => {
      try {
        return await administrationCommand(transaction, administration, async () => {
          const homeRunnerId =
            input.homeRunnerId === null
              ? null
              : await lockBrowserHomeRunner(transaction, input.ownerId, input.homeRunnerId);
          return insertBrowserProfileOnLockedHome(transaction, {
            name: input.name,
            ownerId: input.ownerId,
            homeRunnerId,
          });
        });
      } catch (error) {
        // Raised inside the transaction, before it commits (an agent no longer admitted, a full
        // Home): it rolls back, and the Runners are told only after a commit. Nothing happened.
        throw error instanceof Error ? raisedBeforeEffect(error) : error;
      }
    });
  return commitPersonalMutation(database, async (transaction) => {
    await lockCommandIdempotency(transaction, input.ownerId, input.idempotencyKey);
    const command = await findCommandByIdempotency(
      transaction,
      input.ownerId,
      input.idempotencyKey,
    );
    if (command) {
      const recorded = z
        .object({
          profileId: BrowserProfileIdSchema,
          request: z.object({ name: z.string(), homeRunnerId: z.string().nullable().optional() }),
        })
        .safeParse(command.payload);
      if (
        command.type !== "browser.profile.create" ||
        !recorded.success ||
        recorded.data.request.name !== input.name ||
        recorded.data.request.homeRunnerId !== input.homeRunnerId
      )
        throw idempotencyConflict(input.idempotencyKey);
      const profile = await transaction
        .selectFrom("browserProfiles")
        .select(["id", "name", "ownerId", "homeRunnerId", "purpose"])
        .where("id", "=", recorded.data.profileId)
        .where("ownerId", "=", input.ownerId)
        .where("purpose", "=", "person")
        .where("archivedAt", "is", null)
        .executeTakeFirst(databaseOperationOptions());
      // A replay after deletion must not hand the deleted profile back.
      if (!profile) {
        throw new OpensteerError({ code: "not_found", message: "Browser profile not found" });
      }
      return profile;
    }
    const homeRunnerId =
      input.homeRunnerId === null
        ? null
        : await lockBrowserHomeRunner(transaction, input.ownerId, input.homeRunnerId);
    const profile = await insertBrowserProfileOnLockedHome(transaction, {
      name: input.name,
      ownerId: input.ownerId,
      homeRunnerId,
    });
    await transaction
      .insertInto("commands")
      .values({
        actorPrincipalId: await principalIdForUser(transaction, input.ownerId),
        authoritySource: jsonValue({ kind: "user-session", userId: input.ownerId }),
        dispatcherId: null,
        environmentId: null,
        id: createId("command"),
        idempotencyKey: input.idempotencyKey,
        lastError: null,
        payload: jsonValue({
          type: "browser.profile.create",
          profileId: profile.id,
          request: {
            name: input.name,
            ...(input.homeRunnerId !== undefined ? { homeRunnerId: input.homeRunnerId } : {}),
          },
        }),
        requestedBy: input.ownerId,
        runId: null,
        status: "succeeded",
        threadId: null,
        type: "browser.profile.create",
      })
      .executeTakeFirstOrThrow(databaseOperationOptions());
    return profile;
  });
}

export async function getBrowserProfile(
  database: Kysely<DatabaseSchema>,
  profileId: BrowserProfileId,
  ownerId: UserId,
): Promise<BrowserProfileRecord | null> {
  return readBrowserProfile(database, profileId, ownerId, true);
}

/** Internal session lifecycle only. Includes engine sign-ins. */
export async function getStoredBrowserProfile(
  database: Kysely<DatabaseSchema>,
  profileId: BrowserProfileId,
  ownerId: UserId,
): Promise<BrowserProfileRecord | null> {
  return readBrowserProfile(database, profileId, ownerId, false);
}

async function readBrowserProfile(
  database: Kysely<DatabaseSchema>,
  profileId: BrowserProfileId,
  ownerId: UserId,
  personOnly: boolean,
): Promise<BrowserProfileRecord | null> {
  await assertPersonalOwner(database, ownerId);
  const row = await database
    .selectFrom("browserProfiles")
    .select(["id", "name", "ownerId", "homeRunnerId", "purpose"])
    .where("id", "=", profileId)
    .where("ownerId", "=", ownerId)
    .$if(personOnly, (query) => query.where("purpose", "=", "person"))
    .where("archivedAt", "is", null)
    .executeTakeFirst(databaseOperationOptions());
  return row ?? null;
}

export async function listBrowserProfiles(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
): Promise<readonly BrowserProfileRecord[]> {
  await assertPersonalOwner(database, ownerId);
  return database
    .selectFrom("browserProfiles")
    .select(["id", "name", "ownerId", "homeRunnerId", "purpose"])
    .where("ownerId", "=", ownerId)
    .where("purpose", "=", "person")
    .where("archivedAt", "is", null)
    .orderBy("createdAt", "asc")
    .limit(129)
    .execute(databaseOperationOptions());
}

/** A deleted profile, or another person's, is not found. */
export async function renameBrowserProfile(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly administration?: AdministrationCommandIdentity | undefined;
    readonly name: string;
    readonly ownerId: UserId;
    readonly profileId: BrowserProfileId;
  },
): Promise<BrowserProfileRecord> {
  return commitPersonalMutation(database, (transaction, mutation) =>
    administrationCommand(transaction, input.administration, async () => {
      await assertPersonalOwner(transaction, input.ownerId);
      const row = await transaction
        .updateTable("browserProfiles")
        .set({ name: outsideName(input.name, 120) || "Browser profile", updatedAt: new Date() })
        .where("id", "=", input.profileId)
        .where("ownerId", "=", input.ownerId)
        .where("purpose", "=", "person")
        .where("archivedAt", "is", null)
        .returning(["id", "name", "ownerId", "homeRunnerId", "purpose"])
        .executeTakeFirst(databaseOperationOptions());
      if (!row)
        throw new OpensteerError({ code: "not_found", message: "Browser profile not found" });
      mutation.bumpResource("browser-profile");
      return row;
    }),
  );
}

/** Archived identities remain named by session history until native erasure is confirmed. */
export async function deleteBrowserProfile(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly administration?: AdministrationCommandIdentity | undefined;
    readonly ownerId: UserId;
    readonly profileId: BrowserProfileId;
  },
) {
  return commitPersonalMutation(database, async (transaction) => {
    // The profile lock ranks before the administration ledger's.
    await lockBrowserProfile(transaction, input.profileId);
    return administrationCommand(transaction, input.administration, () =>
      deleteBrowserProfileInTransaction(transaction, input),
    );
  });
}

/**
 * Marks live pooled sessions of `profileId` as `closing` inside the profile-deletion
 * transaction so Stop intent cannot be lost across a crash before Stop runs (never `closed`
 * without evidence, rule 3). Locks `browser_sessions` (rank 123) before `tab_layouts` (125)
 * and `browser_profiles` (159).
 */
export async function markPooledProfileSessionsClosing(
  transaction: Transaction<DatabaseSchema>,
  profileId: BrowserProfileId,
): Promise<void> {
  const candidates = await transaction
    .selectFrom("browserSessions")
    .select("id")
    .where("profileId", "=", profileId)
    .where("state", "in", ["starting", "ready"])
    .where(
      sql<boolean>`(
        exists (
          select 1 from browser_pool_sessions own where own.session_id = browser_sessions.id
        ) or exists (
          select 1 from browser_pool_slots slot where slot.runner_id = browser_sessions.runner_id
        )
      )`,
    )
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute(databaseOperationOptions());
  if (!candidates.length) return;
  const now = new Date();
  await transaction
    .updateTable("browserSessions")
    .set({ state: "closing", updatedAt: now })
    .where(
      "id",
      "in",
      candidates.map(({ id }) => id),
    )
    .where("state", "in", ["starting", "ready"])
    .execute(databaseOperationOptions());
}

export async function deleteBrowserProfileInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly ownerId: UserId;
    readonly profileId: BrowserProfileId;
    readonly deletionId?: string;
    readonly binding?: LocalProfileBinding;
    /** Pre-retired tab IDs when the caller already ran `removeProfileTabs` earlier in this transaction. */
    readonly retiredTabIds?: readonly TabId[];
    /** True when the caller already ran `markPooledProfileSessionsClosing` earlier in this transaction. */
    readonly pooledSessionsMarkedClosing?: boolean;
  },
): Promise<NativeProfileDeletionResult> {
  await assertPersonalOwner(transaction, input.ownerId);
  await sql`select pg_advisory_xact_lock(hashtextextended(${`browser-profile-session:${input.profileId}`}, 0))`.execute(
    transaction,
    databaseOperationOptions(),
  );
  const owned = await transaction
    .selectFrom("browserProfiles")
    .selectAll()
    .where("id", "=", input.profileId)
    .where("ownerId", "=", input.ownerId)
    .executeTakeFirst(databaseOperationOptions());
  if (!owned) {
    throw new OpensteerError({ code: "not_found", message: "Browser profile not found" });
  }
  // Persist Stop intent for pooled sessions before locking tab_layouts (125) and browser_profiles
  // (159): lock order is browser_sessions (123) -> tab_layouts (125) -> personal_tabs (126) ->
  // browser_profiles (159). Rows stay `closing` until the pool confirms their end with evidence.
  if (!input.pooledSessionsMarkedClosing)
    await markPooledProfileSessionsClosing(transaction, input.profileId);
  const live = await transaction
    .selectFrom("browserSessions")
    .select([
      "createdAt",
      "runnerId",
      "id",
      "origin",
      "opener",
      "placementKey",
      "profileId",
      "runtimeId",
      "state",
      "updatedAt",
    ])
    .where("profileId", "=", input.profileId)
    .where("state", "not in", ["closed", "failed"])
    .orderBy("id")
    .execute(databaseOperationOptions());
  // Retire the profile's tabs and emptied groups before locking browser_profiles (lock order:
  // tab_layouts 124 -> personal_tabs 125 -> browser_profiles 158).
  const retiredTabIds =
    input.retiredTabIds ?? (await removeProfileTabs(transaction, input.ownerId, input.profileId));
  const now = new Date();
  await transaction
    .updateTable("browserProfiles")
    .set({
      archivedAt: now,
      updatedAt: now,
    })
    .where("id", "=", input.profileId)
    .where("archivedAt", "is", null)
    .execute(databaseOperationOptions());
  await lockBrowserHistory(transaction, input.profileId);
  await transaction
    .deleteFrom("browserHistoryEntries")
    .where("profileId", "=", input.profileId)
    .execute(databaseOperationOptions());
  await transaction
    .deleteFrom("browserHistoryIcons")
    .where("profileId", "=", input.profileId)
    .execute(databaseOperationOptions());
  const storage = profileStorage(owned);
  const binding = input.binding ?? (storage.kind === "unbound" ? undefined : storage.binding);
  const deletion = binding
    ? publicProfileDeletion(
        await recordBrowserProfileDeletion(transaction, binding, input.deletionId),
      )
    : undefined;
  return commitPersonalMutation(transaction, async (_tx, mutation) => {
    if (!owned.archivedAt || deletion) {
      mutation.bumpResource("browser-profile");
      mutation.bumpResource("browser-placement");
      mutation.bumpResource("browser-availability");
    }
    return {
      sessionIds: live.map((session) => session.id),
      sessions: live,
      retiredTabIds,
      ...(deletion ? { deletion } : {}),
    };
  });
}

export async function createBrowserSession(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly ownerId: UserId;
    readonly tabGroupId?: BrowserSessionId;
    readonly opener?: BrowserSessionOpenerRecord | null;
    readonly id: BrowserSessionId;
    readonly placementKey: string;
    readonly runnerId: RunnerId;
    readonly origin: "agent" | "trigger" | "person";
    readonly profileId: BrowserProfileId | null;
    readonly runtimeId: string;
    readonly pooled?: true;
    /** Only the matching hosted profile bypasses the local storage check. */
    readonly hostedBrowserId?: string;
    /** The Home is a pooled computer's (W11): an unpooled create is refused on its runner. */
    readonly onPooledComputer?: true;
    /** The runner served by this Home's pool (W11): an unpooled create on it is refused before any SQL. */
    readonly pooledRunner?: RunnerId;
  },
): Promise<BrowserSessionRecord> {
  if (!input.pooled && input.pooledRunner !== undefined && input.pooledRunner === input.runnerId) {
    throw new BrowserPoolAdmissionClosed("The pooled browser is between states. Try again.");
  }
  const profileId = input.profileId;
  return commitPersonalMutation(database, async (transaction, mutation) => {
    const pool = input.pooled
      ? await requireBrowserPoolAdmission(transaction, input.runnerId)
      : undefined;

    await assertPersonalOwner(transaction, input.ownerId);
    if (profileId !== null) {
      await lockBrowserProfile(transaction, profileId);
      await requireNoBrowserStandardCdpLease(transaction, profileId);
    }
    const runner = await transaction
      .selectFrom("runners")
      .select(["revokedAt", "ownerKind", "ownerUserId", "kind"])
      .where("id", "=", input.runnerId)
      .forShare()
      .executeTakeFirst(databaseOperationOptions());
    if (
      !runner ||
      runner.revokedAt ||
      (runner.ownerUserId !== input.ownerId &&
        !(runner.ownerKind === "deployment" && runner.kind === "main"))
    )
      throw new OpensteerError({ code: "conflict", message: "This computer was removed." });
    if (profileId !== null) {
      // Under the lock a deletion takes, so a session cannot outlive its profile.
      const profile = await transaction
        .selectFrom("browserProfiles")
        .select(["archivedAt", "storageState", "storageRunnerId", "homeRunnerId", "ownerId"])
        .$if(!!input.hostedBrowserId, (q) => q.select("hostedBrowserId"))
        .where("id", "=", profileId)
        .executeTakeFirst(databaseOperationOptions());
      if (!profile || profile.archivedAt || profile.ownerId !== input.ownerId) {
        throw new OpensteerError({ code: "not_found", message: "Browser profile not found" });
      }
      if (
        (input.hostedBrowserId !== undefined
          ? profile.hostedBrowserId !== input.hostedBrowserId
          : profile.storageState !== "local" || profile.storageRunnerId !== input.runnerId) ||
        profile.homeRunnerId !== input.runnerId
      ) {
        throw new OpensteerError({
          code: "conflict",
          message: "Open this browser profile on its owning computer with an updated runtime.",
        });
      }
      const otherPlacement = await transaction
        .selectFrom("browserSessions")
        .select("id")
        .where("profileId", "=", profileId)
        .where("state", "in", ["starting", "ready", "closing"])
        .where("placementKey", "!=", input.placementKey)
        .limit(1)
        .executeTakeFirst(databaseOperationOptions());
      if (otherPlacement) {
        throw new OpensteerError({
          code: "conflict",
          message: "This browser profile is already active on another placement",
        });
      }
    }
    mutation.bumpResource("browser-placement");
    if (!pool && input.onPooledComputer) {
      // On a pooled computer a session is created bound or not at all (W11): the statement that
      // writes an unpooled row is the one that refuses it on a runner the pool knows (its slot,
      // or any session bound to it). A Home that is not pooled writes as it always did.
      const inserted = await sql<BrowserSessionRecord>`
        insert into browser_sessions (
          tab_group_id, closed_at, runner_id, id, origin, opener, placement_key, profile_id,
          runtime_id, state
        )
        select ${input.tabGroupId ?? input.id}, null, ${input.runnerId}, ${input.id},
          ${input.origin}, ${input.opener ? JSON.stringify(input.opener) : null}::jsonb,
          ${input.placementKey}, ${input.profileId}, ${input.runtimeId}, 'starting'
        where not exists (select 1 from browser_pool_slots where runner_id = ${input.runnerId})
          and not exists (
            select 1 from browser_pool_sessions where runner_id = ${input.runnerId}
          )
        returning created_at, runner_id, id, origin, opener, placement_key, profile_id,
          runtime_id, state, updated_at
      `.execute(transaction);
      const row = inserted.rows[0];
      if (!row)
        throw new BrowserPoolAdmissionClosed("The pooled browser is between states. Try again.");
      return row;
    }
    const created = await transaction
      .insertInto("browserSessions")
      .values({
        tabGroupId: input.tabGroupId ?? input.id,
        closedAt: null,
        runnerId: input.runnerId,
        id: input.id,
        origin: input.origin,
        opener: input.opener ?? null,
        placementKey: input.placementKey,
        profileId: input.profileId,
        runtimeId: input.runtimeId,
        state: "starting",
      })
      .returning([
        "createdAt",
        "runnerId",
        "id",
        "origin",
        "opener",
        "placementKey",
        "profileId",
        "runtimeId",
        "state",
        "updatedAt",
      ])
      .executeTakeFirstOrThrow(databaseOperationOptions());
    // A pooled session belongs to the target it was admitted under (W1), from its first write.
    if (pool)
      await bindBrowserPoolSession(transaction, {
        sessionId: input.id,
        runnerId: input.runnerId,
        slotId: pool.slotId,
        term: pool.term,
      });
    return created;
  });
}

/** Why a Run binding may not use its session now, from the same facts as tool admission. */
export type BrowserBindingRefusal =
  | "no-run"
  | "binding"
  | "finishing"
  | "lease"
  | "status"
  | "grant"
  | "attempt"
  | "thread"
  | "cancelled";

export interface BrowserSessionCut {
  readonly state: HostedBrowserSessionState;
  /** The session's open page tabs, by catalog identity. */
  readonly tabs: readonly { readonly tabId: string; readonly generation: number }[];
  /** Which of the surfaces asked about are tabs of this session the catalog has closed. */
  readonly closed: readonly string[];
  /**
   * Its attachments. A Run's binding is eligible only while its execution
   * binding holds as tool admission checks it (no finish under way, a live
   * provider lease on the agent's home computer, matching binding
   * generations, an active Run, its thread's environment still admitted for
   * its owner, no cancelled ancestor assignment) and an active grant exists
   * at that binding generation; it then names the Run's current attempt and binding
   * generation, so holds match exactly the actors issued for it. Any other
   * binding (a thread, Trigger or Watch) is not a Run and names no attempt.
   */
  readonly bindings: readonly {
    readonly bindingId: string;
    readonly run: {
      readonly runId: RunId;
      readonly attempt: string | null;
      readonly bindingGeneration: number | null;
      readonly refusal: BrowserBindingRefusal | null;
    } | null;
  }[];
}

/** At most this many reported surfaces are looked up by id in one cut. */
const maxCutSurfaces = 2_048;

/**
 * One session of this owner: its open catalog tabs, which of the given
 * surfaces the catalog has closed, and its attachments' eligibility, read in
 * one repeatable-read snapshot so they describe the same moment. Open tabs come
 * from the open-page index by session; closed ones only by primary key for
 * the surfaces asked about. Null when the owner has no such session: no
 * information, never an empty set.
 */
export async function readBrowserSessionCut(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  sessionId: BrowserSessionId,
  surfaces: readonly string[] = [],
  now: () => number = Date.now,
): Promise<BrowserSessionCut | null> {
  return withPersonalReadTransaction(database, async (transaction) => {
    const session = await transaction
      .selectFrom("browserSessions")
      .leftJoin("browserProfiles", "browserProfiles.id", "browserSessions.profileId")
      .select("browserSessions.state")
      .where("browserSessions.id", "=", sessionId)
      // The same owner fence as every owner read of a session.
      .where((expression) => ownedBrowserSession(expression, ownerId))
      .executeTakeFirst(databaseOperationOptions());
    if (!session) return null;
    const asked = [...new Set(surfaces)].slice(0, maxCutSurfaces);
    const [tabs, closed, attachments] = await Promise.all([
      transaction
        .selectFrom("personalTabs")
        .select(["id", "generation"])
        .where("ownerId", "=", ownerId)
        .where("kind", "=", "page")
        .where("closedAt", "is", null)
        .where(sql<string>`page_binding->>'sessionId'`, "=", sessionId)
        .orderBy("id")
        .execute(databaseOperationOptions()),
      asked.length
        ? transaction
            .selectFrom("personalTabs")
            .select("id")
            .where(sql<boolean>`id = any(${asked}::text[])`)
            .where("ownerId", "=", ownerId)
            .where("kind", "=", "page")
            .where("closedAt", "is not", null)
            // A close lets go of the page (its binding is cleared in the close's commit): a
            // closed row among this session's surfaces is that tab's, whatever binding it kept.
            .where(
              sql<boolean>`(page_binding is null or page_binding->>'sessionId' = ${sessionId})`,
            )
            .execute(databaseOperationOptions())
        : [],
      transaction
        .selectFrom("browserSessionAttachments")
        .select("agentBindingId")
        .where("sessionId", "=", sessionId)
        .where("ownerId", "=", ownerId)
        .orderBy("agentBindingId")
        .execute(databaseOperationOptions()),
    ]);
    const runIds = attachments.flatMap((row) => {
      const runId = bindingRunId(row.agentBindingId);
      return runId ? [runId] : [];
    });
    const [facts, attempts, grants, cancelled] = runIds.length
      ? await Promise.all([
          transaction
            .selectFrom("runs")
            // Personal authority only: a Run whose owner has no Personal settings is not eligible.
            .leftJoin("personalSettings", (join) =>
              join
                .onRef("personalSettings.ownerId", "=", "runs.requestedBy")
                .on("personalSettings.singletonKey", "=", "personal"),
            )
            .leftJoin("providerSessions", (join) =>
              join
                .onRef("providerSessions.id", "=", "runs.providerSessionId")
                .on("providerSessions.active", "=", true),
            )
            .leftJoin("runners", "runners.id", "providerSessions.runnerId")
            .leftJoin("threads", "threads.id", "runs.threadId")
            .leftJoin("executionEnvironments", "executionEnvironments.id", "threads.environmentId")
            .leftJoin("users", "users.id", "runs.requestedBy")
            .select([
              "runs.id as runId",
              // The task's own computer: the Run's binding must be on it.
              "executionEnvironments.runnerId as environmentRunnerId",
              "personalSettings.ownerId as personalOwnerId",
              "users.disabledAt",
              // Thread admission: the one predicate over the task's environment.
              executionEnvironmentAdmitted(
                sql.ref("threads.environmentId"),
                sql.ref("runs.requestedBy"),
              ).as("threadAdmitted"),
              "runs.finishIntent",
              "runs.harnessInstanceId as runHarnessInstanceId",
              "runs.status as runStatus",
              "runs.bindingGeneration as runBindingGeneration",
              "providerSessions.bindingGeneration",
              "providerSessions.harnessInstanceId as providerSessionHarnessInstanceId",
              "providerSessions.leaseExpiresAt",
              "providerSessions.runnerBootId",
              "providerSessions.runnerId",
              "providerSessions.status as providerSessionStatus",
              "runners.revokedAt",
            ])
            .where("runs.id", "in", runIds)
            .execute(databaseOperationOptions()),
          transaction
            .selectFrom("runAttempts")
            .select(["runId", "id", "bindingGeneration"])
            .where("runId", "in", runIds)
            .where("status", "=", "current")
            .execute(databaseOperationOptions()),
          transaction
            .selectFrom("grants")
            .select(["runId", "bindingGeneration", "runnerId", "runnerBootId"])
            .where("runId", "in", runIds)
            .where("status", "=", "active")
            .execute(databaseOperationOptions()),
          // Every Run whose assignment, or any ancestor of it, was cancelled: one query for all.
          sql<{ runId: string }>`
            with recursive ancestors(run_id, id, parent_assignment_id, status) as (
              select r.id, d.id, d.parent_assignment_id, d.status
              from runs r join delegations d on d.id = r.assignment_id
              where r.id = any(${runIds}::text[])
              union
              select a.run_id, p.id, p.parent_assignment_id, p.status
              from delegations p join ancestors a on p.id = a.parent_assignment_id
            )
            select distinct run_id from ancestors where status = 'cancelled'
          `
            .execute(transaction)
            // The connection maps result columns to camel case.
            .then((result) => new Set(result.rows.map((row) => row.runId))),
        ])
      : [[], [], [], new Set<string>()];
    const factsByRun = new Map(facts.map((row) => [row.runId, row]));
    const attemptByRun = new Map(attempts.map((row) => [row.runId as string, row]));
    const at = now();
    const refusal = (runId: RunId): BrowserBindingRefusal | null => {
      const fact = factsByRun.get(runId);
      if (!fact) return "no-run";
      if (fact.finishIntent !== null) return "finishing";
      if (fact.personalOwnerId === null || fact.disabledAt !== null || fact.threadAdmitted !== true)
        return "thread";
      if (cancelled.has(runId)) return "cancelled";
      if (!["starting", "running", "waiting"].includes(fact.runStatus)) return "status";
      if (
        fact.runBindingGeneration === null ||
        fact.bindingGeneration !== fact.runBindingGeneration ||
        fact.runHarnessInstanceId !== fact.providerSessionHarnessInstanceId ||
        fact.runnerId === null ||
        fact.runnerId !== fact.environmentRunnerId ||
        fact.revokedAt !== null ||
        ["stopped", "broken"].includes(fact.providerSessionStatus ?? "stopped")
      )
        return "binding";
      if (fact.leaseExpiresAt === null || fact.leaseExpiresAt.getTime() <= at) return "lease";
      if (
        !grants.some(
          (grant) =>
            grant.runId === runId &&
            Number(grant.bindingGeneration) === Number(fact.runBindingGeneration) &&
            grant.runnerId === fact.runnerId &&
            grant.runnerBootId === fact.runnerBootId,
        )
      )
        return "grant";
      const attempt = attemptByRun.get(runId);
      // The current attempt, under this binding once it has been dispatched at all.
      if (
        !attempt ||
        (attempt.bindingGeneration !== null &&
          Number(attempt.bindingGeneration) !== Number(fact.runBindingGeneration))
      )
        return "attempt";
      return null;
    };
    return {
      state: session.state,
      tabs: tabs.map((row) => ({ tabId: row.id, generation: Number(row.generation) })),
      closed: closed.map((row) => row.id),
      bindings: attachments.map(({ agentBindingId }) => {
        const runId = bindingRunId(agentBindingId);
        if (!runId) return { bindingId: agentBindingId, run: null };
        const refused = refusal(runId);
        const fact = factsByRun.get(runId);
        return {
          bindingId: agentBindingId,
          run: {
            runId,
            attempt: refused ? null : (attemptByRun.get(runId)?.id ?? null),
            bindingGeneration:
              refused || !fact?.runBindingGeneration ? null : Number(fact.runBindingGeneration),
            refusal: refused,
          },
        };
      }),
    };
  });
}

export async function countBrowserSessionAttachments(
  database: Kysely<DatabaseSchema>,
  sessionId: BrowserSessionId,
): Promise<number> {
  const row = await database
    .selectFrom("browserSessionAttachments")
    .select(({ fn }) => fn.countAll<string>().as("count"))
    .where("sessionId", "=", sessionId)
    .executeTakeFirstOrThrow(databaseOperationOptions());
  return Number(row.count);
}

export async function findActiveBrowserSessionForPerson(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
): Promise<BrowserSessionRecord | null> {
  await assertPersonalOwner(database, ownerId);
  const row = await database
    .selectFrom("browserSessions")
    .select([
      "createdAt",
      "runnerId",
      "id",
      "origin",
      "opener",
      "placementKey",
      "profileId",
      "runtimeId",
      "state",
      "updatedAt",
    ])
    .where("origin", "=", "person")
    .where("state", "in", ["starting", "ready", "closing"])
    .orderBy("createdAt", "desc")
    .executeTakeFirst(databaseOperationOptions());
  return row ?? null;
}

/** A binding's active sessions, most recently attached first. */
export async function listActiveBrowserSessionsForAgentBinding(
  database: Kysely<DatabaseSchema>,
  agentBindingId: string,
): Promise<readonly BrowserSessionRecord[]> {
  return database
    .selectFrom("browserSessionAttachments")
    .innerJoin("browserSessions", "browserSessions.id", "browserSessionAttachments.sessionId")
    .select([
      "browserSessions.createdAt",
      "browserSessions.runnerId",
      "browserSessions.id",
      "browserSessions.origin",
      "browserSessions.opener",
      "browserSessions.placementKey",
      "browserSessions.profileId",
      "browserSessions.runtimeId",
      "browserSessions.state",
      "browserSessions.updatedAt",
    ])
    .where("browserSessionAttachments.agentBindingId", "=", agentBindingId)
    .where("browserSessions.state", "in", ["starting", "ready", "closing"])
    .orderBy("browserSessionAttachments.updatedAt", "desc")
    .orderBy("browserSessionAttachments.sessionId", "desc")
    .execute(databaseOperationOptions());
}

export async function listBrowserSessionAttachmentBindings(
  database: Kysely<DatabaseSchema>,
  sessionId: BrowserSessionId,
): Promise<readonly string[]> {
  const rows = await database
    .selectFrom("browserSessionAttachments")
    .select("agentBindingId")
    .where("sessionId", "=", sessionId)
    .execute(databaseOperationOptions());
  return rows.map(({ agentBindingId }) => agentBindingId);
}

export async function listAttachedRunIdsForBrowserSessions(
  database: Kysely<DatabaseSchema>,
  sessionIds: readonly BrowserSessionId[],
): Promise<ReadonlyMap<BrowserSessionId, readonly RunId[]>> {
  if (sessionIds.length === 0) return new Map();
  // Each session's most recent Runs only, however many attachments linger.
  const ranked = database
    .selectFrom("browserSessionAttachments")
    .select([
      "sessionId",
      "agentBindingId",
      sql<number>`row_number() over (partition by ${sql.ref("sessionId")} order by ${sql.ref("createdAt")} desc)`.as(
        "recency",
      ),
    ])
    .where("sessionId", "in", sessionIds)
    .where("agentBindingId", "like", "run:%");
  const rows = await database
    .selectFrom(ranked.as("ranked"))
    .select(["ranked.sessionId", "ranked.agentBindingId"])
    .where("ranked.recency", "<=", browserSessionMaxAttachedRuns)
    .orderBy("ranked.recency")
    .execute(databaseOperationOptions());
  const attached = new Map<BrowserSessionId, RunId[]>();
  for (const row of rows) {
    const runId = RunIdSchema.safeParse(row.agentBindingId.slice("run:".length));
    if (!runId.success) continue;
    attached.set(row.sessionId, [...(attached.get(row.sessionId) ?? []), runId.data]);
  }
  return attached;
}

/** The Run behind an agent binding, or null for a Trigger, watch or malformed binding. */
function bindingRunId(agentBindingId: string): RunId | null {
  if (!agentBindingId.startsWith("run:")) return null;
  const parsed = RunIdSchema.safeParse(agentBindingId.slice("run:".length));
  return parsed.success ? parsed.data : null;
}

export async function authorizedPlaceThreadIds(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  threadIds: readonly ThreadId[],
): Promise<readonly ThreadId[]> {
  if (threadIds.length === 0) return [];
  const rows = await database
    .selectFrom("threads")
    .select("threads.id")
    .where("threads.id", "in", threadIds)
    .where("threads.createdBy", "=", ownerId)
    .where("threads.removedAt", "is", null)
    .execute(databaseOperationOptions());
  return rows.map(({ id }) => id);
}

/**
 * Who acts in a place, for each binding still live there: a Run of a task (with the tasks of its
 * delegation lineage, nearest first), or a connected agent's open work, which has no task.
 */
export interface PlaceActor {
  readonly agentBindingId: string;
  readonly ownerId: UserId;
  readonly owner: WorkOwner;
  /** The acting Run; null for an agent working directly. */
  readonly runId: RunId | null;
  readonly generation: number;
  /** The tasks the work is in, the owner's first; empty for an agent. */
  readonly lineageThreadIds: readonly ThreadId[];
}

export async function resolvePlaceActors(
  database: Kysely<DatabaseSchema>,
  input: { readonly agentBindingIds: readonly string[]; readonly ownerIds: readonly UserId[] },
): Promise<readonly PlaceActor[]> {
  if (!input.ownerIds.length) return [];
  const runIds = input.agentBindingIds.flatMap((binding) => {
    const id = bindingRunId(binding);
    return id ? [id] : [];
  });
  const agentWork = input.agentBindingIds.flatMap((binding) => {
    const work = parseAgentWorkBinding(binding);
    return work ? [work] : [];
  });
  const lineage = runIds.length
    ? await sql<{
        runId: RunId;
        threadId: ThreadId;
        ownerId: UserId;
        generation: number;
        lineageThreadIds: ThreadId[];
      }>`
    with recursive lineage as (
      select r.id as run_id, r.thread_id, r.assignment_id, r.binding_generation as generation,
        0 as depth, array[]::text[] as path
      from runs r where r.id in (${sql.join(runIds)})
        and r.status in (${sql.join(nonTerminalRunStatuses)}) and r.binding_generation is not null
        and not exists (select 1 from grants g where g.run_id = r.id and g.binding_generation = r.binding_generation and g.status = 'revoked')
      union all
      select l.run_id, d.parent_thread_id, d.parent_assignment_id, l.generation, l.depth + 1, l.path || d.id::text
      from lineage l join delegations d on d.id = l.assignment_id
      where l.depth < 64 and not d.id::text = any(l.path)
    )
    select distinct on (l.run_id) l.run_id, l.thread_id, t.created_by as owner_id, l.generation,
      array(select l2.thread_id from lineage l2 where l2.run_id = l.run_id order by l2.depth) as lineage_thread_ids
    from lineage l join threads t on t.id = l.thread_id
    join personal_settings p on p.owner_id = t.created_by join users u on u.id = p.owner_id and u.disabled_at is null
    where (${sidebarTaskSql("t")} or t.purpose = 'voice') and t.created_by in (${sql.join(input.ownerIds)}) order by l.run_id, l.depth
  `.execute(database, databaseOperationOptions())
    : { rows: [] };
  const agents = agentWork.length
    ? await database
        .selectFrom("agentWork")
        .innerJoin("users", "users.id", "agentWork.userId")
        .select(["agentWork.connectionId", "agentWork.userId", "agentWork.generation"])
        .where(
          "agentWork.connectionId",
          "in",
          agentWork.map((work) => work.connectionId),
        )
        // Open work: Stop, Disconnect, narrowing and idling each close it.
        .where("agentWork.activeAt", "is not", null)
        .where("agentWork.userId", "in", input.ownerIds)
        .where("users.disabledAt", "is", null)
        .execute(databaseOperationOptions())
    : [];
  return [
    ...lineage.rows.map((row): PlaceActor => ({
      agentBindingId: `run:${row.runId}`,
      ownerId: row.ownerId,
      owner: { kind: "task", threadId: row.threadId },
      runId: row.runId,
      generation: row.generation,
      lineageThreadIds: row.lineageThreadIds,
    })),
    ...agents.flatMap((row): PlaceActor[] =>
      agentWork.some(
        (work) => work.connectionId === row.connectionId && work.generation === row.generation,
      )
        ? [
            {
              agentBindingId: agentWorkBinding(row.connectionId, row.generation),
              ownerId: row.userId,
              owner: { kind: "agent", connectionId: row.connectionId },
              runId: null,
              generation: row.generation,
              lineageThreadIds: [],
            },
          ]
        : [],
    ),
  ];
}

export async function resolvePlaceActor(
  database: Kysely<DatabaseSchema>,
  input: { readonly agentBindingId: string; readonly ownerId: UserId },
) {
  return (
    (
      await resolvePlaceActors(database, {
        agentBindingIds: [input.agentBindingId],
        ownerIds: [input.ownerId],
      })
    )[0] ?? null
  );
}

/** A historical page counts as held only while that exact Run is still attached and live. */
export async function listBrowserPlaceHoldings(
  database: Kysely<DatabaseSchema>,
  sessionId: BrowserSessionId,
) {
  return database
    .selectFrom("browserSessionAttachments as a")
    .innerJoin("runs as r", (join) => join.on(sql<boolean>`a.agent_binding_id = 'run:' || r.id`))
    .innerJoin("browserSessionUses as u", (join) =>
      join.onRef("u.runId", "=", "r.id").onRef("u.sessionId", "=", "a.sessionId"),
    )
    .select(["a.agentBindingId", "a.ownerId", "u.tabId", "u.lastUsedAt"])
    .where("a.sessionId", "=", sessionId)
    .where("r.status", "in", nonTerminalRunStatuses)
    .where("u.tabId", "is not", null)
    .distinct()
    .execute(databaseOperationOptions());
}

/**
 * Records that a binding holds a session now; true when it did not already.
 *
 * A Run's binding holds a session only while the Run is active. The Run's row
 * is read under a share lock, so the check and the write are one step against
 * the Run's end: an attachment can never be written after the end that would
 * detach it, however long the caller waited before asking.
 */
export async function attachBrowserSession(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly agentBindingId: string;
    readonly ownerId: UserId;
    readonly sessionId: BrowserSessionId;
    readonly pool?: BrowserPoolTargetIdentity;
  },
): Promise<boolean> {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    if (input.pool) await requireBrowserPoolAdmission(transaction, input.pool.runnerId, input.pool);
    const session = await getBrowserSessionForOwner(transaction, input.sessionId, input.ownerId);
    if (
      input.pool &&
      (session?.state !== "ready" ||
        session.runnerId !== input.pool.runnerId ||
        session.runtimeId !== input.pool.runtimeId)
    )
      throw new BrowserPoolAdmissionClosed();
    if (!session) return false;
    if (session?.profileId) {
      await lockBrowserProfile(transaction, session.profileId);
      await requireNoBrowserStandardCdpLease(transaction, session.profileId, input.agentBindingId);
    }
    if (input.agentBindingId.startsWith("run:")) {
      const runId = bindingRunId(input.agentBindingId);
      const run = runId
        ? await transaction
            .selectFrom("runs")
            .select("status")
            .where("id", "=", runId)
            .forShare()
            .executeTakeFirst(databaseOperationOptions())
        : undefined;
      if (!run || !(nonTerminalRunStatuses as readonly string[]).includes(run.status)) {
        return false;
      }
    }
    const row = await transaction
      .insertInto("browserSessionAttachments")
      .values({
        agentBindingId: input.agentBindingId,
        ownerId: input.ownerId,
        sessionId: input.sessionId,
      })
      .onConflict((conflict) =>
        // Recency orders a binding's sessions, so it comes from the one clock
        // the insert's default also reads.
        conflict.columns(["agentBindingId", "sessionId"]).doUpdateSet({
          ownerId: input.ownerId,
          updatedAt: sql<Date>`now()`,
        }),
      )
      // An inserted row has no deleting transaction; an updated one does.
      .returning(sql<boolean>`(xmax = 0)`.as("created"))
      .executeTakeFirstOrThrow(databaseOperationOptions());
    if (row.created) mutation.bumpResource("browser-placement");
    return row.created;
  });
}

/** What a page showed when it was used: its title and its site (origin). */
export interface BrowserUsePage {
  readonly title: string;
  readonly site: string;
}

/** Whose visible browser usage changed: a task, or an agent working directly. */
export interface BrowserUsageCredit {
  readonly owner: WorkOwner;
  /**
   * The catalog's conversation list changed: a first use, or a revisit that
   * changes its recency order (including re-entering the bounded list).
   */
  readonly joined: boolean;
  /** Sessions whose catalog changed; their viewers can span the task owner. */
  readonly catalogSessionIds?: readonly BrowserSessionId[];
}

/** One use as it is written: who used which session, by which Run and page. */
interface BrowserSessionUseWrite {
  readonly sessionId: BrowserSessionId;
  readonly owner: WorkOwner;
  readonly runId: RunId | null;
  readonly tabId: string | null;
  readonly page: BrowserUsePage | null;
}

/**
 * Records, durably, that a Run or an agent used a session and which page. A Run credits its own
 * conversation and every conversation in its Assignment lineage at the time of use, whether or
 * not the Run is still active: a use that happened stays true after the Run ends. An agent working
 * directly credits itself. Returns the owners whose visible usage changed; timestamp-only repeats
 * at the head of the projection stay silent.
 */
export async function recordAgentBrowserUse(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly agentBindingId: string;
    readonly ownerId: UserId;
    readonly sessionId: BrowserSessionId;
    readonly tabId: string | null;
    readonly page: BrowserUsePage | null;
  },
): Promise<readonly BrowserUsageCredit[]> {
  const agentWork = parseAgentWorkBinding(input.agentBindingId);
  if (agentWork)
    return commitPersonalMutation(database, async (transaction) => {
      if (!(await ownAgentConnection(transaction, input.ownerId, agentWork.connectionId)))
        return [];
      return credits(
        await writeBrowserSessionUses(transaction, [
          {
            page: input.page,
            runId: null,
            sessionId: input.sessionId,
            tabId: input.tabId,
            owner: { kind: "agent", connectionId: agentWork.connectionId },
          },
        ]),
      );
    });
  const runId = bindingRunId(input.agentBindingId);
  if (!runId) return [];
  return commitPersonalMutation(database, async (transaction) => {
    const run = await transaction
      .selectFrom("runs")
      .select(["id", "threadId", "assignmentId"])
      .where("id", "=", runId)
      .where("requestedBy", "=", input.ownerId)
      .executeTakeFirst(databaseOperationOptions());
    if (!run) return [];
    const ancestors = run.assignmentId
      ? await sql<{ threadId: ThreadId }>`
          with recursive lineage as (
            select id, parent_thread_id, parent_assignment_id, array[id] as path
            from delegations where id = ${run.assignmentId}
            union all
            select parent.id, parent.parent_thread_id, parent.parent_assignment_id, lineage.path || parent.id
            from delegations parent join lineage on parent.id = lineage.parent_assignment_id
            where not parent.id = any(lineage.path)
          ) select distinct parent_thread_id as thread_id from lineage
        `.execute(transaction, databaseOperationOptions())
      : { rows: [] };
    const threadIds = new Set([run.threadId, ...ancestors.rows.map((row) => row.threadId)]);
    return credits(
      await writeBrowserSessionUses(
        transaction,
        [...threadIds].map((threadId) => ({
          page: input.page,
          runId: run.id,
          sessionId: input.sessionId,
          tabId: input.tabId,
          owner: { kind: "task", threadId },
        })),
      ),
    );
  });
}

/** The owners a write credited, in owner key order. */
function credits(gained: ReadonlyMap<WorkOwnerKey, BrowserUsageCredit>) {
  return [...gained].sort(([left], [right]) => (left < right ? -1 : 1)).map(([, credit]) => credit);
}

/** Whether the connection is the person's own. */
async function ownAgentConnection(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  connectionId: AgentConnectionId,
) {
  return !!(await database
    .selectFrom("agentConnections")
    .select("id")
    .where("id", "=", connectionId)
    .where("userId", "=", ownerId)
    .executeTakeFirst(databaseOperationOptions()));
}

/**
 * The row key of one use. Its identity — session, conversation, Run and page —
 * is what the unique constraint decides on; the key only has to differ
 * whenever the identity does, whatever a page's id says.
 */
function browserSessionUseId(identity: {
  readonly sessionId: BrowserSessionId;
  readonly owner: WorkOwner;
  readonly runId: RunId | null;
  readonly tabId: string | null;
}): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        identity.sessionId,
        workOwnerKey(identity.owner),
        identity.runId,
        identity.tabId,
      ]),
      "utf8",
    )
    .digest("base64url");
  return `bsu_${digest}`;
}

/**
 * Writes uses, each with its conversation's membership in the session: the
 * row with no Run and no page, which records no page of its own, so a later
 * use that saw none never makes an older page look like the latest one.
 * Rows are written in ascending key order, as every writer of them does.
 * Returns the conversations whose page projection changed, and whether the
 * catalog's conversation list changed too.
 */
async function writeBrowserSessionUses(
  database: Kysely<DatabaseSchema>,
  uses: readonly BrowserSessionUseWrite[],
): Promise<ReadonlyMap<WorkOwnerKey, BrowserUsageCredit>> {
  if (uses.length === 0) return new Map();
  // Included pages are written after message authority locks, so serialize
  // usage here without acquiring the earlier Browser Session lifecycle lock.
  for (const sessionId of [...new Set(uses.map((use) => use.sessionId))].sort()) {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`browser-session-use:${sessionId}`}, 0))`.execute(
      database,
      databaseOperationOptions(),
    );
  }
  const projectionKey = (use: BrowserSessionUseWrite) =>
    browserSessionUseId({ ...use, tabId: null });
  const projections = new Map(uses.map((use) => [projectionKey(use), use]));
  const readProjections = async () =>
    new Map(
      await Promise.all(
        [...projections].map(
          async ([key, use]) => [key, await browserSessionUseProjection(database, use)] as const,
        ),
      ),
    );
  const before = await readProjections();
  const membership = (use: BrowserSessionUseWrite): BrowserSessionUseWrite => ({
    ...use,
    page: null,
    runId: null,
    tabId: null,
  });
  const rows = new Map<string, BrowserSessionUseWrite>();
  for (const use of uses) {
    const membershipId = browserSessionUseId(membership(use));
    if (!rows.has(membershipId)) rows.set(membershipId, membership(use));
    rows.set(browserSessionUseId(use), use);
  }
  const created = new Set<string>();
  for (const [id, row] of [...rows].sort(([left], [right]) => (left < right ? -1 : 1))) {
    if (await upsertBrowserSessionUseRow(database, id, row)) created.add(id);
  }
  const after = await readProjections();
  const gained = new Map<WorkOwnerKey, BrowserUsageCredit>();
  for (const use of uses) {
    const previous = before.get(projectionKey(use))!;
    const current = after.get(projectionKey(use))!;
    const joined = previous.catalog !== current.catalog;
    if (!joined && !created.has(browserSessionUseId(use)) && previous.usage === current.usage)
      continue;
    const key = workOwnerKey(use.owner);
    const prior = gained.get(key);
    const catalogSessionIds = [
      ...new Set([...(prior?.catalogSessionIds ?? []), ...(joined ? [use.sessionId] : [])]),
    ];
    gained.set(key, {
      owner: use.owner,
      joined: joined || prior?.joined === true,
      ...(catalogSessionIds.length > 0 ? { catalogSessionIds } : {}),
    });
  }
  return gained;
}

/** Compare visible identities, order and labels; timestamps alone do not invalidate a client. */
async function browserSessionUseProjection(
  database: Kysely<DatabaseSchema>,
  use: BrowserSessionUseWrite,
): Promise<{ readonly catalog: string; readonly usage: string }> {
  const conversation = database
    .selectFrom("browserSessionUses")
    .where("sessionId", "=", use.sessionId)
    .where((eb) =>
      use.owner.kind === "task"
        ? eb("threadId", "=", use.owner.threadId)
        : eb("connectionId", "=", use.owner.connectionId),
    );
  const [pages, latest, catalog] = await Promise.all([
    conversation
      .select(["tabId", "pageTitle", "pageSite"])
      .where("runId", use.runId === null ? "is" : "=", use.runId)
      .$if(use.runId === null, (query) => query.where("tabId", "is not", null))
      .orderBy(sql`(tab_id is not null)`, "desc")
      .orderBy("lastUsedAt", "desc")
      .orderBy("id", "desc")
      .limit(browserUsageTabsPerRun)
      .execute(databaseOperationOptions()),
    conversation
      .select(["pageTitle", "pageSite"])
      .where("pageSite", "is not", null)
      .orderBy("lastUsedAt", "desc")
      .orderBy("id", "desc")
      .executeTakeFirst(databaseOperationOptions()),
    // Keep the order before the viewer-specific membership filter: any move
    // can change a viewer's latest sixteen, even below the global sixteenth.
    database
      .selectFrom("browserSessionUses")
      .select(["threadId", "connectionId"])
      .where("sessionId", "=", use.sessionId)
      .where("runId", "is", null)
      .where("tabId", "is", null)
      .orderBy("lastUsedAt", "desc")
      .orderBy("threadId")
      .orderBy("connectionId")
      .execute(databaseOperationOptions()),
  ]);
  const hasPages = pages.some((page) => page.tabId !== null);
  return {
    catalog: JSON.stringify(catalog),
    usage: JSON.stringify([
      latest ?? null,
      pages.filter((page) => !hasPages || page.tabId !== null),
    ]),
  };
}

async function upsertBrowserSessionUseRow(
  database: Kysely<DatabaseSchema>,
  id: string,
  input: BrowserSessionUseWrite,
): Promise<boolean> {
  const pageTitle = input.page ? outsideName(input.page.title, 256) : null;
  const pageSite = input.page ? input.page.site.slice(0, 2048) : null;
  const row = await database
    .insertInto("browserSessionUses")
    .values({
      id,
      pageSite,
      pageTitle,
      runId: input.runId,
      sessionId: input.sessionId,
      tabId: input.tabId,
      threadId: input.owner.kind === "task" ? input.owner.threadId : null,
      connectionId: input.owner.kind === "agent" ? input.owner.connectionId : null,
    })
    .onConflict((conflict) =>
      conflict.constraint("browser_session_uses_identity").doUpdateSet({
        lastUsedAt: sql<Date>`now()`,
        // A use that saw no page keeps what an earlier use of it saw.
        pageSite: sql<string | null>`coalesce(excluded.page_site, browser_session_uses.page_site)`,
        pageTitle: sql<
          string | null
        >`coalesce(excluded.page_title, browser_session_uses.page_title)`,
      }),
    )
    .returning(sql<boolean>`(xmax = 0)`.as("created"))
    .executeTakeFirstOrThrow(databaseOperationOptions());
  return row.created;
}

/**
 * Records that a person brought a browser into a task or to an agent: they opened it there (no
 * page), or included one of its pages in a message. The task or agent must be the person's own,
 * and the person able to see the session. Returns the owner when its visible usage changes.
 */
export async function recordBrowserSessionUse(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly sessionId: BrowserSessionId;
    readonly owner: WorkOwner;
    readonly ownerId: UserId;
    readonly tabId?: string | null;
    readonly page?: BrowserUsePage | null;
  },
): Promise<readonly BrowserUsageCredit[]> {
  return commitPersonalMutation(database, async (transaction) => {
    const owned =
      input.owner.kind === "task"
        ? !!(await personBrowserThread(transaction, {
            ownerId: input.ownerId,
            threadId: input.owner.threadId,
          }))
        : await ownAgentConnection(transaction, input.ownerId, input.owner.connectionId);
    if (!owned || !(await getBrowserSessionForOwner(transaction, input.sessionId, input.ownerId)))
      throw new OpensteerError({ code: "not_found", message: "Browser conversation not found." });
    return credits(
      await writeBrowserSessionUses(transaction, [
        {
          page: input.page ?? null,
          runId: null,
          sessionId: input.sessionId,
          tabId: input.tabId ?? null,
          owner: input.owner,
        },
      ]),
    );
  });
}

/** The task owner, when the person is an active member of it. */
async function personBrowserThread(
  database: Kysely<DatabaseSchema>,
  input: { readonly ownerId: UserId; readonly threadId: ThreadId },
): Promise<ThreadId | null> {
  const thread = await database
    .selectFrom("threads")
    .select("threads.id")
    .where("threads.id", "=", input.threadId)
    .where("threads.createdBy", "=", input.ownerId)
    .executeTakeFirst(databaseOperationOptions());
  return thread?.id ?? null;
}

/**
 * The owner's session a page included in a message is in: the one it names or, named by its tab
 * alone, the one the tab is bound to. Null for a page no session holds, such as one a phone shows
 * by itself, and for one that is not the owner's.
 */
export async function includedPageSession(
  database: Kysely<DatabaseSchema>,
  page: Pick<BrowserPageContentPart, "sessionId" | "tabId">,
  ownerId: UserId,
): Promise<BrowserSessionRecord | null> {
  if (page.sessionId !== noBrowserSessionId)
    return getBrowserSessionForOwner(database, page.sessionId, ownerId);
  const tab = await database
    .selectFrom("personalTabs")
    .select("pageBinding")
    .where("ownerId", "=", ownerId)
    .where("id", "=", page.tabId)
    .where("kind", "=", "page")
    .where("closedAt", "is", null)
    .executeTakeFirst(databaseOperationOptions());
  return tab?.pageBinding
    ? getBrowserSessionForOwner(database, tab.pageBinding.sessionId, ownerId)
    : null;
}

/**
 * The profile of each of these that is a page tab, open or closed: null for Guest. One whose
 * profile is no longer the person's to browse in is left out, as is one of another `ownerId`.
 */
export async function pageTabProfiles(
  database: Kysely<DatabaseSchema>,
  tabIds: readonly TabId[],
  ownerId?: UserId,
): Promise<ReadonlyMap<string, BrowserProfileId | null>> {
  if (tabIds.length === 0) return new Map();
  const rows = await database
    .selectFrom("personalTabs")
    .leftJoin("browserProfiles", "browserProfiles.id", "personalTabs.profileId")
    .select(["personalTabs.id", "personalTabs.profileId"])
    .where("personalTabs.kind", "=", "page")
    .where("personalTabs.id", "in", [...new Set(tabIds)])
    .$if(ownerId !== undefined, (query) => query.where("personalTabs.ownerId", "=", ownerId!))
    .where((or) =>
      or.or([
        or("personalTabs.profileId", "is", null),
        or.and([
          or("browserProfiles.archivedAt", "is", null),
          or("browserProfiles.purpose", "=", "person"),
        ]),
      ]),
    )
    .execute(databaseOperationOptions());
  return new Map(rows.map(({ id, profileId }) => [id, profileId]));
}

/**
 * Credits a conversation with the pages a person included in a message, in
 * the transaction that keeps the message, so the message never exists without
 * its pages counting as used there. A page of a session the sender can no
 * longer see refuses the message; one named by its tab alone credits nothing.
 */
export async function recordIncludedBrowserPages(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly content: readonly ContentPart[];
    readonly ownerId: UserId;
    readonly threadId: ThreadId;
  },
): Promise<readonly BrowserUsageCredit[]> {
  const pages = input.content.flatMap((part) =>
    part.type === "browser-page" && part.sessionId !== noBrowserSessionId ? [part] : [],
  );
  if (pages.length === 0) return [];
  const threadId = await personBrowserThread(transaction, input);
  if (!threadId) throw new OpensteerError({ code: "not_found", message: "Task not found" });
  for (const page of pages) {
    if (await getBrowserSessionForOwner(transaction, page.sessionId, input.ownerId)) continue;
    throw new OpensteerError({
      code: "forbidden",
      message: `This message includes the browser page "${page.title || browserPageSite(page.url)}", which you can no longer see. Remove the page and send the message again.`,
    });
  }
  return credits(
    await writeBrowserSessionUses(
      transaction,
      pages.map((page) => ({
        page: { site: browserPageSite(page.url), title: page.title },
        runId: null,
        sessionId: page.sessionId,
        tabId: page.tabId,
        owner: { kind: "task", threadId: input.threadId },
      })),
    ),
  );
}

/**
 * Who may see one Browser Session now, by the rule the catalog reads it with:
 * a profile's owner sees its sessions, and a fresh session is seen by the
 * active members of the task. Null when the session does not exist.
 */
export async function listBrowserSessionViewers(
  database: Kysely<DatabaseSchema>,
  sessionId: BrowserSessionId,
) {
  const session = await database
    .selectFrom("browserSessions")
    .select("id")
    .where("id", "=", sessionId)
    .executeTakeFirst(databaseOperationOptions());
  if (!session) return null;
  const owner = await database
    .selectFrom("personalSettings")
    .innerJoin("users", "users.id", "personalSettings.ownerId")
    .select("personalSettings.ownerId")
    .where("users.disabledAt", "is", null)
    .executeTakeFirst(databaseOperationOptions());
  return { userIds: owner ? [owner.ownerId] : [] };
}

export async function detachBrowserSessionAttachments(
  database: Kysely<DatabaseSchema>,
  agentBindingId: string,
  sessionId?: BrowserSessionId,
): Promise<readonly BrowserSessionId[]> {
  return commitPersonalMutation(database, async (tx, mutation) => {
    await tx
      .selectFrom("browserSessionAttachments")
      .select("sessionId")
      .where("agentBindingId", "=", agentBindingId)
      .$if(sessionId !== undefined, (q) => q.where("sessionId", "=", sessionId!))
      .orderBy("sessionId")
      .orderBy("agentBindingId")
      // FOR UPDATE: Deletes the attachments for this agent binding.
      .forUpdate()
      .execute(databaseOperationOptions());
    const detached = await tx
      .deleteFrom("browserSessionAttachments")
      .where("agentBindingId", "=", agentBindingId)
      .$if(sessionId !== undefined, (q) => q.where("sessionId", "=", sessionId!))
      .returning("sessionId")
      .execute(databaseOperationOptions());
    if (detached.length) mutation.bumpResource("browser-placement");
    return detached.map((row) => row.sessionId);
  });
}

export async function findBrowserSessionHoldingProfilePlacement(
  database: Kysely<DatabaseSchema>,
  profileId: BrowserProfileId,
): Promise<BrowserSessionRecord | null> {
  const row = await database
    .selectFrom("browserSessions")
    .select([
      "createdAt",
      "runnerId",
      "id",
      "origin",
      "opener",
      "placementKey",
      "profileId",
      "runtimeId",
      "state",
      "updatedAt",
    ])
    .where("profileId", "=", profileId)
    .where("state", "in", ["starting", "ready", "closing"])
    .orderBy("createdAt", "desc")
    .executeTakeFirst(databaseOperationOptions());
  return row ?? null;
}

export async function getBrowserSessionForOwner(
  database: Kysely<DatabaseSchema>,
  sessionId: BrowserSessionId,
  ownerId: UserId,
  options?: { readonly forAgent?: boolean },
): Promise<BrowserSessionRecord | null> {
  const row = await database
    .selectFrom("browserSessions")
    .leftJoin("browserProfiles", "browserProfiles.id", "browserSessions.profileId")
    .select([
      "browserSessions.createdAt",
      "browserSessions.runnerId",
      "browserSessions.id",
      "browserSessions.origin",
      "browserSessions.opener",
      "browserSessions.placementKey",
      "browserSessions.profileId",
      "browserSessions.runtimeId",
      "browserSessions.state",
      "browserSessions.updatedAt",
    ])
    .where("browserSessions.id", "=", sessionId)
    .where((expression) => ownedBrowserSession(expression, ownerId, options?.forAgent))
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("runners")
          .select("runners.id")
          .whereRef("runners.id", "=", "browserSessions.runnerId")
          .where("runners.revokedAt", "is", null)
          .where((owner) =>
            owner.or([
              owner.and([
                owner("runners.ownerKind", "=", "user"),
                owner("runners.ownerUserId", "=", ownerId),
              ]),
              owner.and([
                owner("runners.ownerKind", "=", "deployment"),
                owner("runners.kind", "=", "main"),
              ]),
            ]),
          ),
      ),
    )
    .executeTakeFirst(databaseOperationOptions());
  return row ?? null;
}

export async function listBrowserSessions(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  options?: {
    readonly forAgent?: boolean;
    readonly pooled?: boolean;
    readonly ready?: { readonly runnerId: RunnerId; readonly profileId: BrowserProfileId | null };
  },
): Promise<readonly BrowserSessionRecord[]> {
  if (!options?.pooled) {
    let query = database
      .selectFrom("browserSessions")
      .leftJoin("browserProfiles", "browserProfiles.id", "browserSessions.profileId")
      .select([
        "browserSessions.createdAt",
        "browserSessions.runnerId",
        "browserSessions.id",
        "browserSessions.origin",
        "browserSessions.opener",
        "browserSessions.placementKey",
        "browserSessions.profileId",
        "browserSessions.runtimeId",
        "browserSessions.state",
        "browserSessions.updatedAt",
      ])
      .where((expression) => ownedBrowserSession(expression, ownerId, options?.forAgent));
    if (options?.ready) {
      const { runnerId, profileId } = options.ready;
      query = query
        .where("browserSessions.state", "=", "ready")
        .where("browserSessions.runnerId", "=", runnerId)
        .where("browserSessions.profileId", profileId === null ? "is" : "=", profileId);
    }
    return query
      .orderBy(
        sql<number>`case when ${sql.ref("browserSessions.state")} in ('starting', 'ready', 'closing') then 0 else 1 end`,
      )
      .orderBy("browserSessions.createdAt", "desc")
      .execute(databaseOperationOptions());
  }
  const rows = await database
    .selectFrom("browserSessions")
    .leftJoin("browserProfiles", "browserProfiles.id", "browserSessions.profileId")
    .leftJoin("browserPoolSessions", "browserPoolSessions.sessionId", "browserSessions.id")
    .select([
      "browserSessions.createdAt",
      "browserSessions.runnerId",
      "browserSessions.id",
      "browserSessions.origin",
      "browserSessions.opener",
      "browserSessions.placementKey",
      "browserSessions.profileId",
      "browserSessions.runtimeId",
      "browserSessions.state",
      "browserSessions.updatedAt",
      sql<boolean>`(
        ${sql.ref("browserSessions.state")} = 'closing'
        and ${sql.ref("browserPoolSessions.sessionId")} is not null
        and not exists (
          select 1 from browser_pool_slots slot
          where slot.runner_id = ${sql.ref("browserPoolSessions.runnerId")}
            and slot.slot_id = ${sql.ref("browserPoolSessions.slotId")}
            and slot.term = ${sql.ref("browserPoolSessions.term")}
        )
      )`.as("closeUnconfirmed"),
    ])
    .where((expression) => ownedBrowserSession(expression, ownerId, options?.forAgent))
    .where("browserPoolSessions.dismissedAt", "is", null)
    .orderBy(
      sql<number>`case
        when ${sql.ref("browserSessions.state")} in ('starting', 'ready') then 0
        when ${sql.ref("browserSessions.state")} = 'closing'
          and (
            ${sql.ref("browserPoolSessions.sessionId")} is null
            or exists (
              select 1 from browser_pool_slots slot
              where slot.runner_id = ${sql.ref("browserPoolSessions.runnerId")}
                and slot.slot_id = ${sql.ref("browserPoolSessions.slotId")}
                and slot.term = ${sql.ref("browserPoolSessions.term")}
            )
          ) then 0
        else 1
      end`,
    )
    .orderBy("browserSessions.createdAt", "desc")
    .execute(databaseOperationOptions());
  return rows.map(({ closeUnconfirmed, ...row }) =>
    closeUnconfirmed ? { ...row, closeUnconfirmed: true as const } : row,
  );
}

/**
 * The conversations using each session that the reader can open — they are an
 * active member of the task — at most `browserSessionMaxThreads` per
 * session, most recently active first. A conversation uses a session from its
 * first use of it; its membership row moves with every later one.
 */
export async function listBrowserSessionThreads(
  database: Kysely<DatabaseSchema>,
  input: { readonly ownerId: UserId; readonly sessionIds: readonly BrowserSessionId[] },
): Promise<ReadonlyMap<BrowserSessionId, readonly ThreadId[]>> {
  if (input.sessionIds.length === 0) return new Map();
  const ranked = database
    .selectFrom("browserSessionUses")
    .innerJoin("threads", "threads.id", "browserSessionUses.threadId")
    .select([
      "browserSessionUses.sessionId",
      "threads.id as threadId",
      sql<number>`row_number() over (partition by browser_session_uses.session_id order by browser_session_uses.last_used_at desc, browser_session_uses.thread_id)`.as(
        "recency",
      ),
    ])
    .where("browserSessionUses.sessionId", "in", input.sessionIds)
    .where("browserSessionUses.runId", "is", null)
    .where("browserSessionUses.tabId", "is", null)
    .where("threads.createdBy", "=", input.ownerId);
  const rows = await database
    .selectFrom(ranked.as("ranked"))
    .select(["ranked.sessionId", "ranked.threadId"])
    .where("ranked.recency", "<=", browserSessionMaxThreads)
    .orderBy("ranked.sessionId")
    .orderBy("ranked.recency")
    .execute(databaseOperationOptions());
  const threads = new Map<BrowserSessionId, ThreadId[]>();
  for (const row of rows) {
    threads.set(row.sessionId, [...(threads.get(row.sessionId) ?? []), row.threadId]);
  }
  return threads;
}

/**
 * One conversation's browser use, within its most recently used sessions: per
 * session, its membership (no Run, no page), the latest pages people included,
 * and for each requested Run the latest distinct pages it used — or, for a Run
 * that never chose a page, its use of the session. Each Run and the people
 * keep at most `browserUsageTabsPerRun` pages per session.
 */
export async function getThreadBrowserUsage(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly ownerId: UserId;
    readonly threadId: ThreadId;
    readonly runIds: readonly RunId[];
  },
): Promise<readonly BrowserSessionUsageProjection[]> {
  if (input.runIds.length > browserUsageRunBatchSize) {
    throw new OpensteerError({ code: "bad_request", message: "Too many browser Run references" });
  }
  const runIds = [...new Set(input.runIds)];
  return withPersonalReadTransaction(
    database,
    async (tx) => {
      // Select the top authorized sessions with cheap recency aggregates first,
      // then enrich only those <= browserUsageSessionsPerRead sessions with their
      // latest page title/site via an index-ordered LIMIT 1 probe.
      const rows = await tx
        .with("topSessions", (qb) =>
          qb
            .selectFrom(
              tx
                .selectFrom("browserSessionUses")
                .where("browserSessionUses.threadId", "=", input.threadId)
                .select("browserSessionUses.sessionId")
                .select(({ fn }) => [
                  fn.min<Date>("browserSessionUses.firstUsedAt").as("firstUsedAt"),
                  fn.max<Date>("browserSessionUses.lastUsedAt").as("lastUsedAt"),
                ])
                .groupBy("browserSessionUses.sessionId")
                .as("threadSessions"),
            )
            .innerJoin("browserSessions", "browserSessions.id", "threadSessions.sessionId")
            .leftJoin("browserProfiles", "browserProfiles.id", "browserSessions.profileId")
            .innerJoin("threads", (join) => join.on((eb) => eb("threads.id", "=", input.threadId)))
            .where((eb) => ownedBrowserSession(eb, input.ownerId))
            .where("threads.createdBy", "=", input.ownerId)
            .select([
              "threadSessions.sessionId",
              "threadSessions.firstUsedAt",
              "threadSessions.lastUsedAt",
            ])
            .orderBy("threadSessions.lastUsedAt", "desc")
            .orderBy("threadSessions.sessionId")
            .limit(browserUsageSessionsPerRead),
        )
        .selectFrom("topSessions")
        .leftJoinLateral(
          (eb) =>
            eb
              .selectFrom("browserSessionUses")
              .select(["browserSessionUses.pageTitle", "browserSessionUses.pageSite"])
              .where("browserSessionUses.threadId", "=", input.threadId)
              .whereRef("browserSessionUses.sessionId", "=", "topSessions.sessionId")
              .where("browserSessionUses.pageSite", "is not", null)
              .orderBy("browserSessionUses.lastUsedAt", "desc")
              .orderBy("browserSessionUses.id", "desc")
              .limit(1)
              .as("latest"),
          (join) => join.onTrue(),
        )
        .select([
          "topSessions.sessionId",
          "topSessions.firstUsedAt",
          "topSessions.lastUsedAt",
          "latest.pageTitle",
          "latest.pageSite",
        ])
        .orderBy("topSessions.sessionId")
        .execute(databaseOperationOptions());
      if (rows.length === 0) return [];
      const topSessionIds = rows.map((row) => row.sessionId);
      const memberships = rows.map((row) => ({
        sessionId: row.sessionId,
        threadId: input.threadId,
        runId: null as RunId | null,
        tabId: null as string | null,
        firstUsedAt: row.firstUsedAt,
        lastUsedAt: row.lastUsedAt,
        pageTitle: row.pageTitle,
        pageSite: row.pageSite,
      }));
      interface PageUseRow {
        readonly sessionId: BrowserSessionId;
        readonly threadId: ThreadId;
        readonly runId: RunId | null;
        readonly tabId: string | null;
        readonly pageTitle: string | null;
        readonly pageSite: string | null;
        readonly firstUsedAt: Date;
        readonly lastUsedAt: Date;
      }
      const threadPagesSql = sql<PageUseRow>`
        select
          p.session_id,
          p.thread_id,
          p.run_id,
          p.tab_id,
          p.page_title,
          p.page_site,
          p.first_used_at,
          p.last_used_at
        from unnest(${topSessionIds}::text[]) as s(session_id)
        cross join lateral (
          select
            b.session_id,
            b.thread_id,
            b.run_id,
            b.tab_id,
            b.page_title,
            b.page_site,
            b.first_used_at,
            b.last_used_at
          from browser_session_uses b
          where b.thread_id = ${input.threadId}
            and b.session_id = s.session_id
            and coalesce(b.run_id, '') = ''
            and b.run_id is null
            and (b.tab_id is not null) = true
          order by b.last_used_at desc, b.id desc
          limit ${browserUsageTabsPerRun}
        ) p
      `;
      const pagesQuery =
        runIds.length > 0
          ? sql<PageUseRow>`
              ${threadPagesSql}
              union all
              select
                p.session_id,
                p.thread_id,
                p.run_id,
                p.tab_id,
                p.page_title,
                p.page_site,
                p.first_used_at,
                p.last_used_at
              from unnest(${topSessionIds}::text[]) as s(session_id)
              cross join unnest(${runIds}::text[]) as r(run_id)
              cross join lateral (
                select
                  b.session_id,
                  b.thread_id,
                  b.run_id,
                  b.tab_id,
                  b.page_title,
                  b.page_site,
                  b.first_used_at,
                  b.last_used_at
                from browser_session_uses b
                where b.thread_id = ${input.threadId}
                  and b.session_id = s.session_id
                  and coalesce(b.run_id, '') = r.run_id
                  and b.run_id = r.run_id
                order by (b.tab_id is not null) desc, b.last_used_at desc, b.id desc
                limit ${browserUsageTabsPerRun}
              ) p
            `
          : threadPagesSql;
      const rawPages = (await pagesQuery.execute(tx, databaseOperationOptions())).rows;
      const grouped = new Map<string, PageUseRow[]>();
      for (const row of rawPages) {
        const key = `${row.sessionId}\0${row.runId ?? ""}`;
        const list = grouped.get(key);
        if (list) list.push(row);
        else grouped.set(key, [row]);
      }
      const groups = [...grouped.values()].sort((left, right) => {
        const a = left[0]!;
        const b = right[0]!;
        if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1;
        if (a.runId !== b.runId) {
          if (a.runId === null) return 1;
          if (b.runId === null) return -1;
          return a.runId < b.runId ? -1 : 1;
        }
        return 0;
      });
      const pages: PageUseRow[] = [];
      for (const group of groups) {
        // A Run's use of the session stands in for its pages only when it chose none.
        const hasPages = group.some((row) => row.tabId !== null);
        for (const row of group) {
          if (row.tabId !== null || !hasPages) pages.push(row);
        }
      }
      return [...memberships, ...pages].map((row) => ({
        ...row,
        tabId: row.tabId === null ? null : BrowserSurfaceIdSchema.parse(row.tabId),
        firstUsedAt: row.firstUsedAt.toISOString(),
        lastUsedAt: row.lastUsedAt.toISOString(),
      }));
    },
    "repeatable read",
  );
}

export async function listActiveBrowserSessionsForAgent(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly ownerId: UserId;
  },
): Promise<readonly BrowserSessionWithAttachmentCountRecord[]> {
  const query = database
    .selectFrom("browserSessions")
    .leftJoin("browserProfiles", "browserProfiles.id", "browserSessions.profileId")
    .select([
      "browserSessions.createdAt",
      "browserSessions.runnerId",
      "browserSessions.id",
      "browserSessions.origin",
      "browserSessions.opener",
      "browserSessions.placementKey",
      "browserSessions.profileId",
      "browserSessions.runtimeId",
      "browserSessions.state",
      "browserSessions.updatedAt",
    ])
    .select((expression) =>
      expression
        .selectFrom("browserSessionAttachments")
        .select(({ fn }) => fn.countAll<string>().as("activeAttachmentCount"))
        .whereRef("browserSessionAttachments.sessionId", "=", "browserSessions.id")
        .as("activeAttachmentCount"),
    )
    .where((expression) => ownedBrowserSession(expression, input.ownerId))
    .where("browserSessions.state", "in", ["starting", "ready", "closing"]);
  const rows = await query
    .orderBy("browserSessions.createdAt", "desc")
    .execute(databaseOperationOptions());
  return rows.map((row) => ({
    ...row,
    activeAttachmentCount: Number(row.activeAttachmentCount),
  }));
}

export async function failActiveBrowserSessions(
  database: Kysely<DatabaseSchema>,
  placementKey?: string,
  pooledRunner?: RunnerId,
  hostedBrowserId?: string,
): Promise<{
  readonly failed: number;
}> {
  const now = new Date();
  if (placementKey === undefined) {
    await interruptPendingBrowserTabOpens(database);
  }
  let sessionIds: BrowserSessionId[] = [];
  return commitPersonalMutation(database, async (transaction, mutation) => {
    const locked = await transaction
      .selectFrom("browserSessions")
      .leftJoin("browserProfiles", "browserProfiles.id", "browserSessions.profileId")
      .select([
        "browserSessions.id",
        "browserSessions.profileId",
        "browserProfiles.archivedAt as profileArchivedAt",
      ])
      .where("browserSessions.state", "in", ["starting", "ready", "closing"])
      .$if(!!hostedBrowserId, (q) =>
        q.where("browserSessions.placementKey", "!=", "hosted:" + hostedBrowserId),
      )
      .$if(placementKey !== undefined, (query) =>
        query.where("browserSessions.placementKey", "=", placementKey!),
      )
      .$if(pooledRunner !== undefined, (query) =>
        query.where(sql<boolean>`
          not (
            -- A pooled session a Stop left closing ends only with evidence about its own target
            -- (W14): known by its own binding, whether or not a slot row exists today (mid-swap,
            -- after a release). A restart decides no outcome for it.
            browser_sessions.state = 'closing'
            and exists (
              select 1 from browser_pool_sessions own where own.session_id = browser_sessions.id
            )
          )
          and not exists (
            -- A pooled guest outlives the Home: its ready sessions are the pool's to reattach
            -- or end with their note, whatever the slot's phase, and a closing one ends only
            -- with the runtime's answer.
            select 1 from browser_pool_slots slot
            where slot.runner_id = ${pooledRunner!}
              and slot.runner_id = browser_sessions.runner_id
              and slot.runtime_id = browser_sessions.runtime_id
              and (
                browser_sessions.state = 'closing'
                or (browser_sessions.origin in ('person', 'agent')
                  and browser_sessions.state = 'ready')
              )
          )
        `),
      )
      .orderBy("browserSessions.id", "asc")
      .forNoKeyUpdate("browserSessions")
      .execute(databaseOperationOptions());
    sessionIds = locked.map(({ id }) => id);
    const lockedById = new Map(locked.map((row) => [row.id, row]));
    if (sessionIds.length === 0) return { failed: 0 };
    let transactionalUpdate = transaction
      .updateTable("browserSessions")
      .set({
        closedAt: now,
        state: "failed",
        updatedAt: now,
      })
      .where("id", "in", sessionIds)
      .where("state", "in", ["starting", "ready", "closing"]);
    if (placementKey) {
      transactionalUpdate = transactionalUpdate.where("placementKey", "=", placementKey);
    }
    const failed = await transactionalUpdate.returning("id").execute(databaseOperationOptions());
    if (failed.length > 0) {
      const failedIds = failed.map((session) => session.id);
      if (pooledRunner !== undefined) {
        // Any pooled session that already served an open tab gets its loss note if a restart
        // sweep ever fails it (for example mid-swap when no slot row exists, X6).
        const pooledFailed = await transaction
          .selectFrom("browserPoolSessions")
          .select("sessionId")
          .where("sessionId", "in", failedIds)
          .execute(databaseOperationOptions());
        if (pooledFailed.length > 0) {
          const owner = await transaction
            .selectFrom("personalSettings")
            .select("ownerId")
            .executeTakeFirst(databaseOperationOptions());
          if (owner?.ownerId) {
            const tabs = await transaction
              .selectFrom("personalTabs")
              .select(["id", sql<BrowserSessionId>`page_binding->>'sessionId'`.as("sessionId")])
              .where(
                sql<string>`page_binding->>'sessionId'`,
                "in",
                pooledFailed.map(({ sessionId }) => sessionId),
              )
              .where("closedAt", "is", null)
              .orderBy("id")
              .execute(databaseOperationOptions());
            if (tabs.length > 0) {
              const noteId = randomUUID();
              await transaction
                .insertInto("browserPoolDocumentLosses")
                .values(
                  tabs.map((tab) => ({
                    intentId: noteId,
                    runnerId: pooledRunner,
                    ownerId: owner.ownerId as UserId,
                    sessionId: tab.sessionId,
                    surfaceId: BrowserSurfaceIdSchema.parse(tab.id),
                    documentId: null,
                    reason: "home-restart",
                    typed: null,
                  })),
                )
                .onConflict((conflict) => conflict.columns(["intentId", "surfaceId"]).doNothing())
                .execute(databaseOperationOptions());
            }
          }
        }
      }
      await transaction
        .deleteFrom("browserSessionAttachments")
        .where("sessionId", "in", failedIds)
        .execute(databaseOperationOptions());
    }
    if (failed.length) {
      mutation.bumpResource("browser-placement");
      mutation.bumpResource("browser-availability");
      const notifyTabs = failed.some(({ id }) => {
        const row = lockedById.get(id);
        return !row || row.profileId === null || row.profileArchivedAt === null;
      });
      if (notifyTabs) mutation.bumpResource("tab");
    }
    return { failed: failed.length };
  });
}

/**
 * A session's state, other than `closed` (W5): a pooled session is closed only by the pool's
 * writer, with evidence about its own target (`closeBrowserPoolSessions`), and any other by
 * `closeUnpooledBrowserSession`, which refuses a pooled one in its own statement.
 */
export async function transitionBrowserSession(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly from?: readonly HostedBrowserSessionState[];
    readonly sessionId: BrowserSessionId;
    readonly state: Exclude<HostedBrowserSessionState, "closed">;
  },
): Promise<{
  readonly session: BrowserSessionRecord;
  readonly profileArchived: boolean;
}> {
  return writeBrowserSessionState(database, input, false);
}

/**
 * Closes a session that is not pooled. The update itself checks that the session belongs to no
 * pool target and that its runner has no pooled slot, so no caller closes a pooled session here,
 * whatever it believes (W1, W5). A pooled session is refused (`conflict`).
 */
export async function closeUnpooledBrowserSession(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly from?: readonly HostedBrowserSessionState[];
    readonly sessionId: BrowserSessionId;
  },
): Promise<{
  readonly session: BrowserSessionRecord;
  readonly profileArchived: boolean;
}> {
  return writeBrowserSessionState(database, { ...input, state: "closed" }, true);
}

async function writeBrowserSessionState(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly from?: readonly HostedBrowserSessionState[];
    readonly sessionId: BrowserSessionId;
    readonly state: HostedBrowserSessionState;
  },
  unpooledOnly: boolean,
): Promise<{
  readonly session: BrowserSessionRecord;
  readonly profileArchived: boolean;
}> {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    const locked = await transaction
      .selectFrom("browserSessions")
      .leftJoin("browserProfiles", "browserProfiles.id", "browserSessions.profileId")
      .select([
        "browserSessions.id",
        "browserSessions.profileId",
        "browserProfiles.archivedAt as profileArchivedAt",
      ])
      .where("browserSessions.id", "=", input.sessionId)
      .forNoKeyUpdate("browserSessions")
      .executeTakeFirst(databaseOperationOptions());
    const profileArchived =
      locked !== undefined && locked.profileId !== null && locked.profileArchivedAt !== null;

    const now = new Date();
    let update = transaction
      .updateTable("browserSessions")
      .set({
        ...(input.state === "closed" || input.state === "failed" ? { closedAt: now } : {}),
        state: input.state,
        updatedAt: now,
      })
      .where("id", "=", input.sessionId)
      .where("state", "not in", ["closed", "failed"])
      .where("state", "!=", input.state);
    if (input.from) update = update.where("state", "in", [...input.from]);
    if (input.state === "failed")
      // A pooled session a Stop left `closing` ends only with evidence about its own target
      // (W1, W14): no generic failure transition may take it out of teardown.
      update = update.where(
        sql<boolean>`not (
          browser_sessions.state = 'closing'
          and (
            exists (
              select 1 from browser_pool_sessions own where own.session_id = browser_sessions.id
            )
            or exists (
              select 1 from browser_pool_slots slot where slot.runner_id = browser_sessions.runner_id
            )
          )
        )`,
      );
    if (unpooledOnly)
      update = update.where(
        sql<boolean>`not exists (
          select 1 from browser_pool_sessions own where own.session_id = browser_sessions.id
        ) and not exists (
          select 1 from browser_pool_slots slot where slot.runner_id = browser_sessions.runner_id
        )`,
      );
    const row = await update
      .returning([
        "createdAt",
        "runnerId",
        "id",
        "origin",
        "opener",
        "placementKey",
        "profileId",
        "runtimeId",
        "state",
        "updatedAt",
      ])
      .executeTakeFirst(databaseOperationOptions());
    if (row) {
      if (input.state === "closed" || input.state === "failed") {
        await transaction
          .selectFrom("browserSessionAttachments")
          .select(["agentBindingId", "sessionId"])
          .where("sessionId", "=", input.sessionId)
          .orderBy("agentBindingId", "asc")
          .orderBy("sessionId", "asc")
          // FOR UPDATE: These attachments are deleted below; lock their keys in order.
          .forUpdate()
          .execute(databaseOperationOptions());
        await transaction
          .deleteFrom("browserSessionAttachments")
          .where("sessionId", "=", input.sessionId)
          .execute(databaseOperationOptions());
      }
      mutation.bumpResource("browser-placement");
      mutation.bumpResource("browser-availability");
      if (!profileArchived) mutation.bumpResource("tab");
      return { session: row, profileArchived };
    }
    const existing = await transaction
      .selectFrom("browserSessions")
      .select([
        "createdAt",
        "runnerId",
        "id",
        "origin",
        "opener",
        "placementKey",
        "profileId",
        "runtimeId",
        "state",
        "updatedAt",
      ])
      .where("id", "=", input.sessionId)
      .executeTakeFirst(databaseOperationOptions());
    if (!existing) {
      throw new OpensteerError({ code: "not_found", message: "Browser session not found" });
    }
    if (existing.state === "closed" || existing.state === "failed") {
      return { session: existing, profileArchived };
    }
    if (existing.state === input.state) {
      return { session: existing, profileArchived };
    }
    throw new OpensteerError({
      code: "conflict",
      message: `Browser session cannot transition from ${existing.state} to ${input.state}`,
    });
  });
}

export async function getBrowserTabOpen(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  idempotencyKey: string,
): Promise<BrowserTabOpenBinding | null> {
  const row = await database
    .selectFrom("browserTabOpens")
    .select("binding")
    .where("ownerId", "=", ownerId)
    .where("idempotencyKey", "=", idempotencyKey)
    .executeTakeFirst(databaseOperationOptions());
  return row ? BrowserTabOpenBindingSchema.parse(row.binding) : null;
}

// At most one bounded pass per owner per database per minute. No timer or connection is kept between opens.
const nextOpenPrune = new WeakMap<Kysely<DatabaseSchema>, Map<UserId, number>>();
const maxTrackedPruneOwners = 1_024;
// Detaches fire-and-forget maintenance from any foreground request's AsyncLocalStorage context.
const detachedOpenPrune = new AsyncResource("opensteer.browser-tab-open-prune");

function reserveOpenPruneSlot(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  now: number,
): boolean {
  let byOwner = nextOpenPrune.get(database);
  if (!byOwner) {
    byOwner = new Map();
    nextOpenPrune.set(database, byOwner);
  }
  if (now < (byOwner.get(ownerId) ?? 0)) return false;
  if (byOwner.size >= maxTrackedPruneOwners) {
    for (const [id, dueAt] of byOwner) {
      if (now >= dueAt || byOwner.size >= maxTrackedPruneOwners) byOwner.delete(id);
      if (byOwner.size < maxTrackedPruneOwners) break;
    }
  }
  byOwner.set(ownerId, now + 60_000);
  return true;
}

/** The operation is durable before a runtime is allowed to create or navigate a page. */
export async function bindBrowserTabOpen(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly binding: BrowserTabOpenBinding;
    readonly identityKey: string | null;
    readonly runnerId: RunnerId;
    readonly pooled?: true;
    readonly closing?: AbortSignal;
  },
): Promise<void> {
  const insert = (target: Kysely<DatabaseSchema>) =>
    target
      .insertInto("browserTabOpens")
      .values({
        ownerId: input.binding.callerUserId,
        idempotencyKey: input.binding.idempotencyKey,
        binding: input.binding,
        identityKey: input.identityKey,
        runnerId: input.runnerId,
      })
      .execute(databaseOperationOptions());
  if (input.pooled)
    return commitPersonalMutation(database, async (tx) => {
      await requireBrowserPoolAdmission(tx, input.runnerId);
      // Pending pooled opens can still have an uncertain outcome. Keep that
      // evidence for park recovery instead of pruning it in the admission write.
      await insert(tx);
    });
  await insert(database);
  const now = Date.now();
  if (
    database.isTransaction ||
    input.closing?.aborted ||
    !reserveOpenPruneSlot(database, input.binding.callerUserId, now)
  )
    return;
  const timeout = AbortSignal.timeout(5_000);
  const signal = input.closing ? AbortSignal.any([input.closing, timeout]) : timeout;
  // Maintenance has its own budget and runs outside the foreground request's async scope.
  // Failure leaves extra history for the next pass.
  detachedOpenPrune.runInAsyncScope(() => {
    void withoutDatabaseOperationSignal(() =>
      pruneBrowserTabOpens(database, input.binding.callerUserId, signal),
    ).catch(() => undefined);
  });
}

async function pruneBrowserTabOpens(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  signal: AbortSignal,
) {
  // Keep the guaranteed replay window and one successful placement preference per identity.
  await sql`
    with remembered as (
      select distinct on (identity_key) idempotency_key
      from browser_tab_opens
      where owner_id = ${ownerId} and identity_key is not null
        and binding->'outcome'->>'kind' = 'opened'
      order by identity_key, created_at desc, idempotency_key desc
    ), expired as (
      select idempotency_key from browser_tab_opens
      where owner_id = ${ownerId}
        and created_at < now() - ${browserTabOpenReplayWindowMs} * interval '1 millisecond'
        and idempotency_key not in (select idempotency_key from remembered)
      order by created_at limit 512
    )
    delete from browser_tab_opens
    where owner_id = ${ownerId} and idempotency_key in (select idempotency_key from expired)
  `.execute(database, { signal, inflightQueryAbortStrategy: "cancel query" });
}

export async function settleBrowserTabOpen(
  database: Kysely<DatabaseSchema>,
  binding: BrowserTabOpenBinding,
): Promise<BrowserTabOpenBinding | null> {
  const settled = await database
    .updateTable("browserTabOpens")
    .set({ binding })
    .where("ownerId", "=", binding.callerUserId)
    .where("idempotencyKey", "=", binding.idempotencyKey)
    .where(sql<boolean>`binding -> 'outcome' ->> 'kind' = 'pending'`)
    .where(sql<boolean>`binding ->> 'requestFingerprint' = ${binding.requestFingerprint}`)
    .where(sql<boolean>`binding ->> 'chosenSessionId' = ${binding.chosenSessionId}`)
    .where(sql<boolean>`binding ->> 'initialPageOperationKey' = ${binding.initialPageOperationKey}`)
    .returning("binding")
    .executeTakeFirst(databaseOperationOptions());
  return settled
    ? BrowserTabOpenBindingSchema.parse(settled.binding)
    : getBrowserTabOpen(database, binding.callerUserId, binding.idempotencyKey);
}

export async function rememberedBrowserPlacement(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  identityKey: string,
): Promise<RunnerId | null> {
  const row = await database
    .selectFrom("browserTabOpens")
    .select("runnerId")
    .where("ownerId", "=", ownerId)
    .where("identityKey", "=", identityKey)
    .where(sql<string>`binding->'outcome'->>'kind'`, "=", "opened")
    .orderBy("createdAt", "desc")
    .orderBy("idempotencyKey", "desc")
    .limit(1)
    .executeTakeFirst(databaseOperationOptions());
  return row?.runnerId ?? null;
}

export async function browserSessionOpenerForBinding(
  database: Kysely<DatabaseSchema>,
  agentBindingId: string,
  ownerId: UserId,
): Promise<BrowserSessionOpenerRecord | null> {
  // Trigger provenance is recorded at its authenticated call site, never inferred from current occupants.
  if (agentBindingId.startsWith("trigger:")) return { kind: "automation" };
  const agentWork = parseAgentWorkBinding(agentBindingId);
  if (agentWork) {
    // A connected agent working directly opens for itself, while that work is open.
    const work = await database
      .selectFrom("agentWork")
      .select("connectionId")
      .where("connectionId", "=", agentWork.connectionId)
      .where("generation", "=", agentWork.generation)
      .where("userId", "=", ownerId)
      .where("activeAt", "is not", null)
      .executeTakeFirst(databaseOperationOptions());
    return work ? { kind: "agent", connectionId: work.connectionId } : null;
  }
  const runId = bindingRunId(agentBindingId);
  if (!runId) return null;
  const actors = await resolvePlaceActors(database, {
    agentBindingIds: [agentBindingId],
    ownerIds: [ownerId],
  });
  const owner = actors[0]?.owner;
  return owner?.kind === "task" ? { kind: "task", threadId: owner.threadId, runId } : null;
}

/** Fence pending attempts before accepting Runtime streams after Host restart. */
export async function interruptPendingBrowserTabOpens(
  database: Kysely<DatabaseSchema>,
): Promise<void> {
  await sql`update browser_tab_opens
    set binding = jsonb_set(binding, '{outcome}', '{"kind":"failed","reason":"interrupted"}'::jsonb)
    where binding -> 'outcome' ->> 'kind' = 'pending'`.execute(
    database,
    databaseOperationOptions(),
  );
}

export async function latestRunPlace(database: Kysely<DatabaseSchema>, runId: RunId) {
  const run = await database
    .selectFrom("runs")
    .select("latestPlace")
    .where("id", "=", runId)
    .executeTakeFirst();
  return run?.latestPlace ?? null;
}

export function recordRunTabPlace(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly runId: RunId;
    readonly bindingGeneration: number;
    readonly data: EventData<"place.entered">;
  },
): Promise<boolean> {
  const place = eventDataSchemas["place.entered"].parse({
    ...input.data,
    title: utf8Prefix(outsideName(storableText(input.data.title), 1024), 1024),
  });
  return commitPersonalMutation(database, async (tx, mutation) => {
    const owner = await tx
      .selectFrom("personalSettings")
      .innerJoin("users", "users.id", "personalSettings.ownerId")
      .select("personalSettings.ownerId")
      .where("users.disabledAt", "is", null)
      .limit(1)
      .executeTakeFirst();
    if (!owner) return false;
    const run = await tx
      .selectFrom("runs")
      .select(["threadId", "bindingGeneration", "latestPlace", "finishIntent", "status"])
      .where("id", "=", input.runId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (
      !run ||
      run.finishIntent ||
      run.bindingGeneration !== input.bindingGeneration ||
      !(nonTerminalRunStatuses as readonly string[]).includes(run.status) ||
      run.latestPlace?.tabId === place.tabId
    )
      return false;
    const thread = await tx
      .selectFrom("threads")
      .select("id")
      .where("id", "=", run.threadId)
      .where("createdBy", "=", owner.ownerId)
      .where("removedAt", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!thread) return false;
    const attempt = await tx
      .selectFrom("runAttempts")
      .select("id")
      .where("runId", "=", input.runId)
      .where("bindingGeneration", "=", input.bindingGeneration)
      .where("status", "=", "current")
      .limit(1)
      .executeTakeFirst();
    const { nextTranscriptPosition: position } = await tx
      .updateTable("threads")
      .set({
        latestPlace: place,
        revision: mutation.sequence,
        nextTranscriptPosition: sql<string>`next_transcript_position + 1`,
      })
      .where("id", "=", thread.id)
      .returning("nextTranscriptPosition")
      .executeTakeFirstOrThrow();
    await tx
      .updateTable("runs")
      .set({ latestPlace: place, revision: mutation.sequence })
      .where("id", "=", input.runId)
      .execute();
    const item = await tx
      .insertInto("transcriptItems")
      .values({
        id: transcriptIdentity("place", input.runId, position),
        threadId: thread.id,
        runId: input.runId,
        attemptId: attempt?.id ?? null,
        bindingGeneration: input.bindingGeneration,
        nodeId: null,
        kind: "place",
        position,
        revision: mutation.sequence,
        visible: true,
        isTurnStart: false,
        createdAt: mutation.state.now,
        body: place,
        view: transcriptPreview({ title: place.title, preview: place.site ?? undefined }),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const scopeKey = `thread:${thread.id}` as const;
    mutation.change({ scopeKey, entityKind: "item", entityId: item.id, operation: "upsert" }, () =>
      itemView(item),
    );
    await publishThreadSummary(tx, thread.id);
    return true;
  });
}
