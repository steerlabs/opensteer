import type { EnvironmentSummary } from "./client.js";
import { catalogDefaultModelSelection, resolveExecutionSelection } from "@opensteer/core";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import {
  harnessDisplayRank,
  modelLabLabels,
  type ModelPreferenceEntry,
  type ModelSelection,
  type ThreadAccessMode,
} from "@opensteer/core";
import type { HarnessModelDescriptor } from "@opensteer/protocol";
import {
  describeConnectionUsage,
  observedAccountConnection,
  type UsageModelScope,
} from "./connection-usage.js";
import type { ExecutionSelection } from "./execution-preferences.js";
import { rankModelPickerSearch } from "./model-search.js";
import { selectionForModel, type ThreadPlacementOption } from "./thread-placement.js";

export { executionSelectionForPlacement, resolveExecutionSelection } from "@opensteer/core";

/**
 * The composer's picker reads the way a choice is stored: an engine, one of its
 * accounts (which fixes who serves and bills the work), and one of that
 * account's models. The same model through two engines, or through two
 * accounts of one engine, is two routes and is listed as such; nothing here
 * folds them into one row, because each runs, behaves and bills differently.
 */

/** One way to run a model: an account, and that account's descriptor of the model. */
export interface ExecutionRoute {
  readonly model: HarnessModelDescriptor;
  readonly placement: ThreadPlacementOption;
}

/**
 * How an engine or account reads at a glance: something can run on it, it
 * needs the person (a sign-in, a repair, an install), or it is waiting on
 * something outside them — its computer, a check under way, being turned off.
 */
export type ExecutionStatus = "attention" | "idle" | "ready";

/** One engine on the picker's side list, with every account of it on offer here. */
export interface ExecutionEngine {
  readonly driverKind: string;
  readonly engineName: string;
  /** Available or not, in placement order: computers first, each engine's default first. */
  readonly accounts: readonly ThreadPlacementOption[];
  readonly status: ExecutionStatus;
}

export function accountStatus(
  placement: Pick<ThreadPlacementOption, "availability" | "available">,
): ExecutionStatus {
  if (placement.available) return "ready";
  switch (placement.availability) {
    case "authentication-required":
    case "missing":
    case "unavailable":
      return "attention";
    default:
      return "idle";
  }
}

const explicitUnavailableStates = new Set<ThreadPlacementOption["availability"]>([
  "authentication-required",
  "disabled",
  "missing",
  "unavailable",
]);

/**
 * Whether a non-runnable placement or selection is still starting up, loading
 * resources, or probing its models (a calm transient state) rather than
 * genuinely unavailable (requiring attention, offline, or switched off).
 */
export function isPlacementPending(input: {
  readonly placement: Pick<
    ThreadPlacementOption,
    "availability" | "available" | "environmentId"
  > | null;
  readonly resourcesLoaded?: boolean | undefined;
  readonly resourcesUnreadable?: boolean | undefined;
  readonly startingEnvironmentIds?: ReadonlySet<string> | null | undefined;
  readonly selectionEnvironmentId?: string | null | undefined;
  readonly reconnecting?: boolean | undefined;
}): boolean {
  if (input.placement?.available) return false;
  // Explicit auth/disabled/missing/unavailable states are never masked as pending,
  // even while other resources are loading or the realtime socket reconnects.
  if (input.placement && explicitUnavailableStates.has(input.placement.availability)) {
    return false;
  }
  if (input.resourcesUnreadable === true) return false;
  if (input.placement) {
    if (
      input.placement.availability === "preparing" ||
      input.placement.availability === "runtime-check"
    ) {
      return true;
    }
    if (
      input.placement.availability === "disconnected" &&
      (input.resourcesLoaded === false ||
        input.reconnecting === true ||
        input.startingEnvironmentIds?.has(input.placement.environmentId) === true)
    ) {
      return true;
    }
    return false;
  }
  if (input.resourcesLoaded === false) return true;
  if (input.reconnecting === true) return true;
  if (
    input.selectionEnvironmentId &&
    input.startingEnvironmentIds?.has(input.selectionEnvironmentId) === true
  ) {
    return true;
  }
  return false;
}

const statusRank: Readonly<Record<ExecutionStatus, number>> = { attention: 1, idle: 2, ready: 0 };

/**
 * The engines the placements offer, in the order the placements already rank
 * them, each with all of its accounts. An engine reads as well as its best
 * account: ready when any account can run, needing the person when none can
 * and one of them asks for it.
 */
export function executionEngines(placements: readonly ThreadPlacementOption[]): ExecutionEngine[] {
  const byKind = new Map<string, ThreadPlacementOption[]>();
  for (const placement of placements) {
    const accounts = byKind.get(placement.driverKind);
    if (accounts) accounts.push(placement);
    else byKind.set(placement.driverKind, [placement]);
  }
  return [...byKind.entries()]
    .map(([driverKind, accounts]) => ({
      accounts,
      driverKind,
      engineName: accounts[0]?.engineName ?? driverKind,
      status: accounts
        .map(accountStatus)
        .reduce<ExecutionStatus>(
          (best, next) => (statusRank[next] < statusRank[best] ? next : best),
          "idle",
        ),
    }))
    .sort(
      (left, right) => harnessDisplayRank(left.driverKind) - harnessDisplayRank(right.driverKind),
    );
}

/** How an account is paid for, as far as its engine said: a plan, a key, a cloud identity or a server. */
export type AccountFunding = "cloud" | "key" | "plan" | "server";

/**
 * Read from what the account reported about its own sign-in when it did, and
 * from the kind of source it was added for otherwise. Null when neither says:
 * an account that never connected has told nobody how it pays.
 */
export function accountFunding(
  placement: Pick<ThreadPlacementOption, "observedConnections" | "source">,
): AccountFunding | null {
  switch (observedAccountConnection(placement.observedConnections)?.authKind) {
    case "subscription":
      return "plan";
    case "api-key":
      return "key";
    case "cloud-identity":
      return "cloud";
    case "none":
      return "server";
    default:
      break;
  }
  switch (placement.source?.kind) {
    case "compatible-endpoint":
      return "server";
    case "cloud-identity":
      return "cloud";
    case "gateway":
      return "plan";
    default:
      return null;
  }
}

/**
 * Who a placement signs in as, in the words a person would recognise. Two
 * rules and no more: the identity the provider reported (an email, a team
 * name) when there is one, otherwise the name the person gave the
 * account. An API key has no identity of its own, so it reads as its name,
 * and two keys can never read the same.
 */
export function placementAccountTitle(
  placement: Pick<ThreadPlacementOption, "accountName" | "observedConnections">,
): string {
  const connection = observedAccountConnection(placement.observedConnections);
  return connection?.accountLabel ?? placement.accountName;
}

/**
 * What is worth adding under the title: where the account talks to, how it is
 * paid for, and how much of the plan is left.
 */
export function placementAccountDetail(
  placement: Pick<ThreadPlacementOption, "accountName" | "observedConnections" | "source">,
  now: number = Date.now(),
  model?: UsageModelScope,
): string | null {
  const connection = observedAccountConnection(placement.observedConnections);
  const parts = [
    placement.source?.kind === "first-party" ? undefined : placement.source?.label,
    connection?.billingLabel,
    connection && placement.source?.quota === "windows"
      ? describeConnectionUsage(connection, now, model)
      : undefined,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Whether the placements reach more than one work location, so a route must say where it runs. */
export function spansWorkLocations(
  placements: readonly Pick<ThreadPlacementOption, "environmentId">[],
): boolean {
  return new Set(placements.map((placement) => placement.environmentId)).size > 1;
}

/** Whether two refs name the same account on the same work location. */
export function samePlacement(
  placement: Pick<ThreadPlacementOption, "environmentId" | "harnessInstanceId">,
  ref: { readonly environmentId: string; readonly harnessInstanceId: string },
): boolean {
  return (
    placement.environmentId === ref.environmentId &&
    placement.harnessInstanceId === ref.harnessInstanceId
  );
}

/** Whether two refs name the same model of the same lab. */
export function sameModel(
  left: Pick<ModelSelection, "modelId" | "providerId">,
  right: Pick<ModelSelection, "modelId" | "providerId">,
): boolean {
  return left.providerId === right.providerId && left.modelId === right.modelId;
}

/** The placement a selection names, among the ones offered, available or not. */
export function placementForSelection(
  placements: readonly ThreadPlacementOption[],
  selection: { readonly environmentId: string; readonly harnessInstanceId: string },
): ThreadPlacementOption | null {
  return placements.find((placement) => samePlacement(placement, selection)) ?? null;
}

/** The route a selection runs on, or null when its account cannot run it right now. */
export function findRoute(
  placements: readonly ThreadPlacementOption[],
  selection: ExecutionSelection | null,
): ExecutionRoute | null {
  if (!selection) return null;
  const placement = placementForSelection(placements, selection);
  if (!placement?.available) return null;
  const model = placement.models.find((candidate) =>
    sameModel(candidate, selection.modelSelection),
  );
  return model ? { model, placement } : null;
}

/** Build a person-scoped preference entry for a route (for favorites / hidden models). */
export function routePreferenceEntry(route: ExecutionRoute): ModelPreferenceEntry {
  return {
    driverKind: route.placement.driverKind as ModelPreferenceEntry["driverKind"],
    modelId: route.model.modelId,
    providerId: route.model.providerId,
  };
}

/** Whether a route matches any entry in a list of person-scoped model preferences. */
export function matchesModelPreference(
  route: Pick<ExecutionRoute, "model"> & {
    readonly placement: Pick<ThreadPlacementOption, "driverKind">;
  },
  entries: readonly ModelPreferenceEntry[] | undefined,
): boolean {
  if (!entries || entries.length === 0) return false;
  return entries.some(
    (entry) =>
      entry.driverKind === route.placement.driverKind &&
      entry.providerId === route.model.providerId &&
      entry.modelId === route.model.modelId,
  );
}

/**
 * Every runnable route matching the typed query, ranked by T3-style weighted
 * token + fuzzy subsequence scoring with exact-name priority and favorite boost.
 * Hidden models are excluded unless `includeHidden` is true.
 */
export function searchRoutes(
  placements: readonly ThreadPlacementOption[],
  query: string,
  options?: {
    readonly favorites?: readonly ModelPreferenceEntry[] | undefined;
    readonly hiddenModels?: readonly ModelPreferenceEntry[] | undefined;
    readonly includeHidden?: boolean | undefined;
  },
): ExecutionRoute[] {
  const trimmed = query.trim();
  if (trimmed.length === 0) return [];
  const routes: ExecutionRoute[] = [];
  for (const placement of placements) {
    if (!placement.available) continue;
    for (const model of placement.models) {
      const route: ExecutionRoute = { model, placement };
      if (!options?.includeHidden && matchesModelPreference(route, options?.hiddenModels)) {
        continue;
      }
      routes.push(route);
    }
  }
  return rankModelPickerSearch(routes, trimmed, (route) => {
    const subProviderLabel = route.model.subProviderId
      ? ((route.placement.subProviders ?? []).find((sp) => sp.id === route.model.subProviderId)
          ?.label ?? route.model.subProviderId)
      : undefined;
    return {
      accountName: [route.placement.accountName, placementAccountTitle(route.placement)].join(" "),
      aliases: route.model.aliases,
      driverKind: route.placement.driverKind,
      isFavorite: matchesModelPreference(route, options?.favorites),
      labLabel: modelLabLabels[route.model.providerId] ?? route.model.providerId,
      name: route.model.displayName,
      nativeModelId: route.model.nativeModelId,
      providerDisplayName: [route.placement.engineName, route.placement.source?.label]
        .filter(Boolean)
        .join(" "),
      shortName: route.model.shortName,
      slug: route.model.modelId,
      subProvider: subProviderLabel,
      whereLabel: route.placement.whereLabel,
    };
  });
}

/** One complete earlier choice, with what it resolves to now. */
export interface RecentChoice {
  /** The account it names, as offered here. */
  readonly placement: ThreadPlacementOption;
  /** Null when that account cannot run the choice right now; it is still listed, with why. */
  readonly route: ExecutionRoute | null;
  readonly selection: ExecutionSelection;
}

/**
 * The person's latest complete choices that still name an account offered
 * here, newest first. A choice that cannot run right now stays in the list
 * with its account, so it is answered for rather than silently dropped.
 */
export function recentChoices(
  placements: readonly ThreadPlacementOption[],
  history: readonly ExecutionSelection[],
  limit = 6,
): RecentChoice[] {
  const choices: RecentChoice[] = [];
  for (const selection of history) {
    const placement = placementForSelection(placements, selection);
    if (!placement) continue;
    choices.push({ placement, route: findRoute(placements, selection), selection });
    if (choices.length === limit) break;
  }
  return choices;
}

/**
 * The selection picking a route makes. Option values come back as they last
 * were on that account for that model; a model never run there carries the
 * values in force, clamped to what it accepts. Staying on the same account and
 * model keeps the values in force.
 */
export function selectionForRoute(
  route: ExecutionRoute,
  current: ExecutionSelection | null,
  history: readonly ExecutionSelection[],
): ExecutionSelection {
  const { model, placement } = route;
  const unchanged =
    current !== null &&
    samePlacement(placement, current) &&
    sameModel(model, current.modelSelection);
  const remembered = history.find(
    (entry) => samePlacement(placement, entry) && sameModel(model, entry.modelSelection),
  );
  const options = unchanged
    ? current.modelSelection.options
    : (remembered?.modelSelection.options ?? current?.modelSelection.options);
  return {
    environmentId: placement.environmentId,
    harnessInstanceId: placement.harnessInstanceId,
    modelSelection: selectionForModel(model, options),
  };
}

/**
 * Switching to another account keeps the model in play when that account
 * offers it; otherwise the model last run on that account, otherwise its
 * default. Null when the account cannot run anything right now.
 */
export function routeOnAccount(
  placement: ThreadPlacementOption,
  current: ExecutionSelection | null,
  history: readonly ExecutionSelection[],
): ExecutionRoute | null {
  if (!placement.available) return null;
  const offered = (wanted: Pick<ModelSelection, "modelId" | "providerId"> | undefined) =>
    wanted ? placement.models.find((model) => sameModel(model, wanted)) : undefined;
  const model =
    offered(current?.modelSelection) ??
    offered(history.find((entry) => samePlacement(placement, entry))?.modelSelection) ??
    placement.models.find((candidate) => candidate.isDefault) ??
    placement.models[0];
  return model ? { model, placement } : null;
}

/**
 * The composer's execution choice, in precedence order: an explicit pick this
 * visit, else what the person chose last, else the default placement.
 *
 * A pick and a remembered choice are both decisions, not hints: when the
 * account, work location or model they name stops being runnable the answer
 * is null — the composer blocks, keeps naming the choice and says why —
 * because quietly starting work on a different account or a different machine
 * is not what the person asked for. Only option values are clamped to the live
 * descriptors, and the picker shows the values that result. The default
 * placement is consulted only when nothing was ever chosen.
 */
export function composerExecutionSelection(options: {
  readonly chosen: ExecutionSelection | null;
  readonly defaultPlacement: ThreadPlacementOption | null | undefined;
  readonly placements: readonly ThreadPlacementOption[];
  readonly remembered: ExecutionSelection | null | undefined;
}): ExecutionSelection | null {
  const decision = options.chosen ?? options.remembered ?? null;
  if (decision) return resolveExecutionSelection(decision, options.placements);
  const placement = options.defaultPlacement;
  if (!placement) return null;
  const modelSelection = catalogDefaultModelSelection({
    status: "ready",
    models: placement.models,
  });
  return modelSelection
    ? {
        environmentId: placement.environmentId,
        harnessInstanceId: placement.harnessInstanceId,
        modelSelection,
      }
    : null;
}

/** Everything about a Thread that decides what sending into it will do. */
export interface ThreadExecutionRoute {
  readonly accessMode: ThreadAccessMode;
  readonly environmentId: string;
  readonly harnessInstanceId: string;
  readonly modelSelection: ModelSelection;
}

/**
 * Whether a Thread already runs the route somebody chose: the same account on
 * the same work location — the account is the engine and who pays for it — the
 * same model at the same option values, in the same access mode.
 *
 * The mode belongs here because it is the permission boundary the reader
 * agreed to: sending a Supervised message into a Full-access conversation is
 * not the act they asked for. So does the reasoning level, for the same reason
 * the picker shows it.
 *
 * Option values are compared as the live descriptor normalizes them, so a
 * Thread that spelled out a model's own default and a choice that left it out
 * are one route rather than two; with that account's catalog absent they are
 * compared as they stand. `nativeModelId` is never compared — the Host fills
 * it in from the catalog, so it says nothing about what anyone chose.
 */
export function runsChosenExecution(
  thread: ThreadExecutionRoute,
  chosen: { readonly accessMode: ThreadAccessMode; readonly selection: ExecutionSelection },
  placements: readonly ThreadPlacementOption[],
): boolean {
  const { modelSelection } = chosen.selection;
  if (
    thread.accessMode !== chosen.accessMode ||
    thread.environmentId !== chosen.selection.environmentId ||
    thread.harnessInstanceId !== chosen.selection.harnessInstanceId ||
    thread.modelSelection.providerId !== modelSelection.providerId ||
    thread.modelSelection.modelId !== modelSelection.modelId
  ) {
    return false;
  }
  const descriptor = placements
    .find(
      (placement) =>
        placement.environmentId === thread.environmentId &&
        placement.harnessInstanceId === thread.harnessInstanceId,
    )
    ?.models.find(
      (model) =>
        model.providerId === modelSelection.providerId && model.modelId === modelSelection.modelId,
    );
  const normalized = (values: ModelSelection["options"]): string =>
    canonicalJson(descriptor ? selectionForModel(descriptor, values).options : values);
  return normalized(thread.modelSelection.options) === normalized(modelSelection.options);
}

export function catalogModelDisplayName(
  modelId: string,
  environments: readonly EnvironmentSummary[],
  providerId?: string,
): string | null {
  for (const environment of environments)
    for (const catalog of environment.harnessCatalogs) {
      if (catalog.status !== "ready") continue;
      const model = catalog.models.find(
        (candidate) =>
          candidate.modelId === modelId &&
          (providerId === undefined || candidate.providerId === providerId),
      );
      if (model) return model.displayName;
    }
  return null;
}
