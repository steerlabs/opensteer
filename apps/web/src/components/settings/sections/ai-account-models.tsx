import { useRef, useState, type ReactNode } from "react";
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
  type HostClient,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { Icon } from "../../icon.js";
import { providerLabel } from "../../provider-brand.js";
import { outcomeWords, runAction } from "../../use-action.js";

type ReadyCatalog = Extract<
  EnvironmentSummary["harnessCatalogs"][number],
  { readonly status: "ready" }
>;

/** How many models a list shows before it asks; beyond it the list is also searched. */
const listedModels = 10;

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

/** The models one account can run: which are favorites, and which the model picker leaves out. */
export function AccountModels({
  actions,
  catalog,
  client,
  onError,
  placement,
  preferences: saved,
}: {
  readonly actions: ReactNode;
  readonly catalog: ReadyCatalog;
  readonly client: HostClient;
  readonly onError: (message: string) => void;
  readonly placement: ThreadPlacementOption;
  readonly preferences: ExecutionPreferences;
}) {
  const { preferences, remember } = useModelPreferences(client, saved, onError);
  const [query, setQuery] = useState("");
  const [all, setAll] = useState(false);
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

  const searchable = models.length > listedModels;
  const searching = searchable && query.trim() !== "";
  const subProviders = catalog.subProviders ?? [];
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
        subProvider: subProviders.find(({ id }) => id === model.subProviderId)?.label,
      }))
    : [];
  // Superseded models close each group, so a long catalog opens on what is current.
  const currentFirst = (group: readonly HarnessModelDescriptor[]) => {
    const { active, legacy } = splitLegacyModels(group, (model) => model.isLegacy === true);
    return [...active, ...legacy];
  };
  const { groups, ungrouped } = groupModelsBySubProvider(
    models,
    subProviders,
    (model) => model.subProviderId,
  );
  const sections = [
    { key: "", label: null, models: currentFirst(ungrouped) },
    ...groups.map((group) => ({
      key: group.subProvider.id,
      label: group.subProvider.label,
      models: currentFirst(group.models),
    })),
  ].filter((section) => section.models.length > 0);
  let room = all ? models.length : listedModels;
  const shown = sections.flatMap((section) => {
    const visible = section.models.slice(0, room);
    room -= visible.length;
    return visible.length > 0 ? [{ ...section, models: visible }] : [];
  });

  return (
    <section aria-labelledby="ai-detail-models" className="ai-detail__section">
      <header className="ai-detail__section-head">
        <h3 id="ai-detail-models">
          Models <span className="ai-detail__count">{models.length}</span>
        </h3>
        {actions}
      </header>
      {searchable ? (
        <label className="ai-search">
          <Icon name="search" />
          <input
            aria-label="Search models"
            className="text-input"
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search models"
            spellCheck={false}
            type="search"
            value={query}
          />
        </label>
      ) : null}
      <div className="ai-models">
        {searching ? (
          found.length > 0 ? (
            <ul className="ai-models__list">{found.map(row)}</ul>
          ) : (
            <p className="ai-models__empty" role="status">
              No models match “{query.trim()}”.
            </p>
          )
        ) : (
          shown.map((section) => (
            <div className="ai-models__group" key={section.key}>
              {section.label !== null ? <h4>{section.label}</h4> : null}
              <ul aria-label={section.label ?? "Models"} className="ai-models__list">
                {section.models.map(row)}
              </ul>
            </div>
          ))
        )}
        {!searching && searchable ? (
          <button className="ai-models__more" onClick={() => setAll(!all)} type="button">
            {all ? "Show fewer" : `Show all ${models.length}`}
          </button>
        ) : null}
      </div>
    </section>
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
