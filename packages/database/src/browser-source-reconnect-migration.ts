import { sql, type Kysely } from "kysely";
import { removeChromeTabsMigrationName } from "./remove-chrome-tabs-migration.js";

export const browserSourceReconnectMigrationName = "0204_browser_source_reconnect";

/**
 * 0153 revoked only still-live profiles, but profiles disconnected earlier also lack a device.
 * Kysely wrote its ledger entry in the same PostgreSQL transaction as those revocations. Capture
 * that provenance once, without guessing from wall clocks. If a restore lost it or put the whole
 * database in one transaction, leave reconnecting to the person.
 */
export async function applyBrowserSourceReconnect(database: Kysely<unknown>): Promise<void> {
  await sql`alter table browser_sources add column reconnect_after_upgrade boolean not null default false`.execute(
    database,
  );
  await sql`
    update browser_sources s set reconnect_after_upgrade = true
    from kysely_migration m
    where m.name = ${removeChromeTabsMigrationName} and s.xmin = m.xmin
      and s.revoked_at is not null and s.device_id is null
      and not exists (select 1 from kysely_migration baseline
        where baseline.name = '0002_personal_team_baseline' and baseline.xmin = m.xmin)
  `.execute(database);
}
