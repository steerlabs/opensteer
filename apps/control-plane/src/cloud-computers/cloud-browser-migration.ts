import { sql } from "kysely";
import type { Migration } from "kysely/migration";

// The job is the due time on its subject. Neither queue contains a request body.
export const cloudBrowserMigration: Migration = {
  async up(db) {
    // PostgreSQL runs the pending migrations in one transaction. Bound each
    // lock wait before the first ALTER and the foreign key to auth_sessions.
    await sql`set local lock_timeout = '10s'`.execute(db);
    await sql`
 alter table cloud_computer_egress_endpoints add column country text check(country ~ '^[A-Z]{2}$');
 create table cloud_computer_browsers(
   browser text primary key, allocation text unique not null,
   computer_id text not null references cloud_computers(id), deployment_id text not null,
   state text not null check(state in ('first','open','closing','closed')),
   endpoint_id text, country text, exit_version integer not null default 0,
   close_due_at timestamptz, closed_at timestamptz, close_ms bigint check(close_ms>=0),
   check ((state='closed')=(closed_at is not null and close_ms is not null))
 );
 create unique index cloud_browser_current on cloud_computer_browsers(computer_id) where state<>'closed';
 create index cloud_browser_pending on cloud_computer_browsers(close_due_at) where close_due_at is not null;
 create table cloud_browser_grants(
   grant_id text primary key, deployment_id text not null, session_id text not null references auth_sessions(id) on delete cascade,
   authorization_code_id text
 );
 create index cloud_browser_sessions on cloud_browser_grants(session_id);
 create table cloud_browser_sign_ins(
   browser text references cloud_computer_browsers(browser), who text not null, grant_id text,
   expires_at timestamptz not null, revoked_at timestamptz, end_due_at timestamptz,
   resume_after_end boolean not null default false,
   primary key(browser,who)
 );
 create index cloud_browser_ends on cloud_browser_sign_ins(end_due_at) where end_due_at is not null;
 create index cloud_browser_expiry on cloud_browser_sign_ins(expires_at) where revoked_at is null;
 create index cloud_browser_grant_sign_ins on cloud_browser_sign_ins(grant_id);

 -- Fence all ways of losing this computer, including a replacement Home and
 -- billing reconciliation, in the transaction that changes entitlement.
 create function cloud_browser_retire() returns trigger language plpgsql as $$
 begin
  if new.deletion_requested_at is not null or new.state='deleted' or new.billing_status='canceled'
     or old.account_id is distinct from new.account_id or old.deployment_id is distinct from new.deployment_id then
    update cloud_computer_browsers set state='closing',close_due_at=now()
       where computer_id=new.id and state in ('first','open');
  elsif new.billing_status<>'active' or new.state='suspended' then
    -- A payment hold ends every connection (including agent), but keeps the disk.
    update cloud_browser_sign_ins s set revoked_at=now(),end_due_at=now(),resume_after_end=true
     from cloud_computer_browsers b where b.computer_id=new.id and b.browser=s.browser
       and b.state in ('first','open') and s.revoked_at is null;
  end if;
  return new;
 end $$;
 create trigger cloud_browser_retire after update of deletion_requested_at,state,billing_status,account_id,deployment_id
    on cloud_computers for each row execute function cloud_browser_retire();

 -- Older Home sessions carry no exchange reference. End each person, never the agent.
 create function cloud_browser_logout() returns trigger language plpgsql as $$
 begin
  update cloud_browser_sign_ins s set revoked_at=now(),end_due_at=now(),
   resume_after_end=not exists(select from cloud_browser_grants g where g.grant_id=s.grant_id and g.session_id=old.id)
  from cloud_computer_browsers b join cloud_computers c on c.id=b.computer_id
  where b.browser=s.browser and c.account_id=old.user_id and s.who<>'agent' and s.revoked_at is null
    and (exists(select from cloud_browser_grants g where g.grant_id=s.grant_id and g.session_id=old.id)
      or (exists(select from cloud_browser_sign_ins u where u.browser=b.browser and u.grant_id is null and u.who<>'agent' and u.revoked_at is null)
          and not exists(select from cloud_browser_grants g join cloud_browser_sign_ins m on m.grant_id=g.grant_id
             where m.browser=b.browser and g.session_id=old.id)));
  return old;
 end $$;
 create trigger cloud_browser_logout before delete on auth_sessions for each row execute function cloud_browser_logout();
 `.execute(db);
  },
};

// A lost /first response may already have started a guest. Existing rows cannot
// prove otherwise. New identities begin mutable until the first attempted launch.
export const deviceExitMigration: Migration = {
  async up(db) {
    await sql`
 alter table cloud_computer_browsers
   add column start_attempted boolean not null default true,
   add column applied_version integer,
   add column exit_device_id text,
   add column exit_revision integer,
   add constraint exit_revision_pair check ((exit_device_id is null)=(exit_revision is null));
 alter table cloud_computer_browsers alter column start_attempted set default false;
 create table cloud_browser_exit_devices(
   browser text not null references cloud_computer_browsers(browser) on delete cascade,
   device_id text not null, revision integer not null, registration text unique not null,
   public_key text, state text not null check(state in ('pending','enabled','removing','removed')),
   seen_at timestamptz, up boolean not null default false, primary key(browser,device_id)
 );
 create unique index cloud_browser_exit_exclusive on cloud_browser_exit_devices(public_key) where public_key is not null;
 create unique index cloud_browser_exit_assignment on cloud_computer_browsers(exit_device_id)
 where exit_device_id is not null and state<>'closed';
 `.execute(db);
  },
};

// Only the non-secret binding and comparison travel with a pending hand-back.
// Retain the old device's reservation until that unit has really gone away.
export const appliedExitMigration: Migration = {
  async up(db) {
    await sql`
      alter table cloud_computer_browsers add column exit_change jsonb;
      create index cloud_browser_exit_changes on cloud_computer_browsers(browser)
        where exit_change is not null and state in ('first','open');
    `.execute(db);
  },
};

// A pooled proxy has a URL. A fleet registration has only the registry UUID,
// a country and a sealed pair. The controller alone knows its transport.
export const fleetEgressMigration: Migration = {
  async up(db) {
    await sql`
     alter table cloud_computer_egress_endpoints
       alter column url drop not null, alter column username drop not null,
       add column sealed_username text,
       add column requires_cleartext_auth boolean not null default false,
       add column consent_at timestamptz, add column consent_account_id text,
       add constraint egress_shape check (
         (url is not null and username is not null and sealed_username is null and not requires_cleartext_auth)
         or (url is null and username is null and sealed_username is not null and country is not null and public_address is null)
       ),
       add constraint egress_approval check (
         (consent_at is null and consent_account_id is null)
         or (consent_at is not null and consent_account_id is not null and requires_cleartext_auth and not needs_rotation and not retired)
       );
     create function clear_egress_consent() returns trigger language plpgsql as $$
     begin
       -- Binding an additional product of the same owner does not transfer the registration.
       if (old.computer_id is not null and old.computer_id is distinct from new.computer_id)
         or new.needs_rotation or old.sealed_password is distinct from new.sealed_password
         or old.sealed_username is distinct from new.sealed_username
         or old.requires_cleartext_auth is distinct from new.requires_cleartext_auth then
           new.consent_at=null;
           new.consent_account_id=null;
       end if;
       return new;
     end $$;
     create trigger clear_egress_consent before update on cloud_computer_egress_endpoints
       for each row execute function clear_egress_consent();
   `.execute(db);
  },
};

// Browser and portal grants are bound to their Account session. Only a verified
// native app can keep a browser after that session ends (Account migration 0072).
export const nativeBrowserGrantsMigration: Migration = {
  async up(db) {
    await sql`
      alter table cloud_browser_grants
        alter column session_id drop not null,
        add column native_client_id text,
        add constraint cloud_browser_grant_source check (
          (session_id is not null and native_client_id is null) or
          (session_id is null and native_client_id is not null and authorization_code_id is not null)
        );

      -- Only convert a previous named grant when it identifies one live native
      -- client of this account. Ambiguous or unnamed credentials remain session-bound.
      with verified as (
        select g.grant_id, min(r.client_id) as client_id
        from cloud_browser_grants g
        join auth_sessions a on a.id = g.session_id
        join oauth_refresh_token r on r.user_id = a.user_id and r.session_id = a.id
          and r.authorization_code_id = g.authorization_code_id
        join oauth_clients app on app.client_id = r.client_id
        where r.revoked is null and r.expires_at > now() and not app.disabled
          and (app.reference_id = 'official-native' or app.reference_id like 'official-native:%')
        group by g.grant_id having count(distinct r.client_id) = 1
      )
      update cloud_browser_grants g set session_id = null, native_client_id = verified.client_id
        from verified where g.grant_id = verified.grant_id;

      -- Website grants have a single owner. This projection follows the Account
      -- session a portal tab currently stands on, including a same-person replacement.
      create view cloud_browser_grant_sources as
        select grant_id, deployment_id, account_session_id as session_id,
               null::text as native_client_id, null::text as authorization_code_id
          from account_host_browser_grants
        union all
        select grant_id, deployment_id, session_id, native_client_id, authorization_code_id
          from cloud_browser_grants;

      -- PostgreSQL runs BEFORE triggers in name order. On a single session
      -- deletion take sign-ins and their stop counters before 0072 names the
      -- surviving app refresh tokens. Bulk deletes prelock these same rows.
      alter trigger cloud_browser_logout on auth_sessions rename to auth_sessions_end_cloud_browsers;

      -- An unmatched website logout can only invalidate unbound legacy windows.
      -- It must never interrupt the app beside them.
      create or replace function cloud_browser_logout() returns trigger language plpgsql as $$
      begin
        with ending as (
          select s.browser, s.who
          from cloud_browser_sign_ins s join cloud_computer_browsers b using (browser)
          join cloud_computers c on c.id=b.computer_id
          where c.account_id=old.user_id and s.who<>'agent' and s.revoked_at is null
            and (exists(select from cloud_browser_grant_sources g where g.grant_id=s.grant_id and g.session_id=old.id)
              or (s.grant_id is null and not exists(
                select from cloud_browser_grant_sources g join cloud_browser_sign_ins m on m.grant_id=g.grant_id
                where m.browser=b.browser and g.session_id=old.id)))
          order by s.browser,s.who for no key update of s
        )
        update cloud_browser_sign_ins s set revoked_at=now(),end_due_at=now(),
          resume_after_end=s.grant_id is null
        from ending e where s.browser=e.browser and s.who=e.who;
        return old;
      end $$;
    `.execute(db);
  },
};
