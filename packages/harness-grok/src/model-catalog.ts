import { ModelIdSchema, ModelProviderIdSchema } from "@opensteer/core";
import type { HarnessModelDescriptor } from "@opensteer/harness";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";

const EffortSchema = z.looseObject({
  default: z.boolean().optional(),
  description: z.string().optional(),
  id: z.string(),
  label: z.string().optional(),
  value: z.string().optional(),
});

const ModelSchema = z.looseObject({
  description: z.string().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  modelId: z.string(),
  name: z.string().optional(),
  _meta: z
    .looseObject({
      acceptsImages: z.boolean().optional(),
      maxOutputTokens: z.number().int().positive().optional(),
      reasoningEffort: z.string().optional(),
      reasoningEfforts: z.array(EffortSchema).optional(),
      supportsReasoningEffort: z.boolean().optional(),
      totalContextTokens: z.number().int().positive().optional(),
    })
    .optional(),
});

const ModelStateSchema = z.looseObject({
  availableModels: z.array(ModelSchema),
  currentModelId: z.string().optional(),
});

export function grokModelsFromInitializeMetadata(
  metadata: Readonly<Record<string, unknown>>,
): readonly HarnessModelDescriptor[] {
  const parsed = ModelStateSchema.safeParse(metadata.modelState);
  if (!parsed.success) return [];
  const providerId = ModelProviderIdSchema.parse("xai");
  return parsed.data.availableModels.flatMap((model) => {
    if (isBuildAlias(model.modelId)) return [];
    const modelId = ModelIdSchema.safeParse(model.modelId);
    if (!modelId.success) return [];
    const efforts = (model._meta?.reasoningEfforts ?? []).map((effort) => ({
      ...(effort.description ? { description: effort.description } : {}),
      label: effort.label ?? effort.id,
      value: effort.value ?? effort.id,
    }));
    const defaultEffort =
      model._meta?.reasoningEfforts?.find((effort) => effort.default)?.value ??
      model._meta?.reasoningEffort;
    const maxOutputTokens = model._meta?.maxOutputTokens ?? model.maxOutputTokens;
    return [
      {
        acceptsImages: model._meta?.acceptsImages ?? true,
        ...(model._meta?.totalContextTokens
          ? { contextWindow: model._meta.totalContextTokens }
          : {}),
        ...(model.description ? { description: model.description } : {}),
        displayName: model.name ?? model.modelId,
        isDefault: model.modelId === parsed.data.currentModelId,
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        modelId: modelId.data,
        options:
          efforts.length > 0
            ? [
                {
                  ...(defaultEffort ? { defaultValue: defaultEffort } : {}),
                  id: "effort",
                  label: "Effort",
                  type: "select" as const,
                  values: efforts,
                },
              ]
            : [],
        providerId,
      },
    ];
  });
}

export function parseGrokModelsOutput(output: string): readonly HarnessModelDescriptor[] {
  const cleaned = stripVTControlCharacters(output);
  const defaultModel = /^Default model:\s*(\S+)/imu.exec(cleaned)?.[1];
  const ids = [...cleaned.matchAll(/^\s*(?:\*|-)\s+(\S+)(?:\s+\(default\))?\s*$/gmu)].map(
    (match) => match[1]!,
  );
  const providerId = ModelProviderIdSchema.parse("xai");
  return [...new Set(ids)].flatMap((candidate) => {
    const modelId = ModelIdSchema.safeParse(candidate);
    if (isBuildAlias(candidate) || !modelId.success) return [];
    return [
      {
        displayName: candidate,
        isDefault: candidate === defaultModel,
        modelId: modelId.data,
        options: [],
        providerId,
      },
    ];
  });
}

/**
 * Merges Grok's ACP `initialize` catalog (rich metadata: `acceptsImages`,
 * `contextWindow`, `maxOutputTokens`, `description`, `effort` options) with
 * the `grok models` CLI listing by `modelId` so extra models from the CLI never
 * discard capabilities reported by `initialize`.
 */
export function completeGrokModelCatalog(
  initialized: readonly HarnessModelDescriptor[],
  listed: readonly HarnessModelDescriptor[],
): readonly HarnessModelDescriptor[] {
  if (initialized.length === 0) return listed;
  if (listed.length === 0) return initialized;
  const listedById = new Map(listed.map((model) => [model.modelId, model]));
  const initializedIds = new Set(initialized.map((model) => model.modelId));
  const initializedHasDefault = initialized.some((model) => model.isDefault);
  const merged: HarnessModelDescriptor[] = initialized.map((model) => {
    const match = listedById.get(model.modelId);
    return match ? mergeModelDescriptor(model, match, initializedHasDefault) : model;
  });
  for (const model of listed) {
    if (initializedIds.has(model.modelId)) continue;
    merged.push(initializedHasDefault && model.isDefault ? { ...model, isDefault: false } : model);
  }
  return merged;
}

function mergeModelDescriptor(
  initialized: HarnessModelDescriptor,
  listed: HarnessModelDescriptor,
  initializedHasDefault: boolean,
): HarnessModelDescriptor {
  const acceptsImages = initialized.acceptsImages ?? listed.acceptsImages;
  const contextWindow = initialized.contextWindow ?? listed.contextWindow;
  const description = initialized.description ?? listed.description;
  const maxOutputTokens = initialized.maxOutputTokens ?? listed.maxOutputTokens;
  const options = mergeModelOptions(initialized.options, listed.options);
  return {
    ...listed,
    ...initialized,
    ...(acceptsImages !== undefined ? { acceptsImages } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    displayName: initialized.displayName || listed.displayName,
    isDefault: initializedHasDefault ? initialized.isDefault : listed.isDefault,
    options,
  };
}

function mergeModelOptions(
  initialized: readonly HarnessModelDescriptor["options"][number][],
  listed: readonly HarnessModelDescriptor["options"][number][],
): readonly HarnessModelDescriptor["options"][number][] {
  if (listed.length === 0) return initialized;
  if (initialized.length === 0) return listed;
  const seen = new Set(initialized.map((option) => option.id));
  return [...initialized, ...listed.filter((option) => !seen.has(option.id))];
}

function isBuildAlias(modelId: string): boolean {
  return modelId === "grok-build" || modelId.startsWith("grok-build-");
}
