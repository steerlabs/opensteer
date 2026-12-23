import { expect, it } from "vitest";
import { importProviderModels } from "../scripts/provider-models.js";

const model = {
  slug: "model",
  name: "Model",
  status: "current",
  aliases: ["alias"],
  adapter: {
    codex: { minVersion: "1.0.0", capabilities: ["ignored"] },
    claudeCode: { minVersion: "2.0.0" },
  },
  command: "ignored",
};
const provider = { models: [model], compatibility: [{ t3CodeRange: "*", rating: "blocked" }] };
const effort = {
  id: "effort",
  options: ["low", "high", "max", "ultracode", "ultrathink"].map((id) => ({ id })),
};
const context = { id: "contextWindow", options: [{ id: "200k" }, { id: "1m", isDefault: true }] };
const claude = {
  models: [{ ...model, profile: "full" }],
  profiles: {
    full: {
      adapter: { claudeCode: { effortMap: { max: "high" } } },
      capabilities: {
        optionDescriptors: [effort, context, { id: "fastMode" }, { id: "thinking" }],
      },
    },
  },
};
const input = {
  version: 1,
  updatedAt: "2026-01-01T00:00:00Z",
  providers: { codex: provider, claudeAgent: claude, antigravity: provider, other: provider },
};

it("imports display data, the matching engine's version hint and what Claude models offer", () => {
  const row = { id: "model", name: "Model", aliases: ["alias"] };
  expect(importProviderModels(input)).toEqual({
    version: 1,
    updatedAt: input.updatedAt,
    providers: {
      codex: [{ ...row, minVersion: "1.0.0" }],
      claude: [
        {
          ...row,
          minVersion: "2.0.0",
          traits: { efforts: ["low", "high", "max"], context: "1m", fast: true, thinking: true },
        },
      ],
      antigravity: [row],
    },
  });
});
it("leaves out a choice Claude Code does not offer on that model", () => {
  const older = { ...claude, models: [{ ...claude.models[0], slug: "claude-opus-4-5" }] };
  expect(
    importProviderModels({ ...input, providers: { ...input.providers, claudeAgent: older } })
      .providers.claude[0]?.traits,
  ).toEqual({ efforts: ["low", "high"], context: "1m", thinking: true });
});
it("moves a family name to the release that now has it and keeps the names added here", () => {
  const codex = { models: [model, { slug: "older", name: "Older", status: "legacy" }] };
  const [current, older] = importProviderModels(
    { ...input, providers: { ...input.providers, codex } },
    {
      ...importProviderModels(input),
      providers: {
        ...importProviderModels(input).providers,
        codex: [{ id: "older", name: "Older", aliases: ["alias", "ours"] }],
      },
    },
  ).providers.codex;
  expect([current?.aliases, older?.aliases]).toEqual([["alias"], ["ours"]]);
});
it("fails closed on missing providers, incompatible schemas and duplicate IDs", () => {
  expect(() => importProviderModels({ ...input, version: 2 })).toThrow();
  expect(() => importProviderModels({ ...input, providers: { codex: provider } })).toThrow();
  expect(() =>
    importProviderModels({ ...input, providers: { ...input.providers, claudeAgent: provider } }),
  ).toThrow();
  expect(() =>
    importProviderModels({
      ...input,
      providers: { ...input.providers, codex: { models: [model, model] } },
    }),
  ).toThrow();
});
