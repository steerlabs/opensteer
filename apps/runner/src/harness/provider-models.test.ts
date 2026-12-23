import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessIdSchema, ModelIdSchema, ModelProviderIdSchema } from "@opensteer/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProviderModels } from "./provider-models.js";
import { modelMetadataSchema } from "./model-metadata.js";
import bundled from "./provider-models.json" with { type: "json" };

const native = { driverKind: HarnessIdSchema.parse("codex"), sourceId: "openai" };
const model = (id: string) => ({
  modelId: ModelIdSchema.parse(id),
  displayName: id,
  isDefault: true,
  options: [],
  providerId: ModelProviderIdSchema.parse("openai"),
});
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "model-metadata-"));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

function futureCatalog() {
  const next = new Date(Date.parse(bundled.updatedAt) + 120_000);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(next);
  return {
    ...bundled,
    updatedAt: next.toISOString(),
    providers: {
      ...bundled.providers,
      codex: [
        {
          id: "model-new",
          name: "New model",
          shortName: "New",
          minVersion: "0.400.0",
          releasedAt: "2026-12-10",
          aliases: ["alias"],
        },
        { id: "model-old", name: "Older model", minVersion: "0.399.0", legacy: true },
      ],
    },
  };
}

it("enriches live models with presentation fields and emits update-required models separately", async () => {
  const catalog = futureCatalog();
  const request = vi.fn(async () => Response.json(catalog));
  const models = await ProviderModels.open(directory, request);
  await models.refresh(new AbortController().signal);
  const custom = model("custom");
  const reported = [
    custom,
    { ...model("alias"), isDefault: false },
    { ...model("model-old"), isDefault: false },
  ];
  expect(models.annotate(native, reported, "0.100.0", false)).toEqual({
    models: [
      custom,
      {
        ...reported[1],
        aliases: ["alias"],
        displayName: "New model",
        releasedAt: "2026-12-10",
        shortName: "New",
      },
      {
        ...reported[2],
        displayName: "Older model",
        isLegacy: true,
      },
    ],
    updateRequiredModels: [],
  });
  expect(
    models.annotate({ ...native, sourceId: "compatible" }, [custom], "0.100.0", false),
  ).toEqual({ models: [custom], updateRequiredModels: [] });
  expect(models.annotate(native, [custom], "0.400.0", false)).toEqual({
    models: [custom],
    updateRequiredModels: [],
  });
  expect(models.annotate(native, [custom], undefined, false)).toEqual({
    models: [custom],
    updateRequiredModels: [],
  });
  expect(models.annotate(native, [custom], "0.100.0", true)).toEqual({
    models: [custom],
    updateRequiredModels: [
      {
        displayName: "New model",
        minVersion: "0.400.0",
        modelId: "model-new",
        providerId: "openai",
        reason: "Requires Codex 0.400.0 or later. Update Opensteer on this computer.",
      },
    ],
  });
});

const claude = { driverKind: HarnessIdSchema.parse("claude"), sourceId: "anthropic" };
const claudeModel = (id: string, displayName: string) => ({
  ...model(id),
  displayName,
  providerId: ModelProviderIdSchema.parse("anthropic"),
});

it("offers each Claude version by name, not only the one Claude Code lists per family", async () => {
  const models = await ProviderModels.open(directory);
  const opus = {
    ...claudeModel("claude-opus-5-6", "Opus"),
    description: "For complex work",
    options: [{ defaultValue: false, id: "fast", label: "Reported", type: "toggle" as const }],
  };
  const unknown = { ...claudeModel("claude-next-9", "Next"), isDefault: false };
  const offered = models.annotate(claude, [opus, unknown], "2.1.357", false).models;
  // What the engine reports keeps its place, its options and its default mark.
  expect(offered[0]).toMatchObject({ ...opus, displayName: "Claude Opus 5.6" });
  expect(offered[1]).toEqual(unknown);
  expect(offered.map(({ modelId }) => modelId)).toHaveLength(
    new Set(offered.map(({ modelId }) => modelId)).size,
  );
  expect(offered).toHaveLength(bundled.providers.claude.length + 1);
  expect(offered.filter(({ isDefault }) => isDefault)).toHaveLength(1);
  expect(offered.find(({ modelId }) => modelId === "claude-opus-4-6")).toMatchObject({
    acceptsImages: true,
    displayName: "Claude Opus 4.6",
    isDefault: false,
    isLegacy: true,
    providerId: "anthropic",
    options: [
      {
        defaultValue: "default",
        id: "effort",
        values: ["default", "low", "medium", "high", "max"].map((value) => ({ value })),
      },
      { defaultValue: "1m", id: "context", values: [{ value: "200k" }, { value: "1m" }] },
    ],
  });
  expect(offered.find(({ modelId }) => modelId === "claude-haiku-4-5")?.options).toMatchObject([
    { defaultValue: true, id: "thinking", type: "toggle" },
  ]);
});

it("asks for an update where Claude Code is too old and leaves other Claude routes alone", async () => {
  const models = await ProviderModels.open(directory);
  const opus = claudeModel("claude-opus-5-5", "Opus");
  const old = models.annotate(claude, [opus], "2.1.295", false);
  expect(old.models.map(({ modelId }) => modelId)).not.toContain("claude-fable-5-2");
  expect(old.updateRequiredModels).toMatchObject([
    { displayName: "Claude Fable 5.2", minVersion: "2.1.321", modelId: "claude-fable-5-2" },
  ]);
  // An alias is not one version: the version keeps its own row beside it.
  const alias = claudeModel("opus", "Opus");
  const aliased = models.annotate(claude, [alias], "2.1.357", false).models;
  expect(aliased[0]).toEqual(alias);
  expect(aliased.map(({ modelId }) => modelId)).toContain("claude-opus-5-6");
  const unread = models.annotate(claude, [opus], undefined, false).models;
  expect(unread.map(({ modelId }) => modelId)).toContain("claude-opus-4-6");
  expect(unread.map(({ modelId }) => modelId)).not.toContain("claude-fable-5-2");
  expect(models.annotate({ ...claude, sourceId: "bedrock" }, [opus], "2.1.357", false)).toEqual({
    models: [opus],
    updateRequiredModels: [],
  });
});

it("coalesces requests, backs off failures, refuses stale metadata and works offline after restart", async () => {
  const next = futureCatalog();
  const signal = new AbortController().signal;
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(next))
    .mockResolvedValueOnce(Response.json(bundled))
    .mockRejectedValue(new Error("offline"));
  let models = await ProviderModels.open(directory, request);
  expect(await Promise.all([models.refresh(signal), models.refresh(signal)])).toEqual([
    true,
    false,
  ]);
  expect(request).toHaveBeenCalledTimes(1);
  expect(await models.refresh(signal)).toBe(false);
  vi.setSystemTime(Date.now() + 301_000);
  expect(await models.refresh(signal, true)).toBe(false);
  expect(request).toHaveBeenCalledTimes(2);
  models = await ProviderModels.open(directory, request);
  expect(await models.refresh(signal)).toBe(false);
  expect(await models.refresh(signal, true)).toBe(false);
  expect(request).toHaveBeenCalledTimes(3);
  expect(models.updateHint("codex", "0.200.0")).toContain("New model");
});

it("drops keys it does not know and rejects duplicated IDs, malformed and oversized responses", async () => {
  const next = futureCatalog();
  const signal = new AbortController().signal;
  await writeFile(join(directory, "provider-models.json"), "{bad");
  expect(modelMetadataSchema.parse({ ...next, compatibility: [] })).not.toHaveProperty(
    "compatibility",
  );
  const [codex] = next.providers.codex;
  const traits = { efforts: ["low"] };
  expect(
    modelMetadataSchema.parse({
      ...next,
      providers: { ...next.providers, codex: [{ ...codex, traits }] },
    }).providers.codex,
  ).toEqual([codex]);
  expect(
    modelMetadataSchema.safeParse({
      ...next,
      providers: { ...next.providers, codex: [...next.providers.codex, ...next.providers.codex] },
    }).success,
  ).toBe(false);
  for (const response of [
    Response.json({ ...next, version: 2 }),
    new Response("x".repeat(256 * 1024 + 1)),
    new Response("not json"),
  ]) {
    const models = await ProviderModels.open(directory, async () => response);
    expect(await models.refresh(signal)).toBe(false);
    expect(models.updateHint("codex", "0.200.0") ?? "").not.toContain("New model");
  }
});
