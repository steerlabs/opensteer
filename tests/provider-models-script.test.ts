import { expect, it } from "vitest";
import { modelMetadataSchema } from "../apps/runner/src/harness/model-metadata.js";
import { importProviderModels, newerProviderModels } from "../scripts/provider-models.js";

const select = (id: string, values: readonly string[], extra = {}) => ({
  id,
  label: id,
  type: "select",
  options: values.map((value) => ({ id: value, label: value })),
  ...extra,
});
const effort = {
  id: "effort",
  label: "Reasoning",
  type: "select",
  promptInjectedValues: ["ultrathink"],
  options: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium", isDefault: true },
    { id: "ultracode", label: "Ultracode" },
    { id: "ultrathink", label: "Ultrathink" },
  ],
};
const claude = {
  defaults: { chat: "claude-opus-6" },
  profiles: {
    opus: {
      capabilities: {
        optionDescriptors: [
          effort,
          { id: "fastMode", label: "Fast Mode", type: "boolean" },
          { id: "somethingNew", label: "New", type: "boolean" },
        ],
      },
      adapter: { claudeCode: { effortMap: {}, fixedContextWindowTokens: 1_000_000 } },
    },
    old: {
      capabilities: {
        optionDescriptors: [
          {
            ...select("contextWindow", ["200k"]),
            options: [
              { id: "200k", label: "200k" },
              { id: "1m", label: "1M", isDefault: true },
            ],
          },
        ],
      },
      adapter: { claudeCode: { contextWindowTokens: { "200k": 200_000, "1m": 1_000_000 } } },
    },
  },
  models: [
    {
      slug: "claude-opus-6",
      name: "Claude Opus 6",
      status: "current",
      aliases: ["opus"],
      profile: "opus",
      releasedAt: "2026-12-21",
    },
    {
      slug: "claude-opus-5",
      name: "Claude Opus 5",
      status: "legacy",
      profile: "old",
      adapter: { claudeCode: { minVersion: "2.0.0", maxVersionExclusive: "3.0.0" } },
    },
  ],
};
const codex = {
  profiles: {},
  models: [
    { slug: "gpt-7-sol", name: "GPT-7 Sol", status: "current" },
    {
      slug: "gpt-6-sol",
      name: "GPT-6 Sol",
      status: "legacy",
      adapter: { codex: { minVersion: "1.0.0", capabilities: ["ignored"] } },
    },
    { slug: "gpt-5-codex-spark", name: "GPT-5 Codex Spark", status: "legacy" },
  ],
};
const input = {
  version: 1,
  updatedAt: "2026-01-02T00:00:00Z",
  compatibility: [{ t3CodeRange: "*", rating: "blocked" }],
  providers: { codex, claudeAgent: claude, antigravity: codex, other: codex },
};

it("keeps options, defaults, versions and context sizes, under the names the driver sends", () => {
  const { providers } = importProviderModels(input);
  expect(providers.claude).toEqual({
    defaultModel: "claude-opus-6",
    models: [
      {
        id: "claude-opus-6",
        name: "Claude Opus 6",
        shortName: "Opus 6",
        aliases: ["opus"],
        releasedAt: "2026-12-21",
        contextWindow: 1_000_000,
        options: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            defaultValue: "medium",
            values: [
              { label: "Low", value: "low" },
              { label: "Medium", value: "medium" },
            ],
          },
          { id: "ultracode", label: "Ultracode", type: "toggle", defaultValue: false },
          { id: "fast", label: "Fast Mode", type: "toggle", defaultValue: false },
        ],
      },
      {
        id: "claude-opus-5",
        name: "Claude Opus 5",
        shortName: "Opus 5",
        legacy: true,
        minVersion: "2.0.0",
        maxVersionExclusive: "3.0.0",
        contextWindow: 1_000_000,
        options: [
          {
            id: "context",
            label: "contextWindow",
            type: "select",
            defaultValue: "1m",
            values: [
              { label: "200k", value: "200k" },
              { label: "1M", value: "1m" },
            ],
          },
        ],
      },
    ],
  });
  expect(providers.codex.models[1]).toMatchObject({ id: "gpt-6-sol", minVersion: "1.0.0" });
});

it("moves an alias to the model that has it now, and keeps ours only while nobody claims it", () => {
  const before = importProviderModels(input);
  const stale = modelMetadataSchema.parse({
    ...before,
    providers: {
      ...before.providers,
      claude: {
        models: [{ id: "claude-opus-5", name: "Claude Opus 5", aliases: ["opus", "five"] }],
      },
      codex: {
        models: [
          { id: "gpt-6-sol", name: "GPT-6 Sol", aliases: ["sol"], shortName: "Six" },
          { id: "gpt-5-codex-spark", name: "GPT-5 Codex Spark", aliases: ["spark"] },
        ],
      },
    },
  });
  const { providers } = importProviderModels(input, stale);
  const aliases = (provider: "claude" | "codex") =>
    providers[provider].models.map((model) => [model.id, model.aliases]);
  expect(aliases("claude")).toEqual([
    ["claude-opus-6", ["opus"]],
    ["claude-opus-5", ["five"]],
  ]);
  expect(aliases("codex")).toEqual([
    ["gpt-7-sol", ["sol", "sol-7"]],
    ["gpt-6-sol", ["sol-6"]],
    ["gpt-5-codex-spark", ["spark"]],
  ]);
  expect(providers.codex.models.map((model) => model.shortName)).toEqual([
    "Sol 7",
    "Six",
    undefined,
  ]);
});

it("leaves out a choice Claude Code does not have on that model", () => {
  const levels = select("effort", ["low", "high", "max"]);
  const fast = { id: "fastMode", label: "Fast Mode", type: "boolean" };
  const { providers } = importProviderModels({
    ...input,
    providers: {
      ...input.providers,
      claudeAgent: {
        profiles: { old: { capabilities: { optionDescriptors: [levels, fast] } } },
        models: ["claude-opus-4-8", "claude-opus-4-5"].map((slug) => ({
          slug,
          name: slug,
          status: "legacy",
          profile: "old",
        })),
      },
    },
  });
  const values = (index: number) =>
    providers.claude.models[index]?.options?.map((option) =>
      option.type === "select" ? option.values.map(({ value }) => value) : option.id,
    );
  expect(values(0)).toEqual([["low", "high", "max"], "fast"]);
  expect(values(1)).toEqual([["low", "high"]]);
});

it("dates a change under the same T3 date a little later, and still takes the next one", () => {
  const imported = importProviderModels(input);
  const renamed = importProviderModels({
    ...input,
    providers: { ...input.providers, antigravity: claude },
  });
  expect(newerProviderModels(imported, imported)).toBeUndefined();
  const changed = newerProviderModels(imported, renamed);
  expect(changed?.updatedAt).toBe("2026-01-02T00:00:00.001Z");
  // T3 still carries its own date, which must not read as older than ours.
  expect(newerProviderModels(changed!, renamed)).toBeUndefined();
  expect(newerProviderModels(changed!, imported)?.updatedAt).toBe("2026-01-02T00:00:00.002Z");
  const next = { ...imported, updatedAt: "2026-01-02T00:00:01Z" };
  expect(newerProviderModels(changed!, next)).toBe(next);
  expect(() => newerProviderModels(next, imported)).toThrow("Refusing older model metadata");
});

it("fails closed on missing providers, profiles, incompatible schemas and duplicate IDs", () => {
  const withClaude = (claudeAgent: unknown) => ({
    ...input,
    providers: { ...input.providers, claudeAgent },
  });
  expect(() => importProviderModels({ ...input, version: 2 })).toThrow();
  expect(() => importProviderModels({ ...input, providers: { codex } })).toThrow();
  expect(() => importProviderModels(withClaude({ ...claude, profiles: {} }))).toThrow(
    "names a missing profile",
  );
  expect(() => importProviderModels(withClaude({ ...claude, defaults: { chat: "gone" } }))).toThrow(
    "The default model is not listed",
  );
  expect(() =>
    importProviderModels(withClaude({ ...claude, models: [claude.models[0], claude.models[0]] })),
  ).toThrow("Duplicate model ID");
});
