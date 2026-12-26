import { sql } from "kysely";
import type { Migration } from "kysely/migration";

/** Companies whose people sign in with the company's own provider, and whose Account is whose. */
export const companiesMigration: Migration = {
  async up(database) {
    await sql`set local lock_timeout = '1s'`.execute(database);
    await sql`create table public.companies (
      id text primary key check (id ~ '^company\\.[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$'),
      name text not null check (char_length(name) between 1 and 80),
      issuer text not null,
      oidc_config text not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`.execute(database);
    // `users` serves every sign-in, and all of them wait behind this while it waits for whoever
    // reads the table. So it steps back after a second and lets them go first, then tries again.
    // Before the table below: that one holds a lock on `users` too.
    // NOT VALID: no scan while the table is locked; `validateDeferredConstraints` confirms it.
    await sql`do $$ begin
      for attempt in 1..20 loop
        begin
          alter table public.users
            add column company_id text,
            add column former_company_domain text,
            add constraint users_company_id_fkey foreign key (company_id)
              references public.companies(id) on delete set null not valid;
          return;
        exception when lock_not_available then
          if attempt = 20 then raise; end if;
          perform pg_sleep(1);
        end;
      end loop;
    end $$`.execute(database);
    await sql`create table public.company_domains (
      id text primary key check (id = lower(id)),
      company_id text not null references public.companies(id) on delete cascade,
      token text not null,
      proven_at timestamptz
    )`.execute(database);
    await sql`create table public.company_allowances (
      id text primary key references public.users(id) on delete cascade,
      company_id text not null references public.companies(id) on delete cascade,
      expires_at timestamptz not null,
      used_at timestamptz
    )`.execute(database);
  },
};
