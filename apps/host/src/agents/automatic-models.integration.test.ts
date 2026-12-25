import { standInModelAccess } from "@opensteer/database/test-support/model-access";
import {
  backgroundModelWants,
  createId,
  emptyExecutionPreferences,
  HarnessIdSchema,
  ModelIdSchema,
  ModelProviderIdSchema,
  ModelSelectionSchema,
  ownAccount,
  type AgentHomeSettings,
  type EnvironmentId,
  type Thread,
  type ThreadAccessMode,
} from "@opensteer/core";
import type { HarnessInstanceRecord } from "@opensteer/database";
import {
  HarnessInstanceCatalogSchema,
  type AgentHomeSettingsFileView,
  type HarnessObservedConnection,
} from "@opensteer/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  personalExecution,
  readAutomaticModelPreview,
  resolveAutomaticModels,
  type AutomaticModelDependencies,
} from "./automatic-models.js";
import { newTaskSelection } from "./new-task-selection.js";
const userId = createId("user");
let main = createId("environment");
const laptop = createId("environment");
let owner: Awaited<
  ReturnType<typeof import("../runtime/personal-owner.test-support.js").createPersonalOwnerFixture>
>;
beforeAll(async () => {
  owner = await (
    await import("../runtime/personal-owner.test-support.js")
  ).createPersonalOwnerFixture(userId);
  main = owner.resources!.environmentId;
});
beforeEach(async () => {
  await owner.database
    .updateTable("personalSettings")
    .set({
      executionPreferences: {
        accessMode: "full-access",
        favorites: [],
        hiddenModels: [],
        history: [],
      },
    })
    .execute();
});
afterAll(async () => {
  await owner?.close();
});
const effort = {
  id: "effort",
  label: "Effort",
  type: "select" as const,
  defaultValue: "medium",
  values: [
    {
      value: "low",
      label: "Low",
    },
    {
      value: "medium",
      label: "Medium",
    },
    {
      value: "high",
      label: "High",
    },
  ],
};
interface AccountSpec {
  readonly driverKind?: string;
  readonly reportedSignedOut?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly isDefault?: boolean;
  readonly sourceId?: string;
  readonly models: readonly (readonly [providerId: string, modelId: string])[];
  readonly connections?: readonly HarnessObservedConnection[];
  /** The company's key for an account it gave. */
  readonly providedBy?: string;
  /** The catalog's own small model. */
  readonly light?: readonly [providerId: string, modelId: string];
}
function world(
  specs: readonly AccountSpec[],
  options: {
    settings?: AgentHomeSettings;
    file?: AgentHomeSettingsFileView;
    /** Indexes of accounts the person excluded. */
    exclude?: readonly number[];
    accessModes?: readonly ThreadAccessMode[];
    chat?: Pick<Thread, "environmentId" | "harnessInstanceId" | "modelSelection" | "accessMode">;
  } = {},
) {
  const harnesses = specs.map((spec, index): HarnessInstanceRecord => ({
    config: {},
    driverKind: HarnessIdSchema.parse(spec.driverKind ?? "claude"),
    enabled: true,
    environmentId: spec.environmentId ?? main,
    id: createId("harnessInstance"),
    isDefault: spec.isDefault ?? index === 0,
    reportedSignedOut: spec.reportedSignedOut ?? false,
    name: `Account ${index + 1}`,
    providedBy: spec.providedBy ?? null,
    removedAt: null,
    runtimeRevision: 1,
    sourceId: spec.sourceId ?? spec.driverKind ?? "claude",
    stateKind: "isolated",
  }));
  const catalogs = harnesses.map((harness, index) => ({
    environmentId: harness.environmentId,
    harnessInstanceId: harness.id,
    catalog: HarnessInstanceCatalogSchema.parse({
      driverKind: harness.driverKind,
      harnessInstanceId: harness.id,
      status: "ready",
      continuationIdentity: {
        driverKind: harness.driverKind,
        continuationKey: "runner:v1:" + "a".repeat(43),
      },
      connections: specs[index]!.connections ?? [],
      ...(specs[index]!.light
        ? {
            lightModel: {
              providerId: specs[index]!.light[0],
              modelId: specs[index]!.light[1],
              options: {},
            },
          }
        : {}),
      models: specs[index]!.models.map(([providerId, modelId], modelIndex) => ({
        providerId,
        modelId,
        nativeModelId: `native/${modelId}`,
        displayName: `Display ${modelId}`,
        isDefault: modelIndex === 0,
        options: [effort],
      })),
    }),
  }));
  const settings: AgentHomeSettings = {
    backgroundModels: {
      ...options.settings?.backgroundModels,
      excludedAccounts: (options.exclude ?? []).map((index) => harnesses[index]!.id),
    },
  };
  const file = options.file ?? { status: "valid" };
  const dependencies = {
    store: {
      database: owner.database,
      ...standInModelAccess(),
      getAgentHomeSettings: async () => ({ settings, file }),
      listEnvironmentsForUser: async () => [
        {
          id: main,
          kind: "main",
          name: "Studio Mac",
        },
        {
          id: laptop,
          kind: "local",
          name: "Laptop",
        },
      ],
      listHarnessInstances: async (input?: { readonly environmentIds: readonly string[] }) =>
        harnesses.filter(
          (harness) => input?.environmentIds.includes(harness.environmentId) ?? true,
        ),
      listHarnessCatalogs: async () => catalogs,
      getThreadForOwner: async () => options.chat ?? null,
    },
    runners: {
      isAvailable: () => true,
      canRunHarness: () => true,
      harnessAccessModes: () => options.accessModes ?? ["full-access"],
      identityForEnvironment: () => ({ capabilities: ["background-text-v1"] }),
    },
  } as unknown as AutomaticModelDependencies &
    Parameters<typeof readAutomaticModelPreview>[0] & {
      readonly runners: Parameters<typeof personalExecution>[0];
    };
  return {
    dependencies,
    harnesses,
  };
}
const anyAccount = () =>
  ({
    ok: true,
  }) as const;
const exhausted = (usedPercent: number): HarnessObservedConnection => ({
  connectionSlot: "primary",
  label: "Subscription",
  status: "connected",
  usage: {
    limitReached: usedPercent >= 100,
    observedAt: "2026-11-01T00:00:00.000Z",
    windows: [
      {
        label: "weekly",
        resetsAt: null,
        usedPercent,
      },
    ],
  },
});
const haiku = ["anthropic", "claude-haiku-5-5"] as const;
const sonnet = ["anthropic", "claude-sonnet-5-5"] as const;
const selection = (modelId: string) =>
  ModelSelectionSchema.parse({
    providerId: "anthropic",
    modelId,
    options: {},
  });
describe("automatic model resolution on the Host", () => {
  it("runs work about a chat only on accounts of the same owner as the chat's own", async () => {
    // Each owner lacks a small model once, and the other's is right there.
    for (const [own, company] of [
      [[haiku, sonnet], [sonnet]],
      [[sonnet], [haiku, sonnet]],
    ] as const) {
      const { dependencies, harnesses } = world([
        { models: own },
        { models: company, providedBy: "ai" },
        { models: [haiku], providedBy: "other", driverKind: "codex" },
      ]);
      const [mine, given, second] = harnesses;
      const usedFor = async (chat: HarnessInstanceRecord, wanted: "naming" | "light" | "deep") => {
        const { candidates } = await resolveAutomaticModels(dependencies, {
          userId,
          about: chat,
          wants: (current) => backgroundModelWants(current, wanted),
          original: {
            environmentId: main,
            harnessInstanceId: chat.id,
            modelSelection: selection("claude-sonnet-5-5"),
          },
          canRun: anyAccount,
        });
        return new Set(candidates.map(({ harnessInstanceId }) => harnessInstanceId));
      };
      for (const wanted of ["naming", "light", "deep"] as const) {
        expect(await usedFor(mine!, wanted)).toEqual(new Set([mine!.id]));
        const theirs = await usedFor(given!, wanted);
        expect(theirs).toContain(given!.id);
        expect(theirs).not.toContain(mine!.id);
      }
      // Two accounts of the company's have one owner.
      expect([given!.id, second!.id]).toEqual(
        expect.arrayContaining([...(await usedFor(second!, "naming"))]),
      );
    }
  });
  it("names nothing and remembers nothing where only the other owner has an account", async () => {
    const { dependencies, harnesses } = world([{ models: [haiku], providedBy: "ai" }]);
    const candidates = async (about: Pick<HarnessInstanceRecord, "providedBy">) =>
      (
        await resolveAutomaticModels(dependencies, {
          userId,
          about,
          wants: (current) => backgroundModelWants(current, "light"),
          canRun: anyAccount,
        })
      ).candidates.length;
    expect(await candidates(ownAccount)).toBe(0);
    expect(await candidates(harnesses[0]!)).toBe(1);
  });
  it("shows the same: names on the account new tasks start on, memory never on the company's", async () => {
    const { dependencies, harnesses } = world([
      { models: [haiku, sonnet] },
      { models: [haiku, sonnet], providedBy: "ai" },
    ]);
    const shown = async (startsOn: HarnessInstanceRecord) => {
      await owner.store.rememberExecutionChoice(userId, {
        selection: {
          environmentId: main,
          harnessInstanceId: startsOn.id,
          modelSelection: selection("claude-sonnet-5-5"),
        },
      });
      const { naming, light, deep } = await readAutomaticModelPreview(dependencies, userId);
      return [naming, light, deep].map((job) => job?.accountDisplayName);
    };
    const [mine, given] = harnesses;
    expect(await shown(given!)).toEqual(["Account 2", "Account 1", "Account 1"]);
    expect(await shown(mine!)).toEqual(["Account 1", "Account 1", "Account 1"]);
  });
  it("skips a refused default for both background work and new tasks while its catalog still looks ready", async () => {
    const { dependencies, harnesses } = world([
      { models: [haiku], reportedSignedOut: true },
      { models: [haiku] },
    ]);
    const { candidates } = await resolveAutomaticModels(dependencies, {
      userId,
      about: ownAccount,
      wants: (current) => backgroundModelWants(current, "light"),
      canRun: anyAccount,
    });
    expect(candidates.map((candidate) => candidate.harnessInstanceId)).toEqual([harnesses[1]!.id]);
    const store = {
      ...dependencies.store,
      getExecutionPreferences: async () => emptyExecutionPreferences,
    };
    expect((await newTaskSelection(store as never, userId, main))?.harnessInstanceId).toBe(
      harnesses[1]!.id,
    );
  });

  it("considers a secondary configured account after the engine's default account", async () => {
    const { dependencies, harnesses } = world([
      {
        models: [sonnet],
      },
      {
        models: [haiku],
      },
    ]);
    const { candidates } = await resolveAutomaticModels(dependencies, {
      userId,
      about: ownAccount,
      wants: (current) => backgroundModelWants(current, "light"),
      canRun: anyAccount,
    });
    expect(candidates.map((candidate) => candidate.harnessInstanceId)).toEqual([harnesses[1]!.id]);
  });
  it("keeps the task's own model last despite a stale 100% reading, and demotes ranked models on it", async () => {
    const { dependencies, harnesses } = world([
      {
        models: [haiku, sonnet],
        connections: [exhausted(100)],
      },
      {
        models: [haiku],
        isDefault: false,
      },
    ]);
    const { candidates } = await resolveAutomaticModels(dependencies, {
      userId,
      about: ownAccount,
      wants: (current) => backgroundModelWants(current, "light"),
      original: {
        environmentId: main,
        harnessInstanceId: harnesses[0]!.id,
        modelSelection: selection("claude-sonnet-5-5"),
      },
      canRun: anyAccount,
    });
    expect(
      candidates.map((candidate) => [
        candidate.harnessInstanceId,
        candidate.storedModelSelection.modelId,
        candidate.usageLimited,
      ]),
    ).toEqual([
      [harnesses[1]!.id, "claude-haiku-5-5", false],
      [harnesses[0]!.id, "claude-haiku-5-5", true],
      [harnesses[0]!.id, "claude-sonnet-5-5", true],
    ]);
    expect(candidates.at(-1)?.original).toBe(true);
  });
  it("applies provider-pool exhaustion only to matching providers and ignores informational buckets", async () => {
    const { dependencies, harnesses } = world([
      {
        driverKind: "antigravity",
        sourceId: "oauth-personal",
        models: [
          ["google", "gemini-4-neon"],
          ["anthropic", "claude-opus-5-5"],
        ],
        connections: [
          {
            connectionSlot: "primary",
            label: "Antigravity",
            status: "connected",
            usage: {
              limitReached: false,
              observedAt: "2026-11-01T00:00:00.000Z",
              windows: [
                {
                  label: "Gemini 5h",
                  providerIds: [ModelProviderIdSchema.parse("google")],
                  resetsAt: null,
                  usedPercent: 25,
                },
                {
                  label: "Claude & GPT 5h",
                  providerIds: [
                    ModelProviderIdSchema.parse("anthropic"),
                    ModelProviderIdSchema.parse("openai"),
                  ],
                  resetsAt: null,
                  usedPercent: 100,
                },
                {
                  label: "Unknown pool 5h",
                  providerIds: [],
                  resetsAt: null,
                  usedPercent: 100,
                },
              ],
            },
          },
        ],
      },
    ]);
    const { candidates } = await resolveAutomaticModels(dependencies, {
      userId,
      about: ownAccount,
      wants: () => [
        {
          kind: "model" as const,
          driverKind: HarnessIdSchema.parse("antigravity"),
          providerId: ModelProviderIdSchema.parse("anthropic"),
          modelId: ModelIdSchema.parse("claude-opus-5-5"),
          effort: "medium" as const,
        },
        {
          kind: "model" as const,
          driverKind: HarnessIdSchema.parse("antigravity"),
          providerId: ModelProviderIdSchema.parse("google"),
          modelId: ModelIdSchema.parse("gemini-4-neon"),
          effort: "medium" as const,
        },
      ],
      canRun: anyAccount,
    });
    expect(
      candidates.map((candidate) => [
        candidate.harnessInstanceId,
        candidate.storedModelSelection.providerId,
        candidate.storedModelSelection.modelId,
        candidate.usageLimited,
      ]),
    ).toEqual([
      [harnesses[0]!.id, "google", "gemini-4-neon", false],
      [harnesses[0]!.id, "anthropic", "claude-opus-5-5", true],
    ]);
  });
  it("ignores disconnected slots and keeps account-wide limitReached independent of expired scoped pools", async () => {
    const expiredReset = "2020-01-01T00:00:00.000Z";
    const { dependencies } = world([
      {
        driverKind: "antigravity",
        sourceId: "oauth-personal",
        models: [
          ["google", "gemini-4-neon"],
          ["anthropic", "claude-opus-5-5"],
        ],
        connections: [
          {
            connectionSlot: "primary",
            label: "Disconnected",
            status: "authentication-required",
            usage: {
              limitReached: true,
              observedAt: "2026-11-01T00:00:00.000Z",
              windows: [],
            },
          },
          {
            connectionSlot: "google",
            label: "Connected Google",
            status: "connected",
            usage: {
              limitReached: false,
              observedAt: "2026-11-01T00:00:00.000Z",
              windows: [
                {
                  label: "Gemini 5h",
                  providerIds: [ModelProviderIdSchema.parse("google")],
                  resetsAt: null,
                  usedPercent: 10,
                },
              ],
            },
          },
        ],
      },
      {
        driverKind: "antigravity",
        sourceId: "oauth-personal",
        isDefault: false,
        models: [
          ["google", "gemini-4-neon"],
          ["anthropic", "claude-opus-5-5"],
        ],
        connections: [
          {
            connectionSlot: "primary",
            label: "Account-wide block with expired scoped pool",
            status: "connected",
            usage: {
              limitReached: true,
              observedAt: "2026-11-01T00:00:00.000Z",
              windows: [
                {
                  label: "Gemini 5h",
                  providerIds: [ModelProviderIdSchema.parse("google")],
                  resetsAt: expiredReset,
                  usedPercent: 100,
                },
              ],
            },
          },
        ],
      },
    ]);
    const { candidates } = await resolveAutomaticModels(dependencies, {
      userId,
      about: ownAccount,
      wants: () => [
        {
          kind: "model" as const,
          driverKind: HarnessIdSchema.parse("antigravity"),
          providerId: ModelProviderIdSchema.parse("google"),
          modelId: ModelIdSchema.parse("gemini-4-neon"),
          effort: "medium" as const,
        },
        {
          kind: "model" as const,
          driverKind: HarnessIdSchema.parse("antigravity"),
          providerId: ModelProviderIdSchema.parse("anthropic"),
          modelId: ModelIdSchema.parse("claude-opus-5-5"),
          effort: "medium" as const,
        },
      ],
      canRun: anyAccount,
    });
    // Account 0 has no connected exhausted slot; Account 1's account-wide block applies to both Google and Anthropic.
    expect(
      candidates.map((candidate) => [
        candidate.storedModelSelection.providerId,
        candidate.usageLimited,
      ]),
    ).toEqual([
      ["google", false],
      ["anthropic", false],
      ["google", true],
      ["anthropic", true],
    ]);
  });
  it("runs a memory pass only on the task's computer, on an engine that enforces its access mode", async () => {
    const resolve = async (offered: ReturnType<typeof world>) => {
      const { candidates, skipped } = await resolveAutomaticModels(offered.dependencies, {
        userId,
        about: ownAccount,
        wants: (current) => backgroundModelWants(current, "light"),
        canRun: personalExecution(offered.dependencies.runners, {
          environmentId: main,
          accessMode: "full-access",
          ceiling: null,
        }),
      });
      return { candidates: candidates.length, reasons: skipped.map((skip) => skip.reason) };
    };
    // Another computer's accounts are never read for background work.
    expect(await resolve(world([{ models: [haiku], environmentId: laptop }]))).toEqual({
      candidates: 0,
      reasons: [],
    });
    expect(
      await resolve(world([{ models: [haiku] }], { accessModes: ["approval-required"] })),
    ).toMatchObject({
      candidates: 0,
      reasons: expect.arrayContaining(["unsupported-access-mode"]),
    });
    expect((await resolve(world([{ models: [haiku] }]))).candidates).toBe(1);
  });
  it("drops the task's own model when the person excluded its account", async () => {
    const { dependencies, harnesses } = world(
      [
        {
          models: [haiku, sonnet],
        },
      ],
      {
        exclude: [0],
      },
    );
    const own = harnesses[0]!.id;
    const { candidates, skipped } = await resolveAutomaticModels(dependencies, {
      userId,
      about: ownAccount,
      wants: (current) => backgroundModelWants(current, "light"),
      original: {
        environmentId: main,
        harnessInstanceId: own,
        modelSelection: selection("claude-sonnet-5-5"),
      },
      canRun: anyAccount,
    });
    expect(candidates).toEqual([]);
    expect(skipped).toContainEqual(
      expect.objectContaining({
        want: null,
        harnessInstanceId: own,
        reason: "excluded",
      }),
    );
  });
  it("shows what runs each background job: naming and memory on the Home's computer", async () => {
    const error = {
      path: "/Users/alex/Opensteer/settings.json",
      line: 3,
      column: 5,
      message: "Expected double-quoted property name",
    };
    const { dependencies, harnesses } = world(
      [
        {
          models: [["anthropic", "claude-opus-5-5"]],
          environmentId: laptop,
        },
        {
          driverKind: "codex",
          sourceId: "openai",
          models: [["openai", "gpt-6.1-terra"]],
        },
      ],
      {
        accessModes: ["full-access"],
        settings: {
          backgroundModels: {
            naming: [
              {
                engine: HarnessIdSchema.parse("claude"),
                model: selection("claude-opus-5-5").modelId,
              },
            ],
          },
        },
        file: { status: "invalid", error },
      },
    );
    await owner.store.rememberExecutionChoice(userId, {
      accessMode: "full-access",
      selection: {
        environmentId: main,
        harnessInstanceId: harnesses[1]!.id,
        modelSelection: ModelSelectionSchema.parse({
          providerId: "openai",
          modelId: "gpt-6.1-terra",
          options: {},
        }),
      },
    });
    await owner.store.rememberExecutionChoice(userId, {
      selection: {
        environmentId: laptop,
        harnessInstanceId: harnesses[0]!.id,
        modelSelection: selection("claude-opus-5-5"),
      },
    });
    // The laptop holds the latest choice and the only Opus account. Naming has no eligible
    // account, and nightly memory still falls back to the latest Chat model on the Home.
    expect(await readAutomaticModelPreview(dependencies, userId)).toEqual({
      file: { status: "invalid", error },
      excludedAccounts: [],
      naming: null,
      light: null,
      deep: {
        harnessInstanceId: harnesses[1]!.id,
        accountDisplayName: "Account 2",
        computerDisplayName: "Studio Mac",
        modelDisplayName: "Display gpt-6.1-terra",
        effortDisplayName: "Medium",
        usageLimited: false,
      },
    });
  });
  it("shows an explicit nightly model matching Chat's model, and previews memory in full-access regardless of chat accessMode", async () => {
    const { dependencies, harnesses } = world(
      [
        {
          driverKind: "claude",
          sourceId: "anthropic",
          models: [
            ["anthropic", "claude-haiku-5-5"],
            ["anthropic", "claude-opus-5-5"],
          ],
        },
        {
          driverKind: "codex",
          sourceId: "openai",
          models: [["openai", "gpt-6.1-sol"]],
        },
      ],
      {
        accessModes: ["full-access"],
        settings: {
          backgroundModels: {
            deep: [
              {
                engine: HarnessIdSchema.parse("codex"),
                model: ModelIdSchema.parse("gpt-6.1-sol"),
                effort: "high",
              },
            ],
          },
        },
      },
    );
    await owner.store.rememberExecutionChoice(userId, {
      accessMode: "approval-required",
      selection: {
        environmentId: main,
        harnessInstanceId: harnesses[1]!.id,
        modelSelection: ModelSelectionSchema.parse({
          providerId: "openai",
          modelId: "gpt-6.1-sol",
          options: { effort: "high" },
        }),
      },
    });
    const view = await readAutomaticModelPreview(dependencies, userId);
    expect(view.light).toMatchObject({
      harnessInstanceId: harnesses[0]!.id,
      modelDisplayName: "Display claude-haiku-5-5",
    });
    expect(view.deep).toMatchObject({
      harnessInstanceId: harnesses[1]!.id,
      modelDisplayName: "Display gpt-6.1-sol",
      effortDisplayName: "High",
    });
  });
});
describe("Settings preview under concurrent account changes", () => {
  it("resolves both roles over one snapshot, so a removal between reads can't crash it", async () => {
    const { dependencies, harnesses } = world([
      {
        models: [haiku],
        light: haiku,
      },
      {
        driverKind: "codex",
        sourceId: "openai",
        models: [["openai", "gpt-6.1-terra"]],
      },
    ]);
    const listHarnessInstances = vi
      .fn()
      .mockResolvedValueOnce(harnesses)
      .mockResolvedValue(harnesses.slice(1));
    const getAgentHomeSettings = vi.fn(dependencies.store.getAgentHomeSettings);
    const view = await readAutomaticModelPreview(
      {
        ...dependencies,
        store: {
          ...dependencies.store,
          getAgentHomeSettings,
          listHarnessInstances,
        } as never,
      },
      userId,
    );
    expect(listHarnessInstances).toHaveBeenCalledTimes(1);
    expect(getAgentHomeSettings).toHaveBeenCalledTimes(1);
    expect(view.naming?.harnessInstanceId).toBe(harnesses[0]!.id);
  });
});
