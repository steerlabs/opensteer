import { z } from "zod";
import { EnvironmentIdSchema, HarnessInstanceIdSchema } from "./ids.js";
import {
  DEFAULT_THREAD_ACCESS_MODE,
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

/** A task message keeps its model on the chosen account. The task owns its computer. */
export type TaskMessageModel = Pick<ExecutionSelection, "harnessInstanceId" | "modelSelection">;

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

/**
 * What one person chose last, kept by the Host for that person in this
 * Deployment so every app they open starts from the same place.
 *
 * `history` is most recent first and holds one entry per distinct choice
 * (work location, account, model): the first entry is the selection a new
 * Thread starts from; the first entry naming a model is the account that
 * model lands on when picked; the first entry naming a model on an account
 * carries the option values that model comes back with there. History is a hint about
 * intent. The Home applies allowedModels to every catalog and rechecks
 * the live model before dispatch.
 */
const executionPreferencesShape = {
  allowedModels: AllowedModelsSchema.optional(),
  /** The access mode a new Thread starts in. */
  accessMode: ThreadAccessModeSchema,
  history: z.array(ExecutionSelectionSchema).max(executionHistoryLimit),
} as const;
export const ExecutionPreferencesSchema = z.strictObject(executionPreferencesShape);
export const ExecutionPreferencesViewSchema = z.object({
  ...executionPreferencesShape,
  allowedModels: z
    .array(z.object(AllowedModelsSchema.element.shape))
    .min(1)
    .max(allowedModelLimit)
    .optional(),
  history: z.array(ExecutionSelectionViewSchema).max(executionHistoryLimit),
});
export type ExecutionPreferences = z.infer<typeof ExecutionPreferencesSchema>;

export const emptyExecutionPreferences: ExecutionPreferences = {
  accessMode: DEFAULT_THREAD_ACCESS_MODE,
  history: [],
};

/** An explicit change. Omission keeps a setting and null clears a model restriction. */
export interface ExecutionChoice {
  readonly allowedModels?: AllowedModels | null;
  readonly accessMode?: ThreadAccessMode;
  readonly selection?: ExecutionSelection;
}

export function sameExecutionChoice(left: ExecutionSelection, right: ExecutionSelection): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.harnessInstanceId === right.harnessInstanceId &&
    left.modelSelection.providerId === right.modelSelection.providerId &&
    left.modelSelection.modelId === right.modelSelection.modelId
  );
}

/**
 * The one rule for folding a choice into the preferences: a selection moves to
 * the front of the history, replacing any earlier entry for the same choice so
 * the newest option values win, and the tail is trimmed to the limit. An
 * access mode simply replaces the remembered one.
 */
export function rememberExecutionChoice(
  preferences: ExecutionPreferences,
  choice: ExecutionChoice,
): ExecutionPreferences {
  const history = choice.selection
    ? [
        choice.selection,
        ...preferences.history.filter((entry) => !sameExecutionChoice(entry, choice.selection!)),
      ].slice(0, executionHistoryLimit)
    : preferences.history;
  const allowedModels =
    choice.allowedModels === undefined ? preferences.allowedModels : choice.allowedModels;
  return {
    accessMode: choice.accessMode ?? preferences.accessMode,
    history,
    ...(allowedModels ? { allowedModels } : {}),
  };
}
