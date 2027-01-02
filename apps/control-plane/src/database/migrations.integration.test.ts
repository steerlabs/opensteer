import { createHash, createHmac, randomUUID } from "node:crypto";
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";
import {
  createControlPlaneAuth,
  ControlPlaneAuthenticator,
  legacyGrantName,
} from "../auth/auth.js";
import { sql } from "kysely";
import type { Kysely } from "kysely";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createControlPlaneDatabase } from "./database.js";
import type { ControlPlaneDatabaseSchema } from "./schema.js";
import { CONTROL_PLANE_BASELINE_SCHEMA_SQL } from "./baseline-schema.js";
import {
  accountNameRevisionMigration,
  directoryVisibilityMigration,
  hostIdentityMigration,
  migrateControlPlaneTo,
  migrateControlPlaneToLatest,
  migrationProvider,
  ownerDirectoryVisibilityMigration,
} from "./migrations.js";
import { browserPoolMigration } from "../cloud-computers/pool-migration.js";
import { problemReportsMigration } from "../cloud-computers/health-migration.js";
import { CloudComputerStore } from "../cloud-computers/store.js";
import { organizationsMigrationBeforeRemoval } from "./one-person-account-migration.test-support.js";
import { oneOpensteerPerAccountMigration } from "./one-opensteer-migration.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

integration("control-plane Host identity migration", () => {
  const databaseName = `opensteer_control_identity_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  let maintenance: Pool;
  let database: Kysely<ControlPlaneDatabaseSchema>;

  function urlForDatabase(name: string): string {
    const url = new URL(databaseUrl ?? "postgres://unconfigured");
    url.pathname = `/${name}`;
    return url.toString();
  }

  beforeAll(async () => {
    maintenance = new Pool({ connectionString: urlForDatabase("postgres") });
    await maintenance.query(`drop database if exists ${databaseName}`);
    await maintenance.query(`create database ${databaseName}`);
    database = createControlPlaneDatabase({
      connectionString: urlForDatabase(databaseName),
      maxConnections: 2,
    });
    await sql.raw(CONTROL_PLANE_BASELINE_SCHEMA_SQL).execute(database);
  });

  afterAll(async () => {
    await database?.destroy();
    await maintenance?.query(`drop database if exists ${databaseName}`);
    await maintenance?.end();
  });

  it("drops the epoch while preserving the Account directory Host identity", async () => {
    await sql`
      insert into public.users(id, display_name, email)
      values ('acct_11111111-1111-4111-8111-111111111111', 'Owner', 'owner@example.test')
    `.execute(database);
    await sql`
      insert into public.deployments(
        id, owner_account_id, name, reachability, active_host_instance_id,
        authority_epoch, canonical_origin, host_key_fingerprint
      ) values (
        'dep_11111111-1111-4111-8111-111111111111',
        'acct_11111111-1111-4111-8111-111111111111',
        'Home',
        'canonical',
        'hst_11111111-1111-4111-8111-111111111111',
        9,
        'https://home.example.test',
        ${`sha256:${"a".repeat(43)}`}
      )
    `.execute(database);

    await hostIdentityMigration.up(database);

    const identity = await sql<{
      readonly hostInstanceId: string;
      readonly hostKeyFingerprint: string;
    }>`
      select active_host_instance_id as "hostInstanceId",
             host_key_fingerprint as "hostKeyFingerprint"
      from public.deployments
    `.execute(database);
    expect(identity.rows[0]).toEqual({
      hostInstanceId: "hst_11111111-1111-4111-8111-111111111111",
      hostKeyFingerprint: `sha256:${"a".repeat(43)}`,
    });

    const epochColumn = await sql`
      select column_name
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'deployments'
        and column_name = 'authority_epoch'
    `.execute(database);
    expect(epochColumn.rows).toEqual([]);
  });
});

integration("control-plane owner directory visibility migration", () => {
  const databaseName = `opensteer_control_visibility_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  let maintenance: Pool;
  let database: Kysely<ControlPlaneDatabaseSchema>;

  function urlForDatabase(name: string): string {
    const url = new URL(databaseUrl ?? "postgres://unconfigured");
    url.pathname = `/${name}`;
    return url.toString();
  }

  beforeAll(async () => {
    maintenance = new Pool({ connectionString: urlForDatabase("postgres") });
    await maintenance.query(`drop database if exists ${databaseName}`);
    await maintenance.query(`create database ${databaseName}`);
    database = createControlPlaneDatabase({
      connectionString: urlForDatabase(databaseName),
      maxConnections: 2,
    });
    await sql.raw(CONTROL_PLANE_BASELINE_SCHEMA_SQL).execute(database);
    await hostIdentityMigration.up(database);
    await directoryVisibilityMigration.up(database);
  });

  afterAll(async () => {
    await database?.destroy();
    await maintenance?.query(`drop database if exists ${databaseName}`);
    await maintenance?.end();
  });

  it("drops hide markers an owner left on their own deployment and keeps a member's", async () => {
    await sql`
      insert into public.users(id, display_name, email)
      values
        ('acct_22222222-2222-4222-8222-222222222222', 'Owner', 'owner@example.test'),
        ('acct_33333333-3333-4333-8333-333333333333', 'Member', 'member@example.test')
    `.execute(database);
    await sql`
      insert into public.deployments(
        id, owner_account_id, name, reachability, active_host_instance_id,
        canonical_origin, host_key_fingerprint, account_link
      ) values (
        'dep_22222222-2222-4222-8222-222222222222',
        'acct_22222222-2222-4222-8222-222222222222',
        'This computer',
        'routed',
        'hst_22222222-2222-4222-8222-222222222222',
        'http://127.0.0.1:60470',
        ${`sha256:${"b".repeat(43)}`},
        ${JSON.stringify({
          generation: "g".repeat(43),
          issuer: "https://accounts.example.test",
          subject: "acct_22222222-2222-4222-8222-222222222222",
        })}::jsonb
      )
    `.execute(database);
    await sql`
      insert into public.deployment_directory_visibility(deployment_id, account_id, hidden_at)
      values
        ('dep_22222222-2222-4222-8222-222222222222', 'acct_22222222-2222-4222-8222-222222222222', now()),
        ('dep_22222222-2222-4222-8222-222222222222', 'acct_33333333-3333-4333-8333-333333333333', now())
    `.execute(database);

    await ownerDirectoryVisibilityMigration.up(database);

    const remaining = await sql<{ readonly accountId: string }>`
      select account_id as "accountId" from public.deployment_directory_visibility
    `.execute(database);
    expect(remaining.rows).toEqual([{ accountId: "acct_33333333-3333-4333-8333-333333333333" }]);
  });
});

integration("one Opensteer per Account migration", () => {
  const databaseName = `opensteer_control_one_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  let maintenance: Pool;
  let database: Kysely<ControlPlaneDatabaseSchema>;
  const urlForDatabase = (name: string) => {
    const url = new URL(databaseUrl ?? "postgres://unconfigured");
    url.pathname = `/${name}`;
    return url.toString();
  };
  const uuid = (digit: string) =>
    `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
  const account = (digit: string) => `acct_${uuid(digit)}`;
  const deployment = (digit: string) => `dep_${uuid(digit)}`;

  beforeAll(async () => {
    maintenance = new Pool({ connectionString: urlForDatabase("postgres") });
    await maintenance.query(`drop database if exists ${databaseName}`);
    await maintenance.query(`create database ${databaseName}`);
    database = createControlPlaneDatabase({
      connectionString: urlForDatabase(databaseName),
      maxConnections: 2,
    });
    await migrateControlPlaneTo(database, "0045_drop_hosted_apps");
  });

  afterAll(async () => {
    await database?.destroy();
    await maintenance?.query(`drop database if exists ${databaseName}`);
    await maintenance?.end();
  });

  async function insertDeployment(input: {
    readonly id: string;
    readonly owner: string;
    readonly updatedAt: string;
    readonly observedAt?: string;
    /** The published authority's shape; unset leaves the authority unpublished. */
    readonly shape?: "personal" | "team";
  }) {
    const digit = input.id.slice(4, 5);
    const envelope = input.shape
      ? JSON.stringify({ document: { deploymentShape: { kind: input.shape } } })
      : null;
    await sql`
      insert into public.deployments(
        id, owner_account_id, name, reachability, active_host_instance_id,
        canonical_origin, host_key_fingerprint, account_link, authority_envelope,
        created_at, updated_at
      ) values (
        ${input.id}, ${input.owner}, ${`Home ${digit}`}, 'routed', ${`hst_${uuid(digit)}`},
        ${`https://home-${digit}.example.test`}, ${`sha256:${digit.repeat(43)}`},
        ${JSON.stringify({
          generation: "g".repeat(43),
          issuer: "https://accounts.example.test",
          subject: input.owner,
        })}::jsonb,
        ${envelope}::jsonb,
        '2026-01-01T00:00:00Z', ${input.updatedAt}
      )
    `.execute(database);
    await sql`
      insert into public.deployment_credentials(deployment_id, token_hash)
      values (${input.id}, ${`hash-${digit}`})
    `.execute(database);
    await sql`
      insert into public.deployment_connect(deployment_id, observed_at)
      values (${input.id}, ${input.observedAt ?? null})
    `.execute(database);
  }

  it("keeps one Opensteer per Account, unlinks the rest as unlink does, and drops memberships", async () => {
    // A: two Macs, the older-looking one seen online most recently. B: a Mac and its Cloud
    // Computer. C: one Mac, untouched, that A was also a member of.
    for (const digit of ["a", "b", "c"])
      await sql`
        insert into public.users(id, display_name, email)
        values (${account(digit)}, ${`Person ${digit}`}, ${`${digit}@example.test`})
      `.execute(database);
    await insertDeployment({
      id: deployment("1"),
      owner: account("a"),
      updatedAt: "2026-05-01T00:00:00Z",
      observedAt: "2026-06-01T00:00:00Z",
    });
    await insertDeployment({
      id: deployment("2"),
      owner: account("a"),
      updatedAt: "2026-05-15T00:00:00Z",
    });
    await insertDeployment({
      id: deployment("3"),
      owner: account("b"),
      updatedAt: "2026-06-30T00:00:00Z",
      observedAt: "2026-06-30T00:00:00Z",
    });
    await insertDeployment({
      id: deployment("4"),
      owner: account("b"),
      updatedAt: "2026-01-02T00:00:00Z",
    });
    await insertDeployment({
      id: deployment("5"),
      owner: account("c"),
      updatedAt: "2026-01-02T00:00:00Z",
    });
    await sql`
      insert into public.cloud_computers (
        id, account_id, generation, state, hostname, region, server_type, release,
        readiness_started_at, phase, stripe_checkout_id, stripe_customer_id,
        stripe_subscription_id, stripe_price_id, billing_currency, billing_status,
        deployment_id, created_at, updated_at
      ) values (
        ${`cc_${uuid("b")}`}, ${account("b")}, 1, 'active', 'cc-b.home.example.test', 'us-central1-a',
        'default', '{}'::jsonb, now(), 'ready', 'cs_b', 'cus_b', 'sub_b', 'price_1', 'usd',
        'active', ${deployment("4")}, now(), now()
      )
    `.execute(database);
    await sql`
      insert into public.personal_host_account_link_challenges(
        challenge_id, owner_account_id, credential_hash, name, authority, reserved_deployment_id,
        reserved_host_instance_id, reserved_host_key_fingerprint, proof_fingerprint, state,
        challenge_expires_at, result_expires_at, activated_at, host_credential_hash,
        link_generation, operation_id
      ) values (
        ${`phc_${uuid("2")}`}, ${account("a")}, ${"c".repeat(43)}, 'Home 2', '{}'::jsonb,
        ${deployment("2")}, ${`hst_${uuid("2")}`}, ${`sha256:${"2".repeat(43)}`}, ${"p".repeat(43)},
        'activated', now(), now(), now(), ${"h".repeat(43)}, ${"g".repeat(43)}, ${`plo_${uuid("2")}`}
      )
    `.execute(database);
    await sql`
      insert into public.deployment_directory_entries(
        deployment_id, account_id, generation, present, observed_at, updated_at
      ) values (${deployment("5")}, ${account("a")}, 1, true, now(), now())
    `.execute(database);
    const ownerDeviceId = uuid("c");
    const formerMemberDeviceId = uuid("a");
    await sql`
      insert into public.notification_devices(
        id, account_id, installation_id, application, platform, aps_environment,
        token_ciphertext, token_hash, approvals_enabled, run_outcomes_enabled
      ) values
        (${ownerDeviceId}, ${account("c")}, 'install-owner-device-c', 'mobile', 'ios',
         'production', 'sealed-c', ${"c".repeat(43)}, true, true),
        (${formerMemberDeviceId}, ${account("a")}, 'install-member-device-a', 'mobile', 'ios',
         'production', 'sealed-a', ${"a".repeat(43)}, true, true)
    `.execute(database);
    const ownerNotificationId = `ntf_${uuid("c")}`;
    const memberNotificationId = `ntf_${uuid("a")}`;
    await sql`
      insert into public.notification_deliveries(
        notification_id, device_id, deployment_id, thread_id, kind, expires_at, status,
        lease_token, lease_expires_at, preview
      ) values
        (${ownerNotificationId}, ${ownerDeviceId}, ${deployment("5")}, 'thr_c', 'request-opened',
         now() + interval '5 minutes', 'pending', null, null, '{"secret":"owner"}'::jsonb),
        (${memberNotificationId}, ${formerMemberDeviceId}, ${deployment("5")}, 'thr_a', 'request-opened',
         now() + interval '5 minutes', 'pending', ${"l".repeat(43)}, now() + interval '1 minute',
         '{"secret":"member"}'::jsonb)
    `.execute(database);

    await migrateControlPlaneToLatest(database);

    // Held destructive migration 0047_one_opensteer_per_account must NOT run during
    // migrateControlPlaneToLatest: existing multi-Deployment owner rows stay untouched for 0.1.808,
    // while member-only deployment_directory_* tables are dropped by 0046_drop_deployment_directory.
    const keptBeforeHeld = await sql<{ id: string }>`
      select id from public.deployments order by id
    `.execute(database);
    expect(keptBeforeHeld.rows).toHaveLength(5);
    const tablesBeforeHeld = await sql<{ name: string }>`
      select table_name as name from information_schema.tables
      where table_schema = 'public' and table_name like 'deployment_directory%'
    `.execute(database);
    expect(tablesBeforeHeld.rows).toHaveLength(0);

    // Still verify the held cleanup migration directly for when it runs after Stable promotion.
    await oneOpensteerPerAccountMigration.up(database);

    const deliveries = await sql<{
      readonly notificationId: string;
      readonly status: string;
      readonly preview: unknown;
      readonly leaseToken: string | null;
      readonly leaseExpiresAt: Date | null;
      readonly providerOutcome: string | null;
      readonly completedAt: Date | null;
    }>`
      select notification_id, status, preview, lease_token, lease_expires_at,
        provider_outcome, completed_at
      from public.notification_deliveries
      order by notification_id
    `.execute(database);
    expect(deliveries.rows).toEqual([
      {
        completedAt: expect.any(Date),
        leaseExpiresAt: null,
        leaseToken: null,
        notificationId: memberNotificationId,
        preview: null,
        providerOutcome: "not-deployment-owner",
        status: "dropped",
      },
      {
        completedAt: null,
        leaseExpiresAt: null,
        leaseToken: null,
        notificationId: ownerNotificationId,
        preview: { secret: "owner" },
        providerOutcome: null,
        status: "pending",
      },
    ]);

    const kept = async () =>
      (
        await sql<{ id: string; owner: string }>`
          select id, owner_account_id as owner from public.deployments order by id
        `.execute(database)
      ).rows;
    // A keeps the Mac seen most recently; B keeps its live Cloud Computer's; C keeps its own.
    expect(await kept()).toEqual([
      { id: deployment("1"), owner: account("a") },
      { id: deployment("4"), owner: account("b") },
      { id: deployment("5"), owner: account("c") },
    ]);
    // What hung off the unlinked ones went with them; their link record is an unlinked tombstone.
    const credentials = await sql<{ deploymentId: string }>`
      select deployment_id from public.deployment_credentials order by deployment_id
    `.execute(database);
    expect(credentials.rows.map((row) => row.deploymentId)).toEqual([
      deployment("1"),
      deployment("4"),
      deployment("5"),
    ]);
    const link = await sql<{ state: string }>`
      select state from public.personal_host_account_link_challenges
    `.execute(database);
    expect(link.rows).toEqual([{ state: "unlinked" }]);
    const tables = await sql<{ name: string }>`
      select table_name as name from information_schema.tables
      where table_schema = 'public' and table_name like 'deployment_directory%'
    `.execute(database);
    expect(tables.rows).toEqual([]);

    // Running it again changes nothing.
    await oneOpensteerPerAccountMigration.up(database);
    expect(await kept()).toHaveLength(3);
  });

  it("keeps the Opensteer the Account's directory lists, never a legacy team one", async () => {
    // D: a published Mac and a team Deployment seen more recently, which no directory lists.
    await sql`
      insert into public.users(id, display_name, email)
      values (${account("d")}, 'Person d', 'd@example.test')
    `.execute(database);
    await insertDeployment({
      id: deployment("6"),
      owner: account("d"),
      updatedAt: "2026-02-01T00:00:00Z",
      shape: "personal",
    });
    await insertDeployment({
      id: deployment("7"),
      owner: account("d"),
      updatedAt: "2026-07-01T00:00:00Z",
      observedAt: "2026-07-01T00:00:00Z",
      shape: "team",
    });

    await oneOpensteerPerAccountMigration.up(database);

    const owned = await sql<{ id: string }>`
      select id from public.deployments where owner_account_id = ${account("d")}
    `.execute(database);
    expect(owned.rows).toEqual([{ id: deployment("6") }]);
  });

  it("gives a Cloud Computer priority only while it is paid for and running", async () => {
    // E: a canceled, suspended Cloud Computer, and a Mac active more recently.
    await sql`
      insert into public.users(id, display_name, email)
      values (${account("e")}, 'Person e', 'e@example.test')
    `.execute(database);
    await insertDeployment({
      id: deployment("8"),
      owner: account("e"),
      updatedAt: "2026-03-01T00:00:00Z",
      shape: "personal",
    });
    await insertDeployment({
      id: deployment("9"),
      owner: account("e"),
      updatedAt: "2026-06-01T00:00:00Z",
      shape: "personal",
    });
    await sql`
      insert into public.cloud_computers (
        id, account_id, generation, state, hostname, region, server_type, release,
        readiness_started_at, phase, stripe_checkout_id, stripe_customer_id,
        stripe_subscription_id, stripe_price_id, billing_currency, billing_status,
        deployment_id, created_at, updated_at
      ) values (
        ${`cc_${uuid("e")}`}, ${account("e")}, 1, 'suspended', 'cc-e.home.example.test',
        'us-central1-a', 'default', '{}'::jsonb, now(), 'ready', 'cs_e', 'cus_e', 'sub_e',
        'price_1', 'usd', 'canceled', ${deployment("8")}, now(), now()
      )
    `.execute(database);

    await oneOpensteerPerAccountMigration.up(database);

    const owned = await sql<{ id: string }>`
      select id from public.deployments where owner_account_id = ${account("e")}
    `.execute(database);
    expect(owned.rows).toEqual([{ id: deployment("9") }]);
  });

  it("leaves an unlinked Deployment's provider resources as Connect clean-up work", async () => {
    // F: the losing Mac still has a tunnel and DNS record at the provider.
    await sql`
      insert into public.users(id, display_name, email)
      values (${account("f")}, 'Person f', 'f@example.test')
    `.execute(database);
    const kept = `dep_${uuid("f")}`;
    const lost = `dep_${uuid("0")}`;
    await insertDeployment({
      id: kept,
      owner: account("f"),
      updatedAt: "2026-06-01T00:00:00Z",
      shape: "personal",
    });
    await insertDeployment({
      id: lost,
      owner: account("f"),
      updatedAt: "2026-03-01T00:00:00Z",
      shape: "personal",
    });
    await sql`
      insert into public.deployment_connect_resources(
        deployment_id, provider, state, hostname, tunnel_name, tunnel_id, dns_record_id,
        local_origin, credential_generation, legacy_hostname
      ) values (
        ${lost}, 'cloudflare', 'ready', 'connect-lost.example.test', 'opensteer-lost',
        '22222222-2222-4222-8222-222222222222', ${"e".repeat(32)}, 'http://127.0.0.1:1', 1,
        'connect-lost.legacy.example.test'
      )
    `.execute(database);

    await oneOpensteerPerAccountMigration.up(database);

    const owned = await sql<{ id: string }>`
      select id from public.deployments where owner_account_id = ${account("f")}
    `.execute(database);
    expect(owned.rows).toEqual([{ id: kept }]);
    const orphans = await sql`
      select deployment_id, hostname, legacy_hostname, tunnel_name, tunnel_id, dns_record_id
      from public.deployment_connect_orphans
    `.execute(database);
    expect(orphans.rows).toEqual([
      {
        deploymentId: lost,
        dnsRecordId: "e".repeat(32),
        hostname: "connect-lost.example.test",
        legacyHostname: "connect-lost.legacy.example.test",
        tunnelId: "22222222-2222-4222-8222-222222222222",
        tunnelName: "opensteer-lost",
      },
    ]);
  });
});

integration("control-plane baseline", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 2,
  });

  beforeAll(async () => migrateControlPlaneToLatest(database));
  afterAll(async () => database.destroy());

  it("contains the account-service schema without the retired fleet tables", async () => {
    const result = await sql<{ readonly tableName: string }>`
      select table_name as "tableName"
      from information_schema.tables
      where table_schema = 'public'
    `.execute(database);
    const tables = new Set(result.rows.map((row) => row.tableName));

    for (const table of [
      "deployments",
      "deployment_connect_resources",
      "deployment_adoption_operations",
      "hosted_oauth_broker_attempts",
      "personal_host_account_link_challenges",
      "portal_sessions",
      "cloud_computers",
    ]) {
      expect(tables).toContain(table);
    }
    for (const table of [
      "cloud_computer_attachments",
      "managed_cloud_deployments",
      "managed_cloud_provisioning_intents",
    ]) {
      expect(tables).not.toContain(table);
    }
  });
});

integration("Better Auth 1.7 Account migration", () => {
  const databaseName = `opensteer_auth_upgrade_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const issuer = new URL("https://accounts.example.test");
  const secret = "test-control-plane-secret-with-at-least-32-bytes";
  const userId = "acct_11111111-1111-4111-8111-111111111111";
  const token = "abcdefghijklmnopqrstuvwxyzABCDEF";
  const sessionToken = "legacy-account-session-token";
  let maintenance: Pool;
  let database: Kysely<ControlPlaneDatabaseSchema>;
  const urlForDatabase = (name: string) => {
    const url = new URL(databaseUrl ?? "postgres://unconfigured");
    url.pathname = `/${name}`;
    return url.toString();
  };

  beforeAll(async () => {
    maintenance = new Pool({ connectionString: urlForDatabase("postgres") });
    await maintenance.query(`create database ${databaseName}`);
    database = createControlPlaneDatabase({ connectionString: urlForDatabase(databaseName) });
    await migrateControlPlaneTo(database, "0012_notification_device_environment");
    const hash = createHash("sha256").update(token).digest("base64url");
    await sql`
      insert into public.users (id, display_name, email, email_verified)
      values (${userId}, 'Owner', 'owner@example.test', true)
    `.execute(database);
    await sql`
      insert into public.auth_sessions (id, user_id, token, expires_at, created_at, updated_at)
      values ('legacy-session', ${userId}, ${sessionToken}, now() + interval '30 days', now(), now())
    `.execute(database);
    await sql`
      insert into public.oauth_clients
        (id, client_id, disabled, redirect_uris, token_endpoint_auth_method, grant_types,
         response_types, public, type, require_pkce, scopes)
      values ('legacy-client', 'legacy-native', false, '["opensteer://callback"]', 'none',
        '["authorization_code", "refresh_token"]', '["code"]', true, 'native', true,
        '["openid", "email", "offline_access", "deployments:read"]')
    `.execute(database);
    await sql`
      insert into public.oauth_refresh_token
        (id, token, client_id, session_id, user_id, expires_at, created_at, auth_time, scopes)
      values ('legacy-refresh', ${hash}, 'legacy-native', 'legacy-session', ${userId},
        now() + interval '30 days', now(), now(),
        '["openid", "email", "offline_access", "deployments:read"]');
    `.execute(database);
    // Exercise the actual upgrade path before starting the current Account service.
    await migrateControlPlaneToLatest(database);
  });
  afterAll(async () => {
    await database?.destroy();
    await maintenance?.query(`drop database if exists ${databaseName}`);
    await maintenance?.end();
  });

  it("retains a 1.6 registration, session and hashed refresh credential", async () => {
    const auth = createControlPlaneAuth(database, { authSecret: secret, publicOrigin: issuer });
    const signature = createHmac("sha256", secret).update(sessionToken).digest("base64");
    const cookie = `__Secure-__Host-opensteer.account=${encodeURIComponent(`${sessionToken}.${signature}`)}`;
    const authenticator = new ControlPlaneAuthenticator(auth, database, issuer);
    await expect(authenticator.authenticate(new Headers({ cookie }))).resolves.toMatchObject({
      accountId: userId,
      kind: "session",
    });
    const response = await auth.handler(
      new Request(new URL("/api/auth/oauth2/token", issuer), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: "legacy-native",
          grant_type: "refresh_token",
          refresh_token: token,
          resource: issuer.origin,
        }),
      }),
    );
    const body = (await response.json()) as {
      access_token: string;
      refresh_token: string;
      id_token: string;
    };
    expect(response.status, JSON.stringify(body)).toBe(200);
    const originalKey = decodeProtectedHeader(body.access_token).kid;
    await database.updateTable("authJwks").set({ alg: null, crv: null }).execute();
    const { token: nextSignedToken } = await auth.api.signJWT({
      body: { payload: { iss: issuer.origin, sub: userId } },
    });
    expect(decodeProtectedHeader(nextSignedToken).kid).toBe(originalKey);
    const keys = createLocalJWKSet(await auth.api.getJwks());
    await expect(
      jwtVerify(body.access_token, keys, { issuer: issuer.origin }),
    ).resolves.toBeDefined();
    await expect(
      jwtVerify(nextSignedToken, keys, { issuer: issuer.origin }),
    ).resolves.toBeDefined();
    const claims = decodeJwt(body.access_token);
    expect(claims).toMatchObject({
      iss: issuer.origin,
      sub: userId,
      sid: "legacy-session",
      azp: "legacy-native",
    });
    expect([claims.aud].flat()).toContain(issuer.origin);
    await expect(
      authenticator.authenticate(new Headers({ authorization: `Bearer ${body.access_token}` }), {
        scope: "deployments:read",
      }),
    ).resolves.toMatchObject({ accountId: userId });
    const userInfo = await auth.handler(
      new Request(new URL("/api/auth/oauth2/userinfo", issuer), {
        headers: { authorization: `Bearer ${body.access_token}` },
      }),
    );
    expect(userInfo.status).toBe(200);
    expect(await userInfo.json()).toMatchObject({
      sub: userId,
      email: "owner@example.test",
      email_verified: true,
    });
    const idClaims = decodeJwt(body.id_token);
    expect(idClaims).toMatchObject({ sub: userId, email: "owner@example.test" });
    const accessRevoke = await auth.handler(
      new Request(new URL("/api/auth/oauth2/revoke", issuer), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: "legacy-native",
          token: body.access_token,
          token_type_hint: "access_token",
        }),
      }),
    );
    expect(accessRevoke.status).toBe(400);
    expect(await accessRevoke.json()).toMatchObject({ error: "unsupported_token_type" });
    const revoke = await auth.handler(
      new Request(new URL("/api/auth/oauth2/revoke", issuer), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: "legacy-native",
          token: body.refresh_token,
          token_type_hint: "refresh_token",
          resource: issuer.origin,
        }),
      }),
    );
    expect(revoke.status).toBe(200);
  });

  it("names a 1.6 grant once its browser signs out, and renews it under that name", async () => {
    // Added NOT VALID inside the migration, then checked against every row once it committed.
    const constraint = await sql<{ convalidated: boolean }>`
      select convalidated from pg_constraint where conname = 'oauth_refresh_token_session_id_fkey'
    `.execute(database);
    expect(constraint.rows).toEqual([{ convalidated: true }]);
    const auth = createControlPlaneAuth(database, { authSecret: secret, publicOrigin: issuer });
    const renewable = "ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvu";
    await sql`
      insert into public.auth_sessions (id, user_id, token, expires_at, created_at, updated_at)
      values ('signing-out', ${userId}, 'signing-out-token', now() + interval '30 days', now(), now())
    `.execute(database);
    await sql`
      insert into public.oauth_refresh_token
        (id, token, client_id, session_id, user_id, expires_at, created_at, auth_time, scopes)
      values ('signing-out-refresh', ${createHash("sha256").update(renewable).digest("base64url")},
        'legacy-native', 'signing-out', ${userId}, now() + interval '30 days', now(), now(),
        '["openid", "email", "offline_access", "deployments:read"]')
    `.execute(database);
    const grants = () =>
      database
        .selectFrom("oauthRefreshToken")
        .select(["authorizationCodeId", "sessionId"])
        .where("clientId", "=", "legacy-native")
        .where("revoked", "is", null)
        .where("rotatedAt", "is", null)
        .execute();
    // While its session lasts the grant stays exactly as a previous release reads it.
    expect(await grants()).toEqual([{ authorizationCodeId: null, sessionId: "signing-out" }]);

    await database.deleteFrom("authSessions").where("id", "=", "signing-out").execute();
    const named = legacyGrantName("legacy-native", "signing-out");
    expect(await grants()).toEqual([{ authorizationCodeId: named, sessionId: null }]);
    const renewed = await auth.handler(
      new Request(new URL("/api/auth/oauth2/token", issuer), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: "legacy-native",
          grant_type: "refresh_token",
          refresh_token: renewable,
          resource: issuer.origin,
        }),
      }),
    );
    expect(renewed.status, await renewed.clone().text()).toBe(200);
    expect(await grants()).toEqual([{ authorizationCodeId: named, sessionId: null }]);
  });
});

integration("Account name revision migration", () => {
  const databaseName = `opensteer_account_names_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  let maintenance: Pool;
  let database: Kysely<ControlPlaneDatabaseSchema>;
  const urlForDatabase = (name: string) => {
    const url = new URL(databaseUrl ?? "postgres://unconfigured");
    url.pathname = `/${name}`;
    return url.toString();
  };
  beforeAll(async () => {
    maintenance = new Pool({ connectionString: urlForDatabase("postgres") });
    await maintenance.query(`create database ${databaseName}`);
    database = createControlPlaneDatabase({ connectionString: urlForDatabase(databaseName) });
    await sql.raw(CONTROL_PLANE_BASELINE_SCHEMA_SQL).execute(database);
  });
  afterAll(async () => {
    await database?.destroy();
    await maintenance?.query(`drop database if exists ${databaseName}`);
    await maintenance?.end();
  });

  it("replaces whole-email fallback names and keeps names people were given", async () => {
    await sql`
      insert into public.users (id, display_name, email, email_verified) values
        ('acct_00000000-0000-4000-8000-000000000001', 'ada.lovelace@example.test', 'ada.lovelace@example.test', true),
        ('acct_00000000-0000-4000-8000-000000000002', 'Grace Hopper', 'grace@example.test', true)
    `.execute(database);
    await accountNameRevisionMigration.up(database);
    const rows = await sql<{ displayName: string; nameRevision: string }>`
      select display_name, name_revision from public.users order by id
    `.execute(database);
    expect(rows.rows).toEqual([
      { displayName: "Ada Lovelace", nameRevision: "1" },
      { displayName: "Grace Hopper", nameRevision: "1" },
    ]);
  });
});

integration("browser pool expand-only migration (0036_browser_pool)", () => {
  const databaseName = `opensteer_browser_pool_mig_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  let maintenance: Pool;
  let database: Kysely<ControlPlaneDatabaseSchema>;
  const urlForDatabase = (name: string) => {
    const url = new URL(databaseUrl ?? "postgres://unconfigured");
    url.pathname = `/${name}`;
    return url.toString();
  };
  beforeAll(async () => {
    maintenance = new Pool({ connectionString: urlForDatabase("postgres") });
    await maintenance.query(`create database ${databaseName}`);
    database = createControlPlaneDatabase({ connectionString: urlForDatabase(databaseName) });
    await migrateControlPlaneToLatest(database);
  });
  afterAll(async () => {
    await database?.destroy();
    await maintenance?.query(`drop database if exists ${databaseName}`);
    await maintenance?.end();
  });

  it("pools a Cloud Computer inserted without browser_mode and enforces S1 schema invariants", async () => {
    // A pre-existing-style insert (omitting the pool's columns): its browser is in the pool.
    await sql`
      insert into public.users (id, display_name, email, email_verified)
      values ('acct_00000000-0000-4000-8000-000000000099', 'Ada', 'ada@example.test', true)
    `.execute(database);
    await sql`
      insert into public.cloud_computers (
        id, account_id, generation, state, hostname, region, server_type, release,
        readiness_started_at, phase, stripe_checkout_id, stripe_customer_id,
        stripe_subscription_id, stripe_price_id, billing_currency, billing_status,
        created_at, updated_at
      ) values (
        'cc_00000000-0000-4000-8000-000000000099',
        'acct_00000000-0000-4000-8000-000000000099',
        1, 'active', 'cc-99.home.example.test', 'us-central1-a', 'default', '{}'::jsonb,
        now(), 'ready', 'cs_99', 'cus_99', 'sub_99', 'price_1', 'usd', 'active', now(), now()
      )
    `.execute(database);
    const computer = await sql<{ browserMode: string; browserSlotErasedAt: Date | null }>`
      select browser_mode, browser_slot_erased_at from public.cloud_computers
      where id = 'cc_00000000-0000-4000-8000-000000000099'
    `.execute(database);
    expect(computer.rows[0]).toEqual({ browserMode: "pool", browserSlotErasedAt: null });

    // S1: no port columns on browser_pool_hosts.
    const portCols = await sql<{ columnName: string }>`
      select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'browser_pool_hosts'
        and column_name ~ '(^|_)port$'
    `.execute(database);
    expect(portCols.rows).toEqual([]);
    expect(browserPoolMigration).toBeDefined();
  });
});

integration("hosted browsers from 0073 (0074_cloud_browsers)", () => {
  // Each waits out the migration's own ten-second lock timeout: side by side, on databases of their own.
  it("rolls back and can retry when a writer holds a table it changes", async () => {
    const outcomes = await Promise.allSettled(
      ["auth_sessions", "cloud_computers", "cloud_computer_egress_endpoints"].map(retriesAfter),
    );
    for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
  });
  async function retriesAfter(table: string): Promise<void> {
    const name = `opensteer_browser_upgrade_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const url = new URL(databaseUrl!);
    url.pathname = "/postgres";
    const maintenance = new Pool({ connectionString: url.toString() });
    url.pathname = `/${name}`;
    const options = { connectionString: url.toString(), maxConnections: 1 };
    const database = createControlPlaneDatabase(options);
    const other = createControlPlaneDatabase(options);
    try {
      await maintenance.query(`create database ${name}`);
      await migrateControlPlaneTo(database, "0073_browser_grants");
      await other.transaction().execute(async (writer) => {
        await sql`lock table ${sql.table(table)} in row exclusive mode`.execute(writer);
        await database.connection().execute(async (migrator) => {
          // A missing lock timeout must fail as statement cancellation (57014), not hang CI.
          await sql`set statement_timeout = '15s'`.execute(migrator);
          await expect(migrateControlPlaneToLatest(migrator), table).rejects.toMatchObject({
            message: expect.stringMatching(/0074_cloud_browsers.*lock.*retry/i),
            cause: { code: "55P03" },
          });
        });
      });
      const state = await sql`
        select max(name) as latest, to_regclass('public.cloud_computer_browsers') as browsers,
          exists(select from information_schema.columns where table_schema='public'
            and table_name='cloud_computer_egress_endpoints' and column_name='country') as country
        from public.kysely_migration
      `.execute(database);
      expect(state.rows, table).toEqual([
        { latest: "0073_browser_grants", browsers: null, country: false },
      ]);
      const upgraded = await migrateControlPlaneToLatest(database);
      expect(
        upgraded.results?.map((step) => step.migrationName),
        table,
      ).toContain("0074_cloud_browsers");
      expect((await migrateControlPlaneToLatest(database)).results, table).toEqual([]);
    } finally {
      await other.destroy();
      await database.destroy();
      await maintenance.query(`drop database if exists ${name}`);
      await maintenance.end();
    }
  }
});

integration("every Cloud Computer's browser in the pool (0040_browser_always_pooled)", () => {
  const databaseName = `opensteer_always_pooled_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  let maintenance: Pool;
  let database: Kysely<ControlPlaneDatabaseSchema>;
  const urlForDatabase = (name: string) => {
    const url = new URL(databaseUrl ?? "postgres://unconfigured");
    url.pathname = `/${name}`;
    return url.toString();
  };
  // One live Cloud Computer per account: each row has its own.
  const owner = (n: number) => `acct_00000000-0000-4000-8000-0000000000f${n}`;
  const id = (n: number) => `cc_00000000-0000-4000-8000-0000000000f${n}`;
  beforeAll(async () => {
    maintenance = new Pool({ connectionString: urlForDatabase("postgres") });
    await maintenance.query(`create database ${databaseName}`);
    database = createControlPlaneDatabase({ connectionString: urlForDatabase(databaseName) });
    // Before 0040 a Cloud Computer could run its browser in the VM. Start at the
    // released schema so each later migration creates its own columns exactly once.
    await migrateControlPlaneTo(database, "0039_problem_reports");
  });
  afterAll(async () => {
    await database?.destroy();
    await maintenance?.query(`drop database if exists ${databaseName}`);
    await maintenance?.end();
  });

  it("moves each local Cloud Computer into the pool, keeps every row, and admits no local one again", async () => {
    for (const n of [1, 2, 3, 4, 5, 6])
      await sql`
        insert into public.users (id, display_name, email, email_verified)
        values (${owner(n)}, 'Ada', ${`ada-${n}@example.test`}, true)
      `.execute(database);
    // 1 active, 2 suspended, 3 deletion requested, 4 deleted and tombstoned, 5 already pooled.
    for (const [n, state, mode, deletionRequested, tombstoned] of [
      [1, "active", "local", false, false],
      [2, "suspended", "local", false, false],
      [3, "active", "local", true, false],
      [4, "deleted", "local", true, true],
      [5, "active", "pool", false, false],
    ] as const)
      await sql`
        insert into public.cloud_computers (
          id, account_id, generation, state, hostname, region, server_type, release,
          readiness_started_at, phase, stripe_checkout_id, stripe_customer_id,
          stripe_subscription_id, stripe_price_id, billing_currency, billing_status,
          browser_mode, deletion_requested_at, tombstoned_at, created_at, updated_at
        ) values (
          ${id(n)}, ${owner(n)}, 1, ${state}, ${`cc-f${n}.home.example.test`}, 'us-central1-a',
          'default', '{}'::jsonb, now(), 'ready', ${`cs_f${n}`}, ${`cus_f${n}`}, ${`sub_f${n}`},
          'price_1', 'usd', 'active', ${mode}, ${deletionRequested ? sql`now()` : null},
          ${tombstoned ? sql`now()` : null}, now(), now()
        )
      `.execute(database);
    await sql`
      insert into public.browser_pool_slots
        (slot_id, computer_id, state, phase, guest_vcpus, guest_memory_mib, profile_mib)
      values ('bps_00000000-0000-4000-8000-0000000000f5', ${id(5)}, 'active', 'preparing', 4, 4096, 1024)
    `.execute(database);
    await sql`
      insert into public.cloud_computer_egress_endpoints
        (id, url, username, sealed_password, computer_id)
      values ('00000000-0000-4000-8000-0000000000a5', 'https://earlier.example.test:8443', 'u', 's', ${id(5)})
    `.execute(database);
    // An outstanding purchase and a health report both predate disk snapshots
    // and workspace support. Neither can opt an existing customer into either.
    const request = randomUUID();
    await sql`
      insert into public.cloud_computer_checkouts
        (account_id, request_id, expires_at, stripe_session_id, stripe_price_id, currency, status)
      values (${owner(6)}, ${request}, now() + interval '1 hour', 'cs_f6', 'price_1', 'usd', 'open')
    `.execute(database);
    await sql`
      insert into public.cloud_computer_health (computer_id, received_at, report)
      values (${id(1)}, now(), '{}'::jsonb)
    `.execute(database);

    await migrateControlPlaneTo(database, "0065_mobile_renewal_cleanup");
    const address = (n: number) => `dep_00000000-0000-4000-8000-0000000000f${n}`;
    const addresses = [1, 5].map((n) => ({
      deploymentId: address(n),
      ownerAccountId: owner(n),
      hostKeyFingerprint: `sha256:${String(n).repeat(43)}`,
    }));
    for (const { deploymentId, ownerAccountId } of addresses)
      await sql`
        insert into public.deployments (
          id, owner_account_id, name, reachability, active_host_instance_id,
          canonical_origin, host_key_fingerprint
        ) values (
          ${deploymentId}, ${ownerAccountId}, 'Home', 'canonical',
          ${deploymentId.replace("dep_", "hst_")}, ${`https://home-${deploymentId.slice(-1)}.example.test`},
          ${`sha256:${deploymentId.slice(-1).repeat(43)}`}
        )
      `.execute(database);
    await sql`
      insert into public.cloud_deployment_operations
        (operation_id, owner_account_id, deployment_id, name, canonical_origin, status, desired_state)
      values (${randomUUID()}, ${owner(2)}, ${address(6)}, 'Legacy',
        'https://older.example.test', 'deleted', 'deleted')
    `.execute(database);
    await sql`
      insert into public.hosted_teams
        (id, slug, creator_account_id, state, setup_generation, phase, deleted_at, deployment_id)
      values (${randomUUID()}, 'retired', null, 'deleted', 1, 'deleted', now(), ${address(7)})
    `.execute(database);
    await sql`create table public.managed_cloud_provisioning_intents
      (deployment_id text, owner_account_id text)`.execute(database);
    await sql`insert into public.managed_cloud_provisioning_intents
      values (${address(8).toUpperCase()}, ${owner(9)})`.execute(database);
    await sql`
      insert into public.personal_host_account_link_challenges(
        challenge_id, owner_account_id, credential_hash, name, authority, reserved_deployment_id,
        reserved_host_instance_id, reserved_host_key_fingerprint, state, challenge_expires_at,
        activated_at, operation_id
      ) values (
        ${`phc_${randomUUID()}`}, ${owner(3)}, ${"c".repeat(43)}, 'Retired', '{}'::jsonb,
        ${address(9)}, ${`hst_${randomUUID()}`}, ${`sha256:${"9".repeat(43)}`}, 'unlinked',
        now(), now(), ${`plo_${randomUUID()}`}
      )
    `.execute(database);
    const listings = async () =>
      (await sql`select * from public.deployments order by id`.execute(database)).rows;
    const upgrade = await migrateControlPlaneTo(database, "0086_agent_access_notifications");
    expect(upgrade.results?.map(({ migrationName }) => migrationName)).toEqual([
      "0066_cloud_computer_disk_snapshots",
      "0067_cloud_computer_workspaces",
      "0068_cloud_computer_workspace_capability",
      "0069_cloud_computer_personal_linux",
      "0070_shared_home_availability",
      "0071_cloud_computer_clock",
      "0072_app_grants_outlive_browser_sessions",
      "0073_browser_grants",
      "0074_cloud_browsers",
      "0075_cloud_computer_invitations",
      "0076_left_cloud_computers",
      "0077_lock_session_refresh_tokens_in_order",
      "0078_personal_linux_home_machine",
      "0079_main_computer_work_ready",
      "0080_main_cloud_browser",
      "0081_several_cloud_browsers",
      "0082_companies",
      "0083_home_releases",
      "0084_copy_after_purchase",
      "0085_given_taken_back",
      "0086_agent_access_notifications",
    ]);

    // Start from the step immediately before address ownership on this branch.
    const step = "0087_deployment_addresses";
    const steps = Object.keys(await migrationProvider.getMigrations()).sort();
    const previous = steps[steps.indexOf(step) - 1]!;
    await migrateControlPlaneTo(database, previous);
    const before = await listings();
    const addressesOnly = await migrateControlPlaneTo(database, step);
    expect(addressesOnly.results).toMatchObject([{ migrationName: step, status: "Success" }]);
    expect(await listings()).toEqual(before);
    expect(
      await database
        .selectFrom("deploymentAddressOwners")
        .selectAll()
        .orderBy("deploymentId")
        .execute(),
    ).toEqual([
      ...addresses,
      { deploymentId: address(6), ownerAccountId: owner(2), hostKeyFingerprint: null },
      { deploymentId: address(7), ownerAccountId: null, hostKeyFingerprint: null },
      { deploymentId: address(8), ownerAccountId: null, hostKeyFingerprint: null },
      {
        deploymentId: address(9),
        ownerAccountId: owner(3),
        hostKeyFingerprint: `sha256:${"9".repeat(43)}`,
      },
    ]);
    await expect(
      sql`update public.deployments set owner_account_id = ${owner(2)}
        where id = ${addresses[0]!.deploymentId}`.execute(database),
    ).rejects.toMatchObject({ code: "23505" });

    const later = await migrateControlPlaneToLatest(database);
    expect(later.results?.map(({ migrationName }) => migrationName)).toEqual([
      "0088_browser_only",
      "0089_second_browser_fleet",
      "0090_computer_access",
      "0091_computer_operator_actions",
      "0092_cloud_computer_arrivals",
      "0093_own_browser",
      "0094_home_update_alarms",
      "0095_cloud_computer_start_requested",
      "0096_no_hosted_browser",
      "0097_computer_access_before_upgrade",
    ]);

    const ledger = await sql`select name from public.browser_schema_migrations`.execute(database);
    expect(ledger.rows).toEqual([{ name: "browser_signup_v1" }]);
    const starts = await sql`
      select id from public.cloud_computers where start_requested_at is not null
    `.execute(database);
    expect(starts.rows).toEqual([]);

    const computers = await sql<{ id: string; browserMode: string; slotErased: boolean }>`
      select id, browser_mode, browser_slot_erased_at is not null as slot_erased
        from public.cloud_computers order by id
    `.execute(database);
    expect(computers.rows).toEqual([
      { id: id(1), browserMode: "pool", slotErased: false },
      { id: id(2), browserMode: "pool", slotErased: false },
      // Never had a slot, so its deletion does not wait for one to be erased.
      { id: id(3), browserMode: "pool", slotErased: true },
      { id: id(4), browserMode: "pool", slotErased: true },
      { id: id(5), browserMode: "pool", slotErased: false },
    ]);
    // An address of that pool stands in the way of no exit, and stays recorded.
    const exits = await sql`
      select url, computer_id, needs_rotation, country from public.cloud_computer_egress_endpoints
    `.execute(database);
    expect(exits.rows).toEqual([
      {
        url: "https://earlier.example.test:8443",
        computerId: null,
        needsRotation: true,
        country: null,
      },
    ]);
    const checkout = await sql<{ status: string; diskSnapshots: boolean }>`
      select status, disk_snapshots from public.cloud_computer_checkouts
        where account_id = ${owner(6)} and request_id = ${request}
    `.execute(database);
    expect(checkout.rows).toEqual([{ status: "open", diskSnapshots: false }]);
    const legacy = await sql<{
      diskSnapshots: boolean;
      bootDiskRef: string | null;
      workspaceAllocated: boolean;
      workspaceGeneration: number | null;
    }>`
      select c.disk_snapshots, c.boot_disk_ref, c.workspace_allocated, h.workspace_generation
      from public.cloud_computers c
      join public.cloud_computer_health h on h.computer_id = c.id
      where c.id = ${id(1)}
    `.execute(database);
    expect(legacy.rows).toEqual([
      {
        diskSnapshots: false,
        bootDiskRef: null,
        workspaceAllocated: false,
        workspaceGeneration: null,
      },
    ]);
    const slots = await sql<Record<string, unknown>>`
      select computer_id, term, state, phase, host_id, guest_vcpus, guest_memory_mib, profile_mib
        from public.browser_pool_slots order by computer_id
    `.execute(database);
    const fresh = { term: 1, state: "active", phase: "preparing", hostId: null };
    expect(slots.rows).toEqual([
      // Rows 1 and 2 get theirs from the account, at its configured size (see the browser pool
      // tests): a migration cannot know POOL_PROFILE_MIB.
      // An existing slot is left exactly as it was.
      { computerId: id(5), ...fresh, guestVcpus: 4, guestMemoryMib: 4096, profileMib: 1024 },
    ]);
    await expect(
      sql`update public.cloud_computers set browser_mode = 'local' where id = ${id(1)}`.execute(
        database,
      ),
    ).rejects.toThrow(/cloud_computers_browser_mode_check/u);
    // One live slot per Cloud Computer; a tombstoned one leaves room for its next Home's.
    const slot = (n: string, tombstoned: boolean) => sql`
      insert into public.browser_pool_slots
        (slot_id, computer_id, state, phase, guest_vcpus, guest_memory_mib, profile_mib, tombstoned_at)
      values (${`bps_00000000-0000-4000-8000-0000000000${n}`}, ${id(1)}, 'active', 'preparing',
        2, 2048, 2048, ${tombstoned ? sql`now()` : null})
    `;
    await slot("e1", false).execute(database);
    await expect(slot("e3", false).execute(database)).rejects.toThrow(
      /browser_pool_slots_one_live_per_computer/u,
    );
    await slot("e2", true).execute(database);
    // What the provisioner no longer sends is gone (review S9).
    const leaseColumns = await sql<{ columnName: string }>`
      select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'cloud_computer_provisioner_lease'
    `.execute(database);
    expect(leaseColumns.rows.map((row) => row.columnName)).not.toContain("pool_configured");
    // The lease keeps the pool network its provisioner reported, a private one only.
    await expect(
      sql`
        insert into public.cloud_computer_provisioner_lease (singleton, holder, expires_at, pool_network)
        values (true, gen_random_uuid(), now(), '8.8.8.0/24')
      `.execute(database),
    ).rejects.toThrow(/pool_network/u);
  });
});

integration("organizations removed (0037_remove_organizations)", () => {
  const databaseName = `opensteer_one_person_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  let maintenance: Pool;
  let database: Kysely<ControlPlaneDatabaseSchema>;
  const urlForDatabase = (name: string) => {
    const url = new URL(databaseUrl ?? "postgres://unconfigured");
    url.pathname = `/${name}`;
    return url.toString();
  };
  const assignee = "acct_00000000-0000-4000-8000-0000000000a1";
  const admin = "acct_00000000-0000-4000-8000-0000000000a2";
  const otherPerson = "acct_00000000-0000-4000-8000-0000000000a3";
  const organization = "org_00000000-0000-4000-8000-0000000000b1";
  const assignment = "was_00000000-0000-4000-8000-0000000000c1";
  const personal = "cc_00000000-0000-4000-8000-0000000000d1";
  const work = "cc_00000000-0000-4000-8000-0000000000d2";
  const reservedTarget = "00000000-0000-4000-8000-0000000000e1";
  const computer = (id: string) =>
    sql<Record<string, unknown>>`select * from public.cloud_computers where id = ${id}`
      .execute(database)
      .then(({ rows }) => rows[0]);

  beforeAll(async () => {
    maintenance = new Pool({ connectionString: urlForDatabase("postgres") });
    await maintenance.query(`create database ${databaseName}`);
    database = createControlPlaneDatabase({ connectionString: urlForDatabase(databaseName) });
    await migrateControlPlaneTo(database, "0036_browser_pool");
    // The old organization migration is a no-op on a fresh database. Restore
    // its original tables and seat reservations before running 0037.
    await organizationsMigrationBeforeRemoval.up(database);
    await sql`
      alter table public.cloud_computer_backup_targets
        add column reserved_organization_id text,
        add column organization_reservation_request_id uuid;
    `.execute(database);
  });
  afterAll(async () => {
    await database?.destroy();
    await maintenance?.query(`drop database if exists ${databaseName}`);
    await maintenance?.end();
  });

  it("refuses while an organization or its computer exists, changes nothing, and runs once an operator decided", async () => {
    await sql`
      insert into public.users (id, display_name, email, email_verified) values
        (${assignee}, 'Ada', 'ada@example.test', true),
        (${admin}, 'Grace', 'grace@example.test', true),
        (${otherPerson}, 'Alan', 'alan@example.test', true)
    `.execute(database);
    await sql`
      insert into public.organizations (id, name, stripe_customer_id, stripe_subscription_id,
          stripe_price_id, billing_currency, billing_status, paid_seats, policy)
        values (${organization}, 'Workshop', 'cus_org', 'sub_org', 'price_seat', 'usd', 'active',
          2, '{"externalMaxMode":"approval-required","allowEverything":false,"allowTasks":false,"devices":"cloud-computer-only"}')
    `.execute(database);
    await sql`
      insert into public.organization_members (organization_id, account_id, role) values
        (${organization}, ${admin}, 'admin'), (${organization}, ${assignee}, 'member')
    `.execute(database);
    await sql`
      insert into public.cloud_computers (
        id, account_id, generation, state, hostname, region, server_type, release,
        readiness_started_at, phase, stripe_checkout_id, stripe_customer_id,
        stripe_subscription_id, stripe_price_id, billing_currency, billing_status,
        created_at, updated_at, sealed_setup_code, setup_code_digest
      ) values
        (${personal}, ${otherPerson}, 1, 'active', 'cc-d1.home.example.test', 'us-central1-a',
          'default', '{}'::jsonb, now(), 'ready', 'cs_d1', 'cus_d1', 'sub_d1', 'price_1', 'usd',
          'active', now(), now(), 'sealed-d1', 'digest-d1'),
        (${work}, null, 1, 'active', 'cc-d2.home.example.test', 'us-central1-a', 'default',
          '{}'::jsonb, now(), 'ready', ${`work:${assignment}`}, ${`work:${assignment}`},
          ${`work:${assignment}`}, ${`work:${assignment}`}, '', 'active', now(), now(),
          'sealed-d2', 'digest-d2')
    `.execute(database);
    await sql`
      insert into public.work_assignments (id, organization_id, assignee_account_id,
          cloud_computer_id, request_id, state)
        values (${assignment}, ${organization}, ${assignee}, ${work}, ${randomUUID()}, 'active')
    `.execute(database);
    await sql`
      update public.cloud_computers set work_assignment_id = ${assignment} where id = ${work}
    `.execute(database);
    await sql`
      insert into public.cloud_computer_backup_targets (id, endpoint, bucket, prefix,
          sealed_credentials, principal_fingerprint, reserved_organization_id)
        values (${reservedTarget}, 'https://s3.example.test', 'backups', 'seat-1', 'sealed',
          'fingerprint-seat-1', ${organization})
    `.execute(database);
    const before = await computer(personal);
    const left = () =>
      sql<{ name: string }>`
        select table_name as name from information_schema.tables where table_schema = 'public'
          and (table_name like 'organization%' or table_name like 'work\\_%')
        union all select table_name || '.' || column_name from information_schema.columns
          where table_schema = 'public' and (column_name like '%organization%'
            or column_name = 'work_assignment_id')
        order by 1`
        .execute(database)
        .then(({ rows }) => rows.map(({ name }) => name));
    const shapeBefore = await left();
    expect(shapeBefore.length).toBeGreaterThan(0);

    const expectRefused = async (pattern: RegExp) => {
      const computerBefore = await computer(work);
      const failure = await migrateControlPlaneToLatest(database).then(
        () => null,
        (error: unknown) => error as Error & { cause?: Error },
      );
      expect(failure?.message).toContain("Control-plane migration failed");
      expect(String(failure?.cause?.message)).toMatch(pattern);
      const recorded = await sql<{ name: string }>`
        select name from public.kysely_migration where name = '0037_remove_organizations'`.execute(
        database,
      );
      expect(recorded.rows).toEqual([]);
      expect(await left()).toEqual(shapeBefore);
      expect(await computer(work)).toEqual(computerBefore);
      expect(await computer(personal)).toEqual(before);
    };

    // A computer someone paid for is never destroyed or orphaned by a migration: it refuses and
    // names what an operator must decide about.
    await expectRefused(
      new RegExp(`organization ${organization}[\\s\\S]*Cloud Computer ${work}`, "u"),
    );

    // Clearing the organization rows alone is not enough if the computer is half-resolved:
    // alive without an owning account, or still carrying any work: placeholder billing id.
    await sql`
      update public.cloud_computers set work_assignment_id = null,
          stripe_checkout_id = 'cs_assignee', stripe_customer_id = 'cus_assignee',
          stripe_subscription_id = 'sub_assignee', stripe_price_id = 'price_1', billing_currency = 'usd'
        where id = ${work}
    `.execute(database);
    await sql`delete from public.work_assignments`.execute(database);
    await sql`delete from public.organization_members`.execute(database);
    await sql`delete from public.organizations`.execute(database);
    await expectRefused(new RegExp(`Cloud Computer ${work}.*no owning account`, "u"));

    for (const [column, value] of [
      ["stripe_subscription_id", `work:${assignment}`],
      ["stripe_customer_id", `work:${assignment}`],
      ["stripe_checkout_id", `work:${assignment}`],
      ["stripe_price_id", `work:${assignment}`],
    ] as const) {
      await sql`
        update public.cloud_computers set account_id = ${assignee},
            stripe_checkout_id = ${column === "stripe_checkout_id" ? value : "cs_assignee"},
            stripe_customer_id = ${column === "stripe_customer_id" ? value : "cus_assignee"},
            stripe_subscription_id = ${column === "stripe_subscription_id" ? value : "sub_assignee"},
            stripe_price_id = ${column === "stripe_price_id" ? value : "price_1"}
          where id = ${work}
      `.execute(database);
      await expectRefused(new RegExp(`Cloud Computer ${work}.*${column}`, "u"));
    }

    // An operator finishes resolving it: a Home is handed only to its assignee, with real Stripe
    // ids. First verify the guard locks organizations before dropping, so a concurrent insert
    // from an older instance commits before the check and causes refusal instead of silent loss.
    await sql`
      update public.cloud_computers set account_id = ${assignee},
          stripe_checkout_id = 'cs_assignee', stripe_customer_id = 'cus_assignee',
          stripe_subscription_id = 'sub_assignee', stripe_price_id = 'price_1', billing_currency = 'usd'
        where id = ${work}
    `.execute(database);
    const racing = new Pool({ connectionString: urlForDatabase(databaseName) });
    const client = await racing.connect();
    try {
      await client.query("begin");
      await client.query(
        `insert into public.organizations (id, name, stripe_customer_id, stripe_subscription_id,
           stripe_price_id, billing_currency, billing_status, paid_seats, policy)
         values ($1, 'Racing', 'cus_race', 'sub_race', 'price_seat', 'usd', 'active', 1, '{}')`,
        [organization],
      );
      let settled = false;
      const migrating = migrateControlPlaneToLatest(database).then(
        () => {
          settled = true;
          return null;
        },
        (error: unknown) => {
          settled = true;
          return error as Error & { cause?: Error };
        },
      );
      await vi.waitFor(async () => {
        const waiting = await client.query<{ waiting: boolean }>(
          `select exists (
             select 1 from pg_locks
             where relation = 'public.organizations'::regclass
               and mode = 'AccessExclusiveLock'
               and not granted
           ) as waiting`,
        );
        expect(waiting.rows[0]?.waiting).toBe(true);
      });
      expect(settled).toBe(false);
      await client.query("commit");
      const raceError = await migrating;
      expect(String(raceError?.cause?.message)).toMatch(
        new RegExp(`organization ${organization}`, "u"),
      );
      expect(await left()).toEqual(shapeBefore);
    } finally {
      client.release();
      await racing.end();
    }
    await sql`delete from public.organizations where id = ${organization}`.execute(database);

    // Check the contraction before later migrations add or backfill fields.
    await migrateControlPlaneTo(database, "0037_remove_organizations");
    expect(await left()).toEqual([]);
    const { workAssignmentId, ...kept } = { ...before };
    expect(workAssignmentId).toBeNull();
    expect(await computer(personal)).toEqual(kept);
    expect(await computer(work)).toMatchObject({ accountId: assignee, state: "active" });
    // 0039 uses the last change of a ready computer that never reported.
    await migrateControlPlaneToLatest(database);
    expect(await computer(personal)).toMatchObject({
      ...kept,
      readyAt: kept.updatedAt,
      browserMode: "pool",
      diskSnapshots: false,
      workspaceAllocated: false,
    });
    // The seat it reserved is a free backup target.
    const target = await sql<{ id: string }>`
      select id from public.cloud_computer_backup_targets where id = ${reservedTarget}
        and computer_id is null and checkout_key is null`.execute(database);
    expect(target.rows).toEqual([{ id: reservedTarget }]);
  });
});

integration("problem reports (0039_problem_reports)", () => {
  const databaseName = `opensteer_problem_reports_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  let maintenance: Pool;
  let database: Kysely<ControlPlaneDatabaseSchema>;
  const urlForDatabase = (name: string) => {
    const url = new URL(databaseUrl ?? "postgres://unconfigured");
    url.pathname = `/${name}`;
    return url.toString();
  };

  beforeAll(async () => {
    maintenance = new Pool({ connectionString: urlForDatabase("postgres") });
    await maintenance.query(`drop database if exists ${databaseName}`);
    await maintenance.query(`create database ${databaseName}`);
    database = createControlPlaneDatabase({
      connectionString: urlForDatabase(databaseName),
      maxConnections: 2,
    });
    // The release before this one.
    await migrateControlPlaneTo(database, "0038_remove_platform_verification");
  });

  afterAll(async () => {
    await database?.destroy();
    await maintenance?.query(`drop database if exists ${databaseName}`);
    await maintenance?.end();
  });

  it("pages nobody on its first watch pass for time that passed under the old rules (S3, P4)", async () => {
    const base = Date.now();
    const hoursAgo = (hours: number) => new Date(base - hours * 60 * 60_000).toISOString();
    const deadline = "The Cloud Computer did not become ready before its deadline.";
    const rows = {
      ready: { phase: "ready", everReady: true, readiness: hoursAgo(48), reported: hoursAgo(2) },
      readyNeverReported: { phase: "ready", everReady: true, readiness: hoursAgo(48) },
      // Ready before and down at the cutover, its old clock long past the limit.
      down: { phase: "booting", everReady: true, readiness: hoursAgo(2), reported: hoursAgo(1) },
      reprovisioning: { phase: "provisioning", everReady: true, readiness: hoursAgo(2) },
      // The old rules' deadline failure of a restart, judged against an attempt before it.
      deadlineFailed: {
        phase: "failed",
        everReady: true,
        readiness: hoursAgo(2),
        error: deadline,
      },
      // A terminal failure, and a first set-up past its limit: both page, as they should.
      providerFailed: {
        phase: "failed",
        everReady: true,
        readiness: hoursAgo(2),
        error: "The Cloud Computer provider operation failed.",
      },
      neverReadyLate: { phase: "provisioning", everReady: false, readiness: hoursAgo(1) },
      neverReadyFresh: { phase: "booting", everReady: false, readiness: hoursAgo(0.1) },
    } as const;
    const ids = new Map<string, string>();
    let n = 0;
    for (const [name, row] of Object.entries(rows)) {
      n += 1;
      const id = `cc_00000000-0000-4000-8000-0000000004${String(n).padStart(2, "0")}`;
      const account = `acct_00000000-0000-4000-8000-0000000004${String(n).padStart(2, "0")}`;
      ids.set(name, id);
      await sql`insert into public.users (id, display_name, email, email_verified)
        values (${account}, 'Ada', ${`ada-4${n}@example.test`}, true)`.execute(database);
      await sql`
        insert into public.cloud_computers (
          id, account_id, generation, state, hostname, region, server_type, release,
          readiness_started_at, phase, ever_ready, reported_at, last_error, boot_completed_at,
          bootstrap_receipt_at, last_backup_at, stripe_checkout_id, stripe_customer_id,
          stripe_subscription_id, stripe_price_id, billing_currency, billing_status, created_at,
          updated_at
        ) values (
          ${id}, ${account}, 1, 'active', ${`cc-4${n}.home.example.test`}, 'us-central1-a',
          'default', '{}'::jsonb, ${row.readiness}, ${row.phase}, ${row.everReady},
          ${"reported" in row ? row.reported : null}, ${"error" in row ? row.error : null},
          ${row.everReady ? hoursAgo(48) : null}, ${row.everReady ? hoursAgo(47) : null}, now(),
          ${`cs_4${n}`}, ${`cus_4${n}`}, ${`sub_4${n}`}, 'price_1', 'usd', 'active',
          ${hoursAgo(49)}, ${hoursAgo(3)}
        )`.execute(database);
    }
    // 0039 through the migrator, then once more as a replay: the second run changes nothing.
    await migrateControlPlaneToLatest(database);
    const once = await sql`select * from public.cloud_computers order by id`.execute(database);
    await problemReportsMigration.up(database);
    expect(
      (await sql`select * from public.cloud_computers order by id`.execute(database)).rows,
    ).toEqual(once.rows);

    // One watch pass, as the account service runs it right after it starts.
    const store = new CloudComputerStore(database, {
      config: { billing: { plans: [] } },
      cipher: {},
      now: () => new Date(),
    } as never);
    const paged = (await store.watch(30 * 60_000))
      .filter((finding) => finding.event === "account.cloud_computer.not_ready")
      .map((finding) => ("computerId" in finding ? finding.computerId : undefined));
    const name = (id: string | undefined) => [...ids].find(([, value]) => value === id)?.[0];
    expect(paged.map(name).toSorted()).toEqual(["neverReadyLate", "providerFailed"]);

    const migrated = await database
      .selectFrom("cloudComputers")
      .select(["id", "phase", "lastError", "readyAt", "downAt"])
      .where("id", "in", [
        ids.get("ready")!,
        ids.get("readyNeverReported")!,
        ids.get("deadlineFailed")!,
        ids.get("down")!,
      ] as never)
      .orderBy("id")
      .execute();
    expect(migrated).toEqual([
      // Ready since no later than its last report; never reported: its last change.
      expect.objectContaining({
        phase: "ready",
        readyAt: new Date(rows.ready.reported),
        downAt: null,
      }),
      expect.objectContaining({ phase: "ready", readyAt: new Date(hoursAgo(3)), downAt: null }),
      expect.objectContaining({ phase: "booting", downAt: expect.any(Date) }),
      // Booting again, its deadline the provisioner's to judge in ten real minutes.
      expect.objectContaining({ phase: "booting", lastError: null, downAt: expect.any(Date) }),
    ]);
  });
});

integration("retired pre-baseline cloud_computers table (0026_cloud_computers)", () => {
  const databaseName = `opensteer_retired_cc_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  let maintenance: Pool;
  let database: Kysely<ControlPlaneDatabaseSchema>;
  const urlForDatabase = (name: string) => {
    const url = new URL(databaseUrl ?? "postgres://unconfigured");
    url.pathname = `/${name}`;
    return url.toString();
  };

  beforeAll(async () => {
    maintenance = new Pool({ connectionString: urlForDatabase("postgres") });
    await maintenance.query(`drop database if exists ${databaseName}`);
    await maintenance.query(`create database ${databaseName}`);
    database = createControlPlaneDatabase({
      connectionString: urlForDatabase(databaseName),
      maxConnections: 2,
    });
    await migrateControlPlaneTo(database, "0024_plugin_oauth_only_broker");
  });

  afterAll(async () => {
    await database?.destroy();
    await maintenance?.query(`drop database if exists ${databaseName}`);
    await maintenance?.end();
  });

  it("preserves a retired fleet cloud_computers table and its dependents before creating the new schema", async () => {
    await sql`
      create table public.cloud_computers (
        id text primary key,
        account_id text not null,
        hostname text not null unique,
        created_at timestamptz not null default now()
      );
      create index cloud_computers_owner on public.cloud_computers (account_id, created_at desc);
      create table public.cloud_computer_attachments (
        id text primary key,
        computer_id text not null references public.cloud_computers(id)
      );
      insert into public.cloud_computers (id, account_id, hostname)
        values ('legacy-1', 'acct-legacy', 'legacy.example.test');
      insert into public.cloud_computer_attachments (id, computer_id)
        values ('att-1', 'legacy-1');
    `.execute(database);

    await migrateControlPlaneToLatest(database);

    const legacy = await sql<{ id: string; hostname: string }>`
      select id, hostname from public.retired_fleet_cloud_computers
    `.execute(database);
    expect(legacy.rows).toEqual([{ id: "legacy-1", hostname: "legacy.example.test" }]);

    const attachments = await sql<{ id: string; computerId: string }>`
      select id, computer_id as "computerId" from public.cloud_computer_attachments
    `.execute(database);
    expect(attachments.rows).toEqual([{ id: "att-1", computerId: "legacy-1" }]);
    await sql`
      insert into public.cloud_computer_attachments (id, computer_id)
        values ('att-2', 'legacy-1')
    `.execute(database);
    await expect(
      sql`
        insert into public.cloud_computer_attachments (id, computer_id)
          values ('att-bad', 'missing-computer')
      `.execute(database),
    ).rejects.toThrow(/foreign key/iu);

    const newColumns = await sql<{ columnName: string }>`
      select column_name as "columnName"
      from information_schema.columns
      where table_schema = 'public' and table_name = 'cloud_computers'
    `.execute(database);
    expect(newColumns.rows.map((row) => row.columnName)).toContain("stripe_subscription_id");

    const count = await sql<{ count: string }>`
      select count(*)::text as count from public.cloud_computers
    `.execute(database);
    expect(count.rows).toEqual([{ count: "0" }]);
  });
});

integration("control-plane hosted app operations migration (0043)", () => {
  const databaseName = `opensteer_control_hosted_ops_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  let maintenance: Pool;
  let database: Kysely<ControlPlaneDatabaseSchema>;

  function urlForDatabase(name: string): string {
    const url = new URL(databaseUrl ?? "postgres://unconfigured");
    url.pathname = `/${name}`;
    return url.toString();
  }

  beforeAll(async () => {
    maintenance = new Pool({ connectionString: urlForDatabase("postgres") });
    await maintenance.query(`drop database if exists ${databaseName}`);
    await maintenance.query(`create database ${databaseName}`);
    database = createControlPlaneDatabase({
      connectionString: urlForDatabase(databaseName),
      maxConnections: 2,
    });
    await migrateControlPlaneTo(database, "0042_hosted_apps");
  });

  afterAll(async () => {
    await database?.destroy();
    await maintenance?.query(`drop database if exists ${databaseName}`);
    await maintenance?.end();
  });

  it("keeps state for rolling deploys, preserves running apps, revokes stopped apps, and records failed/deploying rows", async () => {
    await sql`
      insert into public.users(id, display_name, email)
      values ('acct_11111111-1111-4111-8111-111111111111', 'Owner', 'owner@example.test')
    `.execute(database);
    await sql`
      insert into public.deployments(
        id, owner_account_id, name, reachability, active_host_instance_id,
        canonical_origin, host_key_fingerprint
      ) values (
        'dep_11111111-1111-4111-8111-111111111111',
        'acct_11111111-1111-4111-8111-111111111111',
        'Home',
        'canonical',
        'hst_11111111-1111-4111-8111-111111111111',
        'https://home.example.test',
        ${`sha256:${"b".repeat(43)}`}
      )
    `.execute(database);

    const insertApp = async (
      id: string,
      appId: string,
      appKey: string,
      state: string,
      opts: { deployed?: boolean; lastError?: string | null } = {},
    ) => {
      await sql`
        insert into public.hosted_apps (
          id, owner_account_id, deployment_id, app_id, app_key, name, state,
          source_version, source_sha256, start_command, persistent_data, env_keys,
          sealed_edge_secret, sealed_share_secret, image_ref, runtime_upstream_url,
          last_error, deployed_at
        ) values (
          ${id},
          'acct_11111111-1111-4111-8111-111111111111',
          'dep_11111111-1111-4111-8111-111111111111',
          ${appId},
          ${appKey},
          ${`App ${state}`},
          ${state},
          2,
          ${"a".repeat(64)},
          'python3 server.py',
          false,
          '[]'::jsonb,
          'edge',
          'share',
          ${opts.deployed ? "registry.fly.io/test:1" : null},
          ${opts.deployed ? "https://test.fly.dev" : null},
          ${opts.lastError ?? null},
          ${opts.deployed ? new Date() : null}
        )
      `.execute(database);
    };

    const hadRun = "had_11111111-1111-4111-8111-111111111111";
    const hadStop = "had_22222222-2222-4222-8222-222222222222";
    const hadFail = "had_33333333-3333-4333-8333-333333333333";
    const hadDep = "had_44444444-4444-4444-8444-444444444444";
    const accRun = "11111111-1111-4111-8111-111111111111";
    const accStop = "22222222-2222-4222-8222-222222222222";

    await insertApp(
      hadRun,
      "app_11111111-1111-4111-8111-111111111111",
      "runningappkey12345678",
      "running",
      { deployed: true },
    );
    await insertApp(
      hadStop,
      "app_22222222-2222-4222-8222-222222222222",
      "stoppedappkey12345678",
      "stopped",
      { deployed: true },
    );
    await insertApp(
      hadFail,
      "app_33333333-3333-4333-8333-333333333333",
      "failedappkey123456789",
      "failed",
      { deployed: true, lastError: null },
    );
    await insertApp(
      hadDep,
      "app_44444444-4444-4444-8444-444444444444",
      "deployingappkey123456",
      "deploying",
      { deployed: false },
    );
    await sql`
      insert into public.hosted_app_access (access_id, hosted_app_id)
      values (${accRun}, ${hadRun}), (${accStop}, ${hadStop})
    `.execute(database);

    await migrateControlPlaneTo(database, "0043_hosted_app_operations");

    const { rows } = await sql<{
      id: string;
      state: string;
      sourceVersion: number | null;
      imageRef: string | null;
      runtimeUpstreamUrl: string | null;
      deployedAt: Date | null;
      failureStage: string | null;
      failureSourceVersion: number | null;
      lastError: string | null;
    }>`
      select id, state, source_version, image_ref, runtime_upstream_url,
             deployed_at, failure_stage, failure_source_version, last_error
      from public.hosted_apps
      order by id
    `.execute(database);

    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId[hadRun]).toMatchObject({
      state: "running",
      sourceVersion: 2,
      imageRef: "registry.fly.io/test:1",
      failureStage: null,
    });
    expect(byId[hadStop]).toMatchObject({
      state: "stopped",
      sourceVersion: null,
      imageRef: null,
      runtimeUpstreamUrl: null,
      deployedAt: null,
      failureStage: null,
    });
    expect(byId[hadFail]).toMatchObject({
      sourceVersion: null,
      imageRef: null,
      failureStage: "starting",
      failureSourceVersion: 2,
      lastError: "Interrupted before it finished. Try again.",
    });
    expect(byId[hadDep]).toMatchObject({
      sourceVersion: null,
      imageRef: null,
      failureStage: "starting",
      failureSourceVersion: 2,
      lastError: "Interrupted before it finished. Try again.",
    });

    const access = (
      await sql<{ accessId: string; revokedAt: Date | null }>`
        select access_id, revoked_at from public.hosted_app_access order by access_id
      `.execute(database)
    ).rows;
    expect(access.find((a) => a.accessId === accRun)?.revokedAt).toBeNull();
    expect(access.find((a) => a.accessId === accStop)?.revokedAt).not.toBeNull();

    await expect(migrateControlPlaneToLatest(database)).rejects.toThrow();
    expect(
      (
        await sql<{ count: string }>`select count(*) as count from public.hosted_apps`.execute(
          database,
        )
      ).rows[0]?.count,
    ).toBe("4");

    // The migration can retire the tables after the legacy records have been moved.
    await sql`delete from public.hosted_apps`.execute(database);
    await migrateControlPlaneToLatest(database);
    const remaining = await sql<{ hosted: string | null; access: string | null }>`
      select to_regclass('public.hosted_apps') as hosted,
             to_regclass('public.hosted_app_access') as access
    `.execute(database);
    expect(remaining.rows[0]).toEqual({ hosted: null, access: null });
  });
});

integration("moves served by their source (0064_deployment_transfer_archive)", () => {
  const databaseName = `opensteer_control_move_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  let maintenance: Pool;
  let database: Kysely<ControlPlaneDatabaseSchema>;
  const urlForDatabase = (name: string) => {
    const url = new URL(databaseUrl ?? "postgres://unconfigured");
    url.pathname = `/${name}`;
    return url.toString();
  };
  const uuid = (digit: string) =>
    `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;

  beforeAll(async () => {
    maintenance = new Pool({ connectionString: urlForDatabase("postgres") });
    await maintenance.query(`drop database if exists ${databaseName}`);
    await maintenance.query(`create database ${databaseName}`);
    database = createControlPlaneDatabase({
      connectionString: urlForDatabase(databaseName),
      maxConnections: 2,
    });
    await migrateControlPlaneTo(database, "0063_main_computer_lease_start");
  });

  afterAll(async () => {
    await database?.destroy();
    await maintenance?.query(`drop database if exists ${databaseName}`);
    await maintenance?.end();
  });

  it("cancels every move still waiting on an archive in Account storage, and nothing else", async () => {
    await sql`
      insert into public.users(id, display_name, email)
      values (${`acct_${uuid("a")}`}, 'Person', 'a@example.test')
    `.execute(database);
    // One Opensteer per open move: a change being prepared, a ready one, a ready restore, and a
    // finished one.
    const moves = [
      { digit: "1", kind: "change", state: "preparing" },
      { digit: "2", kind: "change", state: "ready" },
      { digit: "3", kind: "restore", state: "ready" },
      { digit: "4", kind: "change", state: "completed" },
    ] as const;
    for (const { digit, kind, state } of moves) {
      await sql`
        insert into public.deployments(
          id, owner_account_id, name, reachability, active_host_instance_id, canonical_origin,
          host_key_fingerprint, created_at, updated_at
        ) values (
          ${`dep_${uuid(digit)}`}, ${`acct_${uuid("a")}`}, ${`Home ${digit}`}, 'canonical',
          ${`hst_${uuid(digit)}`}, ${`https://home-${digit}.example.test`},
          ${`sha256:${digit.repeat(43)}`}, now(), now()
        )
      `.execute(database);
      await sql`
        insert into public.deployment_transfers(
          id, deployment_id, kind, from_epoch, state, target, created_at, ready_at, completed_at
        ) values (
          ${`dtr_${uuid(digit)}`}, ${`dep_${uuid(digit)}`}, ${kind}, 1, ${state},
          ${kind === "change" ? JSON.stringify({ kind: "device", deviceId: "d", name: "Mac" }) : null}::jsonb,
          now(), ${state === "preparing" ? null : new Date()},
          ${state === "completed" ? new Date() : null}
        )
      `.execute(database);
    }

    await migrateControlPlaneToLatest(database);

    const rows = await sql<{
      readonly id: string;
      readonly state: string;
      readonly cancelled: boolean;
      readonly sealedArchive: string | null;
    }>`
      select id, state, cancelled_at is not null as cancelled, sealed_archive as "sealedArchive"
      from public.deployment_transfers order by id
    `.execute(database);
    expect(rows.rows).toEqual([
      { id: `dtr_${uuid("1")}`, state: "cancelled", cancelled: true, sealedArchive: null },
      { id: `dtr_${uuid("2")}`, state: "cancelled", cancelled: true, sealedArchive: null },
      { id: `dtr_${uuid("3")}`, state: "cancelled", cancelled: true, sealedArchive: null },
      { id: `dtr_${uuid("4")}`, state: "completed", cancelled: false, sealedArchive: null },
    ]);
  });
});

integration("companies from 0081 (0082_companies)", () => {
  it("lets people sign in while it waits for somebody who reads the Accounts for long", async () => {
    const name = `opensteer_companies_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const url = new URL(databaseUrl!);
    url.pathname = "/postgres";
    const maintenance = new Pool({ connectionString: url.toString() });
    url.pathname = `/${name}`;
    const open = (maxConnections = 1) =>
      createControlPlaneDatabase({ connectionString: url.toString(), maxConnections });
    const [database, reader, people] = [open(), open(), open()];
    try {
      await maintenance.query(`create database ${name}`);
      await migrateControlPlaneTo(database, "0081_several_cloud_browsers");
      const read = (from: Kysely<ControlPlaneDatabaseSchema>) =>
        sql`select count(*) from public.users`.execute(from);
      let migrated: ReturnType<typeof migrateControlPlaneTo> | undefined;
      await reader.transaction().execute(async (long) => {
        await read(long);
        migrated = migrateControlPlaneTo(database, "0082_companies");
        await vi.waitFor(
          async () => {
            const waits = await maintenance.query(
              `select 1 from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'`,
              [name],
            );
            expect(waits.rowCount).toBe(1);
          },
          { interval: 20, timeout: 10_000 },
        );
        const asked = performance.now();
        await read(people);
        expect(performance.now() - asked).toBeLessThan(5_000);
      });
      const { results } = await migrated!;
      expect(results).toMatchObject([{ migrationName: "0082_companies", status: "Success" }]);
      await sql`select company_id, former_company_domain from public.users`.execute(people);
    } finally {
      for (const each of [people, reader, database]) await each.destroy();
      await maintenance.query(`drop database if exists ${name}`);
      await maintenance.end();
    }
  });
});

integration("a step that changes Cloud Computers", () => {
  it.each([
    ["0084_copy_after_purchase", "0085_given_taken_back", "taken_back_at"],
    ["0087_deployment_addresses", "0088_browser_only", "browser_only"],
    ["0092_cloud_computer_arrivals", "0093_own_browser", "own_browser"],
    ["0094_home_update_alarms", "0095_cloud_computer_start_requested", "start_requested_at"],
    ["0095_cloud_computer_start_requested", "0096_no_hosted_browser", "no_hosted_browser"],
  ])(
    "lets people read theirs while something holds the table (from %s to %s)",
    async (from, to, column) => {
      const name = `opensteer_given_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const url = new URL(databaseUrl!);
      url.pathname = "/postgres";
      const maintenance = new Pool({ connectionString: url.toString() });
      url.pathname = `/${name}`;
      const open = () =>
        createControlPlaneDatabase({ connectionString: url.toString(), maxConnections: 1 });
      const [database, holder, reader] = [open(), open(), open()];
      try {
        await maintenance.query(`create database ${name}`);
        await migrateControlPlaneTo(database, from);
        let migrated: ReturnType<typeof migrateControlPlaneTo> | undefined;
        await holder.transaction().execute(async (long) => {
          await sql`lock table public.cloud_computers in access share mode`.execute(long);
          migrated = migrateControlPlaneTo(database, to);
          for (let read = 0; read < 3; read += 1) {
            await vi.waitFor(
              async () => {
                const waits = await maintenance.query(
                  `select 1 from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'`,
                  [name],
                );
                expect(waits.rowCount).toBe(1);
              },
              { interval: 20, timeout: 10_000 },
            );
            const asked = performance.now();
            await sql`select id from public.cloud_computers`.execute(reader);
            expect(performance.now() - asked).toBeLessThan(900);
          }
        });
        expect((await migrated!).results).toMatchObject([{ status: "Success" }]);
        await sql`select ${sql.ref(column)} from public.cloud_computers`.execute(reader);
      } finally {
        for (const each of [reader, holder, database]) await each.destroy();
        await maintenance.query(`drop database if exists ${name}`);
        await maintenance.end();
      }
    },
  );
});

integration("queueing pre-0090 computer access cuts (0097_computer_access_before_upgrade)", () => {
  it("completes without blocking readers while ACCESS SHARE is held on cloud_computers", async () => {
    const name = `opensteer_acc97s_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const url = new URL(databaseUrl!);
    url.pathname = "/postgres";
    const maintenance = new Pool({ connectionString: url.toString() });
    url.pathname = `/${name}`;
    const open = () =>
      createControlPlaneDatabase({ connectionString: url.toString(), maxConnections: 1 });
    const [database, holder, reader] = [open(), open(), open()];
    try {
      await maintenance.query(`create database ${name}`);
      await migrateControlPlaneTo(database, "0096_no_hosted_browser");
      await holder.transaction().execute(async (long) => {
        await sql`lock table public.cloud_computers in access share mode`.execute(long);
        const migrated = await migrateControlPlaneTo(
          database,
          "0097_computer_access_before_upgrade",
        );
        expect(migrated.results).toMatchObject([
          { migrationName: "0097_computer_access_before_upgrade", status: "Success" },
        ]);
        const asked = performance.now();
        await sql`select id from public.cloud_computers`.execute(reader);
        expect(performance.now() - asked).toBeLessThan(900);
      });
    } finally {
      for (const each of [reader, holder, database]) await each.destroy();
      await maintenance.query(`drop database if exists ${name}`);
      await maintenance.end();
    }
  });

  it("retries behind a row lock on a matching computer while readers continue", async () => {
    const name = `opensteer_acc97r_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const url = new URL(databaseUrl!);
    url.pathname = "/postgres";
    const maintenance = new Pool({ connectionString: url.toString() });
    url.pathname = `/${name}`;
    const open = () =>
      createControlPlaneDatabase({ connectionString: url.toString(), maxConnections: 1 });
    const [database, holder, reader] = [open(), open(), open()];
    try {
      await maintenance.query(`create database ${name}`);
      await migrateControlPlaneTo(database, "0096_no_hosted_browser");
      const accountId = "acct_00000000-0000-4000-8000-000000000097";
      const computerId = "cc_00000000-0000-4000-8000-000000000097";
      const clientId = "occ_00000000-0000-4000-8000-000000000097";
      await sql`
        insert into public.users (id, display_name, email, email_verified)
        values (${accountId}, 'Ada', 'ada-97@example.test', true)
      `.execute(database);
      await sql`
        insert into public.oauth_clients (
          id, client_id, client_secret, disabled, skip_consent, enable_end_session,
          subject_type, scopes, user_id, created_at, updated_at, name, uri,
          software_id, redirect_uris, token_endpoint_auth_method, grant_types,
          response_types, application_type, require_pkce, reference_id
        ) values (
          ${`oac_${randomUUID()}`}, ${clientId}, 'secret-hash', false, true, false,
          'public', '["openid"]'::jsonb, ${accountId}, now(), now(),
          'Opensteer Cloud Computer', 'https://home97.example.test', 'opensteer-host',
          '["https://home97.example.test/v1/auth/oidc/callback"]'::jsonb,
          'client_secret_basic', '["authorization_code"]'::jsonb, '["code"]'::jsonb,
          'web', true, ${`cloud-computer:${computerId}`}
        )
      `.execute(database);
      await sql`
        insert into public.cloud_computers (
          id, account_id, generation, state, hostname, region, server_type, release,
          readiness_started_at, phase, stripe_checkout_id, stripe_customer_id,
          stripe_subscription_id, stripe_price_id, billing_currency, billing_status,
          owner_suspended, oidc_client_id, created_at, updated_at
        ) values (
          ${computerId}, ${accountId}, 1, 'suspended', 'home97.example.test', 'us-central1-a',
          'e2-standard-4', '{}'::jsonb, now(), 'suspended', 'cs_97', 'cus_97', 'sub_97',
          'price_1', 'usd', 'active', true, ${clientId}, now(), now()
        )
      `.execute(database);

      let migrated: ReturnType<typeof migrateControlPlaneTo> | undefined;
      let done = false;
      await holder.transaction().execute(async (long) => {
        await sql`
          select id from public.cloud_computers where id = ${computerId} for update
        `.execute(long);
        migrated = migrateControlPlaneTo(database, "0097_computer_access_before_upgrade").then(
          (result) => {
            done = true;
            return result;
          },
        );
        // Wait until 0097 hits NOWAIT and enters its retry sleep while verifying readers stay fast.
        await vi.waitFor(
          async () => {
            const sleeping = await maintenance.query(
              `select 1 from pg_stat_activity where datname = $1 and wait_event = 'PgSleep'`,
              [name],
            );
            expect(sleeping.rowCount).toBe(1);
          },
          { interval: 20, timeout: 10_000 },
        );
        expect(done).toBe(false);
        const asked = performance.now();
        await sql`select id from public.cloud_computers`.execute(reader);
        expect(performance.now() - asked).toBeLessThan(900);
      });
      expect((await migrated!).results).toMatchObject([
        { migrationName: "0097_computer_access_before_upgrade", status: "Success" },
      ]);
      expect(
        (
          await sql<{ accessChange: string | null }>`
            select access_change from public.cloud_computers where id = ${computerId}
          `.execute(database)
        ).rows,
      ).toEqual([{ accessChange: "cut" }]);
    } finally {
      for (const each of [reader, holder, database]) await each.destroy();
      await maintenance.query(`drop database if exists ${name}`);
      await maintenance.end();
    }
  });
});

integration("agent access notices from 0085 (0086_agent_access_notifications)", () => {
  it("lets notifications through while something holds one of the tables, and checks the rows after", async () => {
    const name = `opensteer_notices_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const url = new URL(databaseUrl!);
    url.pathname = "/postgres";
    const maintenance = new Pool({ connectionString: url.toString() });
    url.pathname = `/${name}`;
    const open = (maxConnections = 1) =>
      createControlPlaneDatabase({ connectionString: url.toString(), maxConnections });
    const [database, holder, writer] = [open(), open(), open()];
    const rules = async () =>
      (
        await sql<{ conname: string; convalidated: boolean }>`
          select conname, convalidated from pg_constraint
            where conrelid in ('public.notification_publications'::regclass,
              'public.notification_deliveries'::regclass)
              and conname ~ '_(kind|target|agent)_check$' order by conname
        `.execute(database)
      ).rows.map(({ conname, convalidated }) => [
        conname.replace("notification_", ""),
        convalidated,
      ]);
    try {
      await maintenance.query(`create database ${name}`);
      await migrateControlPlaneTo(database, "0085_given_taken_back");
      let migrated: ReturnType<typeof migrateControlPlaneTo> | undefined;
      await holder.transaction().execute(async (long) => {
        // Only the second table is held: the first must not stay locked with it.
        await sql`lock table public.notification_deliveries in row exclusive mode`.execute(long);
        migrated = migrateControlPlaneTo(database, "0086_agent_access_notifications");
        for (const table of ["notification_publications", "notification_deliveries"]) {
          await vi.waitFor(
            async () => {
              const waits = await maintenance.query(
                `select 1 from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'`,
                [name],
              );
              expect(waits.rowCount).toBe(1);
            },
            { interval: 20, timeout: 10_000 },
          );
          const asked = performance.now();
          await sql`update ${sql.table(`public.${table}`)} set kind = kind`.execute(writer);
          expect(performance.now() - asked).toBeLessThan(900);
        }
      });
      const { results } = await migrated!;
      expect(results).toMatchObject([{ status: "Success" }]);
      const all = [
        "deliveries_agent_check",
        "deliveries_kind_check",
        "deliveries_target_check",
        "publications_kind_check",
        "publications_target_check",
      ];
      expect(await rules()).toEqual(all.map((rule) => [rule, false]));
      await migrateControlPlaneToLatest(database);
      expect(await rules()).toEqual(all.map((rule) => [rule, true]));
    } finally {
      for (const each of [writer, holder, database]) await each.destroy();
      await maintenance.query(`drop database if exists ${name}`);
      await maintenance.end();
    }
  });
});
