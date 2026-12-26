import { useMemo } from "react";
import {
  DEFAULT_THREAD_ACCESS_MODE,
  type ExecutionPreferences,
  type ModelSelection,
} from "@opensteer/core";
import {
  accessModeLabel,
  findRoute,
  routeOnAccount,
  selectionForModel,
  selectionForRoute,
  unwrapRpcResult,
  type ExecutionRoute,
  type ExecutionSelection,
  type HostClient,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { AccessModeControl } from "./access-mode-control.js";
import { ComputerPicker, type ComputerPickerOptions } from "./computer-picker.js";
import type { ExecutionAccess } from "./execution-settings.js";
import { optionsSummary } from "@opensteer/client/host";
import { ModelPicker, type ModelPickerActions } from "./model-picker.js";
import type { ReportFailure } from "./use-action.js";

interface ExecutionControlsProps extends ModelPickerActions {
  access?: ExecutionAccess | undefined;
  /**
   * The current choice — picked this visit or remembered by the Host — when it
   * no longer resolves to an available placement. Nothing is applied over it,
   * so the picker keeps naming it and the composer stays blocked.
   */
  blocked?: ExecutionSelection | null;
  computer?: ComputerPickerOptions;
  disabled?: boolean;
  /** See `ModelPicker`'s `markOnly`. */
  markOnly?: boolean;
  onClearContext?: (() => void) | undefined;
  /**
   * Takes a pick: into the draft it is for, or straight to a conversation with no composer. Must
   * handle its own errors; the controls re-render from `selection`.
   */
  onApply: (selection: ExecutionSelection) => Promise<void> | void;
  onAuthenticate?: ((placement: ThreadPlacementOption) => void) | undefined;
  onRefresh?: ((placement: ThreadPlacementOption) => Promise<unknown>) | undefined;
  placements: readonly ThreadPlacementOption[];
  preferences: ExecutionPreferences;
  /** True while the Host realtime connection is connecting or recovering. */
  reconnecting?: boolean | undefined;
  /** False before initial environment/harness/catalog resources have loaded. */
  resourcesLoaded?: boolean | undefined;
  /** True when environment/harness/catalog resource reads failed permanently. */
  resourcesUnreadable?: boolean | undefined;
  /** Local computer environments currently starting up on this device. */
  startingEnvironmentIds?: ReadonlySet<string> | null | undefined;
  /**
   * Nothing is chosen yet and something could be: the first pill is the
   * composer's primary action, "Choose AI", until a choice is made.
   */
  required?: boolean;
  selection: ExecutionSelection | null;
}

/**
 * What the model picker asks of the Host wherever it opens: keeping the
 * person's favorites, and checking a computer's models again. A check made
 * because the menu opened fails quietly, since the models it shows stay and
 * say how old they are; one the person pressed for says what went wrong.
 */
export function useModelPickerActions(
  hostClient: HostClient,
  reportFailure: ReportFailure,
): { readonly [Action in keyof ModelPickerActions]-?: NonNullable<ModelPickerActions[Action]> } {
  return useMemo(
    () => ({
      onRevalidate: async (environmentId, options) => {
        const force = options?.force === true;
        try {
          unwrapRpcResult(
            await hostClient.rpc["harness.catalog.refresh"]({
              environmentId,
              ...(force ? { force } : {}),
            }),
          );
          await hostClient.refresh();
        } catch (error) {
          if (force) reportFailure("refresh the models")(error);
        }
      },
      onToggleFavorite: (entry, pinned) =>
        void hostClient
          .rememberExecution({ favorite: { entry, pinned } })
          .catch(reportFailure("change your favorites")),
    }),
    [hostClient, reportFailure],
  );
}

/**
 * The composer row's execution choice as one control: the engine's mark and,
 * in words, the engine, the model and its reasoning level. Its menu holds the
 * rest — accounts, models, the model's options and the access mode. Access
 * joins it in the footer only when it differs from Full access. An engine that
 * cannot keep the access mode says the one it will use beside its own name.
 */
export function ExecutionControls({
  access,
  blocked = null,
  computer,
  disabled = false,
  markOnly = false,
  onApply,
  onClearContext,
  onAuthenticate,
  onRefresh,
  onRevalidate,
  onToggleFavorite,
  placements,
  preferences,
  reconnecting = false,
  required = false,
  resourcesLoaded = true,
  resourcesUnreadable = false,
  selection,
  startingEnvironmentIds = null,
}: ExecutionControlsProps) {
  const current = findRoute(placements, selection);
  // A choice that cannot run right now — remembered for a draft, or a Thread's
  // own — stays the pill's subject, named and marked, rather than "Choose AI".
  const stuck = blocked ?? (selection !== null && current === null ? selection : null);
  const chooseRoute = (route: ExecutionRoute) =>
    void onApply(selectionForRoute(route, selection, preferences.history));

  const chooseAccount = (placement: ThreadPlacementOption) => {
    const route = routeOnAccount(placement, selection, preferences.history);
    if (route) chooseRoute(route);
  };

  const changeOptions = (options: ModelSelection["options"]) => {
    if (!selection || !current) return;
    return onApply({ ...selection, modelSelection: selectionForModel(current.model, options) });
  };

  const changedMode = access?.kept !== undefined && access.kept !== access.mode;
  // Full access needs no reminder in the footer.
  const accessWorthSeeing =
    access !== undefined && access.mode !== DEFAULT_THREAD_ACCESS_MODE && !changedMode;
  const options = current && selection ? current.model.options : [];
  return (
    <div className="exec-controls">
      <ModelPicker
        onAccount={chooseAccount}
        blocked={stuck}
        disabled={disabled}
        accessMode={access ? (access.kept ?? access.mode) : undefined}
        changedMode={changedMode ? accessModeLabel(access.mode) : null}
        onClearContext={onClearContext}
        favorites={preferences.favorites}
        hiddenModels={preferences.hiddenModels}
        history={preferences.history}
        markOnly={markOnly}
        onAuthenticate={onAuthenticate}
        onRefresh={onRefresh}
        onRevalidate={onRevalidate}
        onToggleFavorite={onToggleFavorite}
        onSelect={chooseRoute}
        placements={placements}
        reconnecting={reconnecting}
        required={required && selection === null && blocked === null}
        resourcesLoaded={resourcesLoaded}
        resourcesUnreadable={resourcesUnreadable}
        selection={selection}
        startingEnvironmentIds={startingEnvironmentIds}
        settings={{
          access: access ?? null,
          current: current
            ? `${current.placement.engineName} · ${current.model.displayName}`
            : null,
          options:
            current && selection && options.length > 0
              ? {
                  model: current.model,
                  onChange: changeOptions,
                  values: selection.modelSelection.options,
                }
              : null,
        }}
        summary={
          current && selection && options.length > 0
            ? optionsSummary(current.model, selection.modelSelection.options)
            : null
        }
      />
      {computer ? (
        <ComputerPicker
          {...computer}
          disabled={disabled}
          startingEnvironmentIds={startingEnvironmentIds}
        />
      ) : null}
      {access && accessWorthSeeing ? (
        <AccessModeControl
          disabled={disabled}
          engine={access.engine}
          mode={access.mode}
          onApply={access.onApply}
          startedByOther={access.startedByOther}
        />
      ) : null}
    </div>
  );
}
