import {
  freeModelLine,
  type HarnessAccentColor,
  type ModelPreferenceEntry,
  type ThreadAccessMode,
} from "@opensteer/core";
import type {
  HarnessCatalogCompleteness,
  HarnessSubProvider,
  HarnessUpdateRequiredModel,
} from "@opensteer/protocol";
import { accessModeConflict } from "./access-modes.js";
import { engineAccessMode } from "./composer-execution.js";
import { observedAccountConnection } from "./connection-usage.js";
import { planLimits, type PlanLimit } from "./plan-limits.js";
import { usageLimitReached } from "./usage-notice.js";
import type { ExecutionSelection } from "./execution-preferences.js";
import {
  accountStatus,
  executionEngines,
  findRoute,
  matchesModelPreference,
  placementAccountDetail,
  placementAccountTitle,
  placementForSelection,
  sameModel,
  samePlacement,
  searchRoutes,
  spansWorkLocations,
  type ExecutionEngine,
  type ExecutionRoute,
  type ExecutionStatus,
} from "./model-catalog.js";
import { isModelNew, rankModelPickerSearch } from "./model-search.js";
import { modelSettings, type ModelSetting } from "./model-options.js";
import { groupModelsBySubProvider, splitLegacyModels } from "./sub-providers.js";
import { automaticallyRunnable, type ThreadPlacementOption } from "./thread-placement.js";

/** Sentinel `browsing` key for the Favorites rail tab in the model picker. */
export const FAVORITES_BROWSER_ID = "__favorites__";

/**
 * The execution menu every client draws: Favorites + the person's AIs (a side
 * list on a wide screen, a row of chips on a narrow one), the models of the
 * one being looked at (grouped by sub-provider with a collapsible Legacy fold),
 * and the settings of the model in force. Looking at another AI changes
 * nothing; only picking a model does.
 */

export interface ExecutionMenuEngine {
  /** Shown just before the first entry of a group in the picker. */
  readonly heading?: string;
  readonly driverKind: string;
  readonly name: string;
  readonly status: ExecutionStatus;
  /** A word or two on why nothing on it can run — "Sign in", "Offline" — or null when something can. */
  readonly note: string | null;
  /** The AI the choice in force runs on. */
  readonly inUse: boolean;
  /** Accent color of the primary/active account of this engine, when set. */
  readonly accentColor: HarnessAccentColor | null;
  readonly accountCount: number;
  readonly readyAccountCount: number;
  /** True when the engine's ready account(s) reported a provider auth refusal and need sign-in. */
  readonly reportedSignedOut: boolean;
}

export interface BlockedPlacementRecovery {
  /** Which control is actually actionable right now: never offers Refresh on disconnected/disabled/unpermitted computers. */
  readonly kind: "sign-in" | "refresh" | "info";
  readonly label: string | null;
  readonly detail: string;
  readonly computerName: string;
}

/**
 * Classifies what a person can actually do for a blocked account in the picker
 * (shared across Web and Mobile so disconnected, disabled, missing, or
 * non-manageable computers never show a futile Refresh button).
 */
export function blockedPlacementRecovery(
  placement: ThreadPlacementOption | null | undefined,
): BlockedPlacementRecovery | null {
  if (!placement || placement.available) return null;
  const computerName = placement.whereLabel;
  switch (placement.availability) {
    case "disconnected":
    case "disabled":
    case "missing":
      return {
        computerName,
        detail: placement.detail,
        kind: "info",
        label: null,
      };
    case "authentication-required":
      if (placement.setupAvailable && placement.harnessAuthenticationAllowed) {
        return {
          computerName,
          detail: placement.detail,
          kind: "sign-in",
          label: "Sign in",
        };
      }
      if (placement.harnessAuthenticationAllowed) {
        return {
          computerName,
          detail: placement.detail,
          kind: "refresh",
          label: "Try again",
        };
      }
      return {
        computerName,
        detail: placement.detail,
        kind: "info",
        label: null,
      };
    case "unavailable":
    case "preparing":
    case "runtime-check":
      if (placement.harnessAuthenticationAllowed && !placement.withheld) {
        return {
          computerName,
          detail: placement.detail,
          kind: "refresh",
          label: "Try again",
        };
      }
      return {
        computerName,
        detail: placement.detail,
        kind: "info",
        label: null,
      };
    default:
      return null;
  }
}

export interface ExecutionMenuModel {
  readonly key: string;
  readonly route: ExecutionRoute;
  readonly name: string;
  readonly shortName: string | null;
  /** What the model is for, as its engine describes it; for a search/favorite result, where it runs. */
  readonly description: string | null;
  readonly checked: boolean;
  readonly subProviderId: string | null;
  readonly subProviderLabel: string | null;
  readonly isFavorite: boolean;
  readonly isLegacy: boolean;
  readonly isNew: boolean;
  readonly isDefault: boolean;
  readonly isDefaultAlias: boolean;
  /** The mode it would run in, where its engine cannot keep the one in force. */
  readonly accessMode: ThreadAccessMode | null;
  /** Why it cannot be picked now: drawn greyed out, saying so. */
  readonly unavailable: string | null;
}

export interface ExecutionMenuSubProviderGroup {
  readonly subProvider: HarnessSubProvider;
  readonly models: readonly ExecutionMenuModel[];
  readonly legacyModels: readonly ExecutionMenuModel[];
  readonly expanded: boolean;
  readonly hasCurrent: boolean;
  /** True when the sub-provider has no runnable models and reports an unavailableReason (e.g. signed out). */
  readonly signedOut: boolean;
}

/** Models an engine on one computer is too old for. They are no choice until it is updated there. */
export interface ExecutionMenuUpdate {
  readonly key: string;
  readonly environmentId: string;
  readonly engineName: string;
  readonly models: readonly HarnessUpdateRequiredModel[];
  /** "Claude Opus 6 needs Claude Code 2.2.0 or later." */
  readonly words: string;
}

/** Which newer models wait on a newer engine, in one sentence. */
export function updateRequiredWords(
  engineName: string,
  models: readonly HarnessUpdateRequiredModel[],
): string {
  const [first] = models;
  if (models.length === 1 && first)
    return `${first.displayName} needs ${engineName} ${first.minVersion} or later.`;
  return `${models.map((model) => model.displayName).join(", ")} need a newer ${engineName}.`;
}

/** One entry for each engine on each computer, whose accounts all wait on the same update. */
function updatesRequired(
  placements: readonly ThreadPlacementOption[],
  query: string,
): ExecutionMenuUpdate[] {
  const updates = new Map<string, ExecutionMenuUpdate>();
  const showWhere = spansWorkLocations(placements);
  for (const placement of placements) {
    const { driverKind, engineName, environmentId, updateRequiredModels = [] } = placement;
    const key = `${environmentId}/${driverKind}`;
    if (updates.has(key)) continue;
    const models = rankModelPickerSearch(updateRequiredModels, query, (model) => ({
      driverKind,
      name: model.displayName,
      providerDisplayName: engineName,
      slug: model.modelId,
    }));
    if (models.length === 0) continue;
    const words = updateRequiredWords(engineName, models);
    updates.set(key, {
      engineName,
      environmentId,
      key,
      models,
      words: showWhere ? `${placement.whereLabel}: ${words}` : words,
    });
  }
  return [...updates.values()];
}

export interface ExecutionMenuFreshness {
  readonly capturedAt: string | null;
  readonly lastReadyAt: string | null;
  readonly retained: boolean;
  readonly completeness: HarnessCatalogCompleteness;
}

export interface ExecutionMenuInput {
  readonly placements: readonly ThreadPlacementOption[];
  readonly history: readonly ExecutionSelection[];
  /** How much the work may do, which every engine is measured against; none rules nothing out. */
  readonly accessMode?: ThreadAccessMode | undefined;
  /** The choice in force, whether or not it can run right now. */
  readonly selection: ExecutionSelection | null;
  /** The AI being looked at (`driverKind` or `FAVORITES_BROWSER_ID`); null for the one in use, else the first that can run. */
  readonly browsing: string | null;
  /** Optional explicit account ref when inspecting a specific account of the browsed engine. */
  readonly browsingPlacement?: {
    readonly environmentId: string;
    readonly harnessInstanceId: string;
  } | null;
  readonly query?: string;
  readonly favorites?: readonly ModelPreferenceEntry[];
  readonly hiddenModels?: readonly ModelPreferenceEntry[];
  /** When true, expand legacy models (the "Show more" fold). */
  readonly showLegacy?: boolean;
  /**
   * Explicit set of expanded sub-provider IDs for the browsed account.
   * When omitted or null, auto-expands the active sub-provider (or all groups
   * when there are 2 or fewer).
   */
  readonly expandedSubProviderIds?: ReadonlySet<string> | null;
  readonly now?: number;
}

export interface ExecutionMenu {
  /** Usable, sign-in and unavailable AIs in keyboard and display order. */
  readonly engines: readonly ExecutionMenuEngine[];
  readonly browsed: ExecutionMenuEngine | null;
  /** True when the Favorites rail tab is active. */
  readonly browsingFavorites: boolean;
  /** The account whose models are listed. */
  readonly account: ThreadPlacementOption | null;
  /** Every account of the browsed engine (for inline account switching when > 1). */
  readonly engineAccounts: readonly ThreadPlacementOption[];
  /** All non-hidden models of the browsed account (or favorites when browsing Favorites). */
  readonly models: readonly ExecutionMenuModel[];
  /** Non-legacy models outside any sub-provider (or all non-legacy models when flat). */
  readonly ungroupedModels: readonly ExecutionMenuModel[];
  /** Legacy models outside any sub-provider. */
  readonly ungroupedLegacyModels: readonly ExecutionMenuModel[];
  /** Collapsible sub-provider sections (including signed-out sub-providers with login hints). */
  readonly subProviderGroups: readonly ExecutionMenuSubProviderGroup[];
  /** Legacy models outside sub-providers (plus grouped legacy models) folded behind "Show more". */
  readonly legacyModels: readonly ExecutionMenuModel[];
  readonly legacyCount: number;
  /** Models the browsed account lists but cannot run now, each saying why. */
  readonly unavailableModels: readonly ExecutionMenuModel[];
  /** All runnable favorited models across placements, in pinned order. */
  readonly favorites: readonly ExecutionMenuModel[];
  /** Models a newer engine would run: the browsed account's, or while searching every match. */
  readonly updatesRequired: readonly ExecutionMenuUpdate[];
  /** Dynamic "Default (<model>)" alias when declared by the browsed account (e.g. fx, kiro). */
  readonly defaultAlias: ExecutionMenuModel | null;
  /** Freshness and retention status of the browsed account's catalog. */
  readonly freshness: ExecutionMenuFreshness | null;
  /** Flat ordered list of currently visible selectable rows (for virtualization & keyboard nav). */
  readonly visibleItems: readonly ExecutionMenuModel[];
  /** The browsed AI has no account that can run: this one says why, and is the one to fix. */
  readonly blocked: ThreadPlacementOption | null;
  /** Actionable recovery classification for `blocked`, honoring permissions and connection state. */
  readonly blockedRecovery: BlockedPlacementRecovery | null;
  /**
   * True when the browsed ready account reported a provider auth refusal
   * (`reportedSignedOut: true`), so picker and AI Settings stay in sync.
   */
  readonly accountNeedsSignIn: boolean;
  /** The route in force, when it can run. */
  readonly current: ExecutionRoute | null;
  /** The settings of the route in force, while its own account is the one listed (or in search/favorites). */
  readonly settings: readonly ModelSetting[];
  /** Every engine's matching models while searching; null otherwise. */
  readonly results: readonly ExecutionMenuModel[] | null;
}

export function executionMenu(input: ExecutionMenuInput): ExecutionMenu {
  const { history, placements, selection } = input;
  const now = input.now ?? Date.now();
  const favoriteEntries = input.favorites ?? [];
  const hiddenEntries = input.hiddenModels ?? [];
  const showLegacy = input.showLegacy === true;
  const engines = executionEngines(placements);
  const current = findRoute(placements, selection);
  const anchor = selection ? placementForSelection(placements, selection) : null;
  const showWhere = spansWorkLocations(placements);

  const isCurrent = (route: ExecutionRoute) =>
    current !== null &&
    samePlacement(route.placement, current.placement) &&
    sameModel(route.model, current.model);

  const subProviderLabelMap = new Map<string, Map<string, string>>();
  const subProviderLabelFor = (route: ExecutionRoute): string | null => {
    const id = route.model.subProviderId;
    if (!id) return null;
    const pKey = `${route.placement.environmentId}/${route.placement.harnessInstanceId}`;
    let map = subProviderLabelMap.get(pKey);
    if (!map) {
      map = new Map((route.placement.subProviders ?? []).map((sp) => [sp.id, sp.label]));
      subProviderLabelMap.set(pKey, map);
    }
    return map.get(id) ?? id;
  };

  const pickable = ({ model, placement }: ExecutionRoute) => {
    const wanted = input.accessMode;
    const mode = wanted ? engineAccessMode(wanted, placement) : null;
    return {
      accessMode: mode === wanted ? null : mode,
      unavailable:
        model.unavailableReason ??
        (wanted && mode === null ? accessModeConflict(wanted, placement) : null),
    };
  };

  const toRow = (
    route: ExecutionRoute,
    description: string | null,
    overrides?: {
      readonly checked?: boolean;
      readonly name?: string;
      readonly isDefaultAlias?: boolean;
    },
  ): ExecutionMenuModel => ({
    ...pickable(route),
    checked: overrides?.checked ?? isCurrent(route),
    description: [description, freeModelLine(route.model)].filter(Boolean).join(" · ") || null,
    isDefault: route.model.isDefault === true,
    isDefaultAlias: overrides?.isDefaultAlias === true,
    isFavorite: matchesModelPreference(route, favoriteEntries),
    isLegacy: route.model.isLegacy === true,
    isNew: isModelNew(route.model.releasedAt, now),
    key: `${overrides?.isDefaultAlias ? "default-alias:" : ""}${route.placement.environmentId}/${route.placement.harnessInstanceId}/${route.model.providerId}/${route.model.modelId}`,
    name: overrides?.name ?? route.model.displayName,
    route,
    shortName: route.model.shortName ?? null,
    subProviderId: route.model.subProviderId ?? null,
    subProviderLabel: subProviderLabelFor(route),
  });

  const routeOriginDescription = (route: ExecutionRoute): string => {
    const sub = subProviderLabelFor(route);
    return [
      route.placement.engineName,
      sub,
      placementAccountTitle(route.placement) !== route.placement.engineName
        ? placementAccountTitle(route.placement)
        : null,
      showWhere ? route.placement.whereLabel : null,
    ]
      .filter(Boolean)
      .join(" · ");
  };

  // Resolve person-scoped favorites onto live runnable routes in pinned order.
  const favorites: ExecutionMenuModel[] = [];
  const seenFavoriteKeys = new Set<string>();
  for (const fav of favoriteEntries) {
    const matchingEngine = engines.find((e) => e.driverKind === fav.driverKind);
    if (!matchingEngine) continue;
    const preferredAccount = listedAccount(matchingEngine, anchor, history);
    const orderedAccounts = preferredAccount
      ? [
          preferredAccount,
          ...matchingEngine.accounts.filter((a) => !samePlacement(a, preferredAccount)),
        ]
      : matchingEngine.accounts;
    for (const candidatePlacement of orderedAccounts) {
      if (!candidatePlacement.available) continue;
      const model = candidatePlacement.models.find(
        (m) => m.providerId === fav.providerId && m.modelId === fav.modelId,
      );
      if (!model) continue;
      const route: ExecutionRoute = { model, placement: candidatePlacement };
      const row = toRow(route, routeOriginDescription(route));
      if (!seenFavoriteKeys.has(row.key)) {
        seenFavoriteKeys.add(row.key);
        favorites.push(row);
      }
      break;
    }
  }

  const ready: ExecutionMenuEngine[] = [];
  const signIn: ExecutionMenuEngine[] = [];
  const unavailable: ExecutionMenuEngine[] = [];
  for (const engine of engines) {
    const primary = listedAccount(engine, anchor, history);
    const readyAccounts = engine.accounts.filter((a) => a.available);
    const reportedSignedOut =
      readyAccounts.length > 0 && readyAccounts.every((a) => a.reportedSignedOut === true);
    const blockedAccount = engine.status === "ready" ? null : statusAccount(engine);
    const needsSignIn =
      reportedSignedOut || blockedAccount?.availability === "authentication-required";
    const group = needsSignIn ? signIn : engine.status === "ready" ? ready : unavailable;
    group.push({
      ...(group.length === 0 && group !== ready
        ? { heading: group === signIn ? "Sign in to use" : "Unavailable" }
        : {}),
      accentColor: primary?.accentColor ?? null,
      accountCount: engine.accounts.length,
      driverKind: engine.driverKind,
      inUse: engine.driverKind === anchor?.driverKind,
      name: engine.engineName,
      note: blockedAccount ? accountNote(blockedAccount) : reportedSignedOut ? "Sign in" : null,
      readyAccountCount: readyAccounts.length,
      reportedSignedOut,
      status: engine.status,
    });
  }
  const rows = [...ready, ...signIn, ...unavailable];

  const browsingFavorites = input.browsing === FAVORITES_BROWSER_ID && favorites.length > 0;
  const browsedKind = browsingFavorites
    ? null
    : ([input.browsing, anchor?.driverKind].find(
        (kind) => kind != null && engines.some((engine) => engine.driverKind === kind),
      ) ??
      rows[0]?.driverKind ??
      null);
  const engine = browsedKind
    ? (engines.find((candidate) => candidate.driverKind === browsedKind) ?? null)
    : null;
  const explicitAccount =
    engine && input.browsingPlacement
      ? (engine.accounts.find((a) => samePlacement(a, input.browsingPlacement!)) ?? null)
      : null;
  const account = engine ? (explicitAccount ?? listedAccount(engine, anchor, history)) : null;

  const query = input.query?.trim() ?? "";
  const results =
    query === ""
      ? null
      : searchRoutes(placements, query, {
          favorites: favoriteEntries,
          hiddenModels: hiddenEntries,
        }).map((route) => toRow(route, routeOriginDescription(route)));

  // Build the browsed account's model rows (filtering hidden models unless currently selected).
  const allAccountModels: ExecutionMenuModel[] = browsingFavorites
    ? favorites
    : account?.available
      ? account.models
          .filter((model) => {
            const route: ExecutionRoute = { model, placement: account };
            return isCurrent(route) || !matchesModelPreference(route, hiddenEntries);
          })
          .map((model) => toRow({ model, placement: account }, model.description ?? null))
      : [];
  const unavailableModels =
    browsingFavorites || !account?.available
      ? []
      : (account.unavailableModels ?? []).map((model) =>
          toRow({ model, placement: account }, model.description ?? null),
        );

  // Resolve optional defaultAlias row ("Default (<model>)") from the filtered
  // visible models so hiding the underlying non-current default model hides its
  // alias too, and keep `checked: false` on the alias row so only the concrete
  // model row carries the single canonical checkmark across Web and Mobile.
  let defaultAlias: ExecutionMenuModel | null = null;
  if (!browsingFavorites && account?.available && account.defaultAlias) {
    const aliasTargetRow = allAccountModels.find(
      (row) =>
        row.route.model.providerId === account.defaultAlias!.providerId &&
        row.route.model.modelId === account.defaultAlias!.modelId,
    );
    if (aliasTargetRow) {
      defaultAlias = toRow(aliasTargetRow.route, aliasTargetRow.route.model.description ?? null, {
        checked: false,
        isDefaultAlias: true,
        name: account.defaultAlias.label,
      });
    }
  }

  // Sub-provider grouping + legacy fold (disabled in Favorites mode).
  let ungroupedModels: readonly ExecutionMenuModel[] = [];
  let ungroupedLegacyModels: readonly ExecutionMenuModel[] = [];
  let subProviderGroups: readonly ExecutionMenuSubProviderGroup[] = [];
  let legacyModels: readonly ExecutionMenuModel[] = [];

  if (browsingFavorites) {
    ungroupedModels = favorites;
  } else if (account?.available) {
    const grouped = groupModelsBySubProvider(
      allAccountModels,
      account.subProviders ?? [],
      (model) => model.subProviderId,
    );
    const ungroupedSplit = splitLegacyModels(
      grouped.ungrouped,
      (model) => model.isLegacy,
      (model) => model.checked,
    );
    ungroupedModels = ungroupedSplit.active;
    ungroupedLegacyModels = ungroupedSplit.legacy;
    const collectedLegacy: ExecutionMenuModel[] = [...ungroupedSplit.legacy];

    const explicitExpanded = input.expandedSubProviderIds ?? null;
    const totalGroups = grouped.groups.length;
    const firstNonEmptyId = grouped.groups.find((g) => g.models.length > 0)?.subProvider.id ?? null;

    subProviderGroups = grouped.groups.map((group) => {
      const split = splitLegacyModels(
        group.models,
        (model) => model.isLegacy,
        (model) => model.checked,
      );
      collectedLegacy.push(...split.legacy);
      const hasCurrent = group.models.some((m) => m.checked);
      const signedOut = group.models.length === 0 && Boolean(group.subProvider.unavailableReason);
      const expanded =
        explicitExpanded !== null
          ? explicitExpanded.has(group.subProvider.id)
          : totalGroups <= 2 ||
            hasCurrent ||
            (!grouped.groups.some((g) => g.models.some((m) => m.checked)) &&
              group.subProvider.id === firstNonEmptyId);
      return {
        expanded,
        hasCurrent,
        legacyModels: split.legacy,
        models: split.active,
        signedOut,
        subProvider: group.subProvider,
      };
    });
    legacyModels = collectedLegacy;
  }

  // Build flat visible list for virtualization & keyboard navigation.
  const visibleItems: ExecutionMenuModel[] = [];
  if (results !== null) {
    visibleItems.push(...results);
  } else if (browsingFavorites) {
    visibleItems.push(...favorites);
  } else {
    if (defaultAlias) visibleItems.push(defaultAlias);
    visibleItems.push(...ungroupedModels);
    if (showLegacy && ungroupedLegacyModels.length > 0) {
      visibleItems.push(...ungroupedLegacyModels);
    }
    for (const group of subProviderGroups) {
      if (!group.expanded) continue;
      visibleItems.push(...group.models);
      if (showLegacy) visibleItems.push(...group.legacyModels);
    }
  }

  const freshness: ExecutionMenuFreshness | null = account
    ? {
        capturedAt: account.capturedAt ?? null,
        completeness: account.completeness ?? "complete",
        lastReadyAt: account.lastReadyAt ?? null,
        retained: account.retained === true,
      }
    : null;

  const settingsVisible =
    current !== null &&
    selection !== null &&
    (results !== null ||
      browsingFavorites ||
      (account !== null && samePlacement(account, current.placement)));

  const blocked = !browsingFavorites && account && !account.available ? account : null;
  const accountNeedsSignIn =
    !browsingFavorites && account?.available === true && account.reportedSignedOut === true;

  return {
    account,
    accountNeedsSignIn,
    blocked,
    blockedRecovery: blockedPlacementRecovery(blocked),
    browsed: browsedKind
      ? (rows.find((candidate) => candidate.driverKind === browsedKind) ?? null)
      : null,
    browsingFavorites,
    current,
    defaultAlias,
    engineAccounts: engine?.accounts ?? [],
    engines: rows,
    favorites,
    freshness,
    legacyCount: legacyModels.length,
    legacyModels,
    models: allAccountModels,
    results,
    settings: settingsVisible ? modelSettings(current.model, selection.modelSelection.options) : [],
    subProviderGroups,
    unavailableModels,
    ungroupedLegacyModels,
    ungroupedModels,
    updatesRequired:
      query !== ""
        ? updatesRequired(placements, query)
        : browsingFavorites || !account
          ? []
          : updatesRequired([account], ""),
    visibleItems,
  };
}

/** One account of the AI in force, as the conversation's account list shows it. */
export interface ExecutionAccountChoice {
  readonly placement: ThreadPlacementOption;
  readonly title: string;
  /** Its plan, where it runs when that tells it apart, or why it cannot run. */
  readonly detail: string | null;
  /** What is spent of its plan: the session's, the week's and each model's limit. */
  readonly limits: readonly PlanLimit[];
  readonly selected: boolean;
  /** Its plan has run out for this model until it resets. */
  readonly exhausted: boolean;
}

/**
 * The accounts the choice in force could move to: every account of its AI,
 * runnable or not. Two accounts that sign in as the same person are told
 * apart by where they run, or failing that by the names they were given.
 */
export function executionAccounts(
  placements: readonly ThreadPlacementOption[],
  selection: ExecutionSelection | null,
  now: number = Date.now(),
): ExecutionAccountChoice[] {
  const anchor = selection ? placementForSelection(placements, selection) : null;
  if (!anchor || !selection) return [];
  const accounts = placements.filter((placement) => placement.driverKind === anchor.driverKind);
  const model = selection.modelSelection;
  const titles = accounts.map(placementAccountTitle);
  const showWhere = spansWorkLocations(accounts);
  return accounts.map((placement, index) => {
    const title = titles[index] ?? placement.accountName;
    const twins = accounts.filter((_, other) => titles[other] === title);
    const where =
      showWhere || (twins.length > 1 && spansWorkLocations(twins)) ? placement.whereLabel : null;
    const name =
      twins.length > 1 && where === null && placement.accountName !== title
        ? placement.accountName
        : null;
    const exhausted = usageLimitReached(placement, model, now);
    return {
      detail: placement.available
        ? [where, name, placementAccountDetail(placement), exhausted ? "Limit reached" : null]
            .filter(Boolean)
            .join(" · ") || null
        : [where, placement.detail].filter(Boolean).join(" · "),
      exhausted,
      limits:
        placement.source?.quota === "windows"
          ? planLimits(observedAccountConnection(placement.observedConnections), now)
          : [],
      placement,
      selected: samePlacement(placement, anchor),
      title,
    };
  });
}

const availabilityNotes: Readonly<Record<ThreadPlacementOption["availability"], string | null>> = {
  "authentication-required": "Sign in",
  configured: null,
  disabled: "Turned off",
  disconnected: "Offline",
  missing: "Not installed",
  preparing: "Starting",
  "runtime-check": "Checking",
  unavailable: "Unavailable",
};

/** A word or two on why an account can't run, as the pill and the menu say it. */
export function accountNote(
  placement: Pick<ThreadPlacementOption, "availability" | "returning">,
): string | null {
  return placement.returning ?? availabilityNotes[placement.availability] ?? null;
}

/** Use the same account for the group and the note beside the AI. */
function statusAccount(engine: ExecutionEngine) {
  return (
    engine.accounts.find((candidate) => accountStatus(candidate) === engine.status) ??
    engine.accounts[0]
  );
}

/**
 * The account whose models an AI shows: the one in force, else the one last
 * used on it, else its default — the account a model picked here runs on.
 * One that can run beats one that cannot, except the one in force, which
 * stays listed so the reason it cannot run is the thing shown.
 */
function listedAccount(
  engine: ExecutionEngine,
  anchor: ThreadPlacementOption | null,
  history: readonly ExecutionSelection[],
): ThreadPlacementOption | null {
  const find = (ref: { environmentId: string; harnessInstanceId: string } | null | undefined) =>
    ref ? engine.accounts.find((candidate) => samePlacement(candidate, ref)) : undefined;
  const chosen = find(anchor) ?? history.map(find).find((candidate) => candidate?.available);
  if (chosen) return chosen;
  // Match the Home's defaults, while keeping manual retries available.
  const eligible = engine.accounts.filter(automaticallyRunnable);
  const choices = eligible.length
    ? eligible
    : engine.accounts.filter((account) => account.available);
  return (
    choices.find((account) => account.defaultAccount) ?? choices[0] ?? engine.accounts[0] ?? null
  );
}
