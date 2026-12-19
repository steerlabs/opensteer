import type { HarnessSubProvider } from "@opensteer/protocol";

export interface SubProviderGroup<Model> {
  readonly subProvider: HarnessSubProvider;
  readonly models: readonly Model[];
}

/**
 * Splits a provider's models into those outside any declared sub-provider
 * (e.g. a top-level "Default" row) and one group per declared sub-provider
 * keyed by stable `subProvider.id` in the provider's order. A signed-out
 * sub-provider keeps its group with `models: []` so its login hint stays
 * visible in the picker.
 */
export function groupModelsBySubProvider<Model>(
  models: readonly Model[],
  subProviders: readonly HarnessSubProvider[],
  subProviderIdOf: (model: Model) => string | null | undefined,
): {
  readonly ungrouped: readonly Model[];
  readonly groups: readonly SubProviderGroup<Model>[];
} {
  if (subProviders.length === 0) {
    return { groups: [], ungrouped: models };
  }
  const byId = new Map<string, Model[]>();
  for (const subProvider of subProviders) {
    byId.set(subProvider.id, []);
  }
  const ungrouped: Model[] = [];
  for (const model of models) {
    const id = subProviderIdOf(model);
    const bucket = id ? byId.get(id) : undefined;
    if (bucket) {
      bucket.push(model);
    } else {
      ungrouped.push(model);
    }
  }
  return {
    groups: subProviders.map((subProvider) => ({
      models: byId.get(subProvider.id) ?? [],
      subProvider,
    })),
    ungrouped,
  };
}

/**
 * Separates current models from legacy models behind the "Show more" fold.
 * Never folds away a model marked as pinned (e.g. the active model or a
 * favorite when viewing Favorites).
 */
export function splitLegacyModels<Model>(
  models: readonly Model[],
  isLegacy: (model: Model) => boolean,
  keepVisible?: (model: Model) => boolean,
): {
  readonly active: readonly Model[];
  readonly legacy: readonly Model[];
} {
  const active: Model[] = [];
  const legacy: Model[] = [];
  for (const model of models) {
    if (isLegacy(model) && !keepVisible?.(model)) {
      legacy.push(model);
    } else {
      active.push(model);
    }
  }
  return { active, legacy };
}
