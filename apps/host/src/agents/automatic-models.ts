import {
  backgroundModelWants,
  catalogDefaultModelSelection,
  DEFAULT_THREAD_ACCESS_MODE,
  enforceableAccessMode,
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
  type CompanyPolicy,
  type EnvironmentId,
  type ExecutionPreferences,
  type ModelRunEligibility,
  type ModelUsageFact,
  type ModelWant,
  type OriginalModelSelection,
  type ResolvedModelCandidate,
  type SkippedModelCandidate,
  type ThreadAccessMode,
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
type Runners = Pick<
  RunnerRegistry,
  "canRunHarness" | "harnessAccessModes" | "identityForEnvironment"
>;
const ok: ModelRunEligibility = {
  ok: true,
};
export function backgroundTextSupport(
  runners: Pick<Runners, "canRunHarness" | "identityForEnvironment">,
): ModelRunPredicate {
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
export function personalExecution(
  runners: Pick<Runners, "canRunHarness" | "harnessAccessModes">,
  boundary: {
    readonly environmentId: EnvironmentId;
    readonly accessMode: ThreadAccessMode;
    /** The company's ceiling: the engine must have this mode or a stricter one then. */
    readonly ceiling: ThreadAccessMode | null;
  },
): ModelRunPredicate {
  return (account) => {
    if (account.environmentId !== boundary.environmentId)
      return { ok: false, reason: "wrong-computer" };
    if (!runners.canRunHarness(account.environmentId, account.driverKind))
      return { ok: false, reason: "unsupported-capability" };
    const modes = runners.harnessAccessModes(account.environmentId, account.driverKind);
    return modes && enforceableAccessMode(modes, boundary.accessMode, boundary.ceiling)
      ? ok
      : { ok: false, reason: "unsupported-access-mode" };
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
  // Background text (naming) and the memory passes run on the Home's own computer with its
  // accounts, on purpose, wherever the task they serve runs: the Home's is the `main` one.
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
function resolveWithin(
  settings: AgentHomeSettings,
  snapshot: AuthorizedModelAccounts,
  request: Omit<AutomaticModelRequest, "userId">,
): AutomaticModelResolution {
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
    ...resolved,
  };
}

/** Every automatic site resolves through here: the person's settings.json over their own accounts. */
export async function resolveAutomaticModels(
  dependencies: AutomaticModelDependencies,
  request: AutomaticModelRequest,
): Promise<AutomaticModelResolution> {
  const [{ settings }, snapshot] = await Promise.all([
    dependencies.store.getAgentHomeSettings(request.userId),
    readAuthorizedModelAccounts(dependencies, request.userId),
  ]);
  return resolveWithin(settings, snapshot, request);
}

/** Task preferences span all computers. Memory can only reuse a choice on its own computer. */
export function rememberedMemorySelection(
  preferences: ExecutionPreferences,
  environmentId: EnvironmentId,
) {
  return preferences.history.find((choice) => choice.environmentId === environmentId);
}

export function memoryPassModelRequest(input: {
  readonly role: "light" | "deep";
  readonly environmentId: EnvironmentId;
  readonly accessMode?: ThreadAccessMode;
  readonly preferences?: ExecutionPreferences | undefined;
  readonly company: CompanyPolicy | null;
  readonly runners: Pick<Runners, "canRunHarness" | "harnessAccessModes">;
}): Omit<AutomaticModelRequest, "userId"> {
  return {
    // A pass reads the person's own chats, notes and mail, so none runs on the company's account.
    about: ownAccount,
    wants: (settings) => backgroundModelWants(settings, input.role),
    original:
      input.role === "deep" && input.preferences
        ? rememberedMemorySelection(input.preferences, input.environmentId)
        : undefined,
    canRun: personalExecution(input.runners, {
      environmentId: input.environmentId,
      accessMode: input.accessMode ?? DEFAULT_THREAD_ACCESS_MODE,
      ceiling: input.company?.access ?? null,
    }),
  };
}

/**
 * What runs each background job now, as Settings shows it. Naming needs
 * background text on the Home's computer, with its accounts; memory runs on each managed
 * worker's computer and access mode (or the hosting computer in full access
 * before provisioning), and nightly memory falls back to Chat's model on that computer.
 */
export async function readAutomaticModelPreview(
  dependencies: AutomaticModelDependencies & {
    readonly store: Pick<OpensteerStore, "company" | "database">;
    readonly runners: Pick<
      Runners,
      "canRunHarness" | "harnessAccessModes" | "identityForEnvironment"
    >;
  },
  userId: UserId,
): Promise<AutomaticModelsView> {
  const { store, runners } = dependencies;
  const personal = await store.database
    .selectFrom("personalSettings")
    .select(["agentHomeComputerId", "executionPreferences"])
    .where("ownerId", "=", userId)
    .executeTakeFirst();
  if (!personal) {
    await requirePersonalOwner(store.database, userId);
    throw hostingComputerNotReady();
  }
  const [environment, workers, { settings, file }, snapshot] = await Promise.all([
    store.database
      .selectFrom("executionEnvironments")
      .select("id")
      .where("runnerId", "=", personal.agentHomeComputerId)
      .executeTakeFirstOrThrow(),
    store.database
      .selectFrom("triggers")
      .innerJoin("threads", "threads.id", "triggers.anchorThreadId")
      .select(["triggers.systemRole", "threads.environmentId", "threads.accessMode"])
      .where("triggers.createdBy", "=", userId)
      .where("triggers.systemRole", "in", ["memory-light", "memory-nightly"])
      .execute(),
    store.getAgentHomeSettings(userId),
    readAuthorizedModelAccounts(dependencies, userId),
  ]);
  const preferences = ExecutionPreferencesSchema.parse(personal.executionPreferences);
  const memoryBoundary = (systemRole: "memory-light" | "memory-nightly") => {
    const worker = workers.find((row) => row.systemRole === systemRole);
    return {
      environmentId: worker?.environmentId ?? environment.id,
      accessMode: worker?.accessMode ?? DEFAULT_THREAD_ACCESS_MODE,
    };
  };
  const inUse = (request: Omit<AutomaticModelRequest, "userId">) => {
    const chosen = resolveWithin(settings, snapshot, request).candidates[0];
    if (!chosen) return null;
    const { modelId, providerId } = chosen.storedModelSelection;
    const harness = snapshot.harnesses.find(({ id }) => id === chosen.harnessInstanceId);
    const computer = snapshot.environments.find(({ id }) => id === chosen.environmentId);
    const model = chosen.account.catalog?.models.find(
      (entry) => entry.modelId === modelId && entry.providerId === providerId,
    );
    return {
      harnessInstanceId: chosen.harnessInstanceId,
      accountDisplayName: harness?.name ?? "AI account",
      computerDisplayName: computer?.name ?? "Computer",
      modelDisplayName: model?.displayName ?? modelId,
      effortDisplayName: model ? modelEffortLabel(model, chosen.runModelSelection.options) : null,
      usageLimited: chosen.usageLimited,
    };
  };
  // A chat is named on an account of its own owner: here, of the one new tasks start on.
  const startsOn = preferences.history[0]?.harnessInstanceId;
  return {
    file,
    excludedAccounts: [...excludedBackgroundAccounts(settings)],
    naming: inUse({
      about: snapshot.harnesses.find(({ id }) => id === startsOn) ?? ownAccount,
      wants: (current) => backgroundModelWants(current, "naming"),
      canRun: backgroundTextSupport(runners),
    }),
    light: inUse(
      memoryPassModelRequest({
        role: "light",
        ...memoryBoundary("memory-light"),
        company: store.company.policy,
        runners,
      }),
    ),
    deep: inUse(
      memoryPassModelRequest({
        role: "deep",
        ...memoryBoundary("memory-nightly"),
        preferences,
        company: store.company.policy,
        runners,
      }),
    ),
  };
}
