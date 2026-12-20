import { z } from "zod";
import type { SelectionModelDescriptor } from "./model-candidates.js";
import type { ModelSelection } from "./models.js";
import { storedModelSelection } from "./model-selection.js";

export const modelEffortTiers = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;
export type ModelEffortTier = (typeof modelEffortTiers)[number];
/** How hard a model reasons, in engine-neutral words; "default" lets the engine choose. */
export const ModelEffortSchema = z.enum([...modelEffortTiers, "default"]);
export type ModelEffort = z.infer<typeof ModelEffortSchema>;

const effortOptionIds = new Set(["effort", "thinking", "reasoning", "reasoning_effort"]);

/** The select that sets how hard the model reasons, as engines name it. */
export function modelEffortOption<T extends SelectionModelDescriptor>(
  model: T,
): Extract<T["options"][number], { type: "select" }> | undefined {
  return model.options.find(
    (option): option is Extract<T["options"][number], { type: "select" }> =>
      option.type === "select" && effortOptionIds.has(option.id),
  );
}

/**
 * The selection at that effort on this model, or null when its effort option doesn't list it.
 * A model with no effort option has one effort, so any effort leaves it unchanged.
 */
export function withModelEffort(
  selection: ModelSelection,
  model: SelectionModelDescriptor,
  effort: ModelEffort,
): ModelSelection | null {
  const option = modelEffortOption(model);
  if (!option) return selection;
  const { [option.id]: _previous, ...options } = selection.options;
  if (effort === "default") return { ...selection, options };
  const value = option.values.find(({ value }) => (value === "off" ? "none" : value) === effort);
  if (!value) return null;
  return {
    ...selection,
    options:
      value.value === option.defaultValue ? options : { ...options, [option.id]: value.value },
  };
}

/** This model at the effort, or at the engine's choice when it doesn't offer that effort. */
export function selectionForModelEffort(
  model: SelectionModelDescriptor,
  effort: ModelEffort,
): ModelSelection {
  const selection = { providerId: model.providerId, modelId: model.modelId, options: {} };
  return storedModelSelection(withModelEffort(selection, model, effort) ?? selection, model);
}

/** The effort a model runs at with these complete options, in the engine's own words. */
export function modelEffortLabel(
  model: SelectionModelDescriptor,
  options: ModelSelection["options"],
): string | null {
  const option = modelEffortOption(model);
  const step = option?.values.find(({ value }) => value === options[option.id]);
  return step ? (step.label ?? step.value) : null;
}
