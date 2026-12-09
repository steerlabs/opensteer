import { sql, type Kysely } from "kysely";

export const dropAccountDirectoryMigrationName = "0157_drop_account_directory_contract";

/**
 * A Home is reached by the one Account that owns it, so it publishes no list of who may
 * sign in. The projection queue, the provider row it was keyed by, and the triggers that
 * fed it go; nothing in a released Home wrote the provider row.
 */
export async function applyDropAccountDirectory(database: Kysely<unknown>): Promise<void> {
  await sql`
    drop trigger if exists auth_accounts_account_directory_projection on auth_accounts;
    drop trigger if exists users_account_directory_projection_update on users;
    drop trigger if exists users_account_directory_projection_delete on users;
    drop function if exists opensteer_project_auth_account_change();
    drop function if exists opensteer_project_user_change();
    drop function if exists opensteer_refresh_account_directory_user(text);
    drop function if exists opensteer_set_account_directory_projection(text, text, text, boolean);
    drop table if exists account_directory_projections, account_directory_provider;
  `.execute(database);
}
