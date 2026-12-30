import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const cloudComputerStartRequestedMigration: Migration = {
  async up(db) {
    // Release the lock between attempts so reads can pass.
    await sql`set local lock_timeout = '200ms'`.execute(db);
    await sql`do $$ begin
      for attempt in 1..40 loop
        begin
          alter table public.cloud_computers add column start_requested_at timestamptz;
          return;
        exception when lock_not_available or deadlock_detected then
          if attempt = 40 then raise; end if;
          perform pg_sleep(0.3);
        end;
      end loop;
    end $$`.execute(db);
  },
};
