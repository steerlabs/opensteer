import { cleanBrowserSignup } from "../cloud-computers/browser-signup-cleanup.js";
import { billingSql } from "../billing/migration.js";
import { browserSignupSql } from "../cloud-computers/browser-signup-migration.js";
import {
  computerAccessBeforeUpgradeMigration,
  computerAccessBeforeUpgradeMigrationName,
  computerAccessMigration,
} from "../cloud-computers/access.js";
import { cloudComputerStartRequestedMigration } from "./cloud-computer-start-requested.js";
import { deploymentAddressesMigration } from "./deployment-addresses.js";
import { cloudBrowserMigration } from "../cloud-computers/cloud-browser-migration.js";
import { browserFleetMigration } from "../cloud-computers/browser-fleet-migration.js";
import { browserOnlyMigration } from "../cloud-computers/browser-only-migration.js";
import { cloudComputerInvitationMigration } from "../cloud-computers/invitations.js";
import { agentDirectoryMigration } from "../agent-directory/migration.js";
import { companiesMigration } from "../companies/migration.js";
import { problemReportsMigration } from "../cloud-computers/health-migration.js";
import { snapshotMigration } from "../cloud-computers/snapshot-migration.js";
import { cloudComputerViewMigration } from "../cloud-computers/view-migration.js";
import { onePersonAccountMigrations } from "./one-person-account-migration.js";
import { platformVerificationRemovalMigration } from "../agent-directory/platform-verification-removal-migration.js";
import { cloudComputerLifecycleMigration } from "../cloud-computers/lifecycle-migration.js";
import { personNameFromEmail } from "@opensteer/core";
import { type Kysely, sql } from "kysely";
import { Migrator, type Migration, type MigrationResultSet } from "kysely/migration";
import {
  cloudComputerBackupReportMigration,
  cloudComputerBillingSettledMigration,
  cloudComputerClaimMigration,
  cloudComputerGoogleServerRefMigration,
  cloudComputersMigration,
} from "../cloud-computers/migration.js";
import {
  browserAlwaysPooledMigration,
  browserPoolMigration,
} from "../cloud-computers/pool-migration.js";
import { CONTROL_PLANE_BASELINE_SCHEMA_SQL } from "./baseline-schema.js";
import type { ControlPlaneDatabaseSchema } from "./schema.js";
import {
  dropHostedAppsMigration,
  hostedAppOperationsMigration,
  hostedAppsMigration,
} from "../hosted-apps/migration.js";
import {
  deploymentConnectOrphansMigration,
  deploymentConnectOrphansMigrationName,
  dropDeploymentDirectoryMigration,
  dropDeploymentDirectoryMigrationName,
} from "./one-opensteer-migration.js";
import {
  mainComputerLeaseMigration,
  mainComputerLeaseMigrationName,
} from "../main-computer/migration.js";
import {
  deploymentBackupsMigration,
  deploymentBackupsMigrationName,
} from "../main-computer/backup-migration.js";
import {
  deploymentTransfersMigration,
  deploymentTransfersMigrationName,
} from "../main-computer/transfer-migration.js";
import {
  cloudComputerAdoptionMigration,
  cloudComputerAdoptionMigrationName,
} from "../main-computer/adoption-migration.js";
import {
  mainComputerSignedOutMigration,
  mainComputerSignedOutMigrationName,
} from "../main-computer/sign-out-migration.js";
import {
  mainComputerLeaseGenerationMigration,
  mainComputerLeaseGenerationMigrationName,
} from "../main-computer/lease-generation-migration.js";
import {
  deploymentTransferReplacedTokensMigration,
  deploymentTransferReplacedTokensMigrationName,
} from "../main-computer/transfer-replaced-tokens-migration.js";
import {
  mainComputerLeaseStartMigration,
  mainComputerLeaseStartMigrationName,
} from "../main-computer/lease-start-migration.js";
import {
  deploymentTransferArchiveMigration,
  deploymentTransferArchiveMigrationName,
} from "../main-computer/transfer-archive-migration.js";

const baselineMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql.raw(CONTROL_PLANE_BASELINE_SCHEMA_SQL).execute(database);
  },
};

/**
 * A refused refresh now records which of the three distinct recoveries it demands, plus the
 * provider's own error code beside it. The regenerated baseline already declares both, so this
 * only catches up a database created before it; migration names are the durable key Kysely
 * records, so a released name is never renamed or renumbered.
 */
const hostedOAuthRefreshFailureClassificationMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table public.hosted_oauth_broker_refreshes
      add column if not exists provider_error text
    `.execute(database);
    await sql`
      alter table public.hosted_oauth_broker_refreshes
      drop constraint if exists hosted_oauth_broker_refresh_provider_error_check,
      add constraint hosted_oauth_broker_refresh_provider_error_check check (
        provider_error is null or provider_error ~ '^[a-z0-9_]{1,64}$'
      )
    `.execute(database);
    await sql`
      alter table public.hosted_oauth_broker_refreshes
      drop constraint if exists hosted_oauth_broker_refresh_failure_check,
      add constraint hosted_oauth_broker_refresh_failure_check check (
        failure_code is null
        or failure_code = any (array[
          'account-link-mismatch',
          'authorization-denied',
          'catalog-version-skew',
          'client-rejected',
          'grant-rejected',
          'invalid-provider-response',
          'provider-exchange-failed',
          'scope-escalation',
          'stale-provider-application'
        ])
      )
    `.execute(database);
  },
};

export const hostIdentityMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table public.deployments
      drop constraint if exists control_plane_deployments_epoch_check,
      drop column authority_epoch
    `.execute(database);
  },
};

export const directoryVisibilityMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      create table if not exists public.deployment_directory_visibility (
        deployment_id text not null references public.deployments(id) on delete cascade,
        account_id text not null references public.users(id) on delete cascade,
        hidden_at timestamptz not null,
        primary key (deployment_id, account_id)
      )
    `.execute(database);
    await sql`
      create index if not exists deployment_directory_visibility_account
      on public.deployment_directory_visibility (account_id, deployment_id)
    `.execute(database);
  },
};

export const cloudDeploymentsMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      create table public.cloud_deployment_operations (
        operation_id uuid primary key,
        owner_account_id text not null references public.users(id) on delete cascade,
        deployment_id text not null unique,
        name text not null check (length(name) between 1 and 120),
        canonical_origin text not null unique,
        status text not null check (status in ('creating', 'ready', 'failed', 'deleting', 'deleted')),
        desired_state text not null check (desired_state in ('present', 'deleted')),
        error text,
        sealed_material text,
        last_reconciled_at timestamptz not null default now(),
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        check ((status = 'deleted') = (sealed_material is null)),
        check (status <> 'ready' or desired_state = 'present'),
        check (status not in ('deleting', 'deleted') or desired_state = 'deleted')
      )
    `.execute(database);
    await sql`create index cloud_deployment_operations_owner on public.cloud_deployment_operations(owner_account_id, created_at)`.execute(
      database,
    );
  },
};

/**
 * Hiding became a member-only preference: an owner's row leaves the directory
 * through unlink, deletion or un-adoption, so any owner hide marker left by
 * the earlier "Remove from Account list" is a contradiction and goes.
 */
export const ownerDirectoryVisibilityMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      delete from public.deployment_directory_visibility visibility
      using public.deployments deployment
      where deployment.id = visibility.deployment_id
        and deployment.owner_account_id = visibility.account_id
    `.execute(database);
  },
};

/**
 * The push device registry and its delivery ledger.
 *
 * A device row is keyed by (account, installation) so a token rotation updates
 * the install that already exists; the unique (platform, token_hash) is the
 * second half of that promise — a token the operating system has handed to a
 * different install can belong to only one registration, and the newer one
 * wins by replacing the older row rather than sitting beside it.
 *
 * Deliveries carry the deployment, thread and kind because the dedupe that
 * keeps a replayed backlog off a lock screen is per (device, thread, kind)
 * inside the freshness window, not per notification alone.
 *
 * Publications are the third table because delivery rows cannot be the record
 * of what this Account did with one: a publication that reached nobody writes
 * none, and the ones it writes are cascaded away with the device. A Host
 * retrying either case would otherwise have its publication fanned out again,
 * so the receipt is kept apart from both and outlives them.
 */
export const notificationsMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      create table public.notification_devices (
        id uuid primary key,
        account_id text not null references public.users(id) on delete cascade,
        installation_id text not null check (installation_id ~ '^[A-Za-z0-9_-]{16,128}$'),
        application text not null check (application = 'mobile'),
        platform text not null check (platform in ('android', 'ios')),
        token_ciphertext text not null check (length(token_ciphertext) between 1 and 8192),
        token_hash text not null check (token_hash ~ '^[A-Za-z0-9_-]{43}$'),
        approvals_enabled boolean not null,
        run_outcomes_enabled boolean not null,
        registered_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        last_seen_at timestamptz not null default now(),
        disabled_at timestamptz,
        constraint notification_devices_installation_unique unique (account_id, installation_id),
        constraint notification_devices_token_unique unique (platform, token_hash)
      )
    `.execute(database);
    await sql`
      create index notification_devices_account_active
      on public.notification_devices (account_id)
      where disabled_at is null
    `.execute(database);
    await sql`
      create table public.notification_deliveries (
        notification_id text not null check (notification_id ~ '^ntf_[0-9a-f-]{36}$'),
        device_id uuid not null references public.notification_devices(id) on delete cascade,
        deployment_id text not null references public.deployments(id) on delete cascade,
        thread_id text not null,
        request_id text,
        kind text not null check (
          kind in ('request-opened', 'run-completed', 'run-failed', 'run-interrupted')
        ),
        expires_at timestamptz not null,
        status text not null check (status in ('pending', 'delivered', 'failed', 'dropped')),
        attempts integer not null default 0 check (attempts between 0 and 1000000),
        next_attempt_at timestamptz not null default now(),
        lease_token text check (lease_token is null or length(lease_token) between 32 and 128),
        lease_expires_at timestamptz,
        provider_outcome text check (
          provider_outcome is null or length(provider_outcome) between 1 and 512
        ),
        created_at timestamptz not null default now(),
        completed_at timestamptz,
        primary key (notification_id, device_id),
        constraint notification_deliveries_lease_check check (
          (lease_token is null) = (lease_expires_at is null)
        ),
        constraint notification_deliveries_completion_check check (
          (status = 'pending') = (completed_at is null)
        )
      )
    `.execute(database);
    await sql`
      create index notification_deliveries_due
      on public.notification_deliveries (next_attempt_at, created_at)
      where status = 'pending'
    `.execute(database);
    // The replay guard: at most one live notification per device, Thread and
    // kind. A Host that re-publishes a backlog therefore refreshes one row
    // instead of stacking alerts on a lock screen.
    await sql`
      create index notification_deliveries_collapse
      on public.notification_deliveries (device_id, thread_id, kind, expires_at)
    `.execute(database);
    await sql`
      create table public.notification_publications (
        deployment_id text not null references public.deployments(id) on delete cascade,
        notification_id text not null check (notification_id ~ '^ntf_[0-9a-f-]{36}$'),
        thread_id text not null,
        kind text not null check (
          kind in ('request-opened', 'run-completed', 'run-failed', 'run-interrupted')
        ),
        deliveries integer not null default 0 check (deliveries between 0 and 4096),
        received_at timestamptz not null default now(),
        primary key (deployment_id, notification_id)
      )
    `.execute(database);
    await sql`
      create index notification_publications_received
      on public.notification_publications (deployment_id, received_at)
    `.execute(database);
  },
};

/**
 * The hosting template split into a pinned placement and a live release, so a present deployment
 * converges to the release its Account runs, and the page can say what it is waiting on.
 */
export const cloudDeploymentReleaseMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table public.cloud_deployment_operations
        add column progress text,
        add column applied_release text
    `.execute(database);
  },
};

/** Persist the initiating Account member so revocation fences unfinished OAuth. */
export const hostedOAuthAccountSubjectMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table public.hosted_oauth_broker_attempts add column if not exists account_subject text;
      alter table public.hosted_oauth_broker_refreshes add column if not exists account_subject text
    `.execute(database);
    await sql`
      update public.hosted_oauth_broker_attempts attempt
      set account_subject = deployment.owner_account_id
      from public.deployments deployment
      where deployment.id = attempt.deployment_id
    `.execute(database);
    await sql`
      update public.hosted_oauth_broker_refreshes refresh
      set account_subject = deployment.owner_account_id
      from public.deployments deployment
      where deployment.id = refresh.deployment_id
    `.execute(database);
    await sql`
      alter table public.hosted_oauth_broker_attempts alter column account_subject set not null;
      alter table public.hosted_oauth_broker_refreshes alter column account_subject set not null
    `.execute(database);
    await sql`
      alter table public.hosted_oauth_broker_attempts
        drop constraint if exists hosted_oauth_broker_attempts_account_subject_fkey,
        add constraint hosted_oauth_broker_attempts_account_subject_fkey
        foreign key (account_subject) references public.users(id) on delete cascade;
      alter table public.hosted_oauth_broker_refreshes
        drop constraint if exists hosted_oauth_broker_refreshes_account_subject_fkey,
        add constraint hosted_oauth_broker_refreshes_account_subject_fkey
        foreign key (account_subject) references public.users(id) on delete cascade
    `.execute(database);
  },
};

/** Keep exact report destinations through the Account's durable push queue. */
export const reportNotificationMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table public.notification_deliveries
        add column message_id text,
        drop constraint notification_deliveries_kind_check,
        add constraint notification_deliveries_kind_check check (
          kind in ('request-opened', 'run-completed', 'run-failed', 'run-interrupted', 'report-published')
        );
      alter table public.notification_publications
        drop constraint notification_publications_kind_check,
        add constraint notification_publications_kind_check check (
          kind in ('request-opened', 'run-completed', 'run-failed', 'run-interrupted', 'report-published')
        );
    `.execute(database);
  },
};

/**
 * Hosts from Host API epoch 30 publish replies; older Hosts keep publishing the
 * kinds they always did, so those stay valid beside it.
 *
 * A newer alert now replaces only an older one for the same device, Thread and
 * kind that is still waiting to be sent, instead of suppressing everything for
 * the rest of the window, so the index that served the window check is
 * replaced by one over pending rows alone.
 */
export const replyNotificationMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table public.notification_deliveries
        drop constraint notification_deliveries_kind_check,
        add constraint notification_deliveries_kind_check check (
          kind in (
            'reply-published', 'request-opened', 'run-failed',
            'report-published', 'run-completed', 'run-interrupted'
          )
        );
      alter table public.notification_publications
        drop constraint notification_publications_kind_check,
        add constraint notification_publications_kind_check check (
          kind in (
            'reply-published', 'request-opened', 'run-failed',
            'report-published', 'run-completed', 'run-interrupted'
          )
        );
      drop index public.notification_deliveries_collapse;
      create index notification_deliveries_pending_stream
      on public.notification_deliveries (device_id, thread_id, kind)
      where status = 'pending';
    `.execute(database);
  },
};

export const notificationDeviceEnvironmentMigration: Migration = {
  async up(database) {
    // Legacy iOS tokens have no known environment. Re-registration must supply
    // the entitlement rather than sending them to an invented APNs origin.
    await sql`delete from public.notification_devices where platform = 'ios'`.execute(database);
    await sql`
      alter table public.notification_devices
        add column aps_environment text,
        add constraint notification_devices_aps_environment_check check (
          (platform = 'ios' and aps_environment is not null and aps_environment in ('development', 'production'))
          or (platform = 'android' and aps_environment is null)
        );
      drop index public.notification_deliveries_pending_stream;
    `.execute(database);
  },
};

/**
 * Columns and tables Better Auth 1.7's JWT and OAuth provider plugins read and
 * write. The provider replaced a client's `public`/`type` pair with
 * `application_type`; a public client still has to use PKCE.
 */
export const betterAuth17Migration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table public.auth_jwks add column alg text, add column crv text;

      alter table public.oauth_clients
        add column client_discovery_id text,
        add column client_credentials_scopes jsonb default '[]'::jsonb,
        add column backchannel_logout_uri text,
        add column backchannel_logout_session_required boolean,
        add column application_type text,
        add column jwks text,
        add column jwks_uri text,
        add column dpop_bound_access_tokens boolean default false,
        drop constraint control_plane_oauth_clients_public_pkce_check;
      update public.oauth_clients set application_type = case
        when type = 'native' then 'native'
        when type in ('web', 'user-agent-based') then 'web'
      end;
      alter table public.oauth_clients
        drop column public,
        drop column type,
        add constraint control_plane_oauth_clients_public_pkce_check check (
          token_endpoint_auth_method is distinct from 'none'
          or (coalesce(require_pkce, false) and application_type in ('native', 'web'))
        );

      alter table public.oauth_refresh_token
        add column authorization_code_id text,
        add column resources jsonb,
        add column requested_user_info_claims jsonb,
        add column rotated_at timestamptz,
        add column rotation_replay_response text,
        add column rotation_replay_expires_at timestamptz,
        add column confirmation jsonb;
      create index oauth_refresh_token_authorization_code_id
        on public.oauth_refresh_token (authorization_code_id);

      alter table public.oauth_access_tokens
        add column authorization_code_id text,
        add column resources jsonb,
        add column requested_user_info_claims jsonb,
        add column revoked timestamptz,
        add column confirmation jsonb;
      create index oauth_access_tokens_authorization_code_id
        on public.oauth_access_tokens (authorization_code_id);

      alter table public.oauth_consents
        add column resources jsonb,
        add column requested_user_info_claims jsonb;

      create table public.oauth_resource (
        id text primary key,
        identifier text not null unique,
        name text not null,
        access_token_ttl integer,
        refresh_token_ttl integer,
        signing_algorithm text,
        signing_key_id text,
        allowed_scopes jsonb,
        custom_claims jsonb,
        dpop_bound_access_tokens_required boolean default false,
        disabled boolean default false,
        created_at timestamptz,
        updated_at timestamptz,
        policy_version integer default 1,
        metadata jsonb
      );
      create table public.oauth_client_resource (
        id text primary key,
        client_id text not null
          references public.oauth_clients (client_id) on delete cascade,
        resource_id text not null
          references public.oauth_resource (identifier) on delete cascade,
        metadata jsonb,
        created_at timestamptz,
        unique (client_id, resource_id)
      );
      create index oauth_client_resource_resource_id
        on public.oauth_client_resource (resource_id);
      create table public.oauth_client_assertion (
        id text primary key,
        expires_at timestamptz not null
      );
    `.execute(database);
  },
};

const pluginOAuthRefreshBindingMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`alter table public.hosted_oauth_broker_refreshes add column request_binding_digest text
      check (request_binding_digest is null or request_binding_digest ~ '^[A-Za-z0-9_-]{43}$')`.execute(
      database,
    );
  },
};

// A separately deployed broker cannot interpret retired encrypted attempts. Consent must restart.
export const pluginOAuthOnlyBrokerMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      delete from public.hosted_oauth_broker_attempts;
      delete from public.hosted_oauth_broker_refreshes;
      alter table public.hosted_oauth_broker_attempts rename column provider_application_revision to registry_revision;
      alter table public.hosted_oauth_broker_refreshes rename column provider_application_revision to registry_revision;
      alter table public.hosted_oauth_broker_refreshes alter column request_binding_digest set not null;
      alter table public.hosted_oauth_broker_attempts
        drop constraint hosted_oauth_broker_attempt_failure_check,
        add constraint hosted_oauth_broker_attempt_failure_check check (
          failure_code is null or failure_code in (
            'account-link-mismatch', 'authorization-denied', 'client-rejected', 'grant-rejected',
            'invalid-provider-response', 'provider-exchange-failed', 'scope-escalation', 'stale-provider-application'
          )
        );
      alter table public.hosted_oauth_broker_refreshes
        drop constraint hosted_oauth_broker_refresh_failure_check,
        add constraint hosted_oauth_broker_refresh_failure_check check (
          failure_code is null or failure_code in (
            'account-link-mismatch', 'authorization-denied', 'client-rejected', 'grant-rejected',
            'invalid-provider-response', 'provider-exchange-failed', 'scope-escalation', 'stale-provider-application'
          )
        );
    `.execute(database);
  },
};

export const migrationProvider = {
  async getMigrations(): Promise<Record<string, Migration>> {
    return {
      "0001_baseline": baselineMigration,
      "0002_hosted_oauth_refresh_failure_classification":
        hostedOAuthRefreshFailureClassificationMigration,
      "0003_host_identity": hostIdentityMigration,
      "0004_directory_visibility": directoryVisibilityMigration,
      "0005_cloud_deployments": cloudDeploymentsMigration,
      "0006_owner_directory_visibility": ownerDirectoryVisibilityMigration,
      "0007_cloud_deployment_release": cloudDeploymentReleaseMigration,
      "0008_notifications": notificationsMigration,
      "0009_hosted_oauth_account_subject": hostedOAuthAccountSubjectMigration,
      "0010_report_notifications": reportNotificationMigration,
      "0011_reply_notifications": replyNotificationMigration,
      "0012_notification_device_environment": notificationDeviceEnvironmentMigration,
      "0013_better_auth_17": betterAuth17Migration,
      "0014_notification_previews": notificationPreviewsMigration,
      "0015_oauth_browser_binding": oauthBrowserBindingMigration,
      "0016_oauth_app_finish": oauthAppFinishMigration,
      "0017_team_notifications": teamNotificationsMigration,
      "0018_hosted_teams": hostedTeamsMigration,
      "0019_hosted_team_bootstrap": hostedTeamBootstrapMigration,
      "0020_team_ready_notifications": teamReadyNotificationsMigration,
      "0021_account_deletion_fence": accountDeletionFenceMigration,
      "0022_account_name_revision": accountNameRevisionMigration,
      "0023_plugin_oauth_refresh_binding": pluginOAuthRefreshBindingMigration,
      "0024_plugin_oauth_only_broker": pluginOAuthOnlyBrokerMigration,
      "0026_cloud_computers": cloudComputersMigration,
      "0027_personal_home_account_link": personalHomeAccountLinkMigration,
      "0028_cloud_computer_claim": cloudComputerClaimMigration,
      "0029_cloud_computer_lifecycle": cloudComputerLifecycleMigration,
      "0031_cloud_computer_view": cloudComputerViewMigration,
      "0032_agent_directory": agentDirectoryMigration,
      "0033_cloud_computer_backup_report": cloudComputerBackupReportMigration,
      "0034_cloud_computer_google_server_ref": cloudComputerGoogleServerRefMigration,
      "0035_cloud_computer_billing_settled": cloudComputerBillingSettledMigration,
      "0036_browser_pool": browserPoolMigration,
      // A Cloud Computer is one person's, bought and paid by that person.
      ...onePersonAccountMigrations,
      "0038_remove_platform_verification": platformVerificationRemovalMigration,
      "0039_problem_reports": problemReportsMigration,
      // Lands after 0039 (problem reports): the migrator applies in name order.
      "0040_browser_always_pooled": browserAlwaysPooledMigration,
      "0041_desktop_telemetry": desktopTelemetryMigration,
      "0042_hosted_apps": hostedAppsMigration,
      "0043_hosted_app_operations": hostedAppOperationsMigration,
      "0044_connect_legacy_domains": connectLegacyDomainsMigration,
      "0045_drop_hosted_apps": dropHostedAppsMigration,
      [dropDeploymentDirectoryMigrationName]: dropDeploymentDirectoryMigration,
      // Held until after the next Stable promotion (would delete legacy multi-Deployment owner
      // rows while 0.1.808 Macs still link separate Deployments): 0047_one_opensteer_per_account.
      [deploymentConnectOrphansMigrationName]: deploymentConnectOrphansMigration,
      "0048_auth_session_sign_in_provider": authSessionSignInProviderMigration,
      [mainComputerLeaseMigrationName]: mainComputerLeaseMigration,
      [deploymentBackupsMigrationName]: deploymentBackupsMigration,
      [deploymentTransfersMigrationName]: deploymentTransfersMigration,
      [cloudComputerAdoptionMigrationName]: cloudComputerAdoptionMigration,
      "0053_device_connected_notifications": deviceConnectedNotificationsMigration,
      [mainComputerSignedOutMigrationName]: mainComputerSignedOutMigration,
      "0056_cloud_computers_routed": cloudComputersRoutedMigration,
      [mainComputerLeaseGenerationMigrationName]: mainComputerLeaseGenerationMigration,
      [deploymentTransferReplacedTokensMigrationName]: deploymentTransferReplacedTokensMigration,
      [mainComputerLeaseStartMigrationName]: mainComputerLeaseStartMigration,
      [deploymentTransferArchiveMigrationName]: deploymentTransferArchiveMigration,
      "0065_mobile_renewal_cleanup": {
        async up(database) {
          await sql`
            alter table public.oauth_refresh_token add column if not exists rotation_replay_for text;
            create unique index if not exists oauth_refresh_rotation_parent
              on public.oauth_refresh_token (rotation_replay_for) where rotation_replay_for is not null;
            create index if not exists oauth_refresh_rotation_cleanup
              on public.oauth_refresh_token (rotation_replay_expires_at) where rotation_replay_for is not null
          `.execute(database);
        },
      },
      "0066_cloud_computer_disk_snapshots": snapshotMigration,
      // Erasure must still wait for an attached workspace after a deployment
      // rollback or while its provider cannot be contacted.
      "0067_cloud_computer_workspaces": {
        async up(db) {
          await sql`alter table public.cloud_computers add column workspace_allocated boolean not null default false`.execute(
            db,
          );
        },
      },
      "0068_cloud_computer_workspace_capability": {
        async up(db) {
          await sql`alter table public.cloud_computer_health add column workspace_generation integer`.execute(
            db,
          );
        },
      },
      "0069_cloud_computer_personal_linux": {
        async up(db) {
          await sql`alter table public.cloud_computer_checkouts
            add column personal_linux boolean not null default false,
            add constraint personal_linux_storage check (not personal_linux or disk_snapshots)`.execute(
            db,
          );
          await sql`alter table public.cloud_computers
            add column personal_linux boolean not null default false,
            add column shared_volume_id uuid,
            add constraint shared_volume_owner check (shared_volume_id is null or personal_linux),
            add constraint personal_linux_host check (not personal_linux or
              (disk_snapshots and provider_server_id is null and provider_server_ref is null and boot_disk_ref is null))`.execute(
            db,
          );
          await sql`create unique index cloud_computers_shared_volume on public.cloud_computers(shared_volume_id)
            where shared_volume_id is not null`.execute(db);
        },
      },
      "0070_shared_home_availability": {
        async up(db) {
          await sql`alter table public.cloud_computer_provisioner_lease
            add column shared_ready_until timestamptz,
            add column shared_profile jsonb`.execute(db);
        },
      },
      "0071_cloud_computer_clock": {
        async up(db) {
          await sql`alter table public.cloud_computer_checkouts
            add column time_zone varchar(64),
            add constraint checkout_clock_owner check (time_zone is null or personal_linux)`.execute(
            db,
          );
          await sql`alter table public.cloud_computers
            add column time_zone varchar(64),
            add constraint computer_clock_owner check (time_zone is null or personal_linux)`.execute(
            db,
          );
        },
      },
      // An app's grant outlives the browser session that approved it: signing a browser out
      // ends that session's access tokens, never the Opensteer apps it signed in.
      "0072_app_grants_outlive_browser_sessions": {
        async up(db) {
          // These tables serve every sign-in. Wait briefly for their locks, or fail and let the
          // next start try again, rather than queue every request behind a long transaction.
          await sql`set local lock_timeout = '10s'`.execute(db);
          // NOT VALID: no scan of existing rows while the tables are locked. Every row already
          // met the constraint this replaces; `validateDeferredConstraints` confirms it after.
          await sql`alter table public.oauth_refresh_token
            drop constraint oauth_refresh_token_session_id_fkey,
            add constraint oauth_refresh_token_session_id_fkey foreign key (session_id)
              references public.auth_sessions(id) on delete set null not valid`.execute(db);
          // A grant from before Better Auth 1.7 names no authorization code, so it is known only
          // by the browser session it is bound to, and its tokens say only that session. When
          // the session ends, the grant takes a name made of the app and that session, which
          // the tokens it already issued still carry, and which every renewal keeps. Grants
          // still bound to a live session are left exactly as they are, so a previous release
          // serving beside this one reads them as it always has.
          await sql`create function public.name_legacy_app_grants() returns trigger
            language plpgsql as $$
            begin
              update public.oauth_refresh_token
                set authorization_code_id = 'legacy:' || client_id || ':' || old.id
                where session_id = old.id and authorization_code_id is null;
              return old;
            end
            $$`.execute(db);
          await sql`create trigger auth_sessions_name_legacy_app_grants
            before delete on public.auth_sessions
            for each row execute function public.name_legacy_app_grants()`.execute(db);
        },
      },
      // Which browser session each browser grant came from, so the Opensteer it opened can
      // learn when that browser signed out.
      "0073_browser_grants": {
        async up(db) {
          // Its foreign keys briefly lock sessions and deployments; as in 0072, wait only so long.
          await sql`set local lock_timeout = '10s'`.execute(db);
          await sql`create table public.account_host_browser_grants (
            grant_id text primary key,
            deployment_id text not null references public.deployments(id) on delete cascade,
            account_session_id text not null references public.auth_sessions(id) on delete cascade,
            created_at timestamptz not null
          )`.execute(db);
          await sql`create index account_host_browser_grants_deployment
            on public.account_host_browser_grants (deployment_id)`.execute(db);
          await sql`create index account_host_browser_grants_session
            on public.account_host_browser_grants (account_session_id)`.execute(db);
        },
      },
      "0074_cloud_browsers": cloudBrowserMigration,
      "0075_cloud_computer_invitations": cloudComputerInvitationMigration,
      "0076_left_cloud_computers": {
        // When Opensteer moved off this computer. It is then kept as one whose billing lapsed is.
        up: async (db) => {
          await sql`
            set local lock_timeout = '10s';
            alter table cloud_computers add column left_at timestamptz
          `.execute(db);
        },
      },
      "0077_lock_session_refresh_tokens_in_order": {
        async up(db) {
          // The trigger names legacy grants. ON DELETE SET NULL then touches every token
          // for this session, so take them all in id order before either write.
          await sql`create or replace function public.name_legacy_app_grants() returns trigger
            language plpgsql as $$
            begin
              perform 1 from public.oauth_refresh_token
                where session_id = old.id order by id for no key update;
              update public.oauth_refresh_token
                set authorization_code_id = 'legacy:' || client_id || ':' || old.id
                where session_id = old.id and authorization_code_id is null;
              return old;
            end
            $$`.execute(db);
        },
      },
      "0078_personal_linux_home_machine": {
        // 0069 kept a personal computer's Home in a shared cluster. It has a machine and a disk of
        // its own again, whose snapshots are its backups.
        up: async (db) => {
          await sql`
            set local lock_timeout = '10s';
            alter table cloud_computers drop constraint personal_linux_host,
              add constraint personal_linux_host check (not personal_linux or disk_snapshots)
          `.execute(db);
        },
      },
      // Nullable without a default: nothing is rewritten, and an Account of before reads past it.
      "0079_main_computer_work_ready": {
        up: async (db) => {
          await sql`
            set local lock_timeout = '10s';
            alter table deployments add column main_computer_work_ready_epoch integer
          `.execute(db);
        },
      },
      // Which browser a Home means when it names none. `cloud_browser_current` still allows a
      // computer no second one, and an Account of before leans on that index and opens whichever it
      // finds. It may go only when no such Account can answer any more (0081).
      "0080_main_cloud_browser": {
        up: async (db) => {
          await sql`
            set local lock_timeout = '10s';
            alter table cloud_computer_browsers add column main boolean not null default true
          `.execute(db);
        },
      },
      // The step 0080 waited for: a computer may have further browsers, as many as its limit says,
      // and everybody's limit stays one. No Account of before 0080 may still answer when this runs.
      // The IDs of further browsers begin with "x-" (`furtherBrowserMark`), a main one's never does.
      "0081_several_cloud_browsers": {
        up: async (db) => {
          await sql`
            set local lock_timeout = '10s';
            alter table cloud_computers
              add column browser_limit integer not null default 1 check (browser_limit between 1 and 8);
            alter table cloud_computer_browsers
              add column name text,
              add column request_key text,
              add column created_at timestamptz not null default now(),
              add constraint cloud_browser_mark check (main = (browser not like 'x-%'));
            create unique index cloud_browser_main on cloud_computer_browsers(computer_id)
              where main and state in ('first','open');
            create unique index cloud_browser_request
              on cloud_computer_browsers(computer_id, deployment_id, request_key)
              where request_key is not null;
            drop index cloud_browser_current
          `.execute(db);
        },
      },
      "0082_companies": companiesMigration,
      // Only adds. An Account of before goes on giving out the release in its settings.
      "0083_home_releases": {
        up: async (db) => {
          await sql`
            create table home_releases (
              version text primary key check (version ~ '^[0-9]+\\.[0-9]+\\.[0-9]+$'),
              release jsonb,
              source_sha text check (source_sha ~ '^[0-9a-f]{40}$'),
              state text not null check (state in ('named', 'held', 'refused')),
              why text,
              looked_at timestamptz not null,
              named_at timestamptz,
              check (state <> 'named' or (release is not null and source_sha is not null and named_at is not null)),
              check (state = 'named' or why is not null)
            )
          `.execute(db);
        },
      },
      "0084_copy_after_purchase": {
        async up(db) {
          await sql`alter table public.cloud_computer_checkouts
            add column copy_ahead boolean not null default false`.execute(db);
        },
      },
      "0085_given_taken_back": {
        async up(db) {
          // Everybody who reads a Cloud Computer waits behind this while it waits for the table. As
          // in 0082 it steps back soon, lets them through and tries again.
          await sql`set local lock_timeout = '200ms'`.execute(db);
          await sql`do $$ begin
            for attempt in 1..40 loop
              begin
                alter table public.cloud_computers add column taken_back_at timestamptz;
                return;
              exception when lock_not_available or deadlock_detected then
                if attempt = 40 then raise; end if;
                perform pg_sleep(0.3);
              end;
            end loop;
          end $$`.execute(db);
        },
      },
      "0086_agent_access_notifications": {
        async up(db) {
          // Every notification waits behind this while it waits for the tables. As in 0082 it steps
          // back soon, from both at once, lets them through and tries again.
          // Clearing old deliveries takes the two in the other order, so a deadlock is one more try.
          // NOT VALID: no scan while the tables are locked. Every row met the rules these widen;
          // `validateDeferredConstraints` confirms it after.
          await sql`set local lock_timeout = '200ms'`.execute(db);
          await sql`do $$ begin
            for attempt in 1..40 loop
              begin
                alter table public.notification_publications
                  drop constraint notification_publications_kind_check,
                  add constraint notification_publications_kind_check check(kind in ('reply-published','request-opened','run-failed','device-connected','agent-access','report-published','run-completed','run-interrupted','team-message','team-agent-needs-you','team-agent-completed','team-notice','team-ready')) not valid,
                  drop constraint notification_publications_target_check,
                  add constraint notification_publications_target_check check(
                    (kind like 'team-%' and thread_id is null and team_target is not null)
                    or (kind in ('device-connected','agent-access','request-opened') and thread_id is null and team_target is null)
                    or (kind not like 'team-%' and kind not in ('device-connected','agent-access') and thread_id is not null and team_target is null)) not valid;
                alter table public.notification_deliveries
                  drop constraint notification_deliveries_kind_check,
                  add constraint notification_deliveries_kind_check check(kind in ('reply-published','request-opened','run-failed','device-connected','agent-access','report-published','run-completed','run-interrupted','team-message','team-agent-needs-you','team-agent-completed','team-notice','team-ready')) not valid,
                  drop constraint notification_deliveries_target_check,
                  add constraint notification_deliveries_target_check check(
                    (kind like 'team-%' and thread_id is null and team_target is not null)
                    or (kind in ('device-connected','agent-access','request-opened') and thread_id is null and team_target is null)
                    or (kind not like 'team-%' and kind not in ('device-connected','agent-access') and thread_id is not null and team_target is null)) not valid,
                  add column agent_connection_id text,
                  add constraint notification_deliveries_agent_check
                    check ((kind = 'agent-access') = (agent_connection_id is not null)) not valid;
                return;
              exception when lock_not_available or deadlock_detected then
                if attempt = 40 then raise; end if;
                perform pg_sleep(0.3);
              end;
            end loop;
          end $$`.execute(db);
        },
      },
      "0087_deployment_addresses": deploymentAddressesMigration,
      "0088_browser_only": browserOnlyMigration,
      "0089_second_browser_fleet": browserFleetMigration,
      "0090_computer_access": computerAccessMigration,
      "0091_computer_operator_actions": {
        async up(db) {
          await sql`
            create table public.cloud_computer_operator_actions (
              actor text not null check (length(trim(actor)) between 1 and 128),
              action text not null,
              acted_at timestamptz not null default clock_timestamp(),
              reason text not null check (length(trim(reason)) between 1 and 500)
            );
            create function public.keep_computer_operator_actions() returns trigger
            language plpgsql as $$
            begin
              raise exception 'Operator actions are append-only' using errcode = '42501';
            end $$;
            create trigger keep_computer_operator_actions
              before update or delete or truncate on public.cloud_computer_operator_actions
              for each statement execute function public.keep_computer_operator_actions();
          `.execute(db);
        },
      },
      "0092_cloud_computer_arrivals": {
        async up(db) {
          await sql`set local lock_timeout = '200ms'`.execute(db);
          await sql`do $$ begin
            for attempt in 1..40 loop
              begin
                create table public.cloud_computer_arrivals (
                  account_id text primary key references public.users(id) on delete cascade
                );
                return;
              exception when lock_not_available or deadlock_detected then
                if attempt = 40 then raise; end if;
                perform pg_sleep(0.3);
              end;
            end loop;
          end $$`.execute(db);
        },
      },
      "0093_own_browser": {
        async up(db) {
          // As 0085. An Account of before reads past it, and no setting asks for one there.
          await sql`set local lock_timeout = '200ms'`.execute(db);
          await sql`do $$ begin
            for attempt in 1..40 loop
              begin
                alter table public.cloud_computers
                  add column own_browser boolean not null default false;
                return;
              exception when lock_not_available or deadlock_detected then
                if attempt = 40 then raise; end if;
                perform pg_sleep(0.3);
              end;
            end loop;
          end $$`.execute(db);
        },
      },
      "0094_home_update_alarms": {
        async up(db) {
          await sql`set local lock_timeout = '200ms'`.execute(db);
          await sql`do $$ begin
            for attempt in 1..40 loop
              begin
                alter table public.home_releases
                  add column update_alarms jsonb not null default '{}'::jsonb;
                return;
              exception when lock_not_available or deadlock_detected then
                if attempt = 40 then raise; end if;
                perform pg_sleep(0.3);
              end;
            end loop;
          end $$`.execute(db);
        },
      },
      "0095_cloud_computer_start_requested": cloudComputerStartRequestedMigration,
      "0096_no_hosted_browser": {
        async up(db) {
          // As 0085. Every computer of before keeps what it has.
          await sql`set local lock_timeout = '200ms'`.execute(db);
          await sql`do $$ begin
            for attempt in 1..40 loop
              begin
                alter table public.cloud_computers
                  add column no_hosted_browser boolean not null default false;
                return;
              exception when lock_not_available or deadlock_detected then
                if attempt = 40 then raise; end if;
                perform pg_sleep(0.3);
              end;
            end loop;
          end $$`.execute(db);
        },
      },
      [computerAccessBeforeUpgradeMigrationName]: computerAccessBeforeUpgradeMigration,
    };
  },
};

export async function migrateControlPlaneToLatest(
  database: Kysely<ControlPlaneDatabaseSchema>,
): Promise<MigrationResultSet> {
  const migrator = new Migrator({ db: database, provider: migrationProvider });
  const result = await migrator.migrateToLatest();
  assertMigrationSucceeded(result);
  await validateDeferredConstraints(database);
  await sql.raw(browserSignupSql).execute(database);
  await cleanBrowserSignup(database);
  await sql.raw(billingSql).execute(database);
  return result;
}

/**
 * Checks the existing rows of constraints a migration added NOT VALID. Every pending migration
 * runs in one transaction, so this runs after it commits, one statement each: validating takes
 * only a lock that lets reads and writes go on. A constraint already valid is skipped.
 */
async function validateDeferredConstraints(
  database: Kysely<ControlPlaneDatabaseSchema>,
): Promise<void> {
  for (const [table, name] of deferredConstraints) {
    const pending = await sql`
      select 1 from pg_constraint
        where conrelid = ${`public.${table}`}::regclass and conname = ${name} and not convalidated
    `.execute(database);
    if (pending.rows.length === 0) continue;
    await sql`alter table ${sql.table(`public.${table}`)} validate constraint ${sql.ref(name)}`.execute(
      database,
    );
  }
}

/** Constraints a migration added NOT VALID, by table and name. */
const deferredConstraints = [
  ["oauth_refresh_token", "oauth_refresh_token_session_id_fkey"],
  ["users", "users_company_id_fkey"],
  ["notification_publications", "notification_publications_kind_check"],
  ["notification_publications", "notification_publications_target_check"],
  ["notification_deliveries", "notification_deliveries_kind_check"],
  ["notification_deliveries", "notification_deliveries_target_check"],
  ["notification_deliveries", "notification_deliveries_agent_check"],
] as const;

/** Migrates to exactly `target`, the name of one migration, as a stack at that release is. */
export async function migrateControlPlaneTo(
  database: Kysely<ControlPlaneDatabaseSchema>,
  target: string,
): Promise<MigrationResultSet> {
  const migrator = new Migrator({ db: database, provider: migrationProvider });
  const result = await migrator.migrateTo(target);
  assertMigrationSucceeded(result);
  return result;
}

function assertMigrationSucceeded(result: MigrationResultSet): void {
  const failure = result.results?.find((entry) => entry.status === "Error");
  if (result.error || failure) {
    const cause = result.error;
    const message = `Control-plane migration failed${failure ? ` at ${failure.migrationName}` : ""}`;
    if (cause instanceof Error && "code" in cause && cause.code === "55P03") {
      throw new Error(
        `${message} waiting for a database lock. Check blocking transactions and retry startup.`,
        { cause },
      );
    }
    throw new Error(message, { cause });
  }
}

export const notificationPreviewsMigration: Migration = {
  async up(database) {
    await sql`alter table notification_deliveries add column preview jsonb`.execute(database);
  },
};

const oauthBrowserBindingMigration: Migration = {
  async up(database) {
    await sql`alter table hosted_oauth_broker_attempts add column browser_binding_hash text
      check (browser_binding_hash is null or browser_binding_hash ~ '^[A-Za-z0-9_-]{43}$')`.execute(
      database,
    );
  },
};

// Broaden existing constraints so old replicas can keep writing their original rows.
const oauthAppFinishMigration: Migration = {
  async up(database) {
    await sql`
      alter table hosted_oauth_broker_attempts
        add column return_proof_hash text check (return_proof_hash is null or return_proof_hash ~ '^[A-Za-z0-9_-]{43}$'),
        drop constraint hosted_oauth_broker_attempt_status_check,
        add constraint hosted_oauth_broker_attempt_status_check check (status in ('pending','launched','exchanging','held','sealed','acknowledged','denied','failed','expired')),
        drop constraint hosted_oauth_broker_attempt_result_check,
        add constraint hosted_oauth_broker_attempt_result_check check ((status in ('held','sealed') and sealed_ciphertext is not null) or (status not in ('held','sealed') and sealed_ciphertext is null)),
        drop constraint hosted_oauth_broker_attempt_session_context_check,
        add constraint hosted_oauth_broker_attempt_session_context_check check (
          (status = 'pending' and state_hash is not null and launch_ticket_hash is not null and encrypted_context is not null and octet_length(encrypted_context) between 1 and 524288 and context_key_version >= 0)
          or (status in ('launched','exchanging') and state_hash is not null and launch_ticket_hash is null and encrypted_context is not null and octet_length(encrypted_context) between 1 and 524288 and context_key_version >= 0)
          or (status in ('held','sealed','acknowledged') and launch_ticket_hash is null and (
            (encrypted_context is null and context_key_version is null and status <> 'held')
            or (encrypted_context is not null and octet_length(encrypted_context) between 1 and 524288 and context_key_version >= 0)))
          or (status in ('denied','failed','expired') and launch_ticket_hash is null and encrypted_context is null and context_key_version is null)
        )
    `.execute(database);
  },
};

const teamNotificationsMigration: Migration = {
  async up(database) {
    for (const table of ["notification_publications", "notification_deliveries"]) {
      await sql`alter table ${sql.table(table)} alter column thread_id drop not null,add column team_target jsonb,
      drop constraint ${sql.id(`${table}_kind_check`)},
      add constraint ${sql.id(`${table}_kind_check`)} check(kind in ('reply-published','request-opened','run-failed','report-published','run-completed','run-interrupted','team-message','team-agent-needs-you','team-agent-completed','team-notice')),
      add constraint ${sql.id(`${table}_target_check`)} check((kind like 'team-%' and thread_id is null and team_target is not null) or(kind not like 'team-%' and thread_id is not null and team_target is null))`.execute(
        database,
      );
    }
  },
};

/** Account tells a hosted team's creator it is ready. Add-only: every earlier kind stays valid. */
const teamReadyNotificationsMigration: Migration = {
  async up(database) {
    for (const table of ["notification_publications", "notification_deliveries"]) {
      await sql`alter table ${sql.table(table)}
      drop constraint ${sql.id(`${table}_kind_check`)},
      add constraint ${sql.id(`${table}_kind_check`)} check(kind in ('reply-published','request-opened','run-failed','report-published','run-completed','run-interrupted','team-message','team-agent-needs-you','team-agent-completed','team-notice','team-ready'))`.execute(
        database,
      );
    }
  },
};

/**
 * Hosted team servers this Account asked Opensteer to run. A deleted row stays as a tombstone so
 * its address is never handed to someone else; the creator link clears when that Account goes.
 */
export const hostedTeamsMigration: Migration = {
  async up(database) {
    await sql`
      create table public.hosted_teams (
        id uuid primary key,
        slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$'),
        creator_account_id text references public.users(id) on delete set null,
        state text not null check (state in ('active', 'suspended', 'deleted')),
        setup_token_digest text check (setup_token_digest ~ '^[0-9a-f]{64}$'),
        setup_generation integer not null check (setup_generation >= 1),
        phase text not null check (phase in ('provisioning', 'ready', 'failed', 'suspended', 'deleted')),
        host_image text check (length(host_image) <= 512),
        observed_setup_generation integer not null default 0 check (observed_setup_generation >= 0),
        status_message text check (length(status_message) <= 1000),
        status_reported_at timestamptz,
        suspended_reason text check (length(suspended_reason) <= 1000),
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        deleted_at timestamptz,
        check ((state = 'deleted') = (deleted_at is not null)),
        check ((state = 'deleted') = (setup_token_digest is null))
      )
    `.execute(database);
    // Any release may delete the creator's Account, including one that predates hosted teams;
    // the database tombstones the team so it never outlives its Account.
    await sql`
      create function public.hosted_teams_tombstone_orphan() returns trigger
      language plpgsql as $$
      begin
        new.state := 'deleted';
        new.setup_token_digest := null;
        new.deleted_at := coalesce(new.deleted_at, now());
        new.updated_at := now();
        return new;
      end
      $$
    `.execute(database);
    await sql`
      create trigger hosted_teams_tombstone_orphan
      before update of creator_account_id on public.hosted_teams
      for each row
      when (new.creator_account_id is null and old.creator_account_id is not null)
      execute function public.hosted_teams_tombstone_orphan()
    `.execute(database);
    await sql`
      create index hosted_teams_creator on public.hosted_teams (creator_account_id, created_at)
      where state <> 'deleted'
    `.execute(database);
    await sql`
      create index hosted_teams_pending on public.hosted_teams (created_at)
      where state <> 'deleted' or phase <> 'deleted'
    `.execute(database);
  },
};

/**
 * Numbers each change to an Account's name so every copy keeps the newest. Add-only: a previous
 * release never reads it, and its rows take revision 1. Accounts whose provider gave no name were
 * named with their whole email; they get the name new Accounts get, so no email is shown as one.
 */
export const accountNameRevisionMigration: Migration = {
  async up(database) {
    await sql`
      alter table public.users
        add column name_revision bigint not null default 1 check (name_revision >= 1)
    `.execute(database);
    const fallbacks = await sql<{ id: string; email: string }>`
      select id, email from public.users where display_name = left(email, 120)
    `.execute(database);
    for (const { id, email } of fallbacks.rows)
      await sql`update public.users set display_name = ${personNameFromEmail(email)}
        where id = ${id}`.execute(database);
  },
};

/**
 * While an Account is being deleted, nothing may give it a hosted team. Add-only: a previous
 * release never sets them, and deletes the row they sit on.
 */
/**
 * A Home on its own server links to an Account and is reached at its canonical
 * origin, so a canonical row may now carry an Account link. Only loosened: a
 * previous release never writes one and keeps every row it writes valid.
 */
export const personalHomeAccountLinkMigration: Migration = {
  async up(database) {
    await sql`
      alter table public.deployments
      drop constraint if exists control_plane_deployments_account_link_check,
      add constraint control_plane_deployments_account_link_check check (
        reachability = 'canonical' or account_link is not null
      )
    `.execute(database);
  },
};

const accountDeletionFenceMigration: Migration = {
  async up(database) {
    await sql`
      alter table public.users
        add column deletion_attempt_id uuid,
        add column deletion_fenced_until timestamptz
    `.execute(database);
  },
};

/**
 * Account finishes a hosted team's setup itself. Add-only: a previous release keeps creating,
 * reporting and deleting rows, which take the defaults below and are recovered by a retry.
 */
export const hostedTeamBootstrapMigration: Migration = {
  async up(database) {
    await sql`
      alter table public.hosted_teams
        add column name text check (char_length(name) between 1 and 120),
        add column create_request_id uuid,
        add column stage text not null default 'reserving'
          check (stage in ('reserving', 'starting', 'configuring', 'ready', 'failed')),
        add column stage_message text check (char_length(stage_message) between 1 and 1000),
        add column sealed_setup_token text check (char_length(sealed_setup_token) <= 1024),
        add column deployment_id text,
        add column bootstrap_receipt jsonb,
        add column bootstrap_attempt integer not null default 0 check (bootstrap_attempt >= 0),
        add column bootstrap_next_at timestamptz,
        add column bootstrap_lease_until timestamptz,
        add column configuring_since timestamptz
    `.execute(database);
    await sql`
      create unique index hosted_teams_create_request
      on public.hosted_teams (creator_account_id, create_request_id)
      where create_request_id is not null
    `.execute(database);
    await sql`
      create index hosted_teams_bootstrap on public.hosted_teams (bootstrap_next_at)
      where stage = 'configuring' and state = 'active'
    `.execute(database);
    // Whichever release deletes a team, its sealed setup token goes with it. Row triggers fire
    // in name order, so this one sorts after hosted_teams_tombstone_orphan, which may set state.
    await sql`
      create function public.hosted_teams_clear_sealed_setup_token() returns trigger
      language plpgsql as $$
      begin
        new.sealed_setup_token := null;
        return new;
      end
      $$
    `.execute(database);
    await sql`
      create trigger hosted_teams_tombstone_sealed_setup_token
      before update on public.hosted_teams
      for each row
      when (new.state = 'deleted' and new.sealed_setup_token is not null)
      execute function public.hosted_teams_clear_sealed_setup_token()
    `.execute(database);
    // Teams from before Account finished setup: adopted ones are running; the rest never got an
    // owner this way and need a retry, which seals a new setup token.
    await sql`
      update public.hosted_teams as team
      set deployment_id = deployment.id, stage = 'ready'
      from public.deployments as deployment
      where team.state <> 'deleted'
        and deployment.canonical_origin = 'https://' || team.slug || '.teams.opensteer.com'
    `.execute(database);
    await sql`
      update public.hosted_teams
      set stage = 'failed', stage_message = 'Setup didn’t finish. Try again.'
      where state <> 'deleted' and stage <> 'ready'
    `.execute(database);
  },
};

/**
 * Anonymous, coarse desktop telemetry table. Additive and standalone so
 * previous control-plane replicas keep serving uninterrupted during rollout.
 */
export const desktopTelemetryMigration: Migration = {
  async up(database) {
    await sql`
      create table if not exists public.telemetry_events (
        event_id uuid primary key,
        install_id text not null check (install_id ~ '^[a-f0-9]{32}$'),
        event_name text not null check (event_name ~ '^[a-z][a-z0-9_]{1,63}$'),
        app_version text not null check (length(app_version) between 1 and 64),
        release_channel text not null check (release_channel in ('stable', 'beta')),
        platform text not null check (platform in ('darwin', 'win32', 'linux')),
        arch text not null check (arch in ('arm64', 'x64')),
        os_version text not null check (length(os_version) between 1 and 16),
        properties jsonb not null default '{}'::jsonb,
        occurred_at timestamptz not null,
        received_at timestamptz not null default now()
      )
    `.execute(database);
    await sql`
      create index if not exists telemetry_events_received_at
      on public.telemetry_events (received_at)
    `.execute(database);
    await sql`
      create index if not exists telemetry_events_occurred_at
      on public.telemetry_events (occurred_at desc)
    `.execute(database);
    await sql`
      create index if not exists telemetry_events_name_occurred
      on public.telemetry_events (event_name, occurred_at desc)
    `.execute(database);
    await sql`
      create index if not exists telemetry_events_install_occurred
      on public.telemetry_events (install_id, occurred_at desc)
    `.execute(database);
  },
};

/** Keep retired Connect domains alive for 30 days during domain rehoming. */
export const connectLegacyDomainsMigration: Migration = {
  async up(database) {
    await sql`
      alter table public.deployment_connect_resources
        add column if not exists legacy_hostname text,
        add column if not exists legacy_until timestamptz
    `.execute(database);
  },
};

/** Records which provider (`apple` or `google`) signed in an Account session. */
export const authSessionSignInProviderMigration: Migration = {
  async up(database) {
    await sql`
      alter table public.auth_sessions
        add column if not exists sign_in_provider text
          check (sign_in_provider is null or sign_in_provider in ('apple', 'google'))
    `.execute(database);
  },
};

/** Allow device-connected push alerts (threadless, targeting the Devices page). */
export const deviceConnectedNotificationsMigration: Migration = {
  async up(database) {
    for (const table of ["notification_publications", "notification_deliveries"]) {
      await sql`alter table ${sql.table(table)}
      drop constraint ${sql.id(`${table}_kind_check`)},
      add constraint ${sql.id(`${table}_kind_check`)} check(kind in ('reply-published','request-opened','run-failed','device-connected','report-published','run-completed','run-interrupted','team-message','team-agent-needs-you','team-agent-completed','team-notice','team-ready')),
      drop constraint ${sql.id(`${table}_target_check`)},
      add constraint ${sql.id(`${table}_target_check`)} check((kind like 'team-%' and thread_id is null and team_target is not null) or (kind in ('device-connected','request-opened') and thread_id is null and team_target is null) or (kind not like 'team-%' and kind <> 'device-connected' and thread_id is not null and team_target is null))`.execute(
        database,
      );
    }
  },
};

/**
 * Every main computer is reached at its Opensteer's one stable Connect address, a Cloud Computer
 * as a Mac: its Deployment is listed `routed` with its Account link. A Cloud Computer's claim
 * always wrote the link and a move onto one kept it, so every such row has one; a row somehow
 * without it is left as it was rather than given a link nobody proved. The existing check
 * (`reachability = 'canonical' or account_link is not null`) is already the rule: only a Home on
 * its own server is canonical, with or without a link. Cloud Computer app sessions made at the
 * VM's own hostname end once, at this switch (docs/known-limits.md).
 */
export const cloudComputersRoutedMigration: Migration = {
  async up(database) {
    await sql`
      update public.deployments as deployment
      set reachability = 'routed', directory_generation = deployment.directory_generation + 1
      where deployment.reachability = 'canonical'
        and deployment.account_link is not null
        and exists (
          select 1 from public.cloud_computers as computer
          where computer.deployment_id = deployment.id and computer.tombstoned_at is null
        )
    `.execute(database);
  },
};
