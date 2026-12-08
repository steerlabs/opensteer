import { sql, type Kysely } from "kysely";
import type { Migration } from "kysely/migration";

export const dropDeploymentDirectoryMigrationName = "0046_drop_deployment_directory";
export const deploymentConnectOrphansMigrationName = "0047_deployment_connect_orphans";
export const oneOpensteerPerAccountMigrationName = "0047_one_opensteer_per_account";

/**
 * Purely additive table for Connect resources orphaned by future Deployment removals.
 * Held destructive migrations (`0046_drop_deployment_directory`, `0047_one_opensteer_per_account`,
 * `0056_cloud_computers_routed`) stay unregistered until after the next Stable promotion so live
 * production data and 0.1.808 apps are untouched on merge.
 */
export const deploymentConnectOrphansMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      create table if not exists public.deployment_connect_orphans (
        deployment_id text primary key,
        hostname text not null,
        legacy_hostname text,
        tunnel_name text not null,
        tunnel_id text,
        dns_record_id text,
        created_at timestamptz not null default now(),
        constraint deployment_connect_orphan_ids_check
          check ((tunnel_id is null) = (dns_record_id is null))
      )
    `.execute(database);
  },
};

/**
 * A Home shared by several people is not built: an Account reaches exactly the
 * Deployments it owns (`deployments.owner_account_id`). Membership rows and
 * "hide from my list" markers go with their tables; an owner never needed one.
 */
export const dropDeploymentDirectoryMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      update public.notification_deliveries delivery
        set status = 'dropped',
          preview = null,
          completed_at = now(),
          lease_token = null,
          lease_expires_at = null,
          provider_outcome = 'not-deployment-owner'
        from public.notification_devices device, public.deployments deployment
        where delivery.status = 'pending'
          and device.id = delivery.device_id
          and deployment.id = delivery.deployment_id
          and device.account_id <> deployment.owner_account_id
    `.execute(database);
    await sql`
      drop table if exists public.deployment_directory_visibility, public.deployment_directory_entries
    `.execute(database);
  },
};

/**
 * Before one Account had one Opensteer, an Account could own several. This
 * keeps exactly one per Account and unlinks the rest, as unlinking a Personal
 * Host does: the Deployment row goes (its credential, Connect state and
 * resources, hosted sign-in attempts and other children cascade with it) and
 * its link record becomes an `unlinked` tombstone. A Connect tunnel and DNS
 * record it still had at the provider are first recorded in
 * `deployment_connect_orphans`, which the Account's Connect sweep revokes. Nothing reaches the
 * computers: a Mac whose Opensteer was unlinked learns it when its credential
 * stops being accepted, and keeps every file on its disk.
 *
 * Kept: one the Account's directory lists (a personal Opensteer whose authority
 * is published) before one it does not yet; among those, the Deployment of the
 * Account's Cloud Computer while it is paid for and running, else the most recently
 * active one. A legacy team Deployment is never listed, so it is never kept and
 * never holds the Account's one Opensteer. Recency is the later of the
 * Deployment's `updated_at` and its last Connect liveness observation
 * (`deployment_connect.observed_at`); the newest `created_at`, then the id,
 * break ties. Running it again finds nothing to do; an empty database is a
 * no-op.
 */
export const oneOpensteerPerAccountMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      do $one$ begin
        -- A rolling-deploy instance must not add a Deployment between the choice and the unlink.
        lock table public.deployments in share row exclusive mode;
        create temporary table one_opensteer_extra on commit drop as
          select ranked.id, ranked.oidc_client_id from (
            select deployment.id, deployment.oidc_client_id,
              coalesce(
                deployment.authority_envelope->'document'->'deploymentShape'->>'kind',
                'personal'
              ) <> 'personal' as legacy_team,
              row_number() over (
                partition by deployment.owner_account_id
                order by
                  -- What the Account's directory lists: a personal Opensteer whose authority is
                  -- published. A legacy team Deployment is never listed and never kept.
                  coalesce(
                    deployment.authority_envelope->'document'->'deploymentShape'->>'kind',
                    'personal'
                  ) = 'personal' desc,
                  deployment.authority_envelope is not null desc,
                  -- A Cloud Computer leads only while it is paid for and running; a canceled
                  -- or suspended one is ranked by recency like any other.
                  exists (
                    select 1 from public.cloud_computers computer
                    where computer.deployment_id = deployment.id
                      and computer.tombstoned_at is null
                      and computer.deletion_requested_at is null
                      and computer.billing_status = 'active'
                      and computer.state = 'active'
                  ) desc,
                  greatest(deployment.updated_at, connect.observed_at) desc,
                  deployment.created_at desc,
                  deployment.id desc
              ) as rank
            from public.deployments deployment
            left join public.deployment_connect connect on connect.deployment_id = deployment.id
          ) ranked
          where ranked.rank > 1 or ranked.legacy_team;
        -- A Connect tunnel and DNS record live at the provider, which a migration cannot
        -- reach. What the provider needs to remove them outlives the Deployment row as
        -- clean-up work; the Account's Connect sweep removes them there and then the row.
        create table if not exists public.deployment_connect_orphans (
          deployment_id text primary key,
          hostname text not null,
          legacy_hostname text,
          tunnel_name text not null,
          tunnel_id text,
          dns_record_id text,
          created_at timestamptz not null default now(),
          constraint deployment_connect_orphan_ids_check
            check ((tunnel_id is null) = (dns_record_id is null))
        );
        insert into public.deployment_connect_orphans(
          deployment_id, hostname, legacy_hostname, tunnel_name, tunnel_id, dns_record_id
        )
          select resource.deployment_id, resource.hostname, resource.legacy_hostname,
            resource.tunnel_name, resource.tunnel_id, resource.dns_record_id
          from public.deployment_connect_resources resource
          join one_opensteer_extra extra on extra.id = resource.deployment_id
          where resource.state <> 'revoked'
          on conflict (deployment_id) do nothing;
        update public.personal_host_account_link_challenges challenge
          set state = case when challenge.state = 'activated' then 'unlinked' else 'cancelled' end,
            sealed_issue = null,
            sealed_result = null,
            updated_at = now()
          from one_opensteer_extra extra
          where challenge.reserved_deployment_id = extra.id
            and challenge.state in ('pending', 'reserved', 'activated');
        delete from public.deployments deployment
          using one_opensteer_extra extra
          where deployment.id = extra.id;
        delete from public.oauth_clients client
          using one_opensteer_extra extra
          where client.client_id = extra.oidc_client_id
            and not exists (
              select 1 from public.deployments other where other.oidc_client_id = client.client_id
            )
            and not exists (
              select 1 from public.cloud_computers computer
              where computer.oidc_client_id = client.client_id
            );
      end $one$
    `.execute(database);
  },
};
