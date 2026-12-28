import type { Transaction } from "kysely";
import { sql } from "kysely";
import type { Migration } from "kysely/migration";
import type { ControlPlaneDatabaseSchema } from "./schema.js";
import { ControlPlaneError } from "../server/errors.js";

export const deploymentAddressesMigration: Migration = {
  async up(db) {
    // As in 0086, release every lock before sleeping between attempts.
    await sql`set local lock_timeout = '200ms'`.execute(db);
    await sql`do $migration$ begin
      for attempt in 1..40 loop
        begin
          create table public.deployment_address_owners (
            deployment_id text primary key,
            owner_account_id text references public.users(id) on delete set null,
            host_key_fingerprint text
          );

          -- An entry changes with its deployment, or with a signed link.
          create function public.keep_deployment_address() returns trigger
          language plpgsql as $$
          begin
            insert into public.deployment_address_owners as address
              (deployment_id, owner_account_id, host_key_fingerprint)
              values (lower(new.id), new.owner_account_id, new.host_key_fingerprint)
              on conflict (deployment_id) do update set
                owner_account_id = excluded.owner_account_id,
                host_key_fingerprint = excluded.host_key_fingerprint
              where address.owner_account_id = excluded.owner_account_id or (
                tg_op = 'INSERT' and address.host_key_fingerprint = excluded.host_key_fingerprint
                and exists (
                  select from public.personal_host_account_link_challenges
                  where state = 'reserved' and owner_account_id = new.owner_account_id
                    and reserved_deployment_id = new.id
                    and reserved_host_key_fingerprint = new.host_key_fingerprint
                    and link_generation = new.account_link ->> 'generation'
                )
              );
            if not found then
              raise unique_violation using message = 'Deployment address is already registered';
            end if;
            return new;
          end $$;
          create function public.queue_deleted_connect_resource() returns trigger
          language plpgsql as $$
          begin
            insert into public.deployment_connect_orphans
              (deployment_id, hostname, legacy_hostname, tunnel_name, tunnel_id, dns_record_id)
              values (old.deployment_id, old.hostname, old.legacy_hostname, old.tunnel_name,
                      old.tunnel_id, old.dns_record_id)
              on conflict (deployment_id) do update set
                hostname = excluded.hostname, legacy_hostname = excluded.legacy_hostname,
                tunnel_name = excluded.tunnel_name, tunnel_id = excluded.tunnel_id,
                dns_record_id = excluded.dns_record_id, created_at = now();
            return old;
          end $$;
          create trigger keep_deployment_address
            after insert or update of id, owner_account_id, host_key_fingerprint on public.deployments
            for each row execute function public.keep_deployment_address();
          create trigger queue_deleted_connect_resource
            after delete on public.deployment_connect_resources
            for each row when (old.state <> 'revoked')
            execute function public.queue_deleted_connect_resource();

          -- Live listings take precedence over old links and retired fleets.
          insert into public.deployment_address_owners
            select lower(id), owner_account_id, host_key_fingerprint from public.deployments;
          insert into public.deployment_address_owners
            select distinct on (lower(c.reserved_deployment_id))
              lower(c.reserved_deployment_id), u.id, c.reserved_host_key_fingerprint
            from public.personal_host_account_link_challenges c
            left join public.users u on u.id = c.owner_account_id
            where c.state in ('activated', 'unlinked') and c.activated_at is not null
            order by lower(c.reserved_deployment_id), c.activated_at desc, c.challenge_id
            on conflict do nothing;
          insert into public.deployment_address_owners
            select lower(p.deployment_id), u.id, null
            from (
              select deployment_id, owner_account_id from public.cloud_deployment_operations
              union all
              select deployment_id, creator_account_id from public.hosted_teams
            ) p left join public.users u on u.id = p.owner_account_id
            where p.deployment_id is not null
            on conflict do nothing;
          -- Only older databases have this table.
          if to_regclass('public.managed_cloud_provisioning_intents') is not null then
            insert into public.deployment_address_owners
              select lower(p.deployment_id), u.id, null
              from public.managed_cloud_provisioning_intents p
              left join public.users u on u.id = p.owner_account_id
              where p.deployment_id is not null
              on conflict do nothing;
          end if;
          insert into public.deployment_address_owners
            select lower(deployment_id), null, null from public.deployment_connect_resources
            union
            select lower(deployment_id), null, null from public.deployment_connect_orphans
            on conflict do nothing;
          return;
        exception when lock_not_available or deadlock_detected then
          if attempt = 40 then raise; end if;
          perform pg_sleep(0.3);
        end;
      end loop;
    end $migration$`.execute(db);
  },
};

export async function requireDeploymentAddress(
  tx: Transaction<ControlPlaneDatabaseSchema>,
  deploymentId: string,
  accountId: string | null,
  signedHostKey?: string,
): Promise<void> {
  const binding = await tx
    .selectFrom("deploymentAddressOwners")
    .select(["ownerAccountId", "hostKeyFingerprint"])
    .where("deploymentId", "=", deploymentId.toLowerCase())
    .executeTakeFirst();
  if (
    binding &&
    (!accountId || binding.ownerAccountId !== accountId) &&
    (!signedHostKey || binding.hostKeyFingerprint !== signedHostKey)
  )
    throw new ControlPlaneError("conflict", "Deployment address is already registered", {
      reason: "personal-host-already-linked",
    });
}
