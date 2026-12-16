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
const input = {
  version: 1,
  updatedAt: "2026-01-01T00:00:00Z",
  providers: { codex: provider, claudeAgent: provider, antigravity: provider, other: provider },
};

it("imports only display data and the matching engine's version hint", () => {
  const row = { id: "model", name: "Model", aliases: ["alias"] };
  expect(importProviderModels(input)).toEqual({
    version: 1,
    updatedAt: input.updatedAt,
    providers: {
      codex: [{ ...row, minVersion: "1.0.0" }],
      claude: [{ ...row, minVersion: "2.0.0" }],
      antigravity: [row],
    },
  });
});
it("fails closed on missing providers, incompatible schemas and duplicate IDs", () => {
  expect(() => importProviderModels({ ...input, version: 2 })).toThrow();
  expect(() => importProviderModels({ ...input, providers: { codex: provider } })).toThrow();
  expect(() =>
    importProviderModels({
      ...input,
      providers: { ...input.providers, codex: { models: [model, model] } },
    }),
  ).toThrow();
});
