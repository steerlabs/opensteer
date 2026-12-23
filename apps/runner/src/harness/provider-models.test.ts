import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessIdSchema, ModelIdSchema, ModelProviderIdSchema } from "@opensteer/core";
import type { HarnessModelDescriptor } from "@opensteer/harness";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
      codex: {
        models: [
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
    },
  };
}

it("describes what an engine lists and names the models it is too old for", async () => {
  const catalog = futureCatalog();
  const models = await ProviderModels.open(directory, async () => Response.json(catalog));
  await models.refresh(new AbortController().signal);
  const custom = model("custom");
  const reported = [
    custom,
    { ...model("alias"), isDefault: false },
    { ...model("model-old"), displayName: "Its own name", isDefault: false },
  ];
  const list = (listed: readonly HarnessModelDescriptor[], version?: string, bundled = false) =>
    models.catalog(native, { models: listed }, version, bundled);
  expect(list(reported, "0.100.0")).toEqual({
    models: [
      custom,
      {
        ...reported[1],
        aliases: ["alias"],
        displayName: "New model",
        releasedAt: "2026-12-10",
        shortName: "New",
      },
      { ...reported[2], isLegacy: true },
    ],
    updateRequiredModels: [],
  });
  expect(
    models.catalog({ ...native, sourceId: "compatible" }, { models: [custom] }, "0.100.0", false),
  ).toEqual({ models: [custom], updateRequiredModels: [] });
  for (const version of ["0.400.0", undefined])
    expect(list([custom], version)).toEqual({ models: [custom], updateRequiredModels: [] });
  expect(list([custom], "0.100.0", true)).toEqual({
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

// Its own rows: these tests also run on a file the workflow has just refreshed.
const effort = {
  id: "effort",
  label: "Reasoning",
  type: "select" as const,
  defaultValue: "medium",
  values: [
    { label: "Medium", value: "medium" },
    { label: "High", value: "high" },
  ],
};
const claudeRows = [
  {
    id: "claude-opus-6",
    name: "Claude Opus 6",
    shortName: "Opus 6",
    aliases: ["opus"],
    contextWindow: 1_000_000,
    options: [effort],
  },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", minVersion: "2.1.280", options: [effort] },
  { id: "claude-fable-5-2", name: "Claude Fable 5.2", minVersion: "2.1.321" },
  {
    id: "claude-haiku-4-5",
    name: "Claude Haiku 4.5",
    aliases: ["claude-haiku-4-5-20251001"],
    legacy: true as const,
  },
  { id: "claude-opus-4", name: "Claude Opus 4", maxVersionExclusive: "2.1.300" },
];
const claudeFile = (models: readonly object[] = claudeRows, defaultModel = "claude-opus-6") => {
  const next = futureCatalog();
  return { ...next, providers: { ...next.providers, claude: { defaultModel, models } } };
};

describe("an account signed in to Anthropic", () => {
  const claude = { driverKind: HarnessIdSchema.parse("claude"), sourceId: "anthropic" };
  const reported = (id: string, isDefault = false): HarnessModelDescriptor => ({
    ...model(id),
    description: `${id} from the engine`,
    isDefault,
    providerId: ModelProviderIdSchema.parse("anthropic"),
  });
  // An engine released before Opus 6.
  const engine = [
    reported("claude-opus-5-5", true),
    reported("claude-fable-5-2"),
    reported("claude-haiku-4-5-20251001"),
  ];
  const list = async (
    version: string | undefined,
    models: readonly HarnessModelDescriptor[] = engine,
    { file = claudeFile(), firstParty = true } = {},
  ) => {
    const provider = await ProviderModels.open(directory, async () => Response.json(file));
    await provider.refresh(new AbortController().signal);
    return provider.catalog(claude, { firstParty, models }, version, false);
  };
  const ids = (models: readonly HarnessModelDescriptor[]) => models.map((entry) => entry.modelId);
  const defaults = (models: readonly HarnessModelDescriptor[]) =>
    ids(models.filter((entry) => entry.isDefault));

  it("lists a model its Claude Code has not heard of, with the options a Run sends", async () => {
    const { models, updateRequiredModels } = await list("2.1.353");
    expect(models[0]).toEqual({
      acceptsImages: true,
      aliases: ["opus"],
      contextWindow: 1_000_000,
      displayName: "Claude Opus 6",
      isDefault: true,
      modelId: "claude-opus-6",
      options: [effort],
      providerId: "anthropic",
      shortName: "Opus 6",
    });
    expect(defaults(models)).toEqual(["claude-opus-6"]);
    // The dated id is the same model, listed once, and what the engine says of one is kept.
    expect(ids(models)).toEqual([
      "claude-opus-6",
      "claude-opus-5-5",
      "claude-fable-5-2",
      "claude-haiku-4-5",
    ]);
    expect(models[1]?.description).toBe("claude-opus-5-5 from the engine");
    expect(updateRequiredModels).toEqual([]);
  });

  it("drops the name Claude Code repeats at the start of a description", async () => {
    const said = (description: string) => ({ ...reported("claude-opus-5-5"), description });
    const describe = async (description: string) =>
      (await list("2.1.353", [said(description)])).models.find(
        ({ modelId }) => modelId === "claude-opus-5-5",
      )?.description;
    expect(await describe("Opus 5.5 · For complex work")).toBe("For complex work");
    expect(await describe("Fast · For quick answers")).toBe("Fast · For quick answers");
    expect(await describe("For complex work")).toBe("For complex work");
  });

  it("leaves out what an old Claude Code cannot run, and names it", async () => {
    const { models, updateRequiredModels } = await list("2.1.200", [
      reported("claude-opus-4", true),
    ]);
    expect(ids(models)).toEqual(["claude-opus-6", "claude-haiku-4-5", "claude-opus-4"]);
    expect(updateRequiredModels.map((entry) => entry.modelId)).toEqual([
      "claude-opus-5-5",
      "claude-fable-5-2",
    ]);
  });

  it("keeps what the engine itself reports, whatever version it says it is", async () => {
    for (const version of [undefined, "2.0.0"])
      expect(ids((await list(version)).models)).toEqual(
        expect.arrayContaining(["claude-opus-5-5", "claude-fable-5-2"]),
      );
  });

  it("adds a model only the engine knows, as a router setting names one", async () => {
    const { models } = await list("2.1.353", [...engine, reported("glm-5")]);
    expect(models.at(-1)).toEqual(reported("glm-5"));
    // An older Claude Code names its recommendation only this way.
    expect(ids((await list("2.1.353", [reported("default", true)])).models)).not.toContain(
      "default",
    );
  });

  it("falls back to the engine's default when the file's is not listed", async () => {
    const [opus, ...rest] = claudeRows;
    const file = claudeFile([{ ...opus, minVersion: "9.0.0" }, ...rest]);
    expect(defaults((await list("2.1.353", engine, { file })).models)).toEqual(["claude-opus-5-5"]);
  });

  it("lists another route exactly as the engine reports it", async () => {
    const bedrock = [reported("us.anthropic.claude-opus-5-5", true)];
    expect(await list("2.1.353", bedrock, { firstParty: false })).toEqual({
      models: bedrock,
      updateRequiredModels: [],
    });
  });

  it("works from the bundled file before anything was fetched", async () => {
    const provider = await ProviderModels.open(directory);
    const { models } = provider.catalog(
      claude,
      { firstParty: true, models: engine },
      "2.1.353",
      false,
    );
    expect(defaults(models)).toEqual([bundled.providers.claude.defaultModel]);
  });
});

it("reads the file from its own branch, and offers only options the driver sends", async () => {
  const request = vi.fn(async () => Response.json(futureCatalog()));
  await (await ProviderModels.open(directory, request)).refresh(new AbortController().signal);
  expect(request).toHaveBeenCalledWith(
    "https://raw.githubusercontent.com/steerlabs/opensteer/model-data/provider-models.json",
    expect.anything(),
  );
  const accepts = (row: object) =>
    modelMetadataSchema.safeParse(claudeFile([{ ...claudeRows[0], ...row }, claudeRows[1]!]))
      .success;
  expect(accepts({})).toBe(true);
  expect(
    accepts({ options: [{ id: "speed", label: "Speed", type: "toggle", defaultValue: false }] }),
  ).toBe(false);
  expect(accepts({ aliases: ["claude-opus-5-5"] })).toBe(false);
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

it("rejects misplaced compatibility policy, duplicated IDs, malformed and oversized responses", async () => {
  const next = futureCatalog();
  const signal = new AbortController().signal;
  await writeFile(join(directory, "provider-models.json"), "{bad");
  expect(modelMetadataSchema.safeParse({ ...next, compatibility: [] }).success).toBe(false);
  expect(
    modelMetadataSchema.safeParse({
      ...next,
      providers: {
        ...next.providers,
        codex: { models: [...next.providers.codex.models, ...next.providers.codex.models] },
      },
    }).success,
  ).toBe(false);
  for (const response of [
    Response.json({ ...next, version: 1 }),
    new Response("404: Not Found", { status: 404 }),
    new Response("x".repeat(256 * 1024 + 1)),
    new Response("not json"),
  ]) {
    const models = await ProviderModels.open(directory, async () => response);
    expect(await models.refresh(signal)).toBe(false);
    expect(models.updateHint("codex", "0.200.0") ?? "").not.toContain("New model");
  }
});
