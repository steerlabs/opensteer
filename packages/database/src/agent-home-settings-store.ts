import {
  AgentHomeSettingsSchema,
  type AgentHomeSettings,
  type EnvironmentId,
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

/**
 * Locks the authenticated Agent home source against Runner replacement during a report. Nothing
 * is taken from any other computer: a former main one goes on reporting, also before the new one
 * has connected.
 */
export async function lockAgentHomeReportSource(
  transaction: Kysely<DatabaseSchema>,
  authenticated: Fence,
): Promise<UserId | null> {
  const owner = await transaction
    .selectFrom("personalSettings")
    .select("ownerId")
    .executeTakeFirst();
  if (!owner) return null;
  const live = await transaction
    .selectFrom("runners")
    .innerJoin("executionEnvironments", "executionEnvironments.runnerId", "runners.id")
    .select("runners.id")
    .where("runners.id", "=", authenticated.runnerId)
    .where("runners.kind", "=", "main")
    .where("runners.ownerKind", "=", "deployment")
    .where("runners.revokedAt", "is", null)
    .where("runners.connectionGeneration", "=", String(authenticated.connectionGeneration))
    .where("executionEnvironments.id", "=", authenticated.environmentId)
    .forShare(["runners", "executionEnvironments"])
    .executeTakeFirst();
  if (!live) return null;
  const personal = await assertPersonalOwner(transaction, owner.ownerId);
  return authenticated.runnerId === personal.hostingComputerId ? owner.ownerId : null;
}
/** The last valid settings.json and its file status. */
export interface AgentHomeSettingsState {
  readonly settings: AgentHomeSettings;
  readonly file: AgentHomeSettingsFileView;
}

/**
 * Keeps the last valid settings: an invalid read changes only the file's status.
 * Returns the personal owner when an accepted report changed the settings or file status.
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
      .select(["fileStatus", "fileError", "settings"])
      .where("computerId", "=", authenticated.runnerId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const { result } = report;
    const settings =
      result.status === "valid" ? result.settings : result.status === "missing" ? {} : null;
    const error = result.status === "invalid" ? JSON.stringify(result.error) : null;
    const written = await sql<{
      fileStatus: AgentHomeSettingsFileView["status"];
      fileError: unknown;
      settings: unknown;
    }>`insert into agent_home_settings
      (computer_id,environment_id,boot_id,connection_generation,connection_id,connection_lease_id,read_sequence,read_at,file_status,file_error,settings)
      values(${authenticated.runnerId},${report.environmentId},${report.bootId},${report.connectionGeneration},${report.connectionId},${report.connectionLeaseId},${report.readSequence},${report.readAt},${result.status},${error}::jsonb,${JSON.stringify(settings ?? {})}::jsonb)
      on conflict(computer_id) do update set environment_id=excluded.environment_id,boot_id=excluded.boot_id,
        connection_generation=excluded.connection_generation,connection_id=excluded.connection_id,connection_lease_id=excluded.connection_lease_id,
        read_sequence=excluded.read_sequence,read_at=excluded.read_at,
        file_status=excluded.file_status,file_error=excluded.file_error,
        settings=case when excluded.file_status='invalid' then agent_home_settings.settings else excluded.settings end
      where agent_home_settings.connection_generation<excluded.connection_generation
        or(agent_home_settings.connection_generation=excluded.connection_generation and agent_home_settings.connection_id=excluded.connection_id
          and agent_home_settings.connection_lease_id=excluded.connection_lease_id and agent_home_settings.read_sequence<excluded.read_sequence)
      returning file_status as "fileStatus",file_error as "fileError",settings`.execute(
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
    ])
    .where("personalSettings.ownerId", "=", ownerId)
    .executeTakeFirst();
  if (!row) return { settings: {}, file: { status: "missing" } };
  return {
    settings: AgentHomeSettingsSchema.parse(row.settings),
    file: { status: row.fileStatus, ...(row.fileError ? { error: row.fileError } : {}) },
  };
}
