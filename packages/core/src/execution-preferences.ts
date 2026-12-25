import { z } from "zod";
import { isFreeModel } from "./free-models.js";
import { EnvironmentIdSchema, HarnessInstanceIdSchema } from "./ids.js";
import {
  DEFAULT_THREAD_ACCESS_MODE,
  HarnessIdSchema,
  ModelIdSchema,
  ModelProviderIdSchema,
  ModelSelectionSchema,
  ModelSelectionViewSchema,
  ThreadAccessModeSchema,
  type ThreadAccessMode,
} from "./models.js";

/**
 * A complete execution choice: where work runs, which account of which engine
 * runs it, and which model with which options. The account fixes the engine
 * and the source, so nothing about how a Thread would run is left implied.
 */
const executionSelectionShape = {
  environmentId: EnvironmentIdSchema,
  harnessInstanceId: HarnessInstanceIdSchema,
  modelSelection: ModelSelectionSchema,
} as const;
export const ExecutionSelectionSchema = z.strictObject(executionSelectionShape);
export const ExecutionSelectionViewSchema = z.object({
  ...executionSelectionShape,
  modelSelection: ModelSelectionViewSchema,
});
export type ExecutionSelection = z.infer<typeof ExecutionSelectionSchema>;

/** `picked` when the person named the model, not only started a task on what stood there. */
const rememberedShape = { picked: z.literal(true).optional() } as const;
export const RememberedExecutionSchema = ExecutionSelectionSchema.extend(rememberedShape);
export type RememberedExecution = z.infer<typeof RememberedExecutionSchema>;

/** A task message keeps its model on the chosen account. The task owns its computer. */
export const MessageExecutionSchema = ExecutionSelectionSchema.omit({ environmentId: true }).extend(
  {
    accessMode: ThreadAccessModeSchema.optional(),
  },
);
export type MessageExecution = z.infer<typeof MessageExecutionSchema>;
export const MessageExecutionViewSchema = z.object({
  ...MessageExecutionSchema.shape,
  modelSelection: ModelSelectionViewSchema,
});

/**
 * A person-scoped model reference (pinned favorite or hidden model) keyed by
 * engine + canonical `(providerId, modelId)` rather than a single machine, so
 * favorites and hidden models follow the person across every computer and app.
 */
const modelPreferenceEntryShape = {
  driverKind: HarnessIdSchema,
  modelId: ModelIdSchema,
  providerId: ModelProviderIdSchema,
} as const;
export const ModelPreferenceEntrySchema = z.strictObject(modelPreferenceEntryShape);
export const ModelPreferenceEntryViewSchema = z.object(modelPreferenceEntryShape);
export type ModelPreferenceEntry = z.infer<typeof ModelPreferenceEntrySchema>;

/** The model new tasks start on, on whichever computer has an account of its engine. */
export const ModelDefaultSchema = z.strictObject({
  driverKind: HarnessIdSchema,
  modelSelection: ModelSelectionSchema,
});
export const ModelDefaultViewSchema = z.object({
  driverKind: HarnessIdSchema,
  modelSelection: ModelSelectionViewSchema,
});
export type ModelDefault = z.infer<typeof ModelDefaultSchema>;

/** A provider entry includes its future models. A model entry names the canonical pair. */
const allowedModelLimit = 500;
export const AllowedModelsSchema = z
  .array(
    z.strictObject({
      providerId: ModelSelectionSchema.shape.providerId,
      modelId: ModelSelectionSchema.shape.modelId.optional(),
    }),
  )
  .min(1)
  .max(allowedModelLimit);
export type AllowedModels = z.infer<typeof AllowedModelsSchema>;

function allowsModel(
  allowed: AllowedModels,
  model: { providerId: string; modelId?: string | undefined },
) {
  return allowed.some(
    (rule) =>
      rule.providerId === model.providerId &&
      (rule.modelId === undefined || rule.modelId === model.modelId),
  );
}

export function modelAccessCovers(current: AllowedModels | undefined, next: AllowedModels | null) {
  return !current || (next !== null && next.every((want) => allowsModel(current, want)));
}

export function modelAccessReason(
  allowed: AllowedModels | undefined,
  model: { providerId: string; modelId: string },
) {
  return !allowed || allowsModel(allowed, model)
    ? undefined
    : "This model is disabled in AI settings.";
}

/** Project onto a copy. Runner catalogs stay intact so lifting a limit needs no reinspection. */
export function applyModelAccess<
  T extends {
    models: readonly {
      providerId: string;
      modelId: string;
      unavailableReason?: string | undefined;
    }[];
  },
>(catalog: T, allowed: AllowedModels | undefined): T {
  if (!allowed) return catalog;
  return {
    ...catalog,
    models: catalog.models.map((model) => {
      const unavailableReason = modelAccessReason(allowed, model);
      return !unavailableReason || model.unavailableReason
        ? model
        : { ...model, unavailableReason };
    }),
  };
}

/** How many distinct execution choices a person's history keeps. */
export const executionHistoryLimit = 64;
/** Maximum pinned favorite models per person. */
export const executionFavoritesLimit = 128;
/** Maximum hidden models per person. */
export const executionHiddenModelsLimit = 512;

/**
 * What one person chose last, kept by the Host for that person in this
 * Deployment so every app they open starts from the same place.
 *
 * `history` is most recent first and holds one entry per distinct choice
 * (work location, account, model): the first entry is the selection a new
 * Thread starts from without a `defaultModel`; the first entry naming a model is the account that
 * model lands on when picked; the first entry naming a model on an account
 * carries the option values that model comes back with there. A free model nobody `picked` says
 * only which computer was used (`chosenOn`). History is a hint about
 * intent. The Home applies allowedModels to every catalog and rechecks
 * the live model before dispatch.
 */
const executionPreferencesShape = {
  allowedModels: AllowedModelsSchema.optional(),
  /** The access mode a new Thread starts in. */
  accessMode: ThreadAccessModeSchema,
  /** Absent, a new task starts on the newest choice in `history`. */
  defaultModel: ModelDefaultSchema.optional(),
  favorites: z.array(ModelPreferenceEntrySchema).max(executionFavoritesLimit).default([]),
  hiddenModels: z.array(ModelPreferenceEntrySchema).max(executionHiddenModelsLimit).default([]),
  history: z.array(RememberedExecutionSchema).max(executionHistoryLimit),
} as const;
export const ExecutionPreferencesSchema = z.strictObject(executionPreferencesShape);
export const ExecutionPreferencesViewSchema = z.object({
  ...executionPreferencesShape,
  allowedModels: z
    .array(z.object(AllowedModelsSchema.element.shape))
    .min(1)
    .max(allowedModelLimit)
    .optional(),
  defaultModel: ModelDefaultViewSchema.optional(),
  favorites: z.array(ModelPreferenceEntryViewSchema).max(executionFavoritesLimit).default([]),
  hiddenModels: z.array(ModelPreferenceEntryViewSchema).max(executionHiddenModelsLimit).default([]),
  history: z.array(ExecutionSelectionViewSchema.extend(rememberedShape)).max(executionHistoryLimit),
});
export type ExecutionPreferences = z.infer<typeof ExecutionPreferencesSchema>;

export const emptyExecutionPreferences: ExecutionPreferences = {
  accessMode: DEFAULT_THREAD_ACCESS_MODE,
  favorites: [],
  hiddenModels: [],
  history: [],
};

/** An explicit change. Omission keeps a setting; null clears a model restriction or default. */
export interface ExecutionChoice {
  readonly allowedModels?: AllowedModels | null;
  readonly defaultModel?: ModelDefault | null;
  readonly accessMode?: ThreadAccessMode;
  readonly favorite?: { readonly entry: ModelPreferenceEntry; readonly pinned: boolean };
  readonly hiddenModel?: { readonly entry: ModelPreferenceEntry; readonly hidden: boolean };
  readonly selection?: ExecutionSelection;
  /** The person named `selection`'s model. Absent, a task only started on it. */
  readonly picked?: boolean | undefined;
}

interface NamedExecution {
  readonly environmentId: string;
  readonly harnessInstanceId: string;
  readonly modelSelection: { readonly modelId: string; readonly providerId: string };
  readonly picked?: boolean | undefined;
}

/**
 * Whether what is kept is the person's choice. Opensteer starts a first task on a free model by
 * itself, so one nobody picked is none: their own AI account takes over once they add it.
 */
export function isPersonsChoice(entry: NamedExecution): boolean {
  return entry.picked === true || !isFreeModel(entry.modelSelection);
}

/** What the person chose on a computer, newest first. */
export function chosenOn<T extends NamedExecution>(
  history: readonly T[],
  environmentId: string,
): T[] {
  return history.filter((entry) => entry.environmentId === environmentId && isPersonsChoice(entry));
}

export function sameExecutionChoice(left: NamedExecution, right: NamedExecution): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.harnessInstanceId === right.harnessInstanceId &&
    left.modelSelection.providerId === right.modelSelection.providerId &&
    left.modelSelection.modelId === right.modelSelection.modelId
  );
}

export function sameModelPreferenceEntry(
  left: Pick<ModelPreferenceEntry, "driverKind" | "providerId" | "modelId">,
  right: Pick<ModelPreferenceEntry, "driverKind" | "providerId" | "modelId">,
): boolean {
  return (
    left.driverKind === right.driverKind &&
    left.providerId === right.providerId &&
    left.modelId === right.modelId
  );
}

export function isModelFavorite(
  preferences: Pick<ExecutionPreferences, "favorites">,
  target: Pick<ModelPreferenceEntry, "driverKind" | "providerId" | "modelId">,
): boolean {
  return preferences.favorites.some((entry) => sameModelPreferenceEntry(entry, target));
}

export function isModelHidden(
  preferences: Pick<ExecutionPreferences, "hiddenModels">,
  target: Pick<ModelPreferenceEntry, "driverKind" | "providerId" | "modelId">,
): boolean {
  return preferences.hiddenModels.some((entry) => sameModelPreferenceEntry(entry, target));
}

/**
 * The one rule for folding a choice into the preferences: a selection moves to
 * the front of the history, replacing any earlier entry for the same choice so
 * the newest option values win, and the tail is trimmed to the limit. Favorites
 * and hidden models toggle cleanly (pinning a model unhides it, hiding unpins).
 */
export function rememberExecutionChoice(
  preferences: ExecutionPreferences,
  choice: ExecutionChoice,
): ExecutionPreferences {
  const { selection } = choice;
  let history = preferences.history;
  if (selection) {
    const others = history.filter((entry) => !sameExecutionChoice(entry, selection));
    const picked =
      choice.picked ||
      history.some((entry) => entry.picked && sameExecutionChoice(entry, selection));
    history = [{ ...selection, ...(picked ? { picked: true as const } : {}) }, ...others].slice(
      0,
      executionHistoryLimit,
    );
  }
  const allowedModels =
    choice.allowedModels === undefined ? preferences.allowedModels : choice.allowedModels;
  const defaultModel =
    choice.defaultModel === undefined ? preferences.defaultModel : choice.defaultModel;
  let favorites = preferences.favorites;
  let hiddenModels = preferences.hiddenModels;
  if (choice.favorite) {
    const { entry, pinned } = choice.favorite;
    favorites = pinned
      ? [entry, ...favorites.filter((item) => !sameModelPreferenceEntry(item, entry))].slice(
          0,
          executionFavoritesLimit,
        )
      : favorites.filter((item) => !sameModelPreferenceEntry(item, entry));
    if (pinned) {
      hiddenModels = hiddenModels.filter((item) => !sameModelPreferenceEntry(item, entry));
    }
  }
  if (choice.hiddenModel) {
    const { entry, hidden } = choice.hiddenModel;
    hiddenModels = hidden
      ? [entry, ...hiddenModels.filter((item) => !sameModelPreferenceEntry(item, entry))].slice(
          0,
          executionHiddenModelsLimit,
        )
      : hiddenModels.filter((item) => !sameModelPreferenceEntry(item, entry));
    if (hidden) {
      favorites = favorites.filter((item) => !sameModelPreferenceEntry(item, entry));
    }
  }
  return {
    accessMode: choice.accessMode ?? preferences.accessMode,
    favorites,
    hiddenModels,
    history,
    ...(allowedModels ? { allowedModels } : {}),
    ...(defaultModel ? { defaultModel } : {}),
  };
}
