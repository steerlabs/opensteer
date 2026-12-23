import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { format, resolveConfig } from "prettier";
import { parseArgs } from "node:util";
import { z } from "zod";
import { readBoundedJson } from "@opensteer/shared/boundedJson";
import {
  modelMetadataSchema,
  modelMetadataPath,
  type MetadataProvider,
  type ModelMetadata,
  type ModelMetadataRow,
} from "../apps/runner/src/harness/model-metadata.js";

type HarnessModelOption = NonNullable<ModelMetadataRow["options"]>[number];

const versions = z.object({
  minVersion: z.string().optional(),
  maxVersionExclusive: z.string().optional(),
});
const option = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("boolean"),
    id: z.string(),
    label: z.string(),
    currentValue: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("select"),
    id: z.string(),
    label: z.string(),
    options: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        description: z.string().optional(),
        isDefault: z.boolean().optional(),
      }),
    ),
    /** Words T3 puts in front of the prompt. The person can type them, so they are no option here. */
    promptInjectedValues: z.array(z.string()).optional(),
  }),
]);
type SourceOption = z.infer<typeof option>;
const profile = z.object({
  capabilities: z.object({ optionDescriptors: z.array(option).optional() }).optional(),
  adapter: z
    .object({
      claudeCode: z
        .object({
          fixedContextWindowTokens: z.number().optional(),
          contextWindowTokens: z.record(z.string(), z.number()).optional(),
        })
        .optional(),
    })
    .optional(),
});
const provider = z.object({
  defaults: z.object({ chat: z.string().optional() }).optional(),
  profiles: z.record(z.string(), profile),
  models: z.array(
    z.object({
      slug: z.string(),
      name: z.string(),
      shortName: z.string().optional(),
      aliases: z.array(z.string()).optional(),
      releasedAt: z.string().optional(),
      status: z.enum(["current", "legacy"]),
      profile: z.string().optional(),
      adapter: z.object({ codex: versions.optional(), claudeCode: versions.optional() }).optional(),
    }),
  ),
});
const source = z.object({
  version: z.literal(1),
  updatedAt: z.string(),
  providers: z.object({ codex: provider, claudeAgent: provider, antigravity: provider }),
});
type SourceProvider = z.infer<typeof provider>;
type SourceModel = SourceProvider["models"][number];

/** T3's option ids, and what the Claude driver calls each. It can send no others. */
const optionIds: Readonly<Record<string, string>> = {
  effort: "effort",
  fastMode: "fast",
  contextWindow: "context",
  thinking: "thinking",
};

/**
 * T3's options that Claude Code does not have on an older model: it runs Opus 4.5 at High when asked
 * for Max, and reports no fast mode before Opus 4.8. Listed, they would be controls that do nothing.
 */
const notOffered: Readonly<Record<string, readonly string[]>> = {
  "claude-opus-4-5": ["max", "fastMode"],
  "claude-opus-4-6": ["fastMode"],
  "claude-opus-4-7": ["fastMode"],
};

function offered(model: SourceModel, descriptor: SourceOption): SourceOption[] {
  const missing = notOffered[model.slug];
  if (!missing) return [descriptor];
  if (missing.includes(descriptor.id)) return [];
  if (descriptor.type === "boolean") return [descriptor];
  return [{ ...descriptor, options: descriptor.options.filter(({ id }) => !missing.includes(id)) }];
}

function importOption(descriptor: SourceOption): HarnessModelOption[] {
  const id = optionIds[descriptor.id];
  if (!id) return [];
  if (descriptor.type === "boolean")
    return [
      {
        id,
        label: descriptor.label,
        type: "toggle",
        defaultValue: descriptor.currentValue === true,
      },
    ];
  // Ultracode is a switch beside the level, as Claude Code has it; T3 still lists it as a level.
  const ultracode = descriptor.options.some((value) => value.id === "ultracode");
  const values = descriptor.options.filter(
    (value) => value.id !== "ultracode" && !descriptor.promptInjectedValues?.includes(value.id),
  );
  if (values.length === 0) return [];
  const defaultValue = values.find((value) => value.isDefault)?.id;
  return [
    {
      id,
      label: descriptor.label,
      type: "select",
      ...(defaultValue ? { defaultValue } : {}),
      values: values.map(({ id: value, label, description }) => ({
        value,
        label,
        ...(description ? { description } : {}),
      })),
    },
    ...(ultracode
      ? [{ id: "ultracode", label: "Ultracode", type: "toggle" as const, defaultValue: false }]
      : []),
  ];
}

/** The tokens the model works with as it starts: its fixed window, or its context option's default. */
function contextWindow(options: readonly HarnessModelOption[], from: z.infer<typeof profile>) {
  const claude = from.adapter?.claudeCode;
  const context = options.find(({ id }) => id === "context")?.defaultValue;
  return (
    claude?.fixedContextWindowTokens ??
    (typeof context === "string" ? claude?.contextWindowTokens?.[context] : undefined)
  );
}

/** "GPT-6.3 Astra" is found as "astra-6.3", and the newest of its family as "astra". */
function gptAliases(models: readonly SourceModel[]): Map<string, string[]> {
  const families = new Set<string>();
  return new Map(
    models.map((model) => {
      const [, version, family] = /^GPT-([\d.]+) (\w+)$/u.exec(model.name) ?? [];
      if (!version || !family) return [model.slug, []];
      const name = family.toLowerCase();
      const newest = model.status === "current" && !families.has(name);
      if (newest) families.add(name);
      return [model.slug, [...(newest ? [name] : []), `${name}-${version}`]];
    }),
  );
}

/** "Claude Opus 5.6" is "Opus 5.6" on a button, and "GPT-6.2 Sol" is "Sol 6.2". */
function shortened(name: string): string | undefined {
  const short = name.replace(/^Claude /u, "").replace(/^GPT-([\d.]+) (\w+)$/u, "$2 $1");
  return short === name ? undefined : short;
}

export function importProviderModels(data: unknown, existing?: ModelMetadata): ModelMetadata {
  const input = source.parse(data);
  function catalog(from: SourceProvider, to: MetadataProvider, engine?: "codex" | "claudeCode") {
    const prior = new Map<string, ModelMetadataRow>(
      existing?.providers[to]?.models.map((row) => [row.id, row]),
    );
    const generated = to === "codex" ? gptAliases(from.models) : new Map<string, string[]>();
    const stated = (model: SourceModel) => [
      ...(model.aliases ?? []),
      ...(generated.get(model.slug) ?? []),
    ];
    // A name belongs to the model that has it now. One we added ourselves stays only while no
    // model claims it.
    const taken = new Set(from.models.map(({ slug }) => slug));
    const claimed = new Set(from.models.flatMap(stated));
    const claim = (names: readonly string[]) =>
      names.filter((name) => !taken.has(name) && taken.add(name));
    const aliases = new Map(from.models.map((model) => [model.slug, claim(stated(model))]));
    return {
      ...(from.defaults?.chat ? { defaultModel: from.defaults.chat } : {}),
      models: from.models.map((model) => {
        const before = prior.get(model.slug);
        const used = model.profile === undefined ? {} : from.profiles[model.profile];
        if (!used) throw new Error(`${model.slug} names a missing profile`);
        const options = (used.capabilities?.optionDescriptors ?? [])
          .flatMap((descriptor) => offered(model, descriptor))
          .flatMap(importOption);
        const window = contextWindow(options, used);
        const names = [
          ...(aliases.get(model.slug) ?? []),
          ...claim((before?.aliases ?? []).filter((name) => !claimed.has(name))),
        ];
        const shortName = model.shortName ?? before?.shortName ?? shortened(model.name);
        const releasedAt = model.releasedAt ?? before?.releasedAt;
        const { minVersion, maxVersionExclusive } = (engine && model.adapter?.[engine]) ?? {};
        return {
          id: model.slug,
          name: model.name,
          ...(shortName ? { shortName } : {}),
          ...(names.length ? { aliases: names } : {}),
          ...(releasedAt ? { releasedAt } : {}),
          ...(model.status === "legacy" ? { legacy: true } : {}),
          ...(minVersion ? { minVersion } : {}),
          ...(maxVersionExclusive ? { maxVersionExclusive } : {}),
          ...(window ? { contextWindow: window } : {}),
          ...(options.length ? { options } : {}),
        };
      }),
    };
  }
  return modelMetadataSchema.parse({
    version: 2,
    updatedAt: input.updatedAt,
    providers: {
      ...existing?.providers,
      codex: catalog(input.providers.codex, "codex", "codex"),
      claude: catalog(input.providers.claudeAgent, "claude", "claudeCode"),
      antigravity: catalog(input.providers.antigravity, "antigravity"),
    },
  });
}

/**
 * The list to write over `current`, or nothing when both say the same. T3 Code dates a list to the
 * second and sometimes changes one under the same date. Computers take only a newer list, so the
 * milliseconds count our own updates under one date, and T3's next date is always newer.
 */
export function newerProviderModels(
  current: ModelMetadata,
  next: ModelMetadata,
): ModelMetadata | undefined {
  const second = ({ updatedAt }: ModelMetadata) => Math.floor(Date.parse(updatedAt) / 1000);
  if (second(next) < second(current)) throw new Error("Refusing older model metadata.");
  if (JSON.stringify(current.providers) === JSON.stringify(next.providers)) return undefined;
  if (second(next) > second(current)) return next;
  return { ...next, updatedAt: new Date(Date.parse(current.updatedAt) + 1).toISOString() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { help: { type: "boolean", short: "h" } } });
  if (values.help) {
    console.log(
      "Usage: pnpm exec tsx scripts/provider-models.ts\nRefresh the model list in apps/runner/src/harness/provider-models.json from T3 Code.",
    );
    process.exit(0);
  }
  const response = await fetch(
    "https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json",
    { redirect: "error", signal: AbortSignal.timeout(15000) },
  );
  if (!response.ok) throw new Error(`T3 manifest request failed (${response.status})`);
  const current = modelMetadataSchema.parse(JSON.parse(await readFile(modelMetadataPath, "utf8")));
  const next = newerProviderModels(
    current,
    importProviderModels(await readBoundedJson(response, { maximumBytes: 1024 * 1024 }), current),
  );
  if (next) {
    await writeFile(
      modelMetadataPath,
      await format(JSON.stringify(next), {
        ...(await resolveConfig(modelMetadataPath)),
        filepath: modelMetadataPath,
      }),
    );
  }
}
