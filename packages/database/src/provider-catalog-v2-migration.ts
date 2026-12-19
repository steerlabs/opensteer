import { sql, type Kysely } from "kysely";

export const providerCatalogV2MigrationName = "0231_provider_catalog_v2";

const legacyUpdateReasonPattern = /^Requires .+ (\d+\.\d+\.\d+) or later\./u;

function upgradeCatalogJson(raw: unknown): {
  readonly catalog: Record<string, unknown>;
  readonly isReady: boolean;
} | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const catalog = { ...(raw as Record<string, unknown>) };
  const status = catalog.status;
  if (status === "ready") {
    const models = Array.isArray(catalog.models) ? catalog.models : [];
    const keptModels: unknown[] = [];
    const extractedUpdateRequired: Record<string, unknown>[] = Array.isArray(
      catalog.updateRequiredModels,
    )
      ? [...(catalog.updateRequiredModels as Record<string, unknown>[])]
      : [];
    const seenUpdateIds = new Set(
      extractedUpdateRequired
        .map((entry) =>
          typeof entry.modelId === "string" && typeof entry.providerId === "string"
            ? `${entry.providerId}/${entry.modelId}`
            : null,
        )
        .filter((value): value is string => value !== null),
    );
    for (const model of models) {
      if (model && typeof model === "object" && !Array.isArray(model)) {
        const entry = model as Record<string, unknown>;
        const reason =
          typeof entry.unavailableReason === "string" ? entry.unavailableReason : undefined;
        const match = reason ? legacyUpdateReasonPattern.exec(reason) : null;
        if (
          reason &&
          match &&
          typeof entry.modelId === "string" &&
          typeof entry.providerId === "string" &&
          typeof entry.displayName === "string"
        ) {
          const key = `${entry.providerId}/${entry.modelId}`;
          if (!seenUpdateIds.has(key) && extractedUpdateRequired.length < 64) {
            seenUpdateIds.add(key);
            extractedUpdateRequired.push({
              displayName: entry.displayName.slice(0, 120),
              minVersion: match[1]!.slice(0, 64),
              modelId: entry.modelId,
              providerId: entry.providerId,
              reason: reason.slice(0, 500),
            });
          }
          continue;
        }
      }
      keptModels.push(model);
    }
    // Never empty a ready catalog's models array; keep original rows if nothing else was runnable.
    catalog.models = keptModels.length > 0 ? keptModels : models;
    catalog.completeness = catalog.completeness === "partial" ? "partial" : "complete";
    catalog.subProviders = Array.isArray(catalog.subProviders)
      ? catalog.subProviders.slice(0, 64)
      : [];
    catalog.updateRequiredModels =
      keptModels.length > 0 ? extractedUpdateRequired.slice(0, 64) : [];
    return { catalog, isReady: true };
  }
  if (status === "authentication-required" || status === "unavailable" || status === "error") {
    catalog.subProviders = Array.isArray(catalog.subProviders)
      ? catalog.subProviders.slice(0, 64)
      : [];
    return { catalog, isReady: false };
  }
  return { catalog, isReady: false };
}

export async function applyProviderCatalogV2(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table harness_instances
      add column if not exists accent_color text
        check (accent_color is null or accent_color in ('ember', 'blue', 'green', 'amber', 'violet', 'rose', 'teal', 'slate'));
    alter table harness_catalogs
      add column if not exists last_ready_at timestamptz,
      add column if not exists retained boolean not null default false;
  `.execute(database);

  // Handle both camelCase (with Kysely's CamelCasePlugin) and snake_case (raw driver).
  const catalogRows = await sql<Record<string, unknown>>`
    select environment_id, harness_instance_id, catalog, captured_at, last_ready_at
    from harness_catalogs
  `.execute(database);

  for (const row of catalogRows.rows) {
    const environmentId = (row.environmentId ?? row.environment_id) as string | undefined;
    const harnessInstanceId = (row.harnessInstanceId ?? row.harness_instance_id) as
      string | undefined;
    const capturedAt = (row.capturedAt ?? row.captured_at) as Date | string | undefined;
    const lastReadyAt = (row.lastReadyAt ?? row.last_ready_at ?? null) as Date | string | null;
    if (!environmentId || !harnessInstanceId) continue;
    const upgraded = upgradeCatalogJson(row.catalog);
    if (!upgraded) continue;
    const nextLastReadyAt = upgraded.isReady ? (lastReadyAt ?? capturedAt ?? null) : lastReadyAt;
    await sql`
      update harness_catalogs
      set catalog = ${JSON.stringify(upgraded.catalog)}::jsonb,
          last_ready_at = ${nextLastReadyAt},
          retained = false
      where environment_id = ${environmentId}
        and harness_instance_id = ${harnessInstanceId}
    `.execute(database);
  }

  const settingsRows = await sql<Record<string, unknown>>`
    select owner_id, execution_preferences
    from personal_settings
  `.execute(database);

  for (const row of settingsRows.rows) {
    const ownerId = (row.ownerId ?? row.owner_id) as string | undefined;
    const rawPrefs = row.executionPreferences ?? row.execution_preferences;
    if (!ownerId || !rawPrefs || typeof rawPrefs !== "object" || Array.isArray(rawPrefs)) {
      continue;
    }
    const prefs = rawPrefs as Record<string, unknown>;
    const upgradedPrefs = {
      ...prefs,
      favorites: Array.isArray(prefs.favorites) ? prefs.favorites : [],
      hiddenModels: Array.isArray(prefs.hiddenModels) ? prefs.hiddenModels : [],
    };
    await sql`
      update personal_settings
      set execution_preferences = ${JSON.stringify(upgradedPrefs)}::jsonb
      where owner_id = ${ownerId}
    `.execute(database);
  }
}
