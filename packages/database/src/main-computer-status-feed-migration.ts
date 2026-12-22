import { sql, type Kysely } from "kysely";

export const mainComputerStatusFeedMigrationName = "0233_main_computer_status_feed";

/**
 * What the apps show of the main computer ("Opensteer is paused") was only in the shell's
 * snapshot, so an app that resumed from a saved shell kept showing what was true when it was
 * saved. It is a row of the shell's feed now, and every app reads its shell once more.
 */
export async function applyMainComputerStatusFeed(database: Kysely<unknown>): Promise<void> {
  await sql`
    do $$
    declare
      constraint_name text;
    begin
      for constraint_name in
        select conname
        from pg_constraint
        where conrelid = 'client_changes'::regclass
          and contype = 'c'
          and pg_get_constraintdef(oid) like '%attention%'
      loop
        execute format('alter table client_changes drop constraint %I', constraint_name);
      end loop;
    end $$;
    alter table client_changes add constraint client_changes_entity_kind_check check (
      (entity_kind = 'scope') = (operation = 'reset')
      and ((scope_key = 'shell' and entity_kind in
        ('task','visit','attention','main-computer','scope'))
      or (scope_key <> 'shell' and entity_kind in
        ('thread','run-queue','queue-entry','assignment','request','item','node','scope')))
    );
    update client_sync_state set epoch = gen_random_uuid();
  `.execute(database);
}
