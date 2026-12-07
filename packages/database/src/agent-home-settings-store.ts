import {
  ActiveUiThemeSchema,
  AgentHomeSettingsSchema,
  UiThemeErrorSchema,
  UiThemeSummarySchema,
  type AgentHomeSettings,
  type EnvironmentId,
  type UiThemeState,
  type UserId,
} from "@opensteer/core";
import {
  RunnerSettingsReportSchema,
  sameRunnerConnectionFence,
  type AgentHomeSettingsFileView,
  type RunnerSettingsReport,
  type RunnerConnectionFence,
} from "@opensteer/protocol";
import { sql, type Kysely } from "kysely";
import { isDeepStrictEqual } from "node:util";
import type { DatabaseSchema } from "./schema.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { assertPersonalOwner } from "./private-resource-owner.js";

type Fence = RunnerConnectionFence & { readonly environmentId: EnvironmentId };

/** Locks the authenticated Agent home source against Runner replacement during a report. */
export async function lockAgentHomeReportSource(
  transaction: Kysely<DatabaseSchema>,
  authenticated: Fence,
): Promise<UserId | null> {
  const owner = await transaction
    .selectFrom("personalSettings")
    .select("ownerId")
    .executeTakeFirst();
  if (!owner) return null;
  const personal = await assertPersonalOwner(transaction, owner.ownerId);
  if (authenticated.runnerId !== personal.hostingComputerId) return null;
  const live = await transaction
    .selectFrom("runners")
    .innerJoin("executionEnvironments", "executionEnvironments.runnerId", "runners.id")
    .select("runners.id")
    .where("runners.id", "=", authenticated.runnerId)
    .where("runners.revokedAt", "is", null)
    .where("runners.connectionGeneration", "=", String(authenticated.connectionGeneration))
    .where("executionEnvironments.id", "=", authenticated.environmentId)
    .forShare(["runners", "executionEnvironments"])
    .executeTakeFirst();
  return live ? owner.ownerId : null;
}
/** The last valid settings.json, its file status, and resolved UI theme state. */
export interface AgentHomeSettingsState {
  readonly settings: AgentHomeSettings;
  readonly file: AgentHomeSettingsFileView;
  readonly uiTheme: UiThemeState;
}

const emptyUiThemeState: UiThemeState = { active: null, available: [] };

/**
 * Keeps the last valid settings: an invalid read changes only the file's status.
 * Returns the personal owner when an accepted report changed settings, file status, or UI theme.
 */
export async function reportAgentHomeSettings(
  database: Kysely<DatabaseSchema>,
  authenticated: Fence,
  input: RunnerSettingsReport,
): Promise<UserId | null> {
  const report = RunnerSettingsReportSchema.parse(input);
  if (
    !sameRunnerConnectionFence(authenticated, report) ||
    authenticated.environmentId !== report.environmentId
  )
    return null;
  return commitPersonalMutation(database, async (transaction, mutation) => {
    const owner = await lockAgentHomeReportSource(transaction, authenticated);
    if (!owner) return null;
    const before = await transaction
      .selectFrom("agentHomeSettings")
      .select(["fileStatus", "fileError", "settings", "uiTheme", "uiThemeError", "availableThemes"])
      .where("computerId", "=", authenticated.runnerId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const { result, themeState } = report;
    const settings =
      result.status === "valid" ? result.settings : result.status === "missing" ? {} : null;
    const error = result.status === "invalid" ? JSON.stringify(result.error) : null;
    const hasThemeState = themeState !== undefined;
    const uiThemeJson =
      hasThemeState && themeState.active ? JSON.stringify(themeState.active) : null;
    const uiThemeErrorJson =
      hasThemeState && themeState.error ? JSON.stringify(themeState.error) : null;
    const availableThemesJson = hasThemeState ? JSON.stringify(themeState.available) : null;
    const written = await sql<{
      fileStatus: AgentHomeSettingsFileView["status"];
      fileError: unknown;
      settings: unknown;
      uiTheme: unknown;
      uiThemeError: unknown;
      availableThemes: unknown;
    }>`insert into agent_home_settings
      (computer_id,environment_id,boot_id,connection_generation,connection_id,connection_lease_id,read_sequence,read_at,file_status,file_error,settings,ui_theme,ui_theme_error,available_themes)
      values(${authenticated.runnerId},${report.environmentId},${report.bootId},${report.connectionGeneration},${report.connectionId},${report.connectionLeaseId},${report.readSequence},${report.readAt},${result.status},${error}::jsonb,${JSON.stringify(settings ?? {})}::jsonb,${uiThemeJson}::jsonb,${uiThemeErrorJson}::jsonb,${availableThemesJson}::jsonb)
      on conflict(computer_id) do update set environment_id=excluded.environment_id,boot_id=excluded.boot_id,
        connection_generation=excluded.connection_generation,connection_id=excluded.connection_id,connection_lease_id=excluded.connection_lease_id,
        read_sequence=excluded.read_sequence,read_at=excluded.read_at,
        file_status=excluded.file_status,file_error=excluded.file_error,
        settings=case when excluded.file_status='invalid' then agent_home_settings.settings else excluded.settings end,
        ui_theme=case when ${hasThemeState} then (case when excluded.file_status='invalid' then agent_home_settings.ui_theme else excluded.ui_theme end) else agent_home_settings.ui_theme end,
        ui_theme_error=case when ${hasThemeState} then excluded.ui_theme_error else agent_home_settings.ui_theme_error end,
        available_themes=case when ${hasThemeState} then excluded.available_themes else agent_home_settings.available_themes end
      where agent_home_settings.connection_generation<excluded.connection_generation
        or(agent_home_settings.connection_generation=excluded.connection_generation and agent_home_settings.connection_id=excluded.connection_id
          and agent_home_settings.connection_lease_id=excluded.connection_lease_id and agent_home_settings.read_sequence<excluded.read_sequence)
      returning file_status as "fileStatus",file_error as "fileError",settings,ui_theme as "uiTheme",ui_theme_error as "uiThemeError",available_themes as "availableThemes"`.execute(
      transaction,
    );
    const after = written.rows[0];
    if (!after || (before && isDeepStrictEqual(before, after))) return null;
    mutation.bumpResource("settings");
    mutation.bumpResource("harness");
    return owner;
  });
}

/** Before the hosting Runner first reads the file, background models follow the recommended order. */
export async function readAgentHomeSettings(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
): Promise<AgentHomeSettingsState> {
  const row = await database
    .selectFrom("personalSettings")
    .innerJoin(
      "agentHomeSettings",
      "agentHomeSettings.computerId",
      "personalSettings.agentHomeComputerId",
    )
    .select([
      "agentHomeSettings.settings",
      "agentHomeSettings.fileStatus",
      "agentHomeSettings.fileError",
      "agentHomeSettings.uiTheme",
      "agentHomeSettings.uiThemeError",
      "agentHomeSettings.availableThemes",
      "agentHomeSettings.uiThemeApprovedCssRevision",
    ])
    .where("personalSettings.ownerId", "=", ownerId)
    .executeTakeFirst();
  if (!row) return { settings: {}, file: { status: "missing" }, uiTheme: emptyUiThemeState };
  const activeParsed = row.uiTheme ? ActiveUiThemeSchema.safeParse(row.uiTheme) : null;
  const errorParsed = row.uiThemeError ? UiThemeErrorSchema.safeParse(row.uiThemeError) : null;
  const availableParsed = Array.isArray(row.availableThemes)
    ? UiThemeSummarySchema.array().safeParse(row.availableThemes)
    : null;
  return {
    settings: AgentHomeSettingsSchema.parse(row.settings),
    file: { status: row.fileStatus, ...(row.fileError ? { error: row.fileError } : {}) },
    uiTheme: {
      active: activeParsed?.success ? activeParsed.data : null,
      available: availableParsed?.success ? availableParsed.data : [],
      ...(row.uiThemeApprovedCssRevision
        ? { approvedCssRevision: row.uiThemeApprovedCssRevision }
        : {}),
      ...(errorParsed?.success ? { error: errorParsed.data } : {}),
    },
  };
}

/**
 * Persists the theme revision whose raw `css` block the person explicitly enabled via Settings.
 * Never written from Runner filesystem reports so an agent cannot self-approve raw CSS.
 */
export async function setApprovedUiThemeCssRevision(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  revision: string | null,
): Promise<void> {
  await commitPersonalMutation(database, async (transaction, mutation) => {
    const personal = await assertPersonalOwner(transaction, ownerId);
    const updated = await transaction
      .updateTable("agentHomeSettings")
      .set({ uiThemeApprovedCssRevision: revision })
      .where("computerId", "=", personal.hostingComputerId)
      .returning("uiThemeApprovedCssRevision")
      .executeTakeFirst();
    if (updated) mutation.bumpResource("settings");
  });
}
