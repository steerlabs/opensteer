import { ModelIdSchema, ModelProviderIdSchema, type ModelSelection } from "@opensteer/core";
import { reasoningEffortLabel, type HarnessModelDescriptor } from "@opensteer/harness";

export const claudeEffortOptionId = "effort";
/**
 * The reasoning choice that sends no level. Claude Code lists the levels a
 * model takes but not the one it uses unasked, so leaving the choice to Claude
 * Code is offered as a choice of its own, and it is the default.
 */
export const claudeEngineDefaultEffort = "default";
export const claudeFastModeOptionId = "fast";
export const claudeThinkingOptionId = "thinking";
export const claudeContextOptionId = "context";

/** What one Claude model lets a person choose. */
export interface ClaudeModelTraits {
  readonly efforts?: readonly string[] | undefined;
  readonly fast?: boolean | undefined;
  /** Thinking can be turned off, on a model that takes no effort level. */
  readonly thinking?: boolean | undefined;
  /** The default size, on a model that runs with either 200K or 1M of context. */
  readonly context?: "200k" | "1m" | undefined;
}

function claudeModelOptions(traits: ClaudeModelTraits): HarnessModelDescriptor["options"] {
  return [
    ...(traits.efforts?.length
      ? [
          {
            defaultValue: claudeEngineDefaultEffort,
            id: claudeEffortOptionId,
            label: "Reasoning",
            type: "select" as const,
            values: [
              {
                description: "Claude Code chooses for this model",
                label: "Default",
                value: claudeEngineDefaultEffort,
              },
              ...traits.efforts.map((value) => ({ label: reasoningEffortLabel(value), value })),
            ],
          },
        ]
      : []),
    ...(traits.context
      ? [
          {
            defaultValue: traits.context,
            id: claudeContextOptionId,
            label: "Context",
            type: "select" as const,
            values: [
              { label: "200K context", value: "200k" },
              { label: "1M context", value: "1m" },
            ],
          },
        ]
      : []),
    ...(traits.fast
      ? [
          {
            defaultValue: false,
            id: claudeFastModeOptionId,
            label: "Fast mode",
            type: "toggle" as const,
          },
        ]
      : []),
    ...(traits.thinking
      ? [
          {
            defaultValue: true,
            id: claudeThinkingOptionId,
            label: "Thinking",
            type: "toggle" as const,
          },
        ]
      : []),
  ];
}

/** A Claude model Claude Code runs by its ID whether or not it lists it. */
export function claudeModelDescriptor(
  model: ClaudeModelTraits & { readonly displayName: string; readonly id: string },
): HarnessModelDescriptor {
  return {
    // Every model Claude Code offers reads images; the CLI has never listed
    // one that does not.
    acceptsImages: true,
    displayName: model.displayName,
    isDefault: false,
    modelId: ModelIdSchema.parse(model.id),
    options: claudeModelOptions(model),
    providerId: ModelProviderIdSchema.parse("anthropic"),
  };
}

/** The model name Claude Code is started with. A 1M context is part of that name. */
export function claudeLaunchModel(
  selection: Pick<ModelSelection, "modelId" | "nativeModelId" | "options">,
): string {
  const model = selection.nativeModelId ?? selection.modelId;
  return selection.options[claudeContextOptionId] === "1m" ? `${model}[1m]` : model;
}
