import {
  localMachineOwnerEmail,
  normalizePersonName,
  OpensteerError,
  PersonNameSchema,
  type PersonName,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
import { commitPersonalMutation } from "./personal-mutation.js";
import { hostingComputerNotReady } from "./personal-settings-store.js";
import type { DatabaseSchema } from "./schema.js";

/** The Account a linked Host's owner name came from. */
export interface OwnerNameAccount {
  readonly issuer: string;
  readonly subject: string;
}

/** What `personal_settings.owner_name_account` holds: the Account, and its email once known. */
type StoredOwnerNameAccount = OwnerNameAccount & { readonly email?: string };

/** The exact link an Account answer was read through; it applies only while that link is live. */
export interface OwnerNameLink extends OwnerNameAccount {
  readonly linkGeneration: string;
}

export interface OwnerProfile {
  readonly ownerId: UserId;
  /** Null until the person, their computer or their Account gives one; shown as "You". */
  readonly name: PersonName | null;
  /**
   * Set while the name is a linked Account's, with the revision this Host last verified and the
   * Account's email, which an Account from before it doesn't send.
   */
  readonly account:
    (OwnerNameAccount & { readonly revision: number; readonly email: string | null }) | null;
}

/** What older readers of a person's name see while they have none. */
const unnamedOwner = "You";

/**
 * The personal owner's name. Personal settings hold it, nullable; the owner's user row and
 * principal carry a display copy that older readers (input authors, sign-in sessions) use, kept
 * in the same transaction as every change.
 */
export class OwnerProfileStore {
  readonly #database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.#database = database;
  }

  /** Null before the Home has an owner. */
  async read(database = this.#database): Promise<OwnerProfile | null> {
    return ownerProfile(database);
  }

  /**
   * The email of the Account this Home is in; null while it is in none, or on its way out of one.
   * In a transaction it stays in that Account until the end of it.
   */
  async accountEmail(database = this.#database): Promise<string | null> {
    const link = await activeLink(database);
    const account = link && (await ownerProfile(database))?.account;
    if (!account || account.issuer !== link.issuer || account.subject !== link.subject) return null;
    return account.email;
  }

  /** A name the owner chose while no Account owns it. */
  async setLocal(input: { readonly userId: UserId; readonly name: PersonName | null }) {
    const name = input.name === null ? null : PersonNameSchema.parse(input.name);
    return commitPersonalMutation(this.#database, async (transaction, mutation) => {
      const current = await lockedProfile(transaction);
      if (current.ownerId !== input.userId)
        throw new OpensteerError({ code: "forbidden", message: "The personal owner is required." });
      if (current.account)
        throw new OpensteerError({
          code: "conflict",
          message: "Your name belongs to your Opensteer Account; change it there.",
        });
      mutation.bumpResource("owner-profile");
      mutation.bumpResource("identity");
      await write(transaction, current.ownerId, {
        ownerName: name,
        ownerNameAccount: null,
        ownerNameRevision: null,
      });
      return { ...current, name, account: null } satisfies OwnerProfile;
    });
  }

  /**
   * The linked Account's name, verified by the caller. A different Account always wins (it is a
   * new link); the same Account only moves forward, so a late answer never restores an old name.
   * `email` is the Account's when the answer carried one; without it, the same Account keeps the
   * one it had and a new Account has none.
   */
  async applyAccount(input: {
    readonly account: OwnerNameLink;
    readonly name: PersonName;
    readonly revision: number;
    readonly email?: string | undefined;
  }): Promise<{
    readonly changed: boolean;
    /** The link changed after the answer was read: nothing was applied. */
    readonly stale: boolean;
    readonly profile: OwnerProfile;
  }> {
    const name = PersonNameSchema.parse(input.name);
    return commitPersonalMutation(this.#database, async (transaction, mutation) => {
      const current = await lockedProfile(transaction);
      // Lock order: the principal this writes ranks before the link it holds steady.
      await lockOwnerPrincipal(transaction, current.ownerId);
      const link = await activeLink(transaction);
      if (
        !link ||
        link.issuer !== input.account.issuer ||
        link.subject !== input.account.subject ||
        link.linkGeneration !== input.account.linkGeneration
      )
        return { changed: false, stale: true, profile: current };
      const held = current.account;
      const sameAccount =
        held?.issuer === input.account.issuer && held.subject === input.account.subject;
      const email = input.email ?? (sameAccount ? held!.email : null);
      // The same answer again changes nothing; an older one never wins, not even for the email.
      if (
        sameAccount &&
        (held!.revision > input.revision ||
          (held!.revision === input.revision && held!.email === email))
      )
        return { changed: false, stale: false, profile: current };
      const account = {
        issuer: input.account.issuer,
        subject: input.account.subject,
        revision: input.revision,
        email,
      };
      mutation.bumpResource("owner-profile");
      mutation.bumpResource("identity");
      await write(transaction, current.ownerId, {
        ownerName: name,
        ownerNameAccount: {
          issuer: account.issuer,
          subject: account.subject,
          ...(email ? { email } : {}),
        },
        ownerNameRevision: String(account.revision),
      });
      return {
        changed: current.name !== name || !sameAccount || held!.email !== email,
        stale: false,
        profile: { ...current, name, account },
      };
    });
  }

  /**
   * Unlinking keeps the last name as the owner's own; only the Account binding goes. Refused
   * while a link is active, so a late answer from before a relink cannot unbind the new one.
   */
  async detachAccount(): Promise<boolean> {
    return commitPersonalMutation(this.#database, async (transaction, mutation) => {
      await lockedProfile(transaction);
      if (await activeLink(transaction)) return false;
      const updated = await transaction
        .updateTable("personalSettings")
        .set({ ownerNameAccount: null, ownerNameRevision: null })
        .where("singletonKey", "=", "personal")
        .where("ownerNameAccount", "is not", null)
        .executeTakeFirst();
      if (updated.numUpdatedRows > 0n) {
        mutation.bumpResource("owner-profile");
        mutation.bumpResource("identity");
      }
      return updated.numUpdatedRows > 0n;
    });
  }

  /**
   * The owner's first name, used once: only while nobody has chosen, cleared or adopted one, so
   * a person who cleared theirs is never renamed behind their back. An owner who signed up gave
   * a name; the desktop's implicit owner takes `computerName`, its computer account's full name.
   */
  async seed(computerName: string | null): Promise<boolean> {
    return commitPersonalMutation(this.#database, async (transaction, mutation) => {
      const current = await lockedProfile(transaction);
      const row = await transaction
        .selectFrom("personalSettings")
        .innerJoin("users", "users.id", "personalSettings.ownerId")
        .select(["personalSettings.ownerNameSetAt", "users.displayName", "users.email"])
        .where("personalSettings.singletonKey", "=", "personal")
        .executeTakeFirstOrThrow();
      if (row.ownerNameSetAt !== null || current.account) return false;
      const name = normalizePersonName(
        row.email === localMachineOwnerEmail ? (computerName ?? "") : row.displayName,
      );
      if (!name) return false;
      mutation.bumpResource("owner-profile");
      mutation.bumpResource("identity");
      await write(transaction, current.ownerId, {
        ownerName: name,
        ownerNameAccount: null,
        ownerNameRevision: null,
      });
      return true;
    });
  }
}

async function ownerProfile(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  lock = false,
): Promise<OwnerProfile | null> {
  const row = await database
    .selectFrom("personalSettings")
    .select(["ownerId", "ownerName", "ownerNameAccount", "ownerNameRevision"])
    .where("singletonKey", "=", "personal")
    .$call((query) => (lock ? query.forNoKeyUpdate() : query))
    .executeTakeFirst();
  if (!row) return null;
  // Stored before the canonical form existed: shown in it, never refused.
  const name = row.ownerName === null ? null : normalizePersonName(row.ownerName);
  return {
    ownerId: row.ownerId,
    name,
    account:
      row.ownerNameAccount && row.ownerNameRevision !== null && name !== null
        ? {
            issuer: row.ownerNameAccount.issuer,
            subject: row.ownerNameAccount.subject,
            revision: Number(row.ownerNameRevision),
            email: row.ownerNameAccount.email ?? null,
          }
        : null,
  };
}

/**
 * The Account link this Host may speak for its owner through: active, and not being unlinked.
 * Shared-locked, so no unlink or relink commits until this transaction does.
 */
async function activeLink(database: Kysely<DatabaseSchema>) {
  const link = await database
    .selectFrom("personalRemoteAccountLink")
    .select(["accountOperation", "issuer", "linkGeneration", "state", "subject"])
    .where("singletonKey", "=", "opensteer-account")
    .forShare()
    .executeTakeFirst();
  return link && link.state === "active" && link.accountOperation?.kind !== "unlink" ? link : null;
}

async function lockOwnerPrincipal(transaction: Transaction<DatabaseSchema>, ownerId: UserId) {
  await transaction
    .selectFrom("principals")
    .select("id")
    .where("kind", "=", "user")
    .where("userId", "=", ownerId)
    .forNoKeyUpdate()
    .execute();
}

async function lockedProfile(transaction: Transaction<DatabaseSchema>): Promise<OwnerProfile> {
  const profile = await ownerProfile(transaction, true);
  if (!profile) throw hostingComputerNotReady();
  return profile;
}

async function write(
  transaction: Transaction<DatabaseSchema>,
  ownerId: UserId,
  values: {
    readonly ownerName: PersonName | null;
    readonly ownerNameAccount: StoredOwnerNameAccount | null;
    readonly ownerNameRevision: string | null;
  },
): Promise<void> {
  const now = new Date();
  await transaction
    .updateTable("personalSettings")
    .set({ ...values, ownerNameSetAt: sql<Date>`coalesce(owner_name_set_at, ${now})` })
    .where("singletonKey", "=", "personal")
    .execute();
  const shown = values.ownerName ?? unnamedOwner;
  await transaction
    .updateTable("principals")
    .set({ displayName: shown, updatedAt: now })
    .where("kind", "=", "user")
    .where("userId", "=", ownerId)
    .execute();
  await transaction
    .updateTable("users")
    .set({ displayName: shown, updatedAt: now })
    .where("id", "=", ownerId)
    .execute();
}
