import { useMemo, useRef, useState, type ReactNode } from "react";
import {
  rememberExecutionChoice,
  type ExecutionChoice,
  type ExecutionPreferences,
} from "@opensteer/core";
import type { HarnessModelDescriptor } from "@opensteer/protocol";
import {
  groupModelsBySubProvider,
  isModelNew,
  matchesModelPreference,
  rankModelPickerSearch,
  routePreferenceEntry,
  splitLegacyModels,
  type EnvironmentSummary,
  type HarnessSummary,
  type HostClient,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { useExtraModels } from "@opensteer/client/react";
import { Icon } from "../../icon.js";
import { providerLabel } from "../../provider-brand.js";
import { outcomeWords, runAction } from "../../use-action.js";
import { SettingsError, SettingsRow } from "../primitives.js";

type ReadyCatalog = Extract<
  EnvironmentSummary["harnessCatalogs"][number],
  { readonly status: "ready" }
>;

/** How many models a list shows before it asks. */
const listedModels = 10;
/** How many search matches render before offering to expand the rest. */
const listedSearchModels = 50;
/** Past this many, a list is easier to filter than to read. */
const readModels = 5;

/**
 * Favorites and hidden models, shown as the person just set them. The change
 * stands until the Home's own record arrives, or is taken back when it fails.
 */
function useModelPreferences(
  client: HostClient,
  saved: ExecutionPreferences,
  onError: (message: string) => void,
) {
  const [held, setHeld] = useState<{
    readonly from: ExecutionPreferences;
    readonly value: ExecutionPreferences;
  } | null>(null);
  const latest = useRef(0);
  const preferences = held?.from === saved ? held.value : saved;
  const remember = (choice: Pick<ExecutionChoice, "favorite" | "hiddenModel">) => {
    const turn = ++latest.current;
    setHeld({ from: saved, value: rememberExecutionChoice(preferences, choice) });
    void runAction(client, {
      label: "save this",
      done: "saved",
      happened: "this was saved",
      execute: () => client.rememberExecution(choice),
    }).then((outcome) => {
      if (outcome.kind === "confirmed") return;
      onError(outcomeWords(outcome) ?? "");
      if (turn === latest.current) setHeld(null);
    });
  };
  return { preferences, remember };
}

/** The card an account's models are listed on, or only what can be set for them. */
export function ModelsCard({
  actions,
  children,
  count,
}: {
  readonly actions: ReactNode;
  readonly children?: ReactNode;
  readonly count?: number;
}) {
  return (
    <section aria-labelledby="ai-models-title" className="card ai-models">
      <header className="ai-models__head">
        <h2 id="ai-models-title">
          Models {count === undefined ? null : <span className="ai-models__count">{count}</span>}
        </h2>
        {actions}
      </header>
      {children}
    </section>
  );
}

/** The models one account can run: which are favorites, and which the model picker leaves out. */
export function AccountModels({
  actions,
  catalog,
  client,
  onError,
  onRefresh,
  placement,
  preferences: saved,
  refreshing,
}: {
  readonly actions: ReactNode;
  readonly catalog: ReadyCatalog;
  readonly client: HostClient;
  readonly onError: (message: string) => void;
  /** Asks the account for its models again; null while it can't be asked. */
  readonly onRefresh: (() => void) | null;
  readonly placement: ThreadPlacementOption;
  readonly preferences: ExecutionPreferences;
  readonly refreshing: boolean;
}) {
  const { preferences, remember } = useModelPreferences(client, saved, onError);
  const [query, setQuery] = useState("");
  const [all, setAll] = useState(false);
  const [allFound, setAllFound] = useState(false);
  const { models } = catalog;
  const favorite = (model: HarnessModelDescriptor) =>
    matchesModelPreference({ model, placement }, preferences.favorites);
  const row = (model: HarnessModelDescriptor) => (
    <ModelRow
      favorite={favorite(model)}
      hidden={matchesModelPreference({ model, placement }, preferences.hiddenModels)}
      key={`${model.providerId}/${model.modelId}`}
      model={model}
      onFavorite={(pinned) =>
        remember({ favorite: { entry: routePreferenceEntry({ model, placement }), pinned } })
      }
      onHide={(hidden) =>
        remember({ hiddenModel: { entry: routePreferenceEntry({ model, placement }), hidden } })
      }
    />
  );

  const searching = models.length > readModels && query.trim() !== "";
  const subProviders = catalog.subProviders;
  const subProviderLabels = useMemo(
    () => new Map((subProviders ?? []).map(({ id, label }) => [id, label])),
    [subProviders],
  );
  const found = searching
    ? rankModelPickerSearch(models, query, (model) => ({
        aliases: model.aliases,
        driverKind: placement.driverKind,
        isFavorite: favorite(model),
        labLabel: providerLabel(model.providerId),
        name: model.displayName,
        nativeModelId: model.nativeModelId,
        providerDisplayName: placement.engineName,
        shortName: model.shortName,
        slug: model.modelId,
        subProvider: model.subProviderId ? subProviderLabels.get(model.subProviderId) : undefined,
      }))
    : [];
  const sections = useMemo(() => {
    // Superseded models close each group, so a long catalog opens on what is current.
    const currentFirst = (group: readonly HarnessModelDescriptor[]) => {
      const { active, legacy } = splitLegacyModels(group, (model) => model.isLegacy === true);
      return [...active, ...legacy];
    };
    const { groups, ungrouped } = groupModelsBySubProvider(
      models,
      subProviders ?? [],
      (model) => model.subProviderId,
    );
    return [
      { key: "", label: null, models: currentFirst(ungrouped) },
      ...groups.map((group) => ({
        key: group.subProvider.id,
        label: group.subProvider.label,
        models: currentFirst(group.models),
      })),
    ].filter((section) => section.models.length > 0);
  }, [models, subProviders]);
  const visibleFound =
    allFound || found.length <= listedSearchModels ? found : found.slice(0, listedSearchModels);
  let room = all ? models.length : listedModels;
  const shown = searching
    ? []
    : sections.flatMap((section) => {
        const visible = section.models.slice(0, room);
        room -= visible.length;
        return visible.length > 0 ? [{ ...section, models: visible }] : [];
      });

  return (
    <ModelsCard
      actions={
        <span className="ai-models__actions">
          {models.length > readModels ? (
            <label className="ai-search">
              <Icon name="search" />
              <input
                aria-label="Filter models"
                className="text-input"
                onChange={(event) => {
                  setQuery(event.target.value);
                  setAllFound(false);
                }}
                placeholder="Filter models…"
                spellCheck={false}
                type="search"
                value={query}
              />
            </label>
          ) : null}
          {actions}
          {refreshing ? (
            <span aria-label="Checking models" className="spinner" role="status" />
          ) : onRefresh ? (
            <button
              aria-label="Refresh models"
              className="icon-btn icon-btn--small"
              onClick={onRefresh}
              title="Refresh models"
              type="button"
            >
              <Icon name="reload" />
            </button>
          ) : null}
        </span>
      }
      count={models.length}
    >
      <div className="ai-models__body">
        {searching ? (
          found.length > 0 ? (
            <>
              <ul className="ai-models__list">{visibleFound.map(row)}</ul>
              {found.length > listedSearchModels ? (
                <button
                  className="ai-models__more"
                  onClick={() => setAllFound((open) => !open)}
                  type="button"
                >
                  {allFound ? "Show fewer" : `Show all ${found.length}`}
                </button>
              ) : null}
            </>
          ) : (
            <p className="ai-models__empty" role="status">
              No models match “{query.trim()}”.
            </p>
          )
        ) : (
          shown.map((section) => (
            <div className="ai-models__group" key={section.key}>
              {section.label !== null ? <h3>{section.label}</h3> : null}
              <ul aria-label={section.label ?? "Models"} className="ai-models__list">
                {section.models.map(row)}
              </ul>
            </div>
          ))
        )}
        {!searching && models.length > listedModels ? (
          <button className="ai-models__more" onClick={() => setAll(!all)} type="button">
            {all ? "Show fewer" : `Show all ${models.length}`}
          </button>
        ) : null}
      </div>
    </ModelsCard>
  );
}

/** Models the account runs that its engine does not list. */
export function ExtraModels({
  account,
  client,
}: {
  readonly account: HarnessSummary;
  readonly client: HostClient;
}) {
  const extra = useExtraModels(client, account);
  return (
    <form
      className="card"
      onSubmit={(event) => {
        event.preventDefault();
        if (extra.changed) extra.save();
      }}
    >
      <SettingsRow
        title={extra.title}
        detail={extra.note}
        action={
          <>
            <input
              aria-label={extra.title}
              autoComplete="off"
              className="text-input"
              onChange={(event) => extra.change(event.target.value)}
              placeholder="model-id"
              spellCheck={false}
              value={extra.value}
            />
            <button
              className="btn btn--small"
              disabled={extra.saving || !extra.changed}
              type="submit"
            >
              Save
            </button>
          </>
        }
      />
      <SettingsError message={extra.error} />
    </form>
  );
}

function ModelRow({
  favorite,
  hidden,
  model,
  onFavorite,
  onHide,
}: {
  readonly favorite: boolean;
  readonly hidden: boolean;
  readonly model: HarnessModelDescriptor;
  readonly onFavorite: (pinned: boolean) => void;
  readonly onHide: (hidden: boolean) => void;
}) {
  return (
    <li className={`ai-model${hidden ? " is-hidden" : ""}`}>
      <span className="ai-model__body">
        <span className="ai-model__name" title={model.nativeModelId ?? model.modelId}>
          {model.displayName}
        </span>
        {isModelNew(model.releasedAt) ? <span className="ai-pill ai-pill--new">New</span> : null}
        {model.isLegacy ? <span className="ai-pill">Legacy</span> : null}
        {model.unavailableReason ? (
          <span className="ai-model__note">{model.unavailableReason}</span>
        ) : null}
      </span>
      <button
        aria-label={`Favorite ${model.displayName}`}
        aria-pressed={favorite}
        className="icon-btn icon-btn--small ai-model__star"
        onClick={() => onFavorite(!favorite)}
        title={favorite ? "Remove from favorites" : "Add to favorites"}
        type="button"
      >
        <Icon name="star" />
      </button>
      <button
        aria-label={`Hide ${model.displayName}`}
        aria-pressed={hidden}
        className="icon-btn icon-btn--small eye-toggle"
        onClick={() => onHide(!hidden)}
        title={hidden ? "Show in model picker" : "Hide from model picker"}
        type="button"
      >
        <Icon name="eye" />
      </button>
    </li>
  );
}
