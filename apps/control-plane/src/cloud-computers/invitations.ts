import {
  ControlPlaneAccountIdSchema,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import { normalizeIdentityEmail, personNameFromSignIn } from "@opensteer/core";
import { sql, type ColumnType, type Kysely } from "kysely";
import type { Migration } from "kysely/migration";
import { randomUUID } from "node:crypto";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";

type Database = Kysely<ControlPlaneDatabaseSchema>;

export interface CloudComputerInvitationTable {
  accountId: ControlPlaneAccountId;
  createdAt: ColumnType<Date, never, never>;
}

export const cloudComputerInvitationMigration: Migration = {
  async up(db) {
    await sql`
      set local lock_timeout = '10s';
      create table cloud_computer_invitations (
        account_id text primary key references users(id) on delete cascade,
        created_at timestamptz not null default now()
      )
    `.execute(db);
  },
};

/** Who may buy a Cloud Computer: the people an operator invited, unless sales are open. */
export class CloudComputerInvitations {
  readonly #db: Database;
  readonly #open: boolean;
  constructor(db: Database, sales: "invited" | "open" | "closed") {
    this.#db = db;
    this.#open = sales === "open";
  }

  /** Whether anybody may buy, whoever asks. */
  get open() {
    return this.#open;
  }

  async allows(accountId: ControlPlaneAccountId, db: Database = this.#db) {
    if (this.#open) return true;
    const invited = await db
      .selectFrom("cloudComputerInvitations")
      .select("accountId")
      .where("accountId", "=", accountId)
      .executeTakeFirst();
    return invited !== undefined;
  }

  async invite(person: string) {
    const accountId = await this.account(person);
    await this.#db
      .insertInto("cloudComputerInvitations")
      .values({ accountId })
      .onConflict((conflict) => conflict.column("accountId").doNothing())
      .execute();
    return { accountId, invited: true };
  }

  /** A Cloud Computer they already have stays theirs, renewals included. */
  async uninvite(person: string) {
    const accountId = await this.account(person);
    await this.#db
      .deleteFrom("cloudComputerInvitations")
      .where("accountId", "=", accountId)
      .execute();
    return { accountId, invited: false };
  }

  list() {
    return this.#db
      .selectFrom("cloudComputerInvitations")
      .select(["accountId", "createdAt"])
      .orderBy("createdAt")
      .orderBy("accountId")
      .execute();
  }

  /**
   * The Account of somebody who has not signed in yet, so that what is given to them is ready when
   * they do. Nothing opens it but a sign-in that proves the address (`validateUserInfo` in
   * `auth.ts`), and until then nothing outside shows that it exists. The operator names the address
   * twice: a slip would give the computer to a stranger.
   */
  async accountAhead(db: Database, address: string, again: string): Promise<ControlPlaneAccountId> {
    const email = normalizeIdentityEmail(address);
    if (normalizeIdentityEmail(again) !== email)
      throw new ControlPlaneError("bad_request", "The two email addresses differ");
    const now = new Date();
    await db
      .insertInto("users")
      .values({
        id: ControlPlaneAccountIdSchema.parse(`acct_${randomUUID()}`),
        displayName: personNameFromSignIn(null, email),
        email,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflict((conflict) => conflict.column("email").doNothing())
      .execute();
    return this.account(email, db);
  }

  /** By account id, or by the address its owner proved is theirs. */
  async account(person: string, db: Database = this.#db): Promise<ControlPlaneAccountId> {
    const id = ControlPlaneAccountIdSchema.safeParse(person).data;
    const found = await db
      .selectFrom("users")
      .select("id")
      .$if(id !== undefined, (query) => query.where("id", "=", id!))
      .$if(id === undefined, (query) =>
        query
          .where(sql<string>`lower(email)`, "=", person.trim().toLowerCase())
          .where("emailVerified", "=", true),
      )
      .limit(2)
      .execute();
    if (found.length !== 1)
      throw new ControlPlaneError("not_found", "No one Account has this id or email address");
    return ControlPlaneAccountIdSchema.parse(found[0]!.id);
  }
}
