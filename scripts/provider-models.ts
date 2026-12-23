import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { format, resolveConfig } from "prettier";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  modelMetadataSchema,
  modelMetadataPath,
  modelTraitsSchema,
  type MetadataProvider,
  type ModelMetadata,
  type ModelMetadataRow,
} from "../apps/runner/src/harness/model-metadata.js";

const adapter = z.object({ minVersion: z.string().optional() });
// One of T3 Code's option descriptors. Levels Opensteer has no feature behind,
// such as Ultracode, are left out of the import.
const option = z.object({
  id: z.string(),
  options: z.array(z.object({ id: z.string(), isDefault: z.boolean().optional() })).optional(),
});
const profile = z.object({
  capabilities: z.object({ optionDescriptors: z.array(option) }),
});
const provider = z.object({
  profiles: z.record(z.string(), profile).optional(),
  models: z.array(
    z.object({
      slug: z.string(),
      name: z.string(),
      aliases: z.array(z.string()).optional(),
      releasedAt: z.string().optional(),
      status: z.enum(["current", "legacy"]),
      profile: z.string().optional(),
      adapter: z.object({ codex: adapter.optional(), claudeCode: adapter.optional() }).optional(),
    }),
  ),
});
const source = z.object({
  version: z.literal(1),
  updatedAt: z.string(),
  providers: z.object({ codex: provider, claudeAgent: provider, antigravity: provider }),
});

const effortLevels = modelTraitsSchema.shape.efforts.unwrap().element.options;

/**
 * Choices T3 Code lists on an older model that Claude Code does not offer
 * there: it runs Opus 4.5 at High when asked for Max, and reports no fast mode
 * before Opus 4.8. Importing them would show a control that changes nothing.
 */
const notOffered: Readonly<Record<string, readonly string[]>> = {
  "claude-opus-4-5": ["max", "fastMode"],
  "claude-opus-4-6": ["fastMode"],
  "claude-opus-4-7": ["fastMode"],
};

function claudeTraits(
  slug: string,
  { capabilities }: z.infer<typeof profile>,
): z.input<typeof modelTraitsSchema> {
  const offered = ({ id }: { readonly id: string }) => !notOffered[slug]?.includes(id);
  const options = new Map(
    capabilities.optionDescriptors.filter(offered).map((entry) => [entry.id, entry.options]),
  );
  const efforts = effortLevels.filter((level) =>
    options.get("effort")?.some((choice) => choice.id === level && offered(choice)),
  );
  const context = modelTraitsSchema.shape.context.parse(
    options.get("contextWindow")?.find(({ isDefault }) => isDefault)?.id,
  );
  return {
    ...(efforts.length ? { efforts } : {}),
    ...(context ? { context } : {}),
    ...(options.has("fastMode") ? { fast: true } : {}),
    ...(options.has("thinking") ? { thinking: true } : {}),
  };
}

export function importProviderModels(data: unknown, existing?: ModelMetadata): ModelMetadata {
  const input = source.parse(data);
  const existingProviders: Partial<
    Record<MetadataProvider, readonly ModelMetadataRow[] | undefined>
  > = existing?.providers ?? {};
  function models(sourceKey: keyof typeof input.providers, targetKey: MetadataProvider) {
    const existingById = new Map<string, ModelMetadataRow>(
      (existingProviders[targetKey] ?? []).map((entry) => [entry.id, entry]),
    );
    // T3 Code moves a family name such as "opus" to each new release, so a name
    // it gives any model is never kept from an earlier import.
    const named = new Set(
      input.providers[sourceKey].models.flatMap(({ aliases }) => aliases ?? []),
    );
    return input.providers[sourceKey].models.map((model) => {
      const prior = existingById.get(model.slug);
      const minVersion =
        sourceKey === "codex"
          ? model.adapter?.codex?.minVersion
          : sourceKey === "claudeAgent"
            ? model.adapter?.claudeCode?.minVersion
            : undefined;
      const mergedAliases = [
        ...(model.aliases ?? []),
        ...(prior?.aliases ?? []).filter((alias) => !named.has(alias)),
      ];
      const releasedAt = model.releasedAt ?? prior?.releasedAt;
      const profile = model.profile && input.providers[sourceKey].profiles?.[model.profile];
      return {
        id: model.slug,
        name: model.name,
        ...(prior?.shortName ? { shortName: prior.shortName } : {}),
        ...(mergedAliases.length ? { aliases: mergedAliases } : {}),
        ...(releasedAt ? { releasedAt } : {}),
        ...(model.status === "legacy" ? { legacy: true } : {}),
        ...(minVersion ? { minVersion } : {}),
        ...(sourceKey === "claudeAgent" && profile
          ? { traits: claudeTraits(model.slug, profile) }
          : {}),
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
      "Usage: pnpm exec tsx scripts/provider-models.ts\nRefresh the model names, version hints and Claude model options in apps/runner/src/harness/provider-models.json from T3 Code.",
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
