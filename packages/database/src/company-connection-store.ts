import { companyHomeSays, managedByCompany } from "@opensteer/core";
import type { Kysely, Selectable, Updateable } from "kysely";
import { companyOf } from "./company.js";
import { withDatabaseTransaction } from "./connection.js";
import type { CompanyConnectionTable, DatabaseSchema } from "./schema.js";

export type CompanyConnection = Selectable<CompanyConnectionTable>;
/** The row as the Host keeps it in memory: the text of the rules stays in the database. */
export type CompanyRow = Omit<CompanyConnection, "rules">;
export type CompanyConnectionChange = Omit<
  Updateable<CompanyConnectionTable>,
  "singletonKey" | "updatedAt"
>;

export async function readCompanyConnection(
  database: Kysely<DatabaseSchema>,
): Promise<CompanyConnection | undefined> {
  return database
    .selectFrom("companyConnection")
    .selectAll()
    .where("singletonKey", "=", "primary")
    .executeTakeFirst();
}

/**
 * Writes the row, or removes it (null), and calls `inForce` before the commit: whoever claims work
 * reads the row shared, so a claim made after this waited for it and reads the new rules from
 * memory. `at` is the clock the change was decided by, which `updatedAt` keeps: a clock that shows
 * less later was set back.
 *
 * Only `apps/host/src/company` calls it, one change at a time.
 */
export async function writeCompanyConnection(
  database: Kysely<DatabaseSchema>,
  change: CompanyConnectionChange | null,
  at: Date,
  inForce?: (transaction: Kysely<DatabaseSchema>) => unknown,
): Promise<void> {
  await withDatabaseTransaction(database, async (transaction) => {
    const kept = await transaction
      .selectFrom("companyConnection")
      .select("singletonKey")
      .where("singletonKey", "=", "primary")
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (change === null)
      await transaction
        .deleteFrom("companyConnection")
        .where("singletonKey", "=", "primary")
        .execute();
    else if (kept)
      await transaction
        .updateTable("companyConnection")
        .set({ ...change, updatedAt: at })
        .where("singletonKey", "=", "primary")
        .execute();
    else
      await transaction
        .insertInto("companyConnection")
        .values({
          person: null,
          ...change,
          source: change.source ?? "server",
          singletonKey: "primary",
          updatedAt: at,
        } as never)
        .execute();
    await inForce?.(transaction);
  });
}

/**
 * Refuses to end the link to the person's Account while this Home is joined under a lock: it joined
 * as that person. Asked again in the transaction that ends it, once that holds the link's row,
 * which joining reads shared. Before it joined, and once the company ended it, the link may go.
 */
export async function assertAccountStays(database: Kysely<DatabaseSchema>): Promise<void> {
  if (!companyOf(database).current) return;
  const joined = await database
    .selectFrom("companyConnection")
    .select("name")
    .where("locked", "=", true)
    .where("keySealed", "is not", null)
    .where("leftAt", "is", null)
    .executeTakeFirst();
  if (joined) throw managedByCompany(companyHomeSays.keepsAccount(joined.name ?? "your company"));
}

/**
 * Why a company holds new work here at `now`, as a finished sentence; null when it does not. The
 * SQL twin is in `homeWorkHeld` (`resource-access.ts`).
 */
export function companyHold(
  row: Pick<CompanyConnection, "heldBecause" | "freshUntil" | "name"> | undefined,
  now: Date,
): string | null {
  if (!row) return null;
  if (row.heldBecause !== null) return row.heldBecause;
  if (row.freshUntil === null || row.freshUntil.getTime() > now.getTime()) return null;
  return companyHomeSays.silent(row.name ?? "Your company");
}
