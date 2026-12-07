import { sql, type Kysely } from "kysely";

export const sessionSignedInAtMigrationName = "0160_auth_session_signed_in_at";

/**
 * When the person last signed in to their Opensteer account, as the Account signed it into the
 * grant this session was made from. A session bound to no device proves the person present by
 * a recent sign-in; a session without it never does.
 */
export async function applySessionSignedInAt(database: Kysely<unknown>): Promise<void> {
  await sql`alter table auth_sessions add column if not exists signed_in_at timestamptz`.execute(
    database,
  );
}
