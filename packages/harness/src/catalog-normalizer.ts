import { maxHarnessModelsPerCatalog } from "@opensteer/protocol";
import type {
  HarnessCatalogCompleteness,
  HarnessDefaultModelAlias,
  HarnessModelDescriptor,
  HarnessSubProvider,
  HarnessUpdateRequiredModel,
} from "./types.js";

/** Matches `HarnessInstanceCatalogSchema` protocol bounds. */
export const maxCatalogSubProviders = 64;
export const maxCatalogUpdateRequiredModels = 64;
export const maxCatalogModelAliases = 24;
export const maxCatalogModelAliasLength = 120;
/**
 * Safe byte ceiling for one ready catalog's models + metadata so a single huge
 * aggregator account (e.g. OpenRouter / Vercel AI Gateway) stays under the
 * Runner's 1 MiB WebSocket frame limit and remains usable instead of collapsing
 * into a whole-account error.
 */
export const defaultReadyCatalogMaxBytes = 768 * 1_024;

function clampText(value: string | undefined, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength);
}

function normalizeAliases(aliases: readonly string[] | undefined): readonly string[] | undefined {
  if (!aliases || aliases.length === 0) return undefined;
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of aliases) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > maxCatalogModelAliasLength) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(trimmed);
    if (kept.length >= maxCatalogModelAliases) break;
  }
  return kept.length > 0 ? kept : undefined;
}

function sanitizeSubProvider(subProvider: HarnessSubProvider): HarnessSubProvider | undefined {
  const id = clampText(subProvider.id, 100);
  const label = clampText(subProvider.label, 120);
  if (!id || !label) return undefined;
  const unavailableReason = clampText(subProvider.unavailableReason, 500);
  return {
    id,
    label,
    ...(subProvider.setupMethodId ? { setupMethodId: subProvider.setupMethodId } : {}),
    ...(unavailableReason ? { unavailableReason } : {}),
  };
}

/**
 * Deduplicates and caps `subProviders` at the protocol maximum (64).
 * When an aggregator reports >64 sub-providers, keeps the sub-provider owning
 * the default model first, then the most populated sub-providers (and preserves
 * unavailable sub-providers when capacity allows). Any model whose sub-provider
 * was dropped has its `subProviderId` cleared so it remains runnable as an
 * ungrouped entry instead of failing schema validation or dangling.
 */
export function normalizeSubProviders(
  models: readonly HarnessModelDescriptor[],
  subProviders: readonly HarnessSubProvider[] | undefined,
): {
  readonly models: readonly HarnessModelDescriptor[];
  readonly subProviders: readonly HarnessSubProvider[];
} {
  const deduped: HarnessSubProvider[] = [];
  const seen = new Set<string>();
  for (const entry of subProviders ?? []) {
    const sanitized = sanitizeSubProvider(entry);
    if (!sanitized || seen.has(sanitized.id)) continue;
    seen.add(sanitized.id);
    deduped.push(sanitized);
  }

  let keptSubProviders = deduped;
  if (deduped.length > maxCatalogSubProviders) {
    const counts = new Map<string, number>();
    const hasDefault = new Set<string>();
    for (const model of models) {
      if (!model.subProviderId) continue;
      counts.set(model.subProviderId, (counts.get(model.subProviderId) ?? 0) + 1);
      if (model.isDefault) hasDefault.add(model.subProviderId);
    }
    const ranked = deduped.map((entry, index) => ({
      count: counts.get(entry.id) ?? 0,
      entry,
      hasDefault: hasDefault.has(entry.id),
      index,
    }));
    ranked.sort((left, right) => {
      if (left.hasDefault !== right.hasDefault) return left.hasDefault ? -1 : 1;
      if (left.count !== right.count) return right.count - left.count;
      return left.index - right.index;
    });
    const keptIndices = new Set(ranked.slice(0, maxCatalogSubProviders).map((item) => item.index));
    keptSubProviders = deduped.filter((_, index) => keptIndices.has(index));
  }

  const validIds = new Set(keptSubProviders.map((entry) => entry.id));
  let mutatedModels = false;
  const nextModels = models.map((model) => {
    if (model.subProviderId !== undefined && !validIds.has(model.subProviderId)) {
      mutatedModels = true;
      const { subProviderId: _removed, ...rest } = model;
      return rest;
    }
    return model;
  });

  return {
    models: mutatedModels ? nextModels : models,
    subProviders: keptSubProviders,
  };
}

export function normalizeUpdateRequiredModels(
  entries: readonly HarnessUpdateRequiredModel[] | undefined,
): readonly HarnessUpdateRequiredModel[] {
  if (!entries || entries.length === 0) return [];
  const seen = new Set<string>();
  const kept: HarnessUpdateRequiredModel[] = [];
  for (const entry of entries) {
    const key = `${entry.providerId}/${entry.modelId}`;
    if (seen.has(key)) continue;
    const displayName = clampText(entry.displayName, 120);
    const minVersion = clampText(entry.minVersion, 64);
    const reason = clampText(entry.reason, 500);
    if (!displayName || !minVersion || !reason) continue;
    seen.add(key);
    kept.push({
      displayName,
      minVersion,
      modelId: entry.modelId,
      providerId: entry.providerId,
      reason,
    });
    if (kept.length >= maxCatalogUpdateRequiredModels) break;
  }
  return kept;
}

function sanitizeModelDescriptor(model: HarnessModelDescriptor): HarnessModelDescriptor {
  const aliases = normalizeAliases(model.aliases);
  const displayName = clampText(model.displayName, 120) ?? model.modelId.slice(0, 120);
  const shortName = clampText(model.shortName, 80);
  const description = clampText(model.description, 500);
  const unavailableReason = clampText(model.unavailableReason, 500);
  const subProviderId = clampText(model.subProviderId, 100);
  const {
    aliases: _oldAliases,
    description: _oldDescription,
    shortName: _oldShortName,
    subProviderId: _oldSubProviderId,
    unavailableReason: _oldUnavailableReason,
    ...rest
  } = model;
  return {
    ...rest,
    displayName,
    ...(aliases ? { aliases } : {}),
    ...(description ? { description } : {}),
    ...(shortName ? { shortName } : {}),
    ...(subProviderId ? { subProviderId } : {}),
    ...(unavailableReason ? { unavailableReason } : {}),
  };
}

function modelKey(model: Pick<HarnessModelDescriptor, "providerId" | "modelId">): string {
  return `${model.providerId}/${model.modelId}`;
}

/**
 * Normalizes a ready catalog payload to satisfy every `@opensteer/protocol`
 * structural bound (model count, alias count/length, sub-provider count,
 * update-required count, and frame byte budget). When models must be trimmed
 * to fit protocol bounds or byte budgets, keeps default and non-legacy models
 * first and marks `completeness: "partial"`.
 */
export function normalizeReadyCatalogPayload(input: {
  readonly completeness?: HarnessCatalogCompleteness;
  readonly defaultAlias?: HarnessDefaultModelAlias;
  readonly maxBytes?: number;
  readonly maxModels?: number;
  readonly models: readonly HarnessModelDescriptor[];
  readonly subProviders?: readonly HarnessSubProvider[];
  readonly updateRequiredModels?: readonly HarnessUpdateRequiredModel[];
}): {
  readonly completeness: HarnessCatalogCompleteness;
  readonly defaultAlias?: HarnessDefaultModelAlias;
  readonly models: readonly HarnessModelDescriptor[];
  readonly subProviders: readonly HarnessSubProvider[];
  readonly updateRequiredModels: readonly HarnessUpdateRequiredModel[];
} {
  const maxModels = Math.min(
    input.maxModels ?? maxHarnessModelsPerCatalog,
    maxHarnessModelsPerCatalog,
  );
  const maxBytes = input.maxBytes ?? defaultReadyCatalogMaxBytes;
  let completeness: HarnessCatalogCompleteness = input.completeness ?? "complete";

  // Deduplicate by (providerId, modelId), preferring isDefault if duplicated.
  const deduped: HarnessModelDescriptor[] = [];
  const indexByKey = new Map<string, number>();
  for (const raw of input.models) {
    const model = sanitizeModelDescriptor(raw);
    const key = modelKey(model);
    const existingIndex = indexByKey.get(key);
    if (existingIndex === undefined) {
      indexByKey.set(key, deduped.length);
      deduped.push(model);
    } else if (model.isDefault && !deduped[existingIndex]!.isDefault) {
      deduped[existingIndex] = model;
    }
  }

  let keptModels: HarnessModelDescriptor[] = deduped;
  if (keptModels.length > maxModels) {
    completeness = "partial";
    keptModels = prioritizeModels(keptModels, input.defaultAlias).slice(0, maxModels);
  }

  const updateRequiredModels = normalizeUpdateRequiredModels(input.updateRequiredModels);
  let normalized = normalizeSubProviders(keptModels, input.subProviders);

  // Enforce the safe byte budget so oversized aggregator catalogs degrade
  // gracefully to `completeness: "partial"` instead of turning into a whole-account error.
  const payloadBytes = (
    models: readonly HarnessModelDescriptor[],
    subProviders: readonly HarnessSubProvider[],
  ): number =>
    Buffer.byteLength(
      JSON.stringify({
        defaultAlias: input.defaultAlias,
        models,
        subProviders,
        updateRequiredModels,
      }),
      "utf8",
    );

  if (
    normalized.models.length > 1 &&
    payloadBytes(normalized.models, normalized.subProviders) > maxBytes
  ) {
    completeness = "partial";
    const prioritized = prioritizeModels(normalized.models, input.defaultAlias);
    // Binary search for the largest prefix that fits within `maxBytes`.
    let low = 1;
    let high = prioritized.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const candidate = normalizeSubProviders(prioritized.slice(0, mid), normalized.subProviders);
      if (payloadBytes(candidate.models, candidate.subProviders) <= maxBytes) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    normalized = normalizeSubProviders(prioritized.slice(0, low), normalized.subProviders);
  }

  const keptKeys = new Set(normalized.models.map(modelKey));
  const defaultAlias =
    input.defaultAlias && keptKeys.has(modelKey(input.defaultAlias))
      ? {
          ...input.defaultAlias,
          label:
            clampText(input.defaultAlias.label, 160) ?? input.defaultAlias.modelId.slice(0, 160),
        }
      : undefined;

  return {
    completeness,
    ...(defaultAlias ? { defaultAlias } : {}),
    models: normalized.models,
    subProviders: normalized.subProviders,
    updateRequiredModels,
  };
}

function prioritizeModels(
  models: readonly HarnessModelDescriptor[],
  defaultAlias: HarnessDefaultModelAlias | undefined,
): HarnessModelDescriptor[] {
  const aliasKey = defaultAlias ? modelKey(defaultAlias) : undefined;
  const priority = (model: HarnessModelDescriptor): number => {
    if (model.isDefault || (aliasKey !== undefined && modelKey(model) === aliasKey)) return 0;
    if (!model.isLegacy) return 1;
    return 2;
  };
  return models
    .map((model, index) => ({ index, model, priority: priority(model) }))
    .sort((left, right) => left.priority - right.priority || left.index - right.index)
    .map((entry) => entry.model);
}
