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
  modelDataBranch,
  modelDataFile,
  modelMetadataSchema,
  type MetadataProvider,
  type ModelMetadata,
  type ModelMetadataRow,
} from "./model-metadata.js";
import bundled from "./provider-models.json" with { type: "json" };

const url = `https://raw.githubusercontent.com/steerlabs/opensteer/${modelDataBranch}/${modelDataFile}`;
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

export interface CatalogModels {
  readonly models: readonly HarnessModelDescriptor[];
  readonly updateRequiredModels: readonly HarnessUpdateRequiredModel[];
}

function supports(row: ModelMetadataRow, version: string | undefined): boolean {
  if (!row.minVersion && !row.maxVersionExclusive) return true;
  return (
    version !== undefined &&
    (!row.minVersion || meetsMinimumVersion(version, row.minVersion)) &&
    (!row.maxVersionExclusive || !meetsMinimumVersion(version, row.maxVersionExclusive))
  );
}

/** An id without what an engine adds to it: "[1m]" for a context size, or a release date. */
const bareId = (id: string) => id.replace(/\[[^\]]*\]$/u, "").replace(/-\d{8}$/u, "");

/** Claude Code opens a description with the model's own name, which is said right above it. */
function withoutModelName(description: string, name: string): string {
  const [first, ...rest] = description.split(" · ");
  return rest.length && name.toLowerCase().endsWith(first!.trim().toLowerCase())
    ? rest.join(" · ")
    : description;
}

function rowFor(rows: readonly ModelMetadataRow[], modelId: string) {
  return (
    rows.find((row) => row.id === modelId) ??
    rows.find((row) => row.aliases?.includes(modelId)) ??
    rows.find((row) => row.id === bareId(modelId))
  );
}

/** What the file says of a model beyond its name. */
const facts = ({ shortName, legacy, releasedAt, aliases }: ModelMetadataRow) => ({
  ...(shortName ? { shortName } : {}),
  ...(legacy ? { isLegacy: true } : {}),
  ...(releasedAt ? { releasedAt } : {}),
  ...(aliases ? { aliases } : {}),
});

/**
 * The models each engine's maker offers (`provider-models.json`): bundled, and refreshed from the
 * `model-data` branch. Never makes a catalog wait on the network.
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
    return this.#data.providers[provider]?.models ?? [];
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
   * The catalog of an account. An account signed in to Anthropic lists every model this version of
   * Claude Code can run, because its own list follows its release and not Anthropic's; what Claude
   * Code reports beyond that is added. Any other account keeps what its engine lists, described
   * from the file. Models that need a newer engine come back separately and are never listed.
   */
  catalog(
    definition: Pick<HarnessInstanceDefinition, "driverKind" | "sourceId">,
    result: {
      readonly models: readonly HarnessModelDescriptor[];
      readonly firstParty?: boolean;
      readonly updateRequiredModels?: readonly HarnessUpdateRequiredModel[];
    },
    version: string | undefined,
    bundledRuntime: boolean,
  ): CatalogModels {
    const existing = result.updateRequiredModels ?? [];
    const kind = metadataProviderFor(definition.driverKind);
    const rows = kind ? this.#rowsFor(kind) : [];
    const described =
      kind === "codex"
        ? definition.sourceId === "openai"
        : kind === "claude"
          ? result.firstParty === true
          : true;
    if (!kind || rows.length === 0 || !described)
      return { models: result.models, updateRequiredModels: existing };

    const models =
      kind === "claude"
        ? this.#anthropicModels(result.models, version)
        : result.models.map((model): HarnessModelDescriptor => {
            const row = rowFor(rows, model.modelId);
            if (!row) return model;
            const displayName = model.displayName === model.modelId ? row.name : model.displayName;
            return { ...facts(row), ...model, displayName };
          });
    return {
      models,
      updateRequiredModels: [
        ...existing,
        ...(kind === "antigravity" || models.length === 0
          ? []
          : this.#updateRequired(kind, definition.sourceId, models, version, bundledRuntime)),
      ].slice(0, maxUpdateRequiredModels),
    };
  }

  #anthropicModels(
    reported: readonly HarnessModelDescriptor[],
    version: string | undefined,
  ): readonly HarnessModelDescriptor[] {
    const { defaultModel, models: rows } = this.#data.providers.claude;
    const reportedRows = new Map(
      reported.map((model) => [rowFor(rows, model.modelId)?.id, model] as const),
    );
    const listed = rows.flatMap((row): HarnessModelDescriptor[] => {
      const own = reportedRows.get(row.id);
      if (!own && !supports(row, version)) return [];
      return [
        {
          ...facts(row),
          // Every Claude model reads images.
          acceptsImages: true,
          ...(row.contextWindow ? { contextWindow: row.contextWindow } : {}),
          ...(own?.description ? { description: withoutModelName(own.description, row.name) } : {}),
          displayName: row.name,
          isDefault: false,
          modelId: ModelIdSchema.parse(row.id),
          options: (row.options ?? []) as HarnessModelDescriptor["options"],
          providerId: ModelProviderIdSchema.parse("anthropic"),
        },
      ];
    });
    // An older Claude Code names its recommendation only "default", which is no model.
    const models = [
      ...listed,
      ...reported.filter(({ modelId }) => modelId !== "default" && !rowFor(rows, modelId)),
    ];
    const engineDefault = reported.find((model) => model.isDefault)?.modelId;
    const chosen =
      models.find((model) => model.modelId === defaultModel) ??
      models.find(
        (model) =>
          engineDefault && model.modelId === (rowFor(rows, engineDefault)?.id ?? engineDefault),
      ) ??
      models[0];
    return models.map((model) => ({ ...model, isDefault: model === chosen }));
  }

  #updateRequired(
    kind: MetadataProvider,
    sourceId: string,
    models: readonly HarnessModelDescriptor[],
    version: string | undefined,
    bundledRuntime: boolean,
  ): HarnessUpdateRequiredModel[] {
    if (!version) return [];
    const rows = this.#rowsFor(kind);
    const listed = new Set(models.map((model) => rowFor(rows, model.modelId)?.id));
    const engine = harnessDriverLabel(kind);
    return rows.flatMap((row) =>
      listed.has(row.id) ||
      row.legacy ||
      !row.minVersion ||
      meetsMinimumVersion(version, row.minVersion)
        ? []
        : [
            {
              displayName: row.name,
              minVersion: row.minVersion,
              modelId: ModelIdSchema.parse(row.id),
              providerId: ModelProviderIdSchema.parse(sourceId),
              reason: `Requires ${engine} ${row.minVersion} or later. Update ${bundledRuntime ? "Opensteer" : engine} on this computer.`,
            },
          ],
    );
  }
}
