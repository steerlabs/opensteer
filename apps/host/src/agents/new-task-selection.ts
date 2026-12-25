import {
  catalogDefaultModelSelection,
  excludedBackgroundAccounts,
  givenAccount,
  needsEndpointChoice,
  newWorkChoice,
  OpensteerError,
  selectionForModel,
  startsOnFreeModels,
  type EnvironmentId,
  type ExecutionPreferences,
  type HarnessInstanceId,
  type ModelSelection,
  type TaskPlacement,
  type TaskSelection,
  type UserId,
} from "@opensteer/core";
import type { HarnessInstanceRecord, OpensteerStore } from "@opensteer/database";
import { isRetryableHarnessCatalogStatus } from "@opensteer/harness";
import type { HarnessInstanceCatalog } from "@opensteer/protocol";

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

/** Asks for the accounts on every computer only for somebody who never chose an AI. */
async function freeModelsMayStart(
  store: SelectionStore,
  preferences: ExecutionPreferences,
): Promise<boolean> {
  if (!startsOnFreeModels({ ...preferences, catalogs: [] })) return false;
  const everywhere = new Set(
    (await store.listHarnessInstances()).map(({ environmentId }) => environmentId),
  );
  const catalogs = (await store.listHarnessCatalogs([...everywhere])).map(({ catalog }) => catalog);
  return startsOnFreeModels({ ...preferences, catalogs });
}

/**
 * What a new task of the person's on a computer starts with when nothing names it: the access
 * mode their new tasks start in, and the account and model their own composer shows there
 * (`newWorkChoice`). A new task waits for its computer like any other, so whether an account can
 * run is its own: turned on, not removed, and with a model to run. Refused, with what is missing,
 * where the person's choice can't run now; null when that computer has no account to run it.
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
  const catalogOf = (id: string) =>
    catalogs.find(({ harnessInstanceId }) => harnessInstanceId === id)?.catalog;
  const excluded = excludedBackgroundAccounts(settings);
  const placements = harnesses.flatMap((harness): TaskPlacement[] => {
    const catalog = catalogOf(harness.id);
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
  const { blocked, selection } = newWorkChoice({
    environmentId,
    defaultModel: preferences.defaultModel,
    freeModels: await freeModelsMayStart(store, preferences),
    history: preferences.history,
    placements,
  });
  if (blocked)
    throw choiceCannotRun(
      blocked,
      harnesses.find(({ id }) => id === blocked.harnessInstanceId),
      catalogOf(blocked.harnessInstanceId),
    );
  return selection
    ? {
        accessMode: preferences.accessMode,
        harnessInstanceId: selection.harnessInstanceId as HarnessInstanceId,
        modelSelection: selection.modelSelection as ModelSelection,
      }
    : null;
}

/** Said in place of quietly starting on another AI. */
function choiceCannotRun(
  { modelSelection }: TaskSelection,
  account: HarnessInstanceRecord | undefined,
  catalog: HarnessInstanceCatalog | undefined,
): OpensteerError {
  const missing = !account
    ? "its AI account is no longer on this computer"
    : !account.enabled
      ? `${account.name} is turned off there`
      : catalog?.status === "ready"
        ? `${account.name} doesn't offer it now`
        : catalog?.status === "authentication-required"
          ? `${account.name} isn't signed in there`
          : `${account.name} isn't ready there`;
  return new OpensteerError({
    code: "conflict",
    message: `The person's new tasks run on ${modelSelection.modelId}, but ${missing}. Name another AI account for this task, or ask the person to fix it or choose another.`,
    retryable:
      account?.enabled === true &&
      (!catalog || (catalog.status !== "ready" && isRetryableHarnessCatalogStatus(catalog.status))),
  });
}
