import {
  ExecutionPreferencesSchema,
  nonTerminalRunStatuses,
  type EnvironmentId,
  type ExecutionEnvironmentKind,
  type HarnessInstanceId,
  type RunId,
} from "@opensteer/core";
import type { Kysely } from "kysely";
import {
  harnessListColumns,
  removeHarnessInstance,
  updateHarnessInstance,
  type HarnessInstanceRecord,
} from "./harness-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue } from "./store-primitives.js";

/** What the Home keeps of an account's setting up, beside the account itself. */
interface ProvidedState {
  /** What of the company's its computer was last given for it; null once it holds nothing. */
  readonly providedDigest: string | null;
  /** It became the person's last choice when the company marked it `default`. */
  readonly providedStart: boolean;
}
/** An AI account the company gave, as `company-accounts.ts` keeps it in step with the rules. */
export type ProvidedAccountRecord = HarnessInstanceRecord &
  ProvidedState & { readonly providedBy: string };

/** The company's accounts, with those taken back whose sign-in a computer may still hold. */
export async function listProvidedAccounts(
  database: Kysely<DatabaseSchema>,
): Promise<readonly ProvidedAccountRecord[]> {
  const rows = await database
    .selectFrom("harnessInstances")
    .select(harnessListColumns)
    .select(["providedDigest", "providedStart"])
    .where("providedBy", "is not", null)
    .where((eb) => eb.or([eb("removedAt", "is", null), eb("providedDigest", "is not", null)]))
    .orderBy("createdAt")
    .orderBy("id")
    .execute();
  return rows as readonly ProvidedAccountRecord[];
}

/** Written before the computer is given a secret, and null only when it has none any more. */
export async function setProvidedState(
  database: Kysely<DatabaseSchema>,
  id: HarnessInstanceId,
  state: Partial<ProvidedState>,
): Promise<void> {
  await database.updateTable("harnessInstances").set(state).where("id", "=", id).execute();
}

/** Changes only the company may make to what it gave. The engine takes them between Runs. */
export function updateProvidedAccount(
  database: Kysely<DatabaseSchema>,
  change: Pick<HarnessInstanceRecord, "id" | "name"> &
    Partial<Pick<HarnessInstanceRecord, "config" | "sourceId">>,
): Promise<HarnessInstanceRecord> {
  return updateHarnessInstance(database, { ...change, byCompany: true });
}

/**
 * Out of every list at once, whatever tasks still have it chosen, and out of what the person
 * remembers: the choice they made before it is their last one again.
 */
export function removeProvidedAccount(
  database: Kysely<DatabaseSchema>,
  environmentId: EnvironmentId,
  id: HarnessInstanceId,
): Promise<HarnessInstanceRecord> {
  return commitPersonalMutation(database, async (tx, mutation) => {
    const own = await tx
      .selectFrom("personalSettings")
      .select("executionPreferences")
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (own) {
      const preferences = ExecutionPreferencesSchema.parse(own.executionPreferences);
      const history = preferences.history.filter((past) => past.harnessInstanceId !== id);
      await tx
        .updateTable("personalSettings")
        .set({ executionPreferences: jsonValue({ ...preferences, history }) })
        .execute();
      mutation.bumpResource("settings");
    }
    return removeHarnessInstance(tx, environmentId, id, true);
  });
}

/** The provider refused the company's key during a Run. Nobody is asked to sign in. */
export async function refuseProvidedAccount(
  database: Kysely<DatabaseSchema>,
  id: HarnessInstanceId,
  runId: RunId,
): Promise<void> {
  await commitPersonalMutation(database, async (tx, mutation) => {
    await tx
      .updateTable("harnessInstances")
      .set({ authRefusedAt: new Date(), authRefusedRunId: runId })
      .where("id", "=", id)
      .where("removedAt", "is", null)
      .execute();
    mutation.bumpResource("harness");
  });
}

/** The kind of the computer an account is on; null once the person removed that computer. */
export async function accountComputer(
  database: Kysely<DatabaseSchema>,
  environmentId: EnvironmentId,
): Promise<ExecutionEnvironmentKind | null> {
  const computer = await database
    .selectFrom("executionEnvironments")
    .innerJoin("runners", "runners.id", "executionEnvironments.runnerId")
    .select("executionEnvironments.kind")
    .where("executionEnvironments.id", "=", environmentId)
    .where("runners.revokedAt", "is", null)
    .executeTakeFirst();
  return computer?.kind ?? null;
}

/** Whether its computer has work of an account. A Run not sent yet starts on what is there then. */
export async function hasWorkUnderWay(
  database: Kysely<DatabaseSchema>,
  id: HarnessInstanceId,
): Promise<boolean> {
  const run = await database
    .selectFrom("runs")
    .select("id")
    .where("harnessInstanceId", "=", id)
    .where("bindingGeneration", "is not", null)
    .where("status", "in", nonTerminalRunStatuses)
    .limit(1)
    .executeTakeFirst();
  return run !== undefined;
}
