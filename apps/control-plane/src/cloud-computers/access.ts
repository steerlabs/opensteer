import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const computerAccessMigration: Migration = {
  async up(db) {
    await sql`set local lock_timeout = '200ms'`.execute(db);
    await sql`do $migration$ begin
      for attempt in 1..40 loop
        begin
          -- Feed readers take the tables in reverse order. Release every lock before retrying.
          lock table public.home_releases, public.users, public.cloud_computers
            in access exclusive mode nowait;
          lock table public.oauth_access_tokens, public.oauth_refresh_token, public.auth_sessions
            in share row exclusive mode nowait;
          alter table public.users
            add column cloud_stopped boolean not null default false,
            add column cloud_stop_owned boolean not null default false;
          alter table public.cloud_computers
            add column account_stopped boolean not null default false,
            add column access_change text check (access_change in ('cut', 'resume'));

          -- OAuth and Connect rank before the computer. Record the work here
          -- and lock in order in the next transaction, even across a fast resume.
          create function public.cloud_computer_access_change() returns trigger
          language plpgsql as $$
          begin
            if new.oidc_client_id is null then
              new.access_change := null;
            elsif new.state is distinct from old.state or
                new.deletion_requested_at is distinct from old.deletion_requested_at then
              new.access_change := case
                when new.state <> 'active' or new.deletion_requested_at is not null
                  or old.access_change = 'cut' then 'cut'
                else 'resume' end;
            end if;
            return new;
          end $$;
          create trigger zzz_cloud_computer_access_change before update on public.cloud_computers
            for each row execute function public.cloud_computer_access_change();

          -- A concurrent sign-in commits before session cleanup or observes the stop.
          create function public.check_account_stop() returns trigger
          language plpgsql as $$
          begin
            if (select cloud_stopped from public.users where id = new.user_id for key share) then
              raise exception 'Account is stopped' using errcode = '42501';
            end if;
            return new;
          end $$;
          create trigger check_account_stop before insert on public.oauth_access_tokens
            for each row execute function public.check_account_stop();
          create trigger check_account_stop before insert on public.oauth_refresh_token
            for each row execute function public.check_account_stop();
          create trigger check_account_stop before insert on public.auth_sessions
            for each row execute function public.check_account_stop();
          return;
        exception when lock_not_available or deadlock_detected then
          if attempt = 40 then raise; end if;
          perform pg_sleep(0.3);
        end;
      end loop;
    end $migration$`.execute(db);
  },
};

export const computerAccessBeforeUpgradeMigrationName = "0097_computer_access_before_upgrade";

export const computerAccessBeforeUpgradeMigration: Migration = {
  async up(db) {
    await sql`set local lock_timeout = '200ms'`.execute(db);
    await sql`do $migration$ begin
      for attempt in 1..40 loop
        begin
          -- Replace the trigger function in place (no table DDL lock) so an emergency account
          -- stop also queues a cut when the computer was already suspended or deleting, and
          -- queue cuts for rows left non-active before 0090 whose OIDC client is still enabled.
          create or replace function public.cloud_computer_access_change() returns trigger
          language plpgsql as $$
          begin
            if new.oidc_client_id is null then
              new.access_change := null;
            elsif new.state is distinct from old.state
                or new.deletion_requested_at is distinct from old.deletion_requested_at then
              new.access_change := case
                when new.state <> 'active' or new.deletion_requested_at is not null
                  or new.account_stopped or old.access_change = 'cut' then 'cut'
                else 'resume' end;
            elsif new.account_stopped and not old.account_stopped
                and (
                  new.state = 'active'
                  or not exists (
                    select 1 from public.oauth_clients o
                    where o.client_id = new.oidc_client_id
                      and o.reference_id = 'cloud-computer:' || new.id
                      and o.disabled
                  )
                ) then
              new.access_change := 'cut';
            end if;
            return new;
          end $$;

          with target as (
            select c.id
            from public.cloud_computers c
            where c.oidc_client_id is not null
              and (c.state <> 'active' or c.deletion_requested_at is not null or c.account_stopped)
              and c.access_change is distinct from 'cut'
              and not exists (
                select 1 from public.oauth_clients o
                where o.client_id = c.oidc_client_id
                  and o.reference_id = 'cloud-computer:' || c.id
                  and o.disabled
              )
            order by c.id
            for no key update of c nowait
          )
          update public.cloud_computers c
          set access_change = 'cut'
          from target
          where c.id = target.id;
          return;
        exception when lock_not_available or deadlock_detected then
          if attempt = 40 then raise; end if;
          perform pg_sleep(0.3);
        end;
      end loop;
    end $migration$`.execute(db);
  },
};
