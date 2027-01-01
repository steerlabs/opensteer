import { workspaceReturnLabel } from "@opensteer/protocol";
import { workspaceTrafficNotice } from "../computers/cloud-computer-copy.js";
import type { EnvironmentSummary, HarnessSummary, ThreadSummary } from "./client.js";
import { accountDisplayName, addressBefore } from "./account-name.js";
import type { WithheldAccessModes } from "./access-modes.js";
import { observedAccountConnection } from "./connection-usage.js";
import {
  automaticallyRunnable,
  catalogDefaultModelSelection,
  harnessDisplayRank,
  harnessDriverLabel,
  ModelSelectionSchema,
  sameProviderContinuationIdentity,
  type HarnessAccentColor,
  type ModelSelection,
  type ProviderContinuationIdentity,
  type ThreadAccessMode,
} from "@opensteer/core";
import type {
  HarnessCatalogCompleteness,
  HarnessCommand,
  HarnessDefaultModelAlias,
  HarnessModelDescriptor,
  HarnessObservedConnection,
  HarnessSetupMethod,
  HarnessSourceDescriptor,
  HarnessSubProvider,
  HarnessUpdateRequiredModel,
} from "@opensteer/protocol";

type ThreadPlacementAvailability =
  | "configured"
  | "disabled"
  | "disconnected"
  | "missing"
  | "runtime-check"
  | "preparing"
  | "authentication-required"
  | "unavailable";

/** The Switch already explains the pause above the message box. Keep the
 * computer's availability and silence its estimate without falling back to Offline. */
export function quietReturn<T extends { readonly returning?: string }>(item: T): T {
  return item.returning ? { ...item, returning: "" } : item;
}

/**
 * One account of one AI engine on one work location, and whether a Thread can
 * run there right now. Three names travel with it: `engineName` is the engine
 * ("Codex"), `accountName` is its display name, not its stored rename/uniqueness key, and
 * `whereLabel` is the work location.
 */
export interface ThreadPlacementOption {
  /**
   * The Thread access modes this engine says it can enforce here, or null when
   * it has not said — the work location is away, or the driver cannot run. The
   * Host refuses a mode absent from a declaration and refuses nothing on
   * silence, so a control reads null the same way: nothing is ruled out.
   */
  readonly accessModes: readonly ThreadAccessMode[] | null;
  /** Optional user-chosen accent color for distinguishing accounts of the same engine. */
  readonly accentColor?: HarnessAccentColor | null | undefined;
  /** The name the person gave this account of the engine. */
  readonly accountName: string;
  readonly available: boolean;
  readonly availability: ThreadPlacementAvailability;
  /** Empty during a brief interruption, absent on a genuine disconnect. */
  readonly returning?: string;
  /** ISO timestamp when this account's catalog was last observed by the Host, if ever. */
  readonly capturedAt?: string | null | undefined;
  /** The Home rules it out, for the reason in `detail`: checking again changes nothing. */
  readonly withheld?: boolean | undefined;
  /** Modes this engine has and the Home withholds, with its reason. */
  readonly withheldAccessModes?: WithheldAccessModes | undefined;
  /** Whether the engine reported a full catalog or a partial subset (e.g. one backend failed). */
  /** What `/` runs in a message here: the engine's own commands and skills. */
  readonly commands?: readonly HarnessCommand[] | undefined;
  readonly completeness?: HarnessCatalogCompleteness | undefined;
  readonly continuationIdentity: ProviderContinuationIdentity | null;
  /** Optional dynamic "Default (<model>)" alias declared by the engine (e.g. fx, kiro). */
  readonly defaultAlias?: HarnessDefaultModelAlias | null | undefined;
  /** Whether nothing-chosen defaults may use it; only an explicit `false` says no. */
  readonly automaticEligible?: boolean;
  /** The account new Threads and freshly picked models use for this engine here. */
  readonly defaultAccount: boolean;
  readonly detail: string;
  readonly driverKind: string;
  /** The engine's product name — "Codex", "Claude Code". */
  readonly engineName: string;
  readonly environmentKind: EnvironmentSummary["kind"];
  readonly environmentId: string;
  /** Host-authoritative permission for signing this engine in on this exact work location. */
  readonly harnessAuthenticationAllowed: boolean;
  readonly harnessInstanceId: string;
  /** ISO timestamp when this account last produced a ready catalog, if ever. */
  readonly lastReadyAt?: string | null | undefined;
  readonly models: readonly HarnessModelDescriptor[];
  /** Models the account lists but cannot run now; each `unavailableReason` says why. */
  readonly unavailableModels?: readonly HarnessModelDescriptor[] | undefined;
  readonly observedConnections: readonly HarnessObservedConnection[];
  readonly modelSelection: ModelSelection;
  /** True when the listed models are retained from the last good catalog during a transient error. */
  readonly retained?: boolean | undefined;
  /**
   * The provider refused this account's sign-in though its computer still reads it ready: a run
   * there fails until a sign-in or a run proves otherwise, so it is no account to move work to.
   */
  readonly reportedSignedOut?: boolean;
  /** Whether this exact Runner and driver can start a sign-in now: the Home's own rule. */
  readonly setupAvailable: boolean;
  readonly setupMethods: readonly HarnessSetupMethod[];
  /**
   * Who this account talks to, as its engine declares it. Null only when the
   * Runner no longer advertises the source the account was added for — the
   * account then cannot run, and the placement says why.
   */
  readonly source: HarnessSourceDescriptor | null;
  readonly sourceId: string;
  /** Sub-providers declared by multi-backend or multi-lab engines (including signed-out ones). */
  readonly subProviders?: readonly HarnessSubProvider[] | undefined;
  /** Newer models advertised by the manifest that require upgrading the engine CLI first. */
  readonly updateRequiredModels?: readonly HarnessUpdateRequiredModel[] | undefined;
  readonly whereLabel: string;
}

/**
 * The Runner this session can prove is the computer in front of the reader,
 * as the Desktop reports it. Naming a work location "this computer" is an
 * identity claim, so it is made from the Runner id the Desktop supervises and
 * never from how an environment happens to be named.
 */
export interface LocalRunnerIdentity {
  /** What to call that computer — "This Mac" on macOS, "This computer" elsewhere. */
  readonly label: string;
  readonly runnerId: string;
}

export function threadPlacementOptions(
  environments: readonly EnvironmentSummary[],
  harnesses: readonly HarnessSummary[],
  localRunner: LocalRunnerIdentity | null = null,
): ThreadPlacementOption[] {
  const sortedEnvironments = [...environments].sort(
    (left, right) =>
      environmentRank(left) - environmentRank(right) || left.name.localeCompare(right.name),
  );
  // Engine rank, then the default account first. Within that the Host's own
  // order (creation) stands, so an account never moves because it was renamed.
  const sortedHarnesses = [...harnesses].sort(
    (left, right) =>
      harnessDisplayRank(left.driverKind) - harnessDisplayRank(right.driverKind) ||
      Number(right.isDefault) - Number(left.isDefault),
  );
  return sortedEnvironments.flatMap((environment) =>
    sortedHarnesses
      .filter((harness) => harness.environmentId === environment.id)
      .map((harness) => placementOption(environment, harness, localRunner)),
  );
}

export function compatibleThreadPlacements(
  environments: readonly EnvironmentSummary[],
  harnesses: readonly HarnessSummary[],
  localRunner: LocalRunnerIdentity | null = null,
): ThreadPlacementOption[] {
  return threadPlacementOptions(environments, harnesses, localRunner).filter(
    (option) => option.available,
  );
}

export function defaultThreadPlacement(
  environments: readonly EnvironmentSummary[],
  harnesses: readonly HarnessSummary[],
  localRunner: LocalRunnerIdentity | null = null,
  environmentId?: string,
): ThreadPlacementOption | undefined {
  const mainEnvironmentIds = new Set(
    environments.filter((environment) => environment.kind === "main").map(({ id }) => id),
  );
  return threadPlacementOptions(environments, harnesses, localRunner).find(
    (option) =>
      automaticallyRunnable(option) &&
      option.defaultAccount &&
      (environmentId !== undefined
        ? option.environmentId === environmentId
        : mainEnvironmentIds.has(option.environmentId)),
  );
}

/**
 * How every surface says an AI account is still getting ready on its
 * computer, as it is for a while after that computer starts. The Host holds
 * work for it until it is ready, so this is a wait, never a fault.
 */
export function accountGettingReady(subject: string): string {
  return `${subject} is getting ready`;
}

/**
 * An account to wait for while none can run, or null when none is getting
 * ready and the person has something to fix rather than wait out.
 */
export function preparingPlacement(
  placements: readonly ThreadPlacementOption[],
): ThreadPlacementOption | null {
  return placements.find(({ availability }) => availability === "preparing") ?? null;
}

/**
 * Whether the account a Thread runs on is getting ready. An offline
 * computer's account state is as old as its connection, so it is never read
 * as preparing; the computer being offline is what is said then.
 */
export function threadAccountPreparing(
  environments: readonly EnvironmentSummary[],
  thread: Pick<ThreadSummary, "environmentId" | "harnessInstanceId">,
): boolean {
  return threadAccountStatus(environments, thread) === "preparing";
}

/** What a connected computer last said of the account a Thread runs on. */
export function threadAccountStatus(
  environments: readonly EnvironmentSummary[],
  thread: Pick<ThreadSummary, "environmentId" | "harnessInstanceId">,
): EnvironmentSummary["harnessCatalogs"][number]["status"] | undefined {
  const environment = environments.find(({ id }) => id === thread.environmentId);
  return environment?.connected
    ? environment.harnessCatalogs.find(
        ({ harnessInstanceId }) => harnessInstanceId === thread.harnessInstanceId,
      )?.status
    : undefined;
}

/** Whether an existing Thread can move here without abandoning its native conversation. */
export function canContinueThreadOnPlacement(
  thread: Pick<ThreadSummaryLike, "continuationIdentity">,
  placement: Pick<ThreadPlacementOption, "continuationIdentity">,
): boolean {
  if (thread.continuationIdentity === null) return true;
  return (
    placement.continuationIdentity !== null &&
    sameProviderContinuationIdentity(thread.continuationIdentity, placement.continuationIdentity)
  );
}

interface ThreadSummaryLike {
  readonly continuationIdentity: ProviderContinuationIdentity | null;
}

export function resolveThreadPlacement(
  environments: readonly EnvironmentSummary[],
  harnesses: readonly HarnessSummary[],
  selection: { readonly environmentId?: string; readonly harnessInstanceId?: string },
  localRunner: LocalRunnerIdentity | null = null,
): ThreadPlacementOption {
  const hasEnvironment = selection.environmentId !== undefined;
  const hasHarness = selection.harnessInstanceId !== undefined;
  if (hasEnvironment !== hasHarness) {
    throw new Error("Choose both where work runs and the AI engine.");
  }
  const options = threadPlacementOptions(environments, harnesses, localRunner);
  const selected = hasEnvironment
    ? options.find(
        (option) =>
          option.environmentId === selection.environmentId &&
          option.harnessInstanceId === selection.harnessInstanceId,
      )
    : defaultThreadPlacement(environments, harnesses, localRunner);
  if (!selected) {
    throw new Error(
      "Main cannot start this Thread. Choose where work runs if another location is available.",
    );
  }
  if (!selected.available) {
    throw new Error(
      `${selected.accountName} cannot run on ${selected.whereLabel}: ${selected.detail}`,
    );
  }
  return selected;
}

/** Asleep, and woken by the next task sent there: its Home takes tasks for it meanwhile. */
export function environmentWakesForTask(
  environment: Pick<EnvironmentSummary, "can" | "connected">,
): boolean {
  return (
    !environment.connected && environment.can.executeTasks && environment.can.wakeWorkspace === true
  );
}

/** What is said of a sleeping computer while something waits for it. */
export function wakingWords({
  name,
  startsAnew,
}: Pick<EnvironmentSummary, "name" | "startsAnew">): string {
  return startsAnew
    ? `${name} starts anew this time. Programs that were open have closed.`
    : `Waking ${name}.`;
}

/** What is ruled out or turned off stays so once its computer is back: it says why, never when. */
function placementOption(
  environment: EnvironmentSummary,
  harness: HarnessSummary,
  localRunner: LocalRunnerIdentity | null,
): ThreadPlacementOption {
  const { returning, ...option } = placementState(environment, harness, localRunner);
  const waits = !option.withheld && option.availability !== "disabled";
  return returning === undefined || !waits ? option : { ...option, returning };
}

function placementState(
  environment: EnvironmentSummary,
  harness: HarnessSummary,
  localRunner: LocalRunnerIdentity | null,
): ThreadPlacementOption {
  const advertised = environment.harnessDrivers.find(
    (driver) => driver.driverKind === harness.driverKind,
  );
  const source =
    advertised?.readiness === "unavailable"
      ? null
      : (advertised?.sources.find((candidate) => candidate.sourceId === harness.sourceId) ?? null);
  const catalog = environment.harnessCatalogs.find(
    (candidate) => candidate.harnessInstanceId === harness.id,
  );
  const catalogSubProviders =
    catalog && "subProviders" in catalog && Array.isArray(catalog.subProviders)
      ? catalog.subProviders
      : [];
  const catalogUpdateRequiredModels =
    catalog?.status === "ready" && Array.isArray(catalog.updateRequiredModels)
      ? catalog.updateRequiredModels
      : [];
  const withheld =
    advertised?.readiness === "unavailable" ? undefined : advertised?.withheldAccessModes;
  const returning =
    !environment.connected && environment.workspaceReturn
      ? workspaceReturnLabel(environment.workspaceReturn)
      : undefined;
  const base = {
    ...(returning !== undefined ? { returning } : {}),
    accentColor: harness.accentColor ?? null,
    accessModes:
      advertised && advertised.readiness !== "unavailable" ? advertised.accessModes : null,
    ...(withheld ? { withheldAccessModes: withheld } : {}),
    accountName: accountDisplayName({
      name: harness.name,
      engineName: harnessDriverLabel(harness.driverKind),
      accountLabel: observedAccountConnection(catalog?.connections ?? [])?.accountLabel,
    }),
    ...(harness.automaticEligible === undefined
      ? {}
      : { automaticEligible: harness.automaticEligible }),
    capturedAt: catalog?.capturedAt ?? null,
    commands: catalog?.status === "ready" ? catalog.commands : undefined,
    completeness:
      catalog?.status === "ready" ? (catalog.completeness ?? "complete") : ("complete" as const),
    continuationIdentity: null,
    defaultAlias: catalog?.status === "ready" ? (catalog.defaultAlias ?? null) : null,
    defaultAccount: harness.isDefault,
    driverKind: harness.driverKind,
    engineName: harnessDriverLabel(harness.driverKind),
    environmentId: environment.id,
    environmentKind: environment.kind,
    // The company signs in its own.
    harnessAuthenticationAllowed: environment.harnessAuthenticationAllowed && !harness.company,
    harnessInstanceId: harness.id,
    lastReadyAt: catalog?.lastReadyAt ?? null,
    retained: catalog?.status === "ready" && catalog.retained === true,
    ...(harness.reportedSignedOut ? { reportedSignedOut: true } : {}),
    setupAvailable: false,
    observedConnections: [],
    setupMethods: [],
    source,
    sourceId: harness.sourceId,
    subProviders: catalogSubProviders,
    updateRequiredModels: catalogUpdateRequiredModels,
    whereLabel: workLocationLabel(environment, localRunner),
  } as const;
  const unavailableSelection = ModelSelectionSchema.parse({
    modelId: "unavailable",
    options: {},
    providerId: "unavailable",
  });
  // Before anything its state would have the person do about it.
  if (harness.refused !== undefined) {
    return {
      ...base,
      availability: "unavailable",
      available: false,
      detail: harness.refused,
      withheld: true,
      models: catalog?.status === "ready" ? catalog.models : [],
      modelSelection: unavailableSelection,
    };
  }
  // It takes tasks while it sleeps, and says what it offered when it was here.
  const asleep = environmentWakesForTask(environment);
  // A sign-in needs the computer itself.
  const setup = (methods: ThreadPlacementOption["setupMethods"], offered = true) => ({
    setupAvailable: offered && !asleep && methods.length > 0,
    setupMethods: methods,
  });
  if (!environment.connected && !asleep) {
    return {
      ...base,
      availability: "disconnected",
      available: false,
      detail: returning ?? "This work location is not connected",
      models: [],
      modelSelection: unavailableSelection,
    };
  }
  if (!environment.can.executeTasks && advertised?.readiness !== "unavailable") {
    return {
      ...base,
      availability: "disabled",
      available: false,
      detail: "Tasks are turned off on this computer",
      models: [],
      modelSelection: unavailableSelection,
    };
  }
  if (!harness.enabled) {
    return {
      ...base,
      availability: "disabled",
      available: false,
      detail: "This AI engine is turned off",
      models: [],
      modelSelection: unavailableSelection,
    };
  }
  if (!advertised) {
    return {
      ...base,
      availability: "missing",
      available: false,
      detail: "This AI engine is not available here",
      models: [],
      modelSelection: unavailableSelection,
    };
  }
  if (advertised?.readiness === "unavailable") {
    return {
      ...base,
      availability: "unavailable",
      available: false,
      detail: advertised.reason,
      withheld: advertised.withheld === true,
      models: [],
      modelSelection: unavailableSelection,
    };
  }
  // The account names a source its engine no longer offers here: nothing can
  // sign it in or run it, and saying so beats a catalog that never arrives.
  if (source === null) {
    return {
      ...base,
      availability: "unavailable",
      available: false,
      detail: `${base.engineName} no longer offers the source this account was added for`,
      models: [],
      modelSelection: unavailableSelection,
    };
  }
  if (!catalog || catalog.status !== "ready") {
    return {
      ...base,
      // Only an engine the Runner has not answered for yet is still being
      // checked: an inspection that failed is an answer, and its detail says why.
      availability:
        catalog?.status === "authentication-required"
          ? "authentication-required"
          : catalog?.status === "preparing"
            ? "preparing"
            : catalog?.status === "unavailable" || catalog?.status === "error"
              ? "unavailable"
              : "runtime-check",
      available: false,
      detail:
        asleep && catalog?.status === "authentication-required"
          ? (workspaceTrafficNotice(environment) ?? "Asleep. Wake this computer to sign in")
          : catalog?.status === "authentication-required"
            ? [catalog.detail, addressBefore(harness)].filter(Boolean).join(" · ")
            : (catalog?.detail ?? "Checking models on this work location"),
      models: [],
      modelSelection: unavailableSelection,
      observedConnections: catalog?.connections ?? [],
      // The Home starts a sign-in only for an engine that asks for one or is ready: one still
      // being checked, or that failed to inspect, cannot take it.
      ...setup(catalog?.setupMethods ?? [], catalog?.status === "authentication-required"),
    };
  }
  const runnableModels = catalog.models.filter((model) => !model.unavailableReason);
  const defaultSelection = catalogDefaultModelSelection({
    status: catalog.status,
    models: catalog.models,
  });
  if (runnableModels.length === 0) {
    const allModelsUnavailable =
      catalog.models.length > 0 &&
      catalog.models.every((model) => Boolean(model.unavailableReason));
    return {
      ...base,
      availability: "unavailable",
      available: false,
      // A size only the person can supply is a setting to visit, not a fault.
      detail: catalog.models.some((model) => model.needsContextWindow)
        ? "Its models need a context size. Add one in AI services on the web or desktop app."
        : catalogUpdateRequiredModels.length > 0
          ? `Update ${base.engineName} to use its newer models.`
          : allModelsUnavailable
            ? catalog.models[0]!.unavailableReason!
            : (catalog.detail ?? "This AI engine did not report any models"),
      withheld: allModelsUnavailable && catalog.models.every((model) => model.withheld),
      models: catalog.models,
      observedConnections: catalog.connections,
      ...setup(catalog.setupMethods),
      modelSelection: unavailableSelection,
    };
  }
  return {
    ...base,
    availability: advertised?.readiness ?? "configured",
    available: true,
    continuationIdentity: catalog.continuationIdentity,
    detail:
      workspaceTrafficNotice(environment) ??
      (asleep ? "Asleep. A task wakes this computer" : undefined) ??
      (catalog.retained ? catalog.detail : undefined) ??
      advertised?.note ??
      (advertised?.readiness === "runtime-check" ? "Checked when work starts" : "Ready"),
    models: runnableModels,
    unavailableModels: catalog.models.filter((model) => model.unavailableReason),
    // Nothing here to start on by itself, but its models can be picked.
    ...(defaultSelection ? {} : { automaticEligible: false }),
    modelSelection: defaultSelection ?? unavailableSelection,
    observedConnections: catalog.connections,
    ...setup(catalog.setupMethods),
  };
}

export { automaticallyRunnable, selectionForModel, selectionForModelEffort } from "@opensteer/core";

function environmentRank(environment: EnvironmentSummary): number {
  if (environment.kind === "main") return 0;
  if (environment.kind === "local") return 1;
  return 2;
}

function workLocationLabel(
  environment: EnvironmentSummary,
  localRunner: LocalRunnerIdentity | null,
): string {
  if (environment.kind === "main")
    return environment.managedWorkspace ? environment.name || "Cloud Computer" : "Main";
  // Only the Runner the Desktop supervises earns the first-person name; every
  // other work location keeps the durable name its Runner enrolled with.
  if (localRunner && environment.runnerId === localRunner.runnerId) return localRunner.label;
  return environment.name;
}
