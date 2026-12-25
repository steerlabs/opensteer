import { sql, type Kysely } from "kysely";

export const hostedBrowserLogoutChannel = "hosted_browser_logout";
export const hostedBrowserLogoutNotifyMigrationName = "0267_hosted_browser_logout_notify";

export async function applyHostedBrowserTabs(db: Kysely<unknown>) {
  await sql`
 alter table browser_profiles add column hosted_browser_id text unique;
 create table hosted_browser_tabs (
   browser_id text not null, guest_id text not null, tab_id text not null unique,
   owner_id text not null, document_id text, revision bigint not null default 1,
   closed boolean not null default false, primary key(browser_id,guest_id)
 );
 create table hosted_browser_visits(browser_id text not null, visit_id text not null,primary key(browser_id,visit_id));
 -- A session deletion (including device removal, bulk revocation and expiry)
 -- leaves an outbox entry even if Account is unreachable at that moment.
 create table hosted_browser_sessions (
   session_id text primary key,expires_at timestamptz not null, ended boolean not null default false
 );
 create function hosted_browser_logout() returns trigger language plpgsql as $$
 begin
  update hosted_browser_sessions set ended=true where session_id=old.id;
  return old;
 end $$;
 create trigger hosted_browser_logout before delete on auth_sessions for each row execute function hosted_browser_logout();
 `.execute(db);
}

/** Tells the Host, on commit, of every end waiting to be sent, whoever wrote it. */
export async function applyHostedBrowserLogoutNotify(db: Kysely<unknown>) {
  await sql`
 create function hosted_browser_ended() returns trigger language plpgsql as $$
 begin
  perform pg_notify('hosted_browser_logout', '');
  return null;
 end $$;
 create trigger hosted_browser_ended after insert or update on hosted_browser_sessions
  for each row when (new.ended) execute function hosted_browser_ended();
 `.execute(db);
}
