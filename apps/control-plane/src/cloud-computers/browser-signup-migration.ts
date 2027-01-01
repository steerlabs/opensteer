import type { Kysely } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";

/** Kept separate so the previous Account can run its strict Kysely migrator on restart.
 * This step owns no foreign key or lock on a pre-existing application table. */
export const browserSignupSql = `DO $signup$
DECLARE permission record;
BEGIN
  SET LOCAL lock_timeout = '2s';
  PERFORM pg_advisory_xact_lock(hashtextextended('browser-schema-20261231', 0));
  IF to_regclass('public.browser_schema_lock') IS NULL THEN
    CREATE TABLE public.browser_schema_lock (id integer PRIMARY KEY CHECK (id = 1));
    INSERT INTO public.browser_schema_lock(id) VALUES (1);
  END IF;
  PERFORM id FROM public.browser_schema_lock WHERE id = 1 FOR UPDATE;
  IF to_regclass('public.browser_schema_migrations') IS NULL THEN
    CREATE TABLE public.browser_schema_migrations (
      name text PRIMARY KEY, installed_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
  END IF;
  IF EXISTS (SELECT FROM public.browser_schema_migrations
             WHERE name = 'browser_signup_v1') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM public.kysely_migration
                 WHERE name = '0097' || '_computer_access_before_upgrade') THEN
    RAISE EXCEPTION 'Apply the Account migrations through 0097 first';
  END IF;
  CREATE TABLE public.browser_signup_settings (
    what text PRIMARY KEY CHECK (what = 'browser'),
    public_open boolean,
    places integer NOT NULL DEFAULT 0 CHECK (places >= 0),
    per_hour integer NOT NULL DEFAULT 0 CHECK (per_hour >= 0),
    terms text CHECK (terms ~ '^[a-zA-Z0-9_.-]{1,40}$')
  );
  INSERT INTO public.browser_signup_settings(what) VALUES ('browser');
  CREATE TABLE public.browser_signup_line (
    ticket bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id text NOT NULL UNIQUE,
    identity_id text NOT NULL UNIQUE,
    terms text NOT NULL,
    joined_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE TABLE public.browser_stop_actors (
    account_id text NOT NULL,
    provider text NOT NULL CHECK (provider IN ('google','apple')),
    identity_id text NOT NULL UNIQUE,
    PRIMARY KEY (account_id, provider)
  );
  -- An installation role may have custom default grants. Keep only the owner's grants.
  FOR permission IN
    SELECT DISTINCT c.relname, c.relkind, a.grantee
      FROM pg_catalog.pg_class c CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
      WHERE c.relnamespace = 'public'::regnamespace AND a.grantee <> c.relowner
        AND c.relname IN ('browser_schema_lock','browser_schema_migrations',
          'browser_signup_settings','browser_signup_line','browser_stop_actors',
          'browser_signup_line_ticket_seq')
  LOOP
    EXECUTE format('REVOKE ALL ON %s public.%I FROM %s CASCADE',
      CASE WHEN permission.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END,
      permission.relname,
      CASE WHEN permission.grantee = 0 THEN 'PUBLIC'
           ELSE quote_ident(pg_catalog.pg_get_userbyid(permission.grantee)) END);
  END LOOP;
  INSERT INTO public.browser_schema_migrations(name)
    VALUES ('browser_signup_v1');
END
$signup$;
`;

/** Earlier releases can delete an account without seeing these two tables. */
export async function cleanBrowserSignup(db: Kysely<ControlPlaneDatabaseSchema>) {
  for (const table of ["browserSignupLine", "browserStopActors"] as const) {
    await db
      .deleteFrom(table)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb.selectFrom("users").select("id").whereRef("users.id", "=", `${table}.accountId`),
          ),
        ),
      )
      .execute();
  }
}
