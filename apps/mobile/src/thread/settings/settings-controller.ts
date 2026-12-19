import {
  executionMenu,
  executionAccounts,
  canContinueThreadOnPlacement,
  placementForSelection,
  type ExecutionMenu,
  type ExecutionMenuModel,
  type ExecutionSelection,
  type ExecutionRoute,
  type ThreadPlacementOption,
  type ThreadSummary,
} from "@opensteer/client/host";
import type { ExecutionPreferences } from "@opensteer/core";
import type { ThreadMutationOwner } from "../thread-mutation-gate.js";

/** One account of an AI, as every client names it. */
export interface AccountRef {
  readonly environmentId: string;
  readonly harnessInstanceId: string;
}
export type PickerStep =
  | {
      readonly kind: "engines";
      /** The AI looked at, or `FAVORITES_BROWSER_ID`. */
      readonly driverKind?: string;
      /** Which of that AI's accounts, when it has more than one. */
      readonly account?: AccountRef;
    }
  | { readonly kind: "conversation" };
export type SettingsGuardInput =
  | { readonly canRespond: boolean; readonly kind: "draft" }
  | {
      readonly canRespond: boolean;
      readonly kind: "thread";
      readonly mutationOwner: ThreadMutationOwner | null;
      readonly thread: ThreadSummary;
    };

export function settingsDisabledReason(input: SettingsGuardInput): string | null {
  if (input.kind === "draft") {
    return input.canRespond ? null : "Reconnect to choose thread settings.";
  }
  if (input.thread.status === "archived") return "This thread is archived.";
  if (!input.canRespond) return "Reconnect to change thread settings.";
  switch (input.mutationOwner) {
    case "message":
      return "Wait for your pending message to send before changing thread settings.";
    case "request":
      return "Wait for your response to send before changing thread settings.";
    case "settings":
      return "Updating thread settings…";
    case null:
      break;
  }
  // A reply in progress keeps its settings; a change applies from the next one.
  return null;
}

export interface ModelRow {
  readonly kind: "model";
  readonly key: string;
  readonly route: ExecutionRoute;
  readonly title: string;
  readonly detail: string | null;
  readonly selected: boolean;
  readonly blockedReason: string | null;
  readonly favorite: boolean;
  readonly isNew: boolean;
  /** The engine's own "Default", which follows whatever that is. It cannot be starred. */
  readonly alias: boolean;
}

/**
 * Models listed together: one provider behind the AI under its name, or the ones that stand
 * outside any. Older models wait behind a count.
 */
export interface ModelSection {
  readonly key: string;
  readonly provider: {
    readonly id: string;
    readonly label: string;
    readonly count: number;
    /** Why it has nothing to pick — signed out, or its list couldn't be read. */
    readonly unavailableReason: string | null;
    /** The sign-in that fixes it, where this account offers one. */
    readonly setupMethodId: string | null;
  } | null;
  readonly expanded: boolean;
  readonly rows: readonly ModelRow[];
  readonly older: readonly ModelRow[];
  readonly olderShown: boolean;
}
export interface AccountRow {
  readonly key: string;
  readonly placement: ThreadPlacementOption;
  readonly title: string;
  readonly detail: string | null;
  readonly selected: boolean;
  readonly exhausted: boolean;
  readonly action: {
    readonly kind: "choose-model" | "sign-in" | "refresh" | "blocked";
    readonly reason: string;
  };
}

/** Sign-in where this account offers one; otherwise look again, as Cursor's CLI signs in on the computer. */
export function accountRecovery(placement: ThreadPlacementOption): "sign-in" | "refresh" {
  return placement.availability === "authentication-required" &&
    placement.harnessAuthenticationAllowed &&
    placement.setupAvailable
    ? "sign-in"
    : "refresh";
}

/** What the account being looked at needs, on which computer, and the one step on offer for it. */
export interface AccountRecovery {
  readonly placement: ThreadPlacementOption;
  readonly title: string;
  readonly detail: string;
  /** Null where nothing done here would help: the computer is away, or another person runs it. */
  readonly action: { readonly kind: "refresh" | "sign-in"; readonly label: string } | null;
}

/** A search spans every AI, so what one account needs has no place in it. */
function browsedRecovery(menu: ExecutionMenu): AccountRecovery | null {
  if (menu.results !== null) return null;
  const { account, blocked, blockedRecovery } = menu;
  if (blocked !== null && blockedRecovery !== null) {
    const { computerName, detail, kind, label } = blockedRecovery;
    return {
      action: kind === "info" || label === null ? null : { kind, label },
      detail,
      placement: blocked,
      title: computerName,
    };
  }
  if (account === null || !menu.accountNeedsSignIn) return null;
  return {
    action: !account.harnessAuthenticationAllowed
      ? null
      : account.setupAvailable
        ? { kind: "sign-in", label: "Sign in" }
        : { kind: "refresh", label: "Check again" },
    detail: "Sign in required",
    placement: account,
    title: account.whereLabel,
  };
}

export type ThreadModelPicker = ReturnType<typeof buildThreadModelPicker>;
export interface ThreadModelPickerInput {
  readonly placements: readonly ThreadPlacementOption[];
  readonly preferences: Pick<ExecutionPreferences, "history"> &
    Partial<Pick<ExecutionPreferences, "favorites" | "hiddenModels">>;
  readonly query: string;
  readonly step: PickerStep;
  /** The providers opened by hand; null leaves it to the menu, which opens the one in use. */
  readonly expandedProviders?: ReadonlySet<string> | null;
  /** The sections whose older models are shown. */
  readonly olderShown?: ReadonlySet<string>;
  readonly subject:
    | { readonly kind: "draft"; readonly selection: ExecutionSelection | null }
    | { readonly kind: "thread"; readonly thread: ThreadSummary };
  readonly now?: number;
}

/** The section of the models that stand outside any provider. */
const ungroupedSection = "models";

export function buildThreadModelPicker(input: ThreadModelPickerInput) {
  const { subject, placements } = input;
  const selection =
    subject.kind === "draft"
      ? subject.selection
      : {
          environmentId: subject.thread.environmentId,
          harnessInstanceId: subject.thread.harnessInstanceId,
          modelSelection: subject.thread.modelSelection,
        };
  const browsing = input.step.kind === "engines" ? input.step : null;
  const olderShown = input.olderShown ?? new Set<string>();
  const menu = executionMenu({
    placements,
    selection,
    history: input.preferences.history,
    // A Home from before favorites sends neither list.
    favorites: input.preferences.favorites ?? [],
    hiddenModels: input.preferences.hiddenModels ?? [],
    browsing: browsing?.driverKind ?? null,
    browsingPlacement: browsing?.account ?? null,
    expandedSubProviderIds: input.expandedProviders ?? null,
    query: input.query,
    showLegacy: olderShown.size > 0,
    ...(input.now === undefined ? {} : { now: input.now }),
  });
  const toRow = (row: ExecutionMenuModel): ModelRow => ({
    kind: "model",
    key: row.key,
    route: row.route,
    title: row.name,
    selected: row.checked,
    blockedReason: row.route.model.unavailableReason ?? null,
    favorite: row.isFavorite,
    isNew: row.isNew,
    alias: row.isDefaultAlias,
    detail:
      [
        row.description,
        subject.kind === "thread" &&
        !canContinueThreadOnPlacement(subject.thread, row.route.placement)
          ? "Starts fresh here"
          : null,
      ]
        .filter(Boolean)
        .join(" · ") || null,
  });
  const section = (
    key: string,
    provider: ModelSection["provider"],
    expanded: boolean,
    rows: readonly ExecutionMenuModel[],
    older: readonly ExecutionMenuModel[],
  ): ModelSection => ({
    key,
    provider,
    expanded,
    rows: rows.map(toRow),
    older: older.map(toRow),
    olderShown: olderShown.has(key),
  });
  const grouped = new Set(
    menu.subProviderGroups.flatMap((group) => group.legacyModels.map(({ key }) => key)),
  );
  const sections: readonly ModelSection[] =
    menu.results !== null
      ? [section("results", null, true, menu.results, [])]
      : [
          section(
            ungroupedSection,
            null,
            true,
            [...(menu.defaultAlias ? [menu.defaultAlias] : []), ...menu.ungroupedModels],
            menu.legacyModels.filter(({ key }) => !grouped.has(key)),
          ),
          ...menu.subProviderGroups.map(
            ({ subProvider, models, legacyModels, expanded, signedOut }) =>
              section(
                `provider:${subProvider.id}`,
                {
                  id: subProvider.id,
                  label: subProvider.label,
                  count: models.length + legacyModels.length,
                  unavailableReason: signedOut ? (subProvider.unavailableReason ?? null) : null,
                  setupMethodId:
                    signedOut && menu.account?.harnessAuthenticationAllowed === true
                      ? (subProvider.setupMethodId ?? null)
                      : null,
                },
                expanded && !signedOut,
                models,
                legacyModels,
              ),
          ),
        ].filter(
          ({ provider, rows, older }) => provider !== null || rows.length + older.length > 0,
        );
  const models = sections.flatMap(({ expanded, rows, older, olderShown: shown }) =>
    expanded ? [...rows, ...(shown ? older : [])] : [],
  );
  const accounts: AccountRow[] = executionAccounts(placements, selection).map((row) => ({
    ...row,
    key: `${row.placement.environmentId}/${row.placement.harnessInstanceId}`,
    action: {
      kind: row.placement.available
        ? "choose-model"
        : row.placement.availability === "authentication-required" &&
            row.placement.harnessAuthenticationAllowed
          ? accountRecovery(row.placement)
          : "blocked",
      reason: row.placement.detail,
    },
  }));
  const anchor = selection ? placementForSelection(placements, selection) : null;
  return {
    menu,
    recovery: browsedRecovery(menu),
    /** Every row on show, in order. */
    models,
    sections,
    accounts,
    currentRoute: menu.current,
    options: menu.settings,
    step: input.step,
    unavailableCurrent:
      selection && !menu.current
        ? {
            title:
              subject.kind === "thread"
                ? subject.thread.modelLabel
                : selection.modelSelection.modelId,
            detail: !anchor
              ? "Its AI account is no longer here."
              : !anchor.available
                ? anchor.detail
                : (anchor.models.find(
                    (model) =>
                      model.providerId === selection.modelSelection.providerId &&
                      model.modelId === selection.modelSelection.modelId,
                  )?.unavailableReason ?? `${anchor.accountName} no longer offers this model.`),
          }
        : null,
  };
}
