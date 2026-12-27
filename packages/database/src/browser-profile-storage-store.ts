import { commitPersonalMutation, type PersonalMutation } from "./personal-mutation.js";
import { lockBrowserHomeRunner } from "./browser-home-store.js";
import {
  OpensteerError,
  type BrowserProfileId,
  type RunnerId,
  type TabId,
  type UserId,
} from "@opensteer/core";
import {
  BrowserProfileStorageSchema,
  type BrowserProfileStorage,
  type BrowserSessionId,
  type HeldLocalProfile,
  type LocalProfileBinding,
  type PendingBrowserProfileDeletion,
} from "@opensteer/protocol";
import { sql, type Insertable, type Kysely, type Selectable, type Transaction } from "kysely";
import { randomUUID } from "node:crypto";
import {
  deleteBrowserProfileInTransaction,
  type BrowserSessionRecord,
} from "./browser-session-store.js";
import { removeProfileTabs } from "./tab-store.js";

import { databaseOperationOptions } from "./operation-budget.js";
import type { BrowserProfileDeletionTable, BrowserProfileTable, DatabaseSchema } from "./schema.js";

export interface NativeProfileDeletionResult {
  readonly sessionIds: readonly BrowserSessionId[];
  readonly sessions?: readonly BrowserSessionRecord[];
  readonly retiredTabIds?: readonly TabId[];
  readonly deletion?: PendingBrowserProfileDeletion;
}

export function lockBrowserProfile(
  transaction: Transaction<DatabaseSchema>,
  profileId: BrowserProfileId,
) {
  return sql`select pg_advisory_xact_lock(hashtextextended(${`browser-profile-session:${profileId}`}, 0))`.execute(
    transaction,
    databaseOperationOptions(),
  );
}

export function profileStorage(row: Selectable<BrowserProfileTable>): BrowserProfileStorage {
  return BrowserProfileStorageSchema.parse(
    row.storageState === "unbound"
      ? { kind: "unbound" }
      : {
          kind: row.storageState,
          binding: {
            version: row.storageBindingVersion,
            deploymentId: row.storageDeploymentId,
            profileId: row.id,
            runnerId: row.storageRunnerId,
            storageInstanceId: row.storageInstanceId,
            bindingId: row.storageBindingId,
            engine: row.storageEngine,
          },
          initialized: row.initialized,
        },
  );
}

export function sameProfileBinding(left: LocalProfileBinding, right: LocalProfileBinding): boolean {
  return (
    left.version === right.version &&
    left.deploymentId === right.deploymentId &&
    left.profileId === right.profileId &&
    left.runnerId === right.runnerId &&
    left.storageInstanceId === right.storageInstanceId &&
    left.bindingId === right.bindingId &&
    left.engine === right.engine
  );
}
function conflict(message: string): never {
  throw new OpensteerError({ code: "conflict", message });
}
function bindingColumns(binding: LocalProfileBinding) {
  return {
    storageBindingVersion: binding.version,
    storageDeploymentId: binding.deploymentId,
    storageRunnerId: binding.runnerId,
    storageInstanceId: binding.storageInstanceId,
    storageBindingId: binding.bindingId,
    storageEngine: binding.engine,
  };
}

/** Puts a profile bound to no computer yet on the one that holds it. The caller admitted the binding. */
async function placeBrowserProfile(
  transaction: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  binding: LocalProfileBinding,
): Promise<Selectable<BrowserProfileTable>> {
  const placed = await transaction
    .updateTable("browserProfiles")
    .set({
      ...bindingColumns(binding),
      homeRunnerId: binding.runnerId,
      storageState: "local",
      initialized: false,
      updatedAt: new Date(),
    })
    .where("id", "=", binding.profileId)
    .returningAll()
    .executeTakeFirstOrThrow(databaseOperationOptions());
  mutation.bumpResource("browser-profile");
  mutation.bumpResource("browser-home");
  mutation.bumpResource("browser-placement");
  mutation.bumpResource("browser-availability");
  return placed;
}

async function validateBindingOwner(
  transaction: Transaction<DatabaseSchema>,
  binding: LocalProfileBinding,
  ownerId: UserId,
) {
  await lockBrowserHomeRunner(transaction, ownerId, binding.runnerId);
  const deployment = await transaction
    .selectFrom("deployments")
    .select("id")
    .where("id", "=", binding.deploymentId)
    .executeTakeFirst(databaseOperationOptions());
  if (!deployment) conflict("Browser profile binding names another Deployment.");
}

export async function getBrowserProfileStorage(
  database: Kysely<DatabaseSchema>,
  profileId: BrowserProfileId,
) {
  const row = await database
    .selectFrom("browserProfiles")
    .selectAll()
    .where("id", "=", profileId)
    .executeTakeFirst(databaseOperationOptions());
  if (!row || row.archivedAt)
    throw new OpensteerError({ code: "not_found", message: "Browser profile not found" });
  return profileStorage(row);
}

export function deletionBinding(row: Selectable<BrowserProfileDeletionTable>): LocalProfileBinding {
  return {
    version: row.bindingVersion,
    deploymentId: row.deploymentId,
    runnerId: row.runnerId,
    profileId: row.profileId,
    storageInstanceId: row.storageInstanceId,
    bindingId: row.bindingId,
    engine: row.engine,
  };
}
export function publicProfileDeletion(
  row: Selectable<BrowserProfileDeletionTable>,
): PendingBrowserProfileDeletion | undefined {
  return row.state === "deleted" || row.state === "unconfirmed"
    ? undefined
    : { profileId: row.profileId, computerId: row.runnerId, state: row.state };
}
/** The one deletion of a profile: this one, or the one that is there already. */
async function keepDeletion(
  transaction: Transaction<DatabaseSchema>,
  values: Insertable<BrowserProfileDeletionTable>,
) {
  const row = await transaction
    .insertInto("browserProfileDeletions")
    .values(values)
    .onConflict((oc) => oc.column("profileId").doNothing())
    .returningAll()
    .executeTakeFirst(databaseOperationOptions());
  return (
    row ??
    (await transaction
      .selectFrom("browserProfileDeletions")
      .selectAll()
      .where("profileId", "=", values.profileId)
      .executeTakeFirstOrThrow(databaseOperationOptions()))
  );
}
export async function recordBrowserProfileDeletion(
  transaction: Transaction<DatabaseSchema>,
  binding: LocalProfileBinding,
  deletionId: string = randomUUID(),
) {
  const deletion = await keepDeletion(transaction, {
    deletionId,
    profileId: binding.profileId,
    bindingVersion: binding.version,
    deploymentId: binding.deploymentId,
    runnerId: binding.runnerId,
    storageInstanceId: binding.storageInstanceId,
    bindingId: binding.bindingId,
    engine: binding.engine,
    state: "pending-computer",
    deletedAt: null,
  });
  if (!sameProfileBinding(deletionBinding(deletion), binding))
    conflict("Browser profile erasure binding does not match.");
  return deletion;
}
/**
 * Says that the person deleted the profile of a cloud browser, which therefore never comes back here.
 * Its data is the Account's to erase: no computer gets a job. `erases`: this Account does so and says
 * when it is done. Of an earlier one nobody here can confirm it.
 */
export async function recordHostedBrowserProfileDeletion(
  transaction: Transaction<DatabaseSchema>,
  profile: Selectable<BrowserProfileTable>,
  erases: boolean,
) {
  const { hostedBrowserId, homeRunnerId, id } = profile;
  if (!hostedBrowserId || !homeRunnerId) return;
  const { id: deploymentId } = await transaction
    .selectFrom("deployments")
    .select("id")
    .where("singletonKey", "=", "primary")
    .executeTakeFirstOrThrow(databaseOperationOptions());
  return keepDeletion(transaction, {
    deletionId: randomUUID(),
    profileId: id,
    bindingVersion: 1,
    deploymentId,
    runnerId: homeRunnerId,
    storageInstanceId: hostedBrowserId,
    bindingId: hostedBrowserId,
    engine: "chromium",
    state: erases ? "pending-computer" : "unconfirmed",
    deletedAt: null,
  });
}
/** The cloud browsers whose profiles the person deleted and that the Account has yet to erase. */
export async function listHostedBrowserErasures(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
): Promise<readonly string[]> {
  const rows = await database
    .selectFrom("browserProfileDeletions as deletion")
    .innerJoin("browserProfiles as profile", "profile.id", "deletion.profileId")
    .select("profile.hostedBrowserId")
    .where("profile.ownerId", "=", ownerId)
    .where("profile.hostedBrowserId", "is not", null)
    .where("deletion.state", "=", "pending-computer")
    .orderBy("deletion.createdAt")
    .orderBy("deletion.deletionId")
    .execute(databaseOperationOptions());
  return rows.map((row) => row.hostedBrowserId!);
}
/** The Account's word on such a browser: erased, or not one it can speak of. */
export async function settleHostedBrowserErasure(
  database: Kysely<DatabaseSchema>,
  input: { readonly browserId: string; readonly state: "deleted" | "unconfirmed" },
) {
  await commitPersonalMutation(database, async (transaction, mutation) => {
    const now = new Date();
    const row = await transaction
      .updateTable("browserProfileDeletions")
      .set({
        state: input.state,
        updatedAt: now,
        deletedAt: input.state === "deleted" ? now : null,
      })
      .where("bindingId", "=", input.browserId)
      .where("state", "=", "pending-computer")
      .returning("deletionId")
      .executeTakeFirst(databaseOperationOptions());
    if (row) mutation.bumpResource("browser-profile");
  });
}
export async function listBrowserProfileErasureJobs(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
) {
  const rows = await database
    .selectFrom("browserProfileDeletions")
    .selectAll()
    .where("runnerId", "=", runnerId)
    .where("state", "in", ["pending-computer", "pending-restart"])
    // What is in a cloud browser the Account erases.
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("browserProfiles")
            .select("id")
            .whereRef("id", "=", "browserProfileDeletions.profileId")
            .where("hostedBrowserId", "is not", null),
        ),
      ),
    )
    .execute(databaseOperationOptions());
  return rows.flatMap((row) =>
    row.state === "pending-computer" || row.state === "pending-restart"
      ? [
          {
            binding: deletionBinding(row),
            deletionId: row.deletionId,
            state: row.state,
          },
        ]
      : [],
  );
}
export async function listPendingBrowserProfileDeletions(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
) {
  const rows = await database
    .selectFrom("browserProfileDeletions as deletion")
    .innerJoin("browserProfiles as profile", "profile.id", "deletion.profileId")
    .select(["deletion.profileId", "deletion.runnerId as computerId", "deletion.state"])
    .where("profile.ownerId", "=", ownerId)
    .where("deletion.state", "in", ["pending-computer", "pending-restart"])
    .execute(databaseOperationOptions());
  return rows.flatMap((row) =>
    row.state === "deleted" || row.state === "unconfirmed" ? [] : [{ ...row, state: row.state }],
  );
}
export async function acknowledgeBrowserProfileDeletion(
  database: Kysely<DatabaseSchema>,
  input: { binding: LocalProfileBinding; deletionId: string; state: "pending-restart" | "deleted" },
) {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    await lockBrowserProfile(transaction, input.binding.profileId);
    const row = await transaction
      .selectFrom("browserProfileDeletions")
      .selectAll()
      .where("profileId", "=", input.binding.profileId)
      .executeTakeFirst(databaseOperationOptions());
    if (
      !row ||
      row.deletionId !== input.deletionId ||
      !sameProfileBinding(deletionBinding(row), input.binding)
    )
      conflict("Browser profile erasure binding does not match.");
    if (row.state === "deleted" || row.state === "unconfirmed" || row.state === input.state) return;
    await transaction
      .updateTable("browserProfileDeletions")
      .set({
        state: input.state,
        updatedAt: new Date(),
        deletedAt: input.state === "deleted" ? new Date() : null,
      })
      .where("deletionId", "=", row.deletionId)
      .execute(databaseOperationOptions());
    mutation.bumpResource("browser-profile");
  });
}

/**
 * Reconciles one profile the computer reports holding. `archived` says whether this claim archived
 * the profile now; a tombstone the Host already held (a runner re-sending its inventory) did not.
 */
export async function reconcileBrowserProfileInventory(
  database: Kysely<DatabaseSchema>,
  claim: HeldLocalProfile,
): Promise<{
  readonly archived: boolean;
  /** The computer holds this profile, and this Home has no record of it to open it by. */
  readonly unrecorded?: true;
}> {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    await lockBrowserProfile(transaction, claim.binding.profileId);
    const row = await transaction
      .selectFrom("browserProfiles")
      .selectAll()
      .where("id", "=", claim.binding.profileId)
      .executeTakeFirst(databaseOperationOptions());
    // Inventory is evidence of storage, never authority to create an identity or grant. A Home
    // restored from a copy older than this profile has no record of it: the profile stays on its
    // computer, closed, and the computer's other profiles open as before.
    if (!row) return { archived: false, ...(claim.phase === "ready" ? { unrecorded: true } : {}) };
    // Bound to no computer yet here: the copy is older than the profile's first opening, and its
    // home computer says where that was.
    const openedSince =
      row.storageState === "unbound" &&
      row.archivedAt === null &&
      row.hostedBrowserId === null &&
      (row.homeRunnerId === null || row.homeRunnerId === claim.binding.runnerId);
    const admitClaim = async () => {
      await validateBindingOwner(transaction, claim.binding, row.ownerId);
      if (openedSince) {
        await placeBrowserProfile(transaction, mutation, claim.binding);
        return;
      }
      const storage = profileStorage(row);
      if (storage.kind !== "local" || !sameProfileBinding(storage.binding, claim.binding))
        conflict(
          "This computer's browser profile binding conflicts with the Host. Restore the matching storage instance.",
        );
    };
    if (claim.phase === "deleted") {
      const retiredTabIds = await removeProfileTabs(transaction, row.ownerId, row.id);
      await admitClaim();
      // Retain the tombstone identity when rolling forward a pre-conversion database.
      await deleteBrowserProfileInTransaction(transaction, {
        ownerId: row.ownerId,
        profileId: row.id,
        deletionId: claim.deletionId,
        binding: claim.binding,
        retiredTabIds,
      });
      const deletion = await transaction
        .selectFrom("browserProfileDeletions")
        .selectAll()
        .where("profileId", "=", row.id)
        .executeTakeFirstOrThrow(databaseOperationOptions());
      if (deletion.deletionId !== claim.deletionId)
        conflict("This computer's deletion tombstone conflicts with the Host.");
      if (deletion.state !== "deleted" && deletion.state !== claim.erasure) {
        await transaction
          .updateTable("browserProfileDeletions")
          .set({
            state: claim.erasure,
            deletedAt: claim.erasure === "deleted" ? new Date() : null,
            updatedAt: new Date(),
          })
          .where("profileId", "=", row.id)
          .execute(databaseOperationOptions());
        mutation.bumpResource("browser-profile");
      }
      return { archived: row.archivedAt === null };
    }
    await admitClaim();
    if (row.archivedAt) {
      await recordBrowserProfileDeletion(transaction, claim.binding);
      mutation.bumpResource("browser-profile");
      return { archived: false };
    }
    if (row.initialized) return { archived: false };
    await transaction
      .updateTable("browserProfiles")
      .set({ initialized: true })
      .where("id", "=", row.id)
      .execute(databaseOperationOptions());
    mutation.bumpResource("browser-profile");
    mutation.bumpResource("browser-availability");
    return { archived: false };
  });
}

/** Bind metadata once, before issuing signed first-open authority. */
export async function bindBrowserProfile(
  database: Kysely<DatabaseSchema>,
  binding: LocalProfileBinding,
) {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    await lockBrowserProfile(transaction, binding.profileId);
    const row = await transaction
      .selectFrom("browserProfiles")
      .selectAll()
      .where("id", "=", binding.profileId)
      .executeTakeFirst(databaseOperationOptions());
    if (!row || row.archivedAt)
      throw new OpensteerError({ code: "not_found", message: "Browser profile not found" });
    await validateBindingOwner(transaction, binding, row.ownerId);
    if (row.homeRunnerId !== null && row.homeRunnerId !== binding.runnerId)
      conflict("Open this browser profile on its home computer.");
    const storage = profileStorage(row);
    if (storage.kind === "local") {
      if (
        storage.binding.runnerId !== binding.runnerId ||
        storage.binding.storageInstanceId !== binding.storageInstanceId ||
        storage.binding.engine !== binding.engine
      )
        conflict("This profile is bound to its original computer and storage instance.");
      return storage;
    }
    return profileStorage(await placeBrowserProfile(transaction, mutation, binding));
  });
}
export async function acknowledgeBrowserProfileReady(
  database: Kysely<DatabaseSchema>,
  binding: LocalProfileBinding,
): Promise<void> {
  await commitPersonalMutation(database, async (transaction, mutation) => {
    await lockBrowserProfile(transaction, binding.profileId);
    const row = await transaction
      .selectFrom("browserProfiles")
      .selectAll()
      .where("id", "=", binding.profileId)
      .executeTakeFirst(databaseOperationOptions());
    if (!row || row.archivedAt) conflict("This browser profile is unavailable.");
    const storage = profileStorage(row);
    if (storage.kind !== "local" || !sameProfileBinding(storage.binding, binding))
      conflict("The native browser profile binding does not match.");
    await validateBindingOwner(transaction, binding, row.ownerId);
    if (row.initialized) return;
    await transaction
      .updateTable("browserProfiles")
      .set({ initialized: true, updatedAt: new Date() })
      .where("id", "=", row.id)
      .execute(databaseOperationOptions());
    mutation.bumpResource("browser-profile");
    mutation.bumpResource("browser-availability");
  });
}
