import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { format, resolveConfig } from "prettier";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  modelMetadataSchema,
  modelMetadataPath,
  type MetadataProvider,
  type ModelMetadata,
  type ModelMetadataRow,
} from "../apps/runner/src/harness/model-metadata.js";

const adapter = z.object({ minVersion: z.string().optional() });
const provider = z.object({
  models: z.array(
    z.object({
      slug: z.string(),
      name: z.string(),
      aliases: z.array(z.string()).optional(),
      releasedAt: z.string().optional(),
      status: z.enum(["current", "legacy"]),
      adapter: z.object({ codex: adapter.optional(), claudeCode: adapter.optional() }).optional(),
    }),
  ),
});
const source = z.object({
  version: z.literal(1),
  updatedAt: z.string(),
  providers: z.object({ codex: provider, claudeAgent: provider, antigravity: provider }),
});

export function importProviderModels(data: unknown, existing?: ModelMetadata): ModelMetadata {
  const input = source.parse(data);
  const existingProviders: Partial<
    Record<MetadataProvider, readonly ModelMetadataRow[] | undefined>
  > = existing?.providers ?? {};
  function models(sourceKey: keyof typeof input.providers, targetKey: MetadataProvider) {
    const existingById = new Map<string, ModelMetadataRow>(
      (existingProviders[targetKey] ?? []).map((entry) => [entry.id, entry]),
    );
    return input.providers[sourceKey].models.map((model) => {
      const prior = existingById.get(model.slug);
      const minVersion =
        sourceKey === "codex"
          ? model.adapter?.codex?.minVersion
          : sourceKey === "claudeAgent"
            ? model.adapter?.claudeCode?.minVersion
            : undefined;
      const mergedAliases = [...new Set([...(model.aliases ?? []), ...(prior?.aliases ?? [])])];
      const releasedAt = model.releasedAt ?? prior?.releasedAt;
      return {
        id: model.slug,
        name: model.name,
        ...(prior?.shortName ? { shortName: prior.shortName } : {}),
        ...(mergedAliases.length ? { aliases: mergedAliases } : {}),
        ...(releasedAt ? { releasedAt } : {}),
        ...(model.status === "legacy" ? { legacy: true } : {}),
        ...(minVersion ? { minVersion } : {}),
      };
    });
  }
  return modelMetadataSchema.parse({
    version: 1,
    updatedAt: input.updatedAt,
    providers: {
      ...(existingProviders.grok ? { grok: existingProviders.grok } : {}),
      ...(existingProviders.muse ? { muse: existingProviders.muse } : {}),
      ...(existingProviders.kiro ? { kiro: existingProviders.kiro } : {}),
      ...(existingProviders.cursor ? { cursor: existingProviders.cursor } : {}),
      codex: models("codex", "codex"),
      claude: models("claudeAgent", "claude"),
      antigravity: models("antigravity", "antigravity"),
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { help: { type: "boolean", short: "h" } } });
  if (values.help) {
    console.log(
      "Usage: pnpm exec tsx scripts/provider-models.ts\nRefresh the model labels and version hints in apps/runner/src/harness/provider-models.json from T3 Code.",
    );
    process.exit(0);
  }
  const response = await fetch(
    "https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json",
    { signal: AbortSignal.timeout(15000) },
  );
  if (!response.ok) throw new Error(`T3 manifest request failed (${response.status})`);
  const current = await readFile(modelMetadataPath, "utf8").then(
    (s) => modelMetadataSchema.parse(JSON.parse(s)),
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    },
  );
  const next = importProviderModels(await response.json(), current);
  if (current && Date.parse(next.updatedAt) < Date.parse(current.updatedAt))
    throw new Error("Refusing older model metadata.");
  if (JSON.stringify(current?.providers) !== JSON.stringify(next.providers)) {
    if (current?.updatedAt === next.updatedAt)
      throw new Error("Changed models require a newer timestamp.");
    await writeFile(
      modelMetadataPath,
      await format(JSON.stringify(next), {
        ...(await resolveConfig(modelMetadataPath)),
        filepath: modelMetadataPath,
      }),
    );
  }
}
