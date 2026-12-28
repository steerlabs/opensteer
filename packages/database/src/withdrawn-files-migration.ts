import { sql, type Kysely } from "kysely";

export const withdrawnFilesMigrationName = "0273_withdrawn_files";

/**
 * `attachments.sole_use`: this Home saw the file's upload and every use of it since, and the only
 * one was the message that owns it. Nothing is known of the files already here, so they start
 * without it, and without it a file is never collected with its withdrawn message.
 */
export async function applyWithdrawnFiles(database: Kysely<unknown>): Promise<void> {
  await sql`alter table attachments add column sole_use boolean not null default false`.execute(
    database,
  );
}
