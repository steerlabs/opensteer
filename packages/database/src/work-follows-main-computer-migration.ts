import { sql, type Kysely } from "kysely";

export const workFollowsMainComputerMigrationName = "0240_work_follows_main_computer";

/** The tasks a change of the main computer left to be placed on the new one (`following-work.ts`). */
export async function applyWorkFollowsMainComputer(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table threads add column follows_main_computer boolean not null default false
  `.execute(database);
  await sql`
    create index threads_following_main_computer on threads(id) where follows_main_computer
  `.execute(database);
}
