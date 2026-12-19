import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { harnessDriverLabel, ModelIdSchema, ModelProviderIdSchema } from "@opensteer/core";
import {
  meetsMinimumVersion,
  type HarnessInstanceDefinition,
  type HarnessModelDescriptor,
  type HarnessUpdateRequiredModel,
} from "@opensteer/harness";
import { readBoundedJson } from "@opensteer/shared/boundedJson";
import { ensurePrivateDirectory } from "@opensteer/shared/privateFiles";
import {
  modelMetadataPath,
  modelMetadataSchema,
  type MetadataProvider,
  type ModelMetadata,
  type ModelMetadataRow,
} from "./model-metadata.js";
import bundled from "./provider-models.json" with { type: "json" };

const url = `https://raw.githubusercontent.com/steerlabs/opensteer/main/${modelMetadataPath}`;
const hour = 60 * 60_000;
const minimumInterval = 5 * 60_000;
const maxUpdateRequiredModels = 64;

const supportedMetadataProviders = new Set<MetadataProvider>([
  "codex",
  "claude",
  "antigravity",
  "grok",
  "muse",
  "kiro",
  "cursor",
]);

function metadataProviderFor(kind: string): MetadataProvider | undefined {
  return supportedMetadataProviders.has(kind as MetadataProvider)
    ? (kind as MetadataProvider)
    : undefined;
}

export interface AnnotatedCatalogModels {
  readonly models: readonly HarnessModelDescriptor[];
  readonly updateRequiredModels: readonly HarnessUpdateRequiredModel[];
}

function mergeAliases(
  existing: readonly string[] | undefined,
  fromManifest: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!existing?.length && !fromManifest?.length) return undefined;
  const merged = [...new Set([...(existing ?? []), ...(fromManifest ?? [])])].slice(0, 24);
  return merged.length > 0 ? merged : undefined;
}

/**
 * Advisory presentation & version-requirement metadata for AI engines.
 * Never blocks provider discovery on a network request and never alters
 * routing IDs, capabilities, or execution options.
 */
export class ProviderModels {
  #data: ModelMetadata = modelMetadataSchema.parse(bundled);
  readonly #directory: string;
  readonly #file: string;
  readonly #request: typeof fetch;
  #lastCheck = 0;
  #retry = false;
  #pending: Promise<boolean> | undefined;

  private constructor(directory: string, request: typeof fetch) {
    this.#directory = directory;
    this.#file = join(directory, "provider-models.json");
    this.#request = request;
  }

  static async open(directory: string, request: typeof fetch = fetch) {
    const models = new ProviderModels(directory, request);
    try {
      const disk = modelMetadataSchema.parse(JSON.parse(await readFile(models.#file, "utf8")));
      if (models.#newer(disk)) models.#data = disk;
    } catch {
      // First run, missing or invalid cache. Always have a bundled copy.
    }
    return models;
  }

  #newer(candidate: ModelMetadata) {
    return (
      Date.parse(candidate.updatedAt) > Date.parse(this.#data.updatedAt) &&
      Date.parse(candidate.updatedAt) <= Date.now() + minimumInterval
    );
  }

  #rowsFor(provider: MetadataProvider): readonly ModelMetadataRow[] {
    return this.#data.providers[provider] ?? [];
  }

  refresh(signal: AbortSignal, onDemand = false): Promise<boolean> {
    // Only the request that starts a refresh should invalidate the active catalogs.
    if (this.#pending) return this.#pending.then(() => false);
    const elapsed = Date.now() - this.#lastCheck;
    if (elapsed >= 0 && elapsed < (onDemand || this.#retry ? minimumInterval : hour))
      return Promise.resolve(false);
    this.#lastCheck = Date.now();
    this.#pending = this.#fetch(signal)
      .catch(() => {
        this.#retry = true;
        return false;
      })
      .finally(() => {
        this.#pending = undefined;
      });
    return this.#pending;
  }

  async #fetch(lifetime: AbortSignal) {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(10_000)]);
    const response = await this.#request(url, { signal, redirect: "error" });
    if (!response.ok) throw new Error("Model metadata unavailable");
    const data = modelMetadataSchema.parse(
      await readBoundedJson(response, { signal, maximumBytes: 256 * 1024 }),
    );
    this.#retry = false;
    if (!this.#newer(data)) return false;
    await ensurePrivateDirectory(this.#directory);
    const temporary = this.#file + "." + randomUUID();
    try {
      await writeFile(temporary, JSON.stringify(data), { flag: "wx", mode: 0o600 });
      signal.throwIfAborted();
      await rename(temporary, this.#file);
      this.#data = data;
      return true;
    } finally {
      await rm(temporary, { force: true });
    }
  }

  updateHint(kind: string, version: string) {
    const provider = metadataProviderFor(kind);
    if (!provider) return undefined;
    const model = this.#rowsFor(provider).find(
      (m) => !m.legacy && m.minVersion && !meetsMinimumVersion(version, m.minVersion),
    );
    return model
      ? `${model.name} requires ${harnessDriverLabel(provider)} ${model.minVersion} or later.`
      : undefined;
  }

  /**
   * Enriches live models with presentation metadata (`displayName`, `shortName`,
   * `isLegacy`, `releasedAt`, `aliases`) and reports missing newer models
   * separately in `updateRequiredModels` without ever injecting unrunnable rows
   * into `models[]`.
   */
  annotate(
    definition: Pick<HarnessInstanceDefinition, "driverKind" | "sourceId">,
    models: readonly HarnessModelDescriptor[],
    version: string | undefined,
    bundledRuntime: boolean,
    existingUpdateRequired: readonly HarnessUpdateRequiredModel[] = [],
  ): AnnotatedCatalogModels {
    const kind = metadataProviderFor(definition.driverKind);
    const rows = kind ? this.#rowsFor(kind) : [];
    const firstParty =
      kind === "codex"
        ? definition.sourceId === "openai"
        : kind === "claude"
          ? definition.sourceId === "anthropic"
          : true;

    if (!kind || rows.length === 0 || !firstParty) {
      return { models, updateRequiredModels: existingUpdateRequired };
    }

    const matchedIds = new Set<string>();
    const annotatedModels = models.map((model): HarnessModelDescriptor => {
      const row =
        rows.find((candidate) => model.modelId === candidate.id) ??
        rows.find((candidate) => candidate.aliases?.includes(model.modelId));
      if (!row) return model;
      matchedIds.add(row.id);

      const displayName = model.displayName === model.modelId ? row.name : model.displayName;
      const shortName = model.shortName ?? row.shortName;
      const isLegacy = model.isLegacy ?? (row.legacy ? true : undefined);
      const releasedAt = model.releasedAt ?? row.releasedAt;
      const aliases = mergeAliases(model.aliases, row.aliases);

      if (
        displayName === model.displayName &&
        shortName === model.shortName &&
        isLegacy === model.isLegacy &&
        releasedAt === model.releasedAt &&
        aliases === model.aliases
      ) {
        return model;
      }
      return {
        ...model,
        displayName,
        ...(shortName !== undefined ? { shortName } : {}),
        ...(isLegacy !== undefined ? { isLegacy } : {}),
        ...(releasedAt !== undefined ? { releasedAt } : {}),
        ...(aliases !== undefined ? { aliases } : {}),
      };
    });

    const updateRequiredModels: HarnessUpdateRequiredModel[] = [...existingUpdateRequired];
    if (!version || kind === "antigravity" || annotatedModels.length === 0) {
      return { models: annotatedModels, updateRequiredModels };
    }

    const providerId = ModelProviderIdSchema.parse(definition.sourceId);
    const engineLabel = harnessDriverLabel(kind);
    const seenUpdateIds = new Set(
      updateRequiredModels.map((entry) => `${entry.providerId}/${entry.modelId}`),
    );

    for (const row of rows) {
      if (
        matchedIds.has(row.id) ||
        row.legacy ||
        !row.minVersion ||
        meetsMinimumVersion(version, row.minVersion) ||
        updateRequiredModels.length >= maxUpdateRequiredModels
      ) {
        continue;
      }
      const key = `${providerId}/${row.id}`;
      if (seenUpdateIds.has(key)) continue;
      seenUpdateIds.add(key);
      updateRequiredModels.push({
        displayName: row.name,
        minVersion: row.minVersion,
        modelId: ModelIdSchema.parse(row.id),
        providerId,
        reason: `Requires ${engineLabel} ${row.minVersion} or later. Update ${bundledRuntime ? "Opensteer" : engineLabel} on this computer.`,
      });
    }

    return { models: annotatedModels, updateRequiredModels };
  }
}
