import {
  hostLeaseClockMarginMilliseconds,
  hostLeaseLifetimeMilliseconds,
} from "@opensteer/control-plane-protocol/main-computer";
import { sql, type Kysely } from "kysely";
import type { Migration } from "kysely/migration";

export const mainComputerLeaseMigrationName = "0049_main_computer_lease";

/**
 * Which computer an Opensteer runs on is the Account's to say: a Deployment carries an epoch that
 * rises by one each time it moves, and the lease its current main computer keeps renewing.
 *
 * A Deployment's lease starts held, for one lifetime plus the clock margin from when its row was
 * written (or from this migration, for one that existed before), so an Opensteer that has not yet
 * renewed is never treated as abandoned. A former instance is remembered per epoch only so it can
 * be told it was superseded; nothing else reads that table.
 */
export const mainComputerLeaseMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    const initialLease = sql.raw(
      `interval '${hostLeaseLifetimeMilliseconds + hostLeaseClockMarginMilliseconds} milliseconds'`,
    );
    await sql`
      alter table public.deployments
        add column if not exists epoch integer not null default 1 check (epoch >= 1),
        add column if not exists lease_expires_at timestamptz not null default (now() + ${initialLease}),
        add column if not exists main_computer_seen_at timestamptz,
        add column if not exists main_computer_name text
          check (main_computer_name is null or octet_length(main_computer_name) between 1 and 480),
        add column if not exists main_computer_kind text
          check (main_computer_kind is null or main_computer_kind in ('mac', 'cloud-computer')),
        drop constraint if exists control_plane_deployments_main_computer_check,
        add constraint control_plane_deployments_main_computer_check check (
          (main_computer_seen_at is null) = (main_computer_name is null)
          and (main_computer_name is null) = (main_computer_kind is null)
        )
    `.execute(database);
    await sql`
      create table if not exists public.deployment_former_instances (
        deployment_id text not null references public.deployments(id) on delete cascade,
        epoch integer not null check (epoch >= 1),
        host_instance_id text not null,
        credential_hash text not null unique,
        superseded_at timestamptz not null,
        primary key (deployment_id, epoch)
      )
    `.execute(database);
  },
};
