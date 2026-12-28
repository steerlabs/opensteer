import { sql } from "kysely";
import type { Migration } from "kysely/migration";

/**
 * People who have a cloud browser and no Cloud Computer, and who gets in at all; see
 * browser-only.ts. Only adds. Until an operator opens places nobody can have one, and an Account of
 * before passes such a row by. What is said here of a computer (`what`, `size`) is room for the same
 * door in front of Cloud Computers: nothing reads it yet.
 *
 * Why the row counts as gone (`tombstoned_at`): the machine builder is given every other row, in one
 * strictly read list of real Opensteers. This row has none, so it is in no such list, nor in that of
 * an Account of before, which answers beside a new one during a rollout.
 */
export const browserOnlyMigration: Migration = {
  async up(db) {
    // As in 0085: whoever reads a Cloud Computer or signs in waits behind this while it waits for
    // the tables, so it steps back soon, lets them through and tries again.
    await sql`set local lock_timeout = '200ms'`.execute(db);
    await sql`do $$ begin
      for attempt in 1..40 loop
        begin
          alter table public.cloud_computers
            add column browser_only boolean not null default false,
            add constraint browser_only_has_no_computer
              check (not browser_only or tombstoned_at is not null);
          -- Whether the browser service was told to stop it for good, or to let it go on, and how
          -- far that is. The due time is on the row, as a closing's is.
          alter table public.cloud_computer_browsers
            add column stopped boolean not null default false,
            add column stop_order bigint,
            add column stop_asked_at timestamptz,
            add column stop_due_at timestamptz,
            add column handed_back_ms bigint check (handed_back_ms >= 0);
          create index cloud_browser_stops on public.cloud_computer_browsers(stop_due_at)
            where stop_due_at is not null;
          create unique index cloud_computers_one_browser_only on public.cloud_computers(account_id)
            where browser_only and deletion_requested_at is null;
          create table public.admission_settings (
            what text primary key check (what in ('browser', 'computer')),
            places integer not null default 0 check (places >= 0),
            browsers_each integer not null default 1 check (browsers_each between 1 and 8),
            -- How long somebody may stay who comes in, and which terms they agree to.
            days integer not null default 56 check (days between 1 and 3660),
            terms text,
            paused boolean not null default false
          );
          insert into public.admission_settings (what) values ('browser'), ('computer');
          create table public.admissions (
            -- As every sign-in keeps it (normalizeIdentityEmail).
            email text not null,
            what text not null references public.admission_settings(what),
            -- Set once somebody has signed in with it. The row goes with their Account.
            account_id text references public.users(id) on delete cascade,
            waiting_since timestamptz,
            invited_at timestamptz,
            invited_until timestamptz,
            entered_at timestamptz,
            -- Which terms they agreed to when they came in.
            agreed_to text,
            -- Until when they may stay.
            ends_at timestamptz,
            size text,
            primary key (email, what),
            unique (account_id, what),
            check ((invited_at is null) = (invited_until is null)),
            check (entered_at is null or (account_id is not null and invited_at is not null)),
            check (entered_at is null or agreed_to is not null)
          );
          create index admissions_waiting on public.admissions(what, waiting_since)
            where waiting_since is not null;
          -- Stays when the Account goes.
          create table public.stopped_people (
            id uuid primary key default gen_random_uuid(),
            account_id text references public.users(id) on delete set null,
            -- Keyed digests of their address and their sign-ins at Google and Apple. Nothing to
            -- read once the Account is gone.
            known_by text[] not null check (cardinality(known_by) > 0),
            stopped_at timestamptz not null default now()
          );
          return;
        exception when lock_not_available or deadlock_detected then
          if attempt = 40 then raise; end if;
          perform pg_sleep(0.3);
        end;
      end loop;
    end $$`.execute(db);
  },
};
