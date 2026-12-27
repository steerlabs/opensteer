import { homeRelativePath } from "@opensteer/shared/homeRelativePath";
import { compileDeviceAccess, deviceRules, ruledDevice } from "./device-access-compiler.js";
import {
  MachineAccessPolicySchema,
  machineAccessShareIssues,
  type MachineAccessShare,
} from "@opensteer/protocol";
import { withPersonalTransaction } from "./personal-transaction.js";
import {
  OpensteerError,
  PersonalSettingsSchema,
  ExecutionPreferencesSchema,
  QuietTaskDaysSchema,
  defaultQuietTaskDays,
  deviceReachRule,
  emptyExecutionPreferences,
  type ComputerFolder,
  type DeviceReachRule,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { choicesWithinLimits, companyOf } from "./company.js";
import { personalDeploymentOwner } from "./machine-store.js";
import { principalIdForUser, systemPrincipalId } from "./store-primitives.js";
import { readTaskGroups } from "./task-groups.js";

export async function insertPersonalSettings(
  transaction: Kysely<DatabaseSchema>,
  ownerId: UserId,
  agentHome: ComputerFolder,
) {
  await transaction
    .insertInto("principals")
    .values({ id: systemPrincipalId, kind: "system", userId: null, displayName: "Opensteer" })
    .onConflict((c) => c.doNothing())
    .execute();
  await principalIdForUser(transaction, ownerId);
  const inserted = await transaction
    .insertInto("personalSettings")
    .values({
      singletonKey: "personal",
      ownerId,
      agentHomeComputerId: agentHome.computerId,
      agentHomePath: agentHome.path,
      voiceThreadId: null,
      quietTaskDays: 0,
      executionPreferences: emptyExecutionPreferences,
    })
    .onConflict((c) => c.column("singletonKey").doNothing())
    .executeTakeFirstOrThrow();
  return Boolean(inserted.numInsertedOrUpdatedRows);
}

/** The computer Agent home is on, as a device whose access is about to be set. */
function mainComputerDevice(transaction: Kysely<DatabaseSchema>, computerId: RunnerId) {
  return transaction
    .selectFrom("devices")
    .innerJoin("deviceDrivers", "deviceDrivers.deviceId", "devices.id")
    .select(["devices.id", "devices.accessPolicy", "devices.accessPolicyRevision"])
    .where("deviceDrivers.runnerId", "=", computerId)
    .where("deviceDrivers.role", "=", "self")
    .where("deviceDrivers.detachedAt", "is", null)
    .where("devices.kind", "=", "home")
    .where("devices.removedAt", "is", null)
    .forNoKeyUpdate("devices")
    .executeTakeFirst();
}

/**
 * What the main computer's files are open to (plugins published from Agent home, tasks on the
 * person's other computers). Settings offers no switch for it there, so it is set here alone.
 */
async function openMainComputerFiles(
  transaction: Transaction<DatabaseSchema>,
  home: Pick<Selectable<DatabaseSchema["devices"]>, "id" | "accessPolicy">,
  {
    share,
    files,
    forwarding,
  }: {
    /** Agent home's own share, for when only chosen folders are open. */
    readonly share: MachineAccessShare | undefined;
    readonly files: DeviceReachRule;
    readonly forwarding: boolean;
  },
): Promise<void> {
  const rules = deviceRules(home.accessPolicy);
  const shares = [...home.accessPolicy.shares, ...(share ? [share] : [])];
  const valid =
    MachineAccessPolicySchema.shape.shares.safeParse(shares).success &&
    !machineAccessShareIssues(shares).length;
  await compileDeviceAccess(transaction, home.id, {
    policy: {
      ...home.accessPolicy,
      shares: valid ? shares : home.accessPolicy.shares,
      rules: { ...rules, files, kept: { ...rules.kept, forwarding } },
    },
  });
}

export async function initializePersonalSettings(
  transaction: Kysely<DatabaseSchema>,
  ownerId: UserId,
  agentHome: ComputerFolder,
) {
  return withPersonalTransaction(transaction, async (tx) => {
    if (!(await insertPersonalSettings(tx, ownerId, agentHome))) return false;
    // A computer can report a working AI before its person's settings exist to say so.
    await sql`update personal_settings set ai_setup_done_at = now()
      where exists (
        select from harness_catalogs c join harness_instances h on h.id = c.harness_instance_id
        where h.enabled and h.removed_at is null and c.catalog->>'status' = 'ready' and exists (
          select from jsonb_array_elements((c.catalog->'models') || h.extra_models) m
          where coalesce(m->>'unavailableReason', '') = ''))`.execute(tx);
    const home = await mainComputerDevice(tx, agentHome.computerId);
    if (home)
      await openMainComputerFiles(tx, home, {
        share: { mode: "read-write", path: agentHome.path },
        files: "allow",
        forwarding: true,
      });
    return true;
  });
}

export async function finishAiSetup(
  transaction: Kysely<DatabaseSchema>,
  mutation: import("./personal-mutation.js").PersonalMutation,
) {
  const updated = await transaction
    .updateTable("personalSettings")
    .set({ aiSetupDoneAt: sql<Date>`now()` })
    .where("singletonKey", "=", "personal")
    .where("aiSetupDoneAt", "is", null)
    .executeTakeFirstOrThrow();
  if (updated.numUpdatedRows) mutation.bumpResource("settings");
  else if (!(await settingsRow(transaction).executeTakeFirst())) throw hostingComputerNotReady();
}

function settingsRow(database: Kysely<DatabaseSchema>) {
  return database.selectFrom("personalSettings").selectAll().where("singletonKey", "=", "personal");
}

export async function findPersonalSettings(database: Kysely<DatabaseSchema>) {
  return settingsOf(database, await settingsRow(database).executeTakeFirst());
}

/** One snapshot for the Settings resource and the agent's permitted settings view. */
export async function readPersonalSettings(database: Kysely<DatabaseSchema>, owner: UserId) {
  const row = await settingsRow(database).where("ownerId", "=", owner).executeTakeFirst();
  return {
    taskGroups: await readTaskGroups(database, owner),
    settings: settingsOf(database, row),
    executionPreferences: row
      ? await choicesWithinLimits(
          database,
          ExecutionPreferencesSchema.parse(row.executionPreferences),
        )
      : emptyExecutionPreferences,
    quietTaskDays: QuietTaskDaysSchema.catch(defaultQuietTaskDays).parse(row?.quietTaskDays),
  };
}

function settingsOf(
  database: Kysely<DatabaseSchema>,
  row: Selectable<DatabaseSchema["personalSettings"]> | undefined,
) {
  // Nobody sets up an AI of their own while only their company's work here.
  const setUpAi = !companyOf(database).policy?.only.has("accounts");
  return row
    ? PersonalSettingsSchema.parse({
        aiSetup: row.aiSetupDoneAt === null && setUpAi ? "due" : "done",
        idleCompactionPolicy: row.idleCompactionPolicy,
        usageLimitRecovery: row.usageLimitRecovery,
        ownerId: row.ownerId,
        agentHome: { computerId: row.agentHomeComputerId, path: row.agentHomePath },
        voiceThreadId: row.voiceThreadId,
        defaultPlugins: Object.fromEntries(
          Object.entries(row.defaultPlugins).filter(([, id]) => id !== null),
        ),
      })
    : null;
}

/**
 * The Home knows its owner but has not created its Personal settings yet: it is
 * waiting for its hosting computer to report Agent home. That passes, so it is
 * retryable, and it is never `forbidden`, which says the caller is not the owner.
 */
export function hostingComputerNotReady() {
  return new OpensteerError({
    code: "conflict",
    message: "The hosting computer is not ready.",
    retryable: true,
  });
}

export async function personalSettings(database: Kysely<DatabaseSchema>) {
  const settings = await findPersonalSettings(database);
  if (!settings) throw hostingComputerNotReady();
  return settings;
}

/**
 * Who owns this Home, as SQL. Its settings come with its own computer; until that has connected the
 * owner is the user who claimed it, so what needs only the owner works from the first phone on.
 */
export const personalOwner = sql<UserId | null>`coalesce(
  (select settings.owner_id from personal_settings settings where settings.singleton_key = 'personal'),
  (select claimed.id from users claimed order by claimed.created_at, claimed.id limit 1))`;

/** The owner alone, for work that needs neither Agent home nor the Home's own computer. */
export async function personalOwnerId(database: Kysely<DatabaseSchema>): Promise<UserId> {
  const owner = await personalDeploymentOwner(database);
  if (!owner) throw hostingComputerNotReady();
  return owner;
}

export async function requirePersonalOwner(database: Kysely<DatabaseSchema>, userId: UserId) {
  if ((await personalDeploymentOwner(database)) !== userId)
    throw new OpensteerError({ code: "forbidden", message: "The personal owner is required." });
}

/** Whether an adoption left the Agent home to move to the new main computer. */
export async function personalAgentHomeRebindPending(
  database: Kysely<DatabaseSchema>,
): Promise<boolean> {
  const row = await database
    .selectFrom("personalSettings")
    .select("agentHomeRebind")
    .where("singletonKey", "=", "personal")
    .executeTakeFirst();
  return row?.agentHomeRebind === true;
}

/**
 * After an adoption, the Agent home is the new main computer's: its folder there, which the
 * archive's Agent home was unpacked into. Only once, and only while the adoption asked for it.
 */
export async function rebindPersonalAgentHome(
  transaction: Transaction<DatabaseSchema>,
  agentHome: ComputerFolder,
): Promise<boolean> {
  const settings = await transaction
    .selectFrom("personalSettings")
    .select(["agentHomeComputerId", "agentHomePath"])
    .where("singletonKey", "=", "personal")
    .where("agentHomeRebind", "=", true)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!settings) return false;
  await transaction
    .updateTable("personalSettings")
    .set({
      agentHomeComputerId: agentHome.computerId,
      agentHomePath: agentHome.path,
      agentHomeRebind: false,
    })
    .where("singletonKey", "=", "personal")
    .execute();
  // Its files are open as they were on the computer Opensteer came from, no less and no more. Only
  // a computer nobody decided about yet: one the owner already had keeps its own rule, which its
  // promotion wrote out (`completeDeploymentAdoption`).
  const home = await mainComputerDevice(transaction, agentHome.computerId);
  if (
    home &&
    home.accessPolicyRevision === 1 &&
    deviceRules(home.accessPolicy).files === undefined
  ) {
    const former = await transaction
      .selectFrom("devices")
      .innerJoin("deviceDrivers", "deviceDrivers.deviceId", "devices.id")
      .select("devices.accessPolicy")
      .where("deviceDrivers.runnerId", "=", settings.agentHomeComputerId)
      .where("deviceDrivers.role", "=", "self")
      .executeTakeFirst();
    if (former) {
      const was = ruledDevice(former.accessPolicy);
      const share = former.accessPolicy.shares.find(({ path }) => path === settings.agentHomePath);
      await openMainComputerFiles(transaction, home, {
        share: share && { mode: share.mode, path: agentHome.path },
        files: deviceReachRule(was, "files"),
        forwarding: was.rules.kept.forwarding,
      });
    }
  }
  // Lock plugin versions after the device, even when its file rule was already set.
  // This is the last reliable pairing of the former computer and its Agent home. Older live
  // server versions named both in their source. Leave snapshots and programs on a device alone.
  const versions = await transaction
    .selectFrom("pluginVersions")
    .select(["pluginId", "version", "server"])
    .where(sql<boolean>`server->'spec'->'folder'->>'computerId' = ${settings.agentHomeComputerId}`)
    .orderBy("pluginId")
    .orderBy("version")
    .execute();
  for (const { pluginId, version, server } of versions) {
    if (
      server?.kind !== "start" ||
      server.spec.sourceOnTarget ||
      server.spec.snapshotDigest ||
      typeof server.spec.folder === "string"
    )
      continue;
    const relative = homeRelativePath(settings.agentHomePath, server.spec.folder.path);
    if (!relative || relative.includes("\\") || relative.includes("\0")) continue;
    await transaction
      .updateTable("pluginVersions")
      .set({ server: sql`jsonb_set(server, '{spec,folder}', to_jsonb(${relative}::text))` })
      .where("pluginId", "=", pluginId)
      .where("version", "=", version)
      .execute();
  }
  return true;
}
