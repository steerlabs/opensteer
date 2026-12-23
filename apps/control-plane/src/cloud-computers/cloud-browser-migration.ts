import { sql } from "kysely";
import type { Migration } from "kysely/migration";

/**
 * A Cloud Computer's browser, who may use it, and the work owed to the service that runs it. A
 * pending job is the due time on its own row, so no queue holds a request, a login or a ticket.
 */
export const cloudBrowserMigration: Migration = {
  async up(db) {
    // PostgreSQL runs the pending migrations in one transaction. Bound each lock wait before the
    // first ALTER and the foreign key to auth_sessions, which every sign-in writes.
    await sql`set local lock_timeout = '10s'`.execute(db);
    await sql`
      -- An exit has its registry id, a country and a sealed login. Only the browser service knows
      -- its address. A row with an address belongs to the earlier browser pool.
      alter table cloud_computer_egress_endpoints
        alter column url drop not null, alter column username drop not null,
        add column country text check (country ~ '^[A-Z]{2}$'),
        add column sealed_username text,
        add constraint egress_shape check (
          (url is not null and username is not null and sealed_username is null)
          or (url is null and username is null and sealed_username is not null
              and country is not null and public_address is null)
        );
      -- Nothing serves an address of that pool any more: none stands in the way of a new exit.
      update cloud_computer_egress_endpoints set computer_id = null, needs_rotation = true
        where url is not null and computer_id is not null;

      create table cloud_computer_browsers (
        browser text primary key,
        allocation text unique not null,
        computer_id text not null references cloud_computers(id),
        deployment_id text not null,
        state text not null check (state in ('first','open','closing','closed')),
        -- False until the first request that could have made anything at the service.
        start_attempted boolean not null default false,
        endpoint_id text,
        country text,
        exit_version integer not null default 0,
        applied_version integer,
        fleet_acknowledged_version integer check (fleet_acknowledged_version >= 0),
        exit_device_id text,
        exit_revision integer,
        exit_change jsonb,
        operation_number bigint not null default 0 check (operation_number >= 0),
        claim_id uuid,
        claim_until timestamptz,
        close_due_at timestamptz,
        closed_at timestamptz,
        close_ms bigint check (close_ms >= 0),
        check ((state = 'closed') = (closed_at is not null and close_ms is not null)),
        check ((exit_device_id is null) = (exit_revision is null)),
        check ((claim_id is null) = (claim_until is null))
      );
      -- One current browser each. An earlier one may still be closing.
      create unique index cloud_browser_current on cloud_computer_browsers(computer_id)
        where state in ('first','open');
      create index cloud_browser_computer on cloud_computer_browsers(computer_id);
      create index cloud_browser_deployment on cloud_computer_browsers(deployment_id);
      create index cloud_browser_pending on cloud_computer_browsers(close_due_at)
        where close_due_at is not null;
      create index cloud_browser_exit_changes on cloud_computer_browsers(browser)
        where exit_change is not null and state in ('first','open');
      create unique index cloud_browser_exit_assignment on cloud_computer_browsers(exit_device_id)
        where exit_device_id is not null and state <> 'closed';

      create table cloud_browser_exit_devices (
        browser text not null references cloud_computer_browsers(browser) on delete cascade,
        device_id text not null,
        revision integer not null,
        registration text unique not null,
        public_key text,
        state text not null check (state in ('pending','enabled','removing','removed')),
        seen_at timestamptz,
        up boolean not null default false,
        primary key (browser, device_id)
      );
      create unique index cloud_browser_exit_exclusive on cloud_browser_exit_devices(public_key)
        where public_key is not null;

      -- What backs an app's sign-in to a Home: the Account session it was issued to, or a native
      -- app's own sign-in, which can outlive that session (0072).
      create table cloud_browser_grants (
        grant_id text primary key,
        deployment_id text not null,
        session_id text references auth_sessions(id) on delete cascade,
        native_client_id text,
        authorization_code_id text,
        constraint cloud_browser_grant_source check (
          (session_id is not null and native_client_id is null)
          or (session_id is null and native_client_id is not null and authorization_code_id is not null)
        )
      );
      create index cloud_browser_sessions on cloud_browser_grants(session_id);
      -- A website sign-in already has its row (0073), which follows the Account session its tab
      -- stands on.
      create view cloud_browser_grant_sources as
        select grant_id, deployment_id, account_session_id as session_id,
               null::text as native_client_id, null::text as authorization_code_id
          from account_host_browser_grants
        union all
        select grant_id, deployment_id, session_id, native_client_id, authorization_code_id
          from cloud_browser_grants;

      -- When a person last signed out everywhere. An app whose Home alone vouches for it has no
      -- grant that could end, so it is measured by this.
      create table account_sign_outs (
        account_id text primary key references users(id) on delete cascade,
        at timestamptz not null
      );

      -- No grant: an app that signed in before its Opensteer moved onto this computer. The Home
      -- alone vouches for it. It ends there, or when the person signs out everywhere.
      create table cloud_browser_sign_ins (
        browser text references cloud_computer_browsers(browser),
        who text not null,
        grant_id text,
        expires_at timestamptz not null,
        revoked_at timestamptz,
        end_due_at timestamptz,
        end_order bigint,
        resume_after_end boolean not null default false,
        primary key (browser, who)
      );
      create index cloud_browser_ends on cloud_browser_sign_ins(end_due_at)
        where end_due_at is not null;
      create index cloud_browser_expiry on cloud_browser_sign_ins(expires_at)
        where revoked_at is null;
      create index cloud_browser_grant_sign_ins on cloud_browser_sign_ins(grant_id);

      -- Number every real stop, however it came about, and never a retry of its due time. Both
      -- arms of an upsert take the sign-in before the browser, as acknowledging an end does.
      create function cloud_browser_sign_ins_number_end() returns trigger language plpgsql as $$
      declare assigned bigint;
      begin
        update cloud_computer_browsers set operation_number = operation_number + 1
          where browser = new.browser returning operation_number into strict assigned;
        update cloud_browser_sign_ins set end_order = assigned
          where browser = new.browser and who = new.who;
        return null;
      end $$;
      create trigger cloud_browser_sign_ins_number_end
        after insert or update of revoked_at on cloud_browser_sign_ins
        for each row when (new.end_due_at is not null)
        execute function cloud_browser_sign_ins_number_end();

      -- Every way of losing the computer, in the transaction that changes it. Deleting it, giving
      -- it to somebody else or claiming it for another Opensteer erases the browser. A payment
      -- hold, a suspension or an Opensteer that moved away ends every connection, agents
      -- included, and keeps the browser for as long as the computer is kept.
      create function cloud_browser_retire() returns trigger language plpgsql as $$
      declare gone boolean := new.deletion_requested_at is not null or new.state = 'deleted'
        or old.account_id is distinct from new.account_id;
      begin
        -- The sign-ins before the browser, in key order, as every writer of both takes them.
        if not gone and (new.billing_status <> 'active' or new.state = 'suspended'
            or new.deployment_id is null) then
          perform 1 from cloud_browser_sign_ins s join cloud_computer_browsers b using (browser)
            where b.computer_id = new.id and b.state in ('first','open') and s.revoked_at is null
            order by s.browser, s.who for no key update of s;
          update cloud_browser_sign_ins s
            set revoked_at = now(), end_due_at = now(), resume_after_end = true
            from cloud_computer_browsers b
            where b.computer_id = new.id and b.browser = s.browser
              and b.state in ('first','open') and s.revoked_at is null;
        end if;
        update cloud_computer_browsers set
            state = case when start_attempted then 'closing' else 'closed' end,
            close_due_at = case when start_attempted then now() end,
            closed_at = case when start_attempted then null else now() end,
            close_ms = case when start_attempted then null else 0 end
          where computer_id = new.id and state in ('first','open')
            and (gone or deployment_id <> new.deployment_id);
        return new;
      end $$;
      create trigger cloud_browser_retire
        after update of deletion_requested_at, state, billing_status, account_id, deployment_id
        on cloud_computers for each row execute function cloud_browser_retire();

      -- Signing out of the Account queues the stop before the deletion cascades to its grant. All
      -- its sign-ins first, then each browser in turn, whose stop number the update takes.
      create function cloud_browser_logout() returns trigger language plpgsql as $$
      declare
        browsers text[];
        ending text;
      begin
        with held as (
          select s.browser
          from cloud_browser_sign_ins s join cloud_computer_browsers b using (browser)
          join cloud_computers c on c.id = b.computer_id
          where c.account_id = old.user_id and s.revoked_at is null
            and exists (select from cloud_browser_grant_sources g
              where g.grant_id = s.grant_id and g.session_id = old.id)
          order by s.browser, s.who for no key update of s
        )
        select array_agg(distinct browser order by browser) into browsers from held;
        foreach ending in array coalesce(browsers, '{}') loop
          update cloud_browser_sign_ins s set revoked_at = now(), end_due_at = now()
            where s.browser = ending and s.revoked_at is null
              and exists (select from cloud_browser_grant_sources g
                where g.grant_id = s.grant_id and g.session_id = old.id);
        end loop;
        return old;
      end $$;
      -- BEFORE triggers run in name order: the sign-ins and their stop numbers come before 0072
      -- names the surviving app refresh tokens, as a bulk sign-out locks them.
      create trigger auth_sessions_end_cloud_browsers before delete on auth_sessions
        for each row execute function cloud_browser_logout();
    `.execute(db);
  },
};
