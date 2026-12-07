import {
  catalogDefaultCandidate,
  catalogDefaultModelSelection,
  excludedBackgroundAccounts,
  type EnvironmentId,
  type HarnessInstanceId,
  type ModelSelection,
  type UserId,
} from "@opensteer/core";
import type { OpensteerStore } from "@opensteer/database";

type SelectionStore = Pick<
  OpensteerStore,
  | "getAgentHomeSettings"
  | "getExecutionPreferences"
  | "getHarnessCatalog"
  | "listHarnessCatalogs"
  | "listHarnessInstances"
>;

/** The account and model the catalogue picks for a new task on a computer, with none named. */
export async function automaticTaskDefault(
  store: Pick<
    SelectionStore,
    "getAgentHomeSettings" | "listHarnessCatalogs" | "listHarnessInstances"
  >,
  userId: UserId,
  environmentId: EnvironmentId,
): Promise<{ harnessInstanceId: HarnessInstanceId; modelSelection: ModelSelection } | null> {
  const [{ settings }, harnesses, catalogs] = await Promise.all([
    store.getAgentHomeSettings(userId),
    store.listHarnessInstances({ environmentIds: [environmentId] }),
    store.listHarnessCatalogs([environmentId]),
  ]);
  const chosen = catalogDefaultCandidate({
    accounts: harnesses.map((harness) => ({
      harnessInstanceId: harness.id,
      isDefault: harness.isDefault,
      sourceId: harness.sourceId,
      enabled: harness.enabled,
      removed: harness.removedAt !== null,
      // A new task waits for its computer like any other.
      available: true,
      catalog: catalogs.find((record) => record.harnessInstanceId === harness.id)?.catalog ?? null,
    })),
    excludedAccounts: excludedBackgroundAccounts(settings),
    canRun: () => ({ ok: true }),
  });
  return chosen
    ? {
        harnessInstanceId: chosen.account.harnessInstanceId,
        modelSelection: chosen.modelSelection,
      }
    : null;
}

/**
 * What a new task of the person's on a computer starts with when nothing names it: the access
 * mode their new tasks start in, and the account and model they last chose there, else the
 * catalogue's default. Null when that computer has no account to run it.
 */
export async function newTaskSelection(
  store: SelectionStore,
  userId: UserId,
  environmentId: EnvironmentId,
) {
  const preferences = await store.getExecutionPreferences(userId);
  const preferred = preferences.history.find((entry) => entry.environmentId === environmentId);
  const automatic = preferred ? null : await automaticTaskDefault(store, userId, environmentId);
  const harnessInstanceId = preferred?.harnessInstanceId ?? automatic?.harnessInstanceId;
  if (!harnessInstanceId) return null;
  const modelSelection =
    preferred?.modelSelection ??
    automatic?.modelSelection ??
    catalogDefaultModelSelection(await store.getHarnessCatalog(environmentId, harnessInstanceId));
  return modelSelection
    ? { accessMode: preferences.accessMode, harnessInstanceId, modelSelection }
    : null;
}
