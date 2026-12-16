import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { ModelIdSchema, ModelProviderIdSchema } from "@opensteer/core";
import {
  meetsMinimumVersion,
  type HarnessInstanceDefinition,
  type HarnessModelDescriptor,
} from "@opensteer/harness";
import { maxHarnessModelsPerCatalog } from "@opensteer/protocol";
import { readBoundedJson } from "@opensteer/shared/boundedJson";
import { ensurePrivateDirectory } from "@opensteer/shared/privateFiles";
import { modelMetadataPath, modelMetadataSchema, type ModelMetadata } from "./model-metadata.js";
import bundled from "./provider-models.json" with { type: "json" };

const url = `https://raw.githubusercontent.com/steerlabs/opensteer/main/${modelMetadataPath}`;
const hour = 60 * 60_000;
const minimumInterval = 5 * 60_000;
const engineNames = { codex: "Codex", claude: "Claude Code", antigravity: "Antigravity" };

function hintFor(kind: string) {
  return kind === "claude" || kind === "codex" || kind === "antigravity" ? kind : undefined;
}

/** Metadata is advisory. Never block provider discovery on a network request. */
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
    const provider = hintFor(kind);
    if (!provider) return undefined;
    const model = this.#data.providers[provider].find(
      (m) => !m.legacy && m.minVersion && !meetsMinimumVersion(version, m.minVersion),
    );
    return model
      ? `${model.name} requires ${engineNames[provider]} ${model.minVersion} or later.`
      : undefined;
  }

  /** Keep the native IDs, routes, defaults and capabilities. Only explain
   * absent models when the engine itself is too old to list them. */
  annotate(
    definition: Pick<HarnessInstanceDefinition, "driverKind" | "sourceId">,
    models: readonly HarnessModelDescriptor[],
    version: string | undefined,
    bundledRuntime: boolean,
  ): readonly HarnessModelDescriptor[] {
    const kind = hintFor(definition.driverKind);
    if (
      !kind ||
      (kind === "codex" && definition.sourceId !== "openai") ||
      (kind === "claude" && definition.sourceId !== "anthropic")
    )
      return models;
    const rows = this.#data.providers[kind];
    const ids = new Set<string>();
    const result = models.map((model) => {
      const row =
        rows.find((r) => model.modelId === r.id) ??
        rows.find((r) => r.aliases?.includes(model.modelId));
      if (!row) return model;
      ids.add(row.id);
      const displayName = model.displayName === model.modelId ? row.name : model.displayName;
      return displayName === model.displayName ? model : { ...model, displayName };
    });
    if (!version || kind === "antigravity" || !result.length) return result;
    for (const row of rows) {
      if (
        ids.has(row.id) ||
        row.legacy ||
        !row.minVersion ||
        meetsMinimumVersion(version, row.minVersion) ||
        result.length >= maxHarnessModelsPerCatalog
      )
        continue;
      result.push({
        providerId: ModelProviderIdSchema.parse(definition.sourceId),
        modelId: ModelIdSchema.parse(row.id),
        displayName: row.name,
        options: [],
        isDefault: false,
        unavailableReason: `Requires ${engineNames[kind]} ${row.minVersion} or later. Update ${bundledRuntime ? "Opensteer" : engineNames[kind]} on this computer.`,
      });
    }
    return result;
  }
}
