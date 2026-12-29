import { sql } from "kysely";
import type { Migration } from "kysely/migration";

/**
 * A second browser service, for people without a Cloud Computer; see browser-fleet.ts. Only adds.
 *
 * An Account from before it, beside this one during a rollout, knows one service. A call about a
 * browser of the second is not that Account's to make: the database refuses it the claim that
 * precedes every call, for the reason it knows for coming back later (`busy` in
 * browser-operations.ts), and what is owed waits for the new one. The second service's exits are in
 * a table of their own.
 */
export const browserFleetMigration: Migration = {
  async up(db) {
    // As in browser-only-migration.ts: it steps back soon, lets whoever waits behind it through and tries again.
    await sql`set local lock_timeout = '200ms'`.execute(db);
    await sql`do $$ begin
      for attempt in 1..40 loop
        begin
          create function public.cloud_browser_claim_fleet() returns trigger language plpgsql as $f$
          begin
            if (substr(new.claim_id::text, 15, 1) = '8') is distinct from
              (substring(regexp_replace(new.browser, '^x-', '') from '^([a-z])-') is not null)
            then
              raise exception 'This browser is at another browser service' using errcode = '55P03';
            end if;
            return new;
          end $f$;
          create trigger cloud_browser_claim_fleet
            before insert or update of claim_id on public.cloud_computer_browsers
            for each row when (new.claim_id is not null)
            execute function public.cloud_browser_claim_fleet();
          create table public.cloud_browser_second_exits
            (like public.cloud_computer_egress_endpoints including all);
          alter table public.cloud_browser_second_exits
            add foreign key (computer_id) references public.cloud_computers(id);
          return;
        exception when lock_not_available or deadlock_detected then
          if attempt = 40 then raise; end if;
          perform pg_sleep(0.3);
        end;
      end loop;
    end $$`.execute(db);
  },
};
