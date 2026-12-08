import { sql, type Kysely } from "kysely";
import type { Migration } from "kysely/migration";

export const deploymentBackupsMigrationName = "0050_deployment_backups";

/**
 * Backups of each Opensteer. A backup's row holds the only copy of its wrapped data key, so the
 * row going away is what makes the stored bytes unreadable; the bytes themselves are then erased
 * from storage by a sweep that keeps retrying. A trigger queues that erasure whenever a backup row
 * is deleted, by retention or by the cascade from its Deployment (account deletion, unlink, a
 * Cloud Computer forgetting its Home), so no path that deletes a row can forget the bytes.
 *
 * An upload being completed carries its manifest and size before storage is asked to complete it,
 * so an object storage completed is recognised and recorded even if the Account stopped before
 * recording it.
 */
export const deploymentBackupsMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      create table if not exists public.deployment_backups (
        id text primary key check (id ~ '^dbk_[0-9a-f-]{36}$'),
        deployment_id text not null references public.deployments(id) on delete cascade,
        account_id text not null,
        epoch integer not null check (epoch >= 1),
        archive_id text not null check (octet_length(archive_id) between 1 and 128),
        quiesced boolean not null,
        state text not null check (state in ('uploading', 'completed')),
        object_key text not null unique,
        upload_id text,
        wrapped_key text not null,
        manifest jsonb,
        size_bytes bigint check (size_bytes is null or size_bytes >= 1),
        created_at timestamptz not null,
        completed_at timestamptz,
        unique (deployment_id, archive_id),
        check ((manifest is null) = (size_bytes is null)),
        check (
          (state = 'uploading' and upload_id is not null and completed_at is null)
          or (state = 'completed' and upload_id is null and manifest is not null
            and completed_at is not null)
        )
      )
    `.execute(database);
    await sql`
      create index if not exists deployment_backups_completed_idx
        on public.deployment_backups (deployment_id, completed_at desc)
        where state = 'completed'
    `.execute(database);
    await sql`
      create index if not exists deployment_backups_uploading_idx
        on public.deployment_backups (created_at)
        where state = 'uploading'
    `.execute(database);
    await sql`
      create table if not exists public.deployment_backup_purges (
        object_key text primary key,
        upload_id text,
        queued_at timestamptz not null,
        attempted_at timestamptz
      )
    `.execute(database);
    await sql`
      create or replace function public.queue_deployment_backup_purge() returns trigger
        language plpgsql as $$
      begin
        insert into public.deployment_backup_purges (object_key, upload_id, queued_at)
          values (old.object_key, old.upload_id, now())
          on conflict (object_key) do nothing;
        return old;
      end
      $$
    `.execute(database);
    await sql`
      drop trigger if exists deployment_backups_queue_purge on public.deployment_backups
    `.execute(database);
    await sql`
      create trigger deployment_backups_queue_purge
        after delete on public.deployment_backups
        for each row execute function public.queue_deployment_backup_purge()
    `.execute(database);
  },
};
