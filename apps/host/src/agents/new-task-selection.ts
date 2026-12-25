import {
  catalogDefaultCandidate,
  catalogDefaultModelSelection,
  excludedBackgroundAccounts,
  givenAccount,
  needsEndpointChoice,
  selectionForExecutionComputer,
  selectionForModel,
  type EnvironmentId,
  type HarnessInstanceId,
  type ModelSelection,
  type TaskPlacement,
  type UserId,
} from "@opensteer/core";
import type { HarnessInstanceRecord, OpensteerStore } from "@opensteer/database";

type SelectionStore = Pick<
  OpensteerStore,
  | "getAgentHomeSettings"
  | "getExecutionPreferences"
  | "listHarnessCatalogs"
  | "listHarnessInstances"
>;

/**
 * Whether a default may land on an account: not an arbitrary endpoint, nor one the person keeps
 * out of automatic choices.
 */
export function automaticallyEligible(
  harness: Pick<HarnessInstanceRecord, "id" | "providedBy" | "reportedSignedOut" | "sourceId">,
  excluded: readonly HarnessInstanceId[],
): boolean {
  return (
    !harness.reportedSignedOut &&
    !needsEndpointChoice({ ...harness, ...givenAccount(harness) }) &&
    !excluded.includes(harness.id)
  );
}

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
      ...givenAccount(harness),
      sourceId: harness.sourceId,
      enabled: harness.enabled,
      reportedSignedOut: harness.reportedSignedOut === true,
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
 * mode their new tasks start in, and the account and model the person's composer picks there
 * (`selectionForExecutionComputer`): the model they set for new tasks, else the one they chose last
 * while it can still run, else the computer's default account, else any account a default may use. A new task waits for its
 * computer like any other, so whether an account can run is its own: turned on, not removed, and
 * with a model to run. Null when that computer has no account to run it.
 */
export async function newTaskSelection(
  store: SelectionStore,
  userId: UserId,
  environmentId: EnvironmentId,
) {
  const [preferences, { settings }, harnesses, catalogs] = await Promise.all([
    store.getExecutionPreferences(userId),
    store.getAgentHomeSettings(userId),
    store.listHarnessInstances({ environmentIds: [environmentId] }),
    store.listHarnessCatalogs([environmentId]),
  ]);
  const excluded = excludedBackgroundAccounts(settings);
  const placements = harnesses.flatMap((harness): TaskPlacement[] => {
    const catalog = catalogs.find((record) => record.harnessInstanceId === harness.id)?.catalog;
    const models =
      catalog?.status === "ready" ? catalog.models.filter((model) => !model.unavailableReason) : [];
    const modelSelection = catalogDefaultModelSelection(catalog ?? null);
    if (!harness.enabled || harness.removedAt !== null || !models[0]) return [];
    return [
      {
        environmentId: harness.environmentId,
        driverKind: harness.driverKind,
        harnessInstanceId: harness.id,
        available: true,
        // With nothing there to start on by itself, only a model the person picked runs.
        automaticEligible: modelSelection !== null && automaticallyEligible(harness, excluded),
        defaultAccount: harness.isDefault,
        models,
        modelSelection: modelSelection ?? selectionForModel(models[0]),
      },
    ];
  });
  const selection = selectionForExecutionComputer({
    environmentId,
    defaultModel: preferences.defaultModel,
    history: preferences.history,
    placements,
  });
  return selection
    ? {
        accessMode: preferences.accessMode,
        harnessInstanceId: selection.harnessInstanceId as HarnessInstanceId,
        modelSelection: selection.modelSelection,
      }
    : null;
}
