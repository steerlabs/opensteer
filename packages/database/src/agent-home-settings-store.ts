import {
  AgentHomeSettingsSchema,
  excludedBackgroundAccounts,
  type AgentHomeSettings,
  type EnvironmentId,
  type HarnessInstanceId,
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
import type { HarnessInstanceRecord } from "./harness-store.js";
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

export type KnownAccount = Pick<
  HarnessInstanceRecord,
  "cameFrom" | "driverKind" | "environmentId" | "id" | "removedAt" | "sourceId"
>;

/**
 * settings.json for the main computer now. The file moves along as it is, so an account it names
 * is the one that took its place there. One kept out of background work stays out: while its
 * place isn't known, so does every account there that could be it.
 */
export function settingsHere(
  settings: AgentHomeSettings,
  accounts: readonly KnownAccount[],
  computers: {
    readonly main: EnvironmentId;
    /** Every computer that is or was the main one. */
    readonly mains: ReadonlySet<EnvironmentId>;
  },
): AgentHomeSettings {
  const models = settings.backgroundModels;
  if (!models) return settings;
  const there = accounts.filter(({ environmentId }) => environmentId === computers.main);
  /** The account itself, or those there that took its place, or whose place it took. */
  const here = (named: HarnessInstanceId): readonly KnownAccount[] => {
    const same = new Set([named]);
    for (const known of same)
      for (const { cameFrom, id } of accounts) {
        if (cameFrom === known) same.add(id);
        if (id === known && cameFrom) same.add(cameFrom);
      }
    const found = there.filter(({ id }) => same.has(id));
    return found.some(({ id }) => id === named) ? found.filter(({ id }) => id === named) : found;
  };
  const choices = (list: typeof models.light) =>
    list?.map((choice) => {
      const account =
        choice.account && here(choice.account).find(({ removedAt }) => removedAt === null)?.id;
      return account ? { ...choice, account } : choice;
    });
  const out = excludedBackgroundAccounts(settings).flatMap((named) => {
    const known = here(named);
    const former = accounts.find(({ id }) => id === named);
    const could =
      known.length > 0 || !former || !computers.mains.has(former.environmentId)
        ? known
        : there.filter(
            ({ cameFrom, driverKind, sourceId }) =>
              cameFrom === null && driverKind === former.driverKind && sourceId === former.sourceId,
          );
    return [named, ...could.map(({ id }) => id)];
  });
  return {
    ...settings,
    backgroundModels: {
      ...models,
      ...(models.naming ? { naming: choices(models.naming) } : {}),
      ...(models.light ? { light: choices(models.light) } : {}),
      ...(models.deep ? { deep: choices(models.deep) } : {}),
      ...(models.excludedAccounts ? { excludedAccounts: [...new Set(out)] } : {}),
    },
  };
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
      "agentHomeSettings.environmentId",
      "agentHomeSettings.settings",
      "agentHomeSettings.fileStatus",
      "agentHomeSettings.fileError",
    ])
    .where("personalSettings.ownerId", "=", ownerId)
    .executeTakeFirst();
  if (!row) return { settings: {}, file: { status: "missing" } };
  const settings = AgentHomeSettingsSchema.parse(row.settings);
  const [accounts, mains] = settings.backgroundModels
    ? await Promise.all([
        database
          .selectFrom("harnessInstances")
          .select(["cameFrom", "driverKind", "environmentId", "id", "removedAt", "sourceId"])
          .orderBy("id")
          .execute(),
        // Only the main computer ever reports the file.
        database.selectFrom("agentHomeSettings").select("environmentId").execute(),
      ])
    : [[], []];
  return {
    settings: settingsHere(settings, accounts, {
      main: row.environmentId,
      mains: new Set(mains.map(({ environmentId }) => environmentId)),
    }),
    file: { status: row.fileStatus, ...(row.fileError ? { error: row.fileError } : {}) },
  };
}
