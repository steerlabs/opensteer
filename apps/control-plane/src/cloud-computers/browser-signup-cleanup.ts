import type { Kysely } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";

/** Earlier releases can delete an account without seeing these two tables. */
export async function cleanBrowserSignup(db: Kysely<ControlPlaneDatabaseSchema>) {
  for (const table of ["browserSignupLine", "browserStopActors"] as const) {
    await db
      .deleteFrom(table)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb.selectFrom("users").select("id").whereRef("users.id", "=", `${table}.accountId`),
          ),
        ),
      )
      .execute();
  }
}
