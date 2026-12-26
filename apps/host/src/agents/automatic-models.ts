import {
  backgroundModelWants,
  catalogDefaultModelSelection,
  excludedBackgroundAccounts,
  ExecutionPreferencesSchema,
  isPersonsChoice,
  modelEffortLabel,
  givenAccount,
  ownAccount,
  resolveModelCandidates,
  sameAccountOwner,
  type AgentHomeSettings,
  type AuthorizedModelAccountSnapshot,
  type EnvironmentId,
  type ModelRunEligibility,
  type ModelUsageFact,
  type ModelWant,
  type OriginalModelSelection,
  type ResolvedModelCandidate,
  type SkippedModelCandidate,
  type UserId,
} from "@opensteer/core";
import {
  hostingComputerNotReady,
  requirePersonalOwner,
  type HarnessInstanceRecord,
  type OpensteerStore,
} from "@opensteer/database";
import type { RunnerRegistry } from "@opensteer/orchestration";
import {
  usageWindowAppliesToProvider,
  usageWindowIsAccountWide,
  type AutomaticModelsView,
  type HarnessInstanceCatalog,
} from "@opensteer/protocol";
export interface AutomaticModelDependencies {
  readonly store: Pick<
    OpensteerStore,
    | "company"
    | "getAgentHomeSettings"
    | "listEnvironmentsForUser"
    | "listHarnessInstances"
    | "listHarnessCatalogs"
  >;
  readonly runners: Pick<RunnerRegistry, "isAvailable">;
}
export type ModelRunPredicate = (account: AuthorizedModelAccountSnapshot) => ModelRunEligibility;
type Runners = Pick<RunnerRegistry, "canRunHarness" | "identityForEnvironment">;
const ok: ModelRunEligibility = {
  ok: true,
};
export function backgroundTextSupport(runners: Runners): ModelRunPredicate {
  return (account) =>
    runners
      .identityForEnvironment(account.environmentId)
      ?.capabilities.includes("background-text-v1") &&
    runners.canRunHarness(account.environmentId, account.driverKind)
      ? ok
      : {
          ok: false,
          reason: "unsupported-capability",
        };
}
function usageFacts(catalog: HarnessInstanceCatalog | null): ModelUsageFact[] {
  if (!catalog) return [];
  const providers = new Set(catalog.models.map((model) => model.providerId));
  return [...providers].flatMap((providerId) =>
    catalog.connections
      .filter(
        (connection) =>
          connection.status === "connected" &&
          (connection.connectionSlot === "primary" || connection.connectionSlot === providerId),
      )
      .flatMap(({ usage }): ModelUsageFact[] => {
        if (!usage) return [];
        const applicable = usage.windows.filter((window) =>
          usageWindowAppliesToProvider(window, providerId),
        );
        const exhaustedWindows = applicable.flatMap((window): ModelUsageFact[] => {
          if (window.usedPercent < 100) return [];
          const parsedReset = window.resetsAt === null ? null : Date.parse(window.resetsAt);
          const resetsAt =
            parsedReset !== null && Number.isFinite(parsedReset) ? parsedReset : null;
          if (window.scope?.kind === "model") {
            return [
              {
                providerId,
                modelId: window.scope.modelId,
                exhausted: true,
                resetsAt,
              },
            ];
          }
          return [
            {
              providerId,
              exhausted: true,
              resetsAt,
            },
          ];
        });
        // Account-wide `limitReached` is explained by exhausted account-wide windows
        // (whose reset timestamps age it out automatically). Only when no account-wide
        // window is exhausted does the flag stand independently as a windowless block.
        const hasExhaustedAccountWindow = usage.windows.some(
          (window) => usageWindowIsAccountWide(window) && window.usedPercent >= 100,
        );
        if (usage.limitReached && !hasExhaustedAccountWindow) {
          return [
            ...exhaustedWindows,
            {
              providerId,
              exhausted: true,
              resetsAt: null,
            },
          ];
        }
        return exhaustedWindows;
      }),
  );
}
type HostModelAccount = AuthorizedModelAccountSnapshot &
  Pick<HarnessInstanceRecord, "providedBy"> & {
    readonly catalog: HarnessInstanceCatalog | null;
  };
export interface AuthorizedModelAccounts {
  readonly accounts: readonly HostModelAccount[];
  readonly harnesses: readonly HarnessInstanceRecord[];
  readonly environments: readonly {
    readonly id: EnvironmentId;
    readonly name: string;
  }[];
}
export async function readAuthorizedModelAccounts(
  { store, runners }: AutomaticModelDependencies,
  userId: UserId,
): Promise<AuthorizedModelAccounts> {
  // Background text (naming) runs on the Home's own computer with its accounts, on purpose,
  // wherever the task it serves runs: the Home's is the `main` one.
  const environments = (await store.listEnvironmentsForUser(userId)).filter(
    (environment) => environment.kind === "main",
  );
  const environmentIds = environments.map((environment) => environment.id);
  const [harnesses, catalogs] = await Promise.all([
    store.listHarnessInstances({
      environmentIds,
    }),
    store.listHarnessCatalogs(environmentIds),
  ]);
  const accounts = harnesses.map((harness): HostModelAccount => {
    const catalog =
      catalogs.find(
        (record) =>
          record.harnessInstanceId === harness.id && record.environmentId === harness.environmentId,
      )?.catalog ?? null;
    return {
      environmentId: harness.environmentId,
      harnessInstanceId: harness.id,
      harnessRevision: harness.runtimeRevision,
      driverKind: harness.driverKind,
      sourceId: harness.sourceId,
      providedBy: harness.providedBy,
      ...givenAccount(harness),
      isDefault: harness.isDefault,
      enabled: harness.enabled,
      reportedSignedOut: harness.reportedSignedOut === true,
      removed: harness.removedAt !== null,
      available: runners.isAvailable(harness.environmentId),
      catalog,
      usage: usageFacts(catalog),
    };
  });
  return {
    accounts,
    harnesses,
    environments,
  };
}
export interface AutomaticModelRequest {
  readonly userId: UserId;
  /**
   * The AI account of the chat the work is about, or `ownAccount` for work on the person's own
   * things: it runs on accounts of the same owner only, whatever else would be the better model.
   */
  readonly about: Pick<HarnessInstanceRecord, "providedBy">;
  readonly wants: (settings: AgentHomeSettings) => readonly ModelWant[];
  readonly original?: OriginalModelSelection | undefined;
  readonly canRun: ModelRunPredicate;
}
export interface AutomaticModelResolution extends AuthorizedModelAccounts {
  readonly settings: AgentHomeSettings;
  readonly file: AutomaticModelsView["file"];
  readonly candidates: readonly ResolvedModelCandidate[];
  readonly skipped: readonly SkippedModelCandidate[];
}
/** A task's own model, or one the person chose. One Opensteer began on by itself is picked anew. */
function currentChoice(
  original: OriginalModelSelection & { readonly picked?: boolean | undefined },
  { accounts }: AuthorizedModelAccounts,
): OriginalModelSelection | undefined {
  if (original.fromPastRun || isPersonsChoice(original)) return original;
  const account = accounts.find((entry) => entry.harnessInstanceId === original.harnessInstanceId);
  const modelSelection = catalogDefaultModelSelection(account?.catalog ?? null);
  return modelSelection ? { ...original, modelSelection } : undefined;
}
/** Every automatic site resolves through here: the person's settings.json over their own accounts. */
export async function resolveAutomaticModels(
  dependencies: AutomaticModelDependencies,
  request: AutomaticModelRequest,
): Promise<AutomaticModelResolution> {
  const [{ settings, file }, snapshot] = await Promise.all([
    dependencies.store.getAgentHomeSettings(request.userId),
    readAuthorizedModelAccounts(dependencies, request.userId),
  ]);
  const original = request.original && currentChoice(request.original, snapshot);
  const resolved = resolveModelCandidates({
    wants: request.wants(settings),
    ...(original ? { original } : {}),
    accounts: snapshot.accounts.filter((account) => sameAccountOwner(request.about, account)),
    excludedAccounts: excludedBackgroundAccounts(settings),
    canRun: request.canRun,
    now: Date.now(),
  });
  return {
    ...snapshot,
    settings,
    file,
    ...resolved,
  };
}

/**
 * What runs background work now, as Settings shows it: naming, which needs background text on the
 * Home's computer, with its accounts.
 */
export async function readAutomaticModelPreview(
  dependencies: AutomaticModelDependencies & {
    readonly store: Pick<OpensteerStore, "database" | "getHarnessInstance">;
    readonly runners: Runners;
  },
  userId: UserId,
): Promise<AutomaticModelsView> {
  const { store, runners } = dependencies;
  const personal = await store.database
    .selectFrom("personalSettings")
    .select(["ownerId", "executionPreferences"])
    .where("ownerId", "=", userId)
    .executeTakeFirst();
  if (!personal) {
    await requirePersonalOwner(store.database, userId);
    throw hostingComputerNotReady();
  }
  // A chat is named on an account of its own owner: here, of the one new tasks start on.
  const startsOn =
    store.company.current &&
    ExecutionPreferencesSchema.parse(personal.executionPreferences).history[0];
  const about = startsOn ? await store.getHarnessInstance(startsOn.harnessInstanceId) : null;
  const { file, settings, candidates, harnesses, environments } = await resolveAutomaticModels(
    dependencies,
    {
      userId,
      about: about ?? ownAccount,
      wants: backgroundModelWants,
      canRun: backgroundTextSupport(runners),
    },
  );
  const chosen = candidates[0];
  const model = chosen?.account.catalog?.models.find(
    ({ modelId, providerId }) =>
      modelId === chosen.storedModelSelection.modelId &&
      providerId === chosen.storedModelSelection.providerId,
  );
  return {
    file,
    excludedAccounts: [...excludedBackgroundAccounts(settings)],
    naming: chosen
      ? {
          harnessInstanceId: chosen.harnessInstanceId,
          accountDisplayName:
            harnesses.find(({ id }) => id === chosen.harnessInstanceId)?.name ?? "AI account",
          computerDisplayName:
            environments.find(({ id }) => id === chosen.environmentId)?.name ?? "Computer",
          modelDisplayName: model?.displayName ?? chosen.storedModelSelection.modelId,
          effortDisplayName: model
            ? modelEffortLabel(model, chosen.runModelSelection.options)
            : null,
          usageLimited: chosen.usageLimited,
        }
      : null,
    light: null,
    deep: null,
  };
}
