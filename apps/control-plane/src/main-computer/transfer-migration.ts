import { sql, type Kysely } from "kysely";
import type { Migration } from "kysely/migration";

export const deploymentTransfersMigrationName = "0051_deployment_transfers";

/**
 * Moving an Opensteer to another computer. A Deployment has at most one open transfer; its flip
 * (raising the epoch to the target) is one transaction, and the Connect tunnel the former main
 * computer held is revoked afterwards from the intent the flip records on the resource row.
 */
export const deploymentTransfersMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      create table if not exists public.deployment_transfers (
        id text primary key check (id ~ '^dtr_[0-9a-f-]{36}$'),
        deployment_id text not null references public.deployments(id) on delete cascade,
        kind text not null check (kind in ('change', 'restore')),
        from_epoch integer not null check (from_epoch >= 1),
        state text not null check (state in ('preparing', 'ready', 'completed', 'cancelled')),
        target jsonb check (target is null or jsonb_typeof(target) = 'object'),
        backup_id text references public.deployment_backups(id) on delete set null,
        claimant_hash text,
        claimer_kind text check (claimer_kind is null or claimer_kind in ('mac', 'cloud-computer')),
        claimer_computer_id text,
        claim_expires_at timestamptz,
        completion_token_hash text,
        completed_host_instance_id text,
        sealed_result text,
        created_at timestamptz not null,
        ready_at timestamptz,
        completed_at timestamptz,
        cancelled_at timestamptz,
        check ((claimant_hash is null) = (claim_expires_at is null)),
        check ((claimant_hash is null) = (completion_token_hash is null)),
        check ((claimant_hash is null) = (claimer_kind is null)),
        check ((state = 'completed') = (completed_at is not null)),
        check ((state = 'cancelled') = (cancelled_at is not null)),
        check (state in ('preparing', 'cancelled') or ready_at is not null),
        check (kind = 'change' or target is null)
      )
    `.execute(database);
    await sql`
      create unique index if not exists deployment_transfers_open_idx
        on public.deployment_transfers (deployment_id)
        where state in ('preparing', 'ready')
    `.execute(database);
    await sql`
      create index if not exists deployment_transfers_ready_idx
        on public.deployment_transfers (ready_at)
        where state = 'ready'
    `.execute(database);
    await sql`
      alter table public.deployment_connect_resources
        add column if not exists handoff_operation_id text
    `.execute(database);
  },
};
