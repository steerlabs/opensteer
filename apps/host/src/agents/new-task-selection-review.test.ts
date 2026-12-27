import { createId, ModelDefaultSchema, ModelSelectionSchema } from "@opensteer/core";
import { expect, it } from "vitest";
import { newTaskSelection } from "./new-task-selection.js";

/**
 * What a task starts on when nobody names it: agents, plugins, automations and the Home's own tasks.
 * The person's composer asks the same rule (`newWorkChoice` in `@opensteer/core`), so what they see
 * there is what runs here, and what can't run there is refused here.
 */
it("keeps the person's choice while its account can't run, and says what is missing", async () => {
  const environmentId = createId("environment");
  const chosen = createId("harnessInstance");
  const working = createId("harnessInstance");
  const model = ModelSelectionSchema.parse({
    modelId: "gpt-6-luna",
    providerId: "openai",
    options: {},
  });
  const catalog = {
    status: "ready",
    models: [
      {
        ...model,
        nativeModelId: "gateway/gpt-6-luna",
        displayName: "Model",
        isDefault: true,
        options: [],
      },
    ],
  };
  const other = { ...catalog.models[0]!, modelId: "gpt-7" };
  const harness = (id: string, enabled: boolean) => ({
    id,
    driverKind: "codex",
    environmentId,
    isDefault: enabled,
    name: enabled ? "Working" : "Codex",
    sourceId: "openai",
    enabled,
    providedBy: null,
    removedAt: null,
  });
  const start = (
    account: ReturnType<typeof harness> | null,
    state: object | null = catalog,
    history: readonly string[] = [chosen],
  ) => {
    const store = {
      getExecutionPreferences: async () => ({
        accessMode: "auto",
        history: history.map((harnessInstanceId) => ({
          environmentId,
          harnessInstanceId,
          modelSelection: model,
        })),
      }),
      getAgentHomeSettings: async () => ({ settings: {} }),
      listHarnessInstances: async () => [...(account ? [account] : []), harness(working, true)],
      listHarnessCatalogs: async () => [
        ...(state ? [{ harnessInstanceId: chosen, catalog: state }] : []),
        { harnessInstanceId: working, catalog },
      ],
    };
    return newTaskSelection(store as never, createId("user"), environmentId);
  };
  const on = { ...harness(chosen, true), name: "Codex", isDefault: false };
  expect(await start(on)).toMatchObject({ harnessInstanceId: chosen });
  const signedOut = { status: "authentication-required", models: [] };
  for (const [refusal, retryable, account, state] of [
    ["Codex isn't signed in there", false, on, signedOut],
    ["Codex is turned off there", false, harness(chosen, false), catalog],
    ["its AI account is no longer on this computer", false, null, catalog],
    ["Codex isn't ready there", true, on, { status: "preparing", models: [] }],
    ["Codex isn't ready there", true, on, null],
    ["Codex doesn't offer it now", false, on, { status: "ready", models: [other] }],
  ] as const)
    await expect(start(account, state), refusal).rejects.toMatchObject({
      message: expect.stringContaining(refusal),
      retryable,
    });
  // Connected agents cannot override the person's account or model when creating a task.
  await expect(start(on, signedOut)).rejects.toThrow(
    /Ask the person to check their AI account or choose another model for new tasks\.$/u,
  );
  // Their own hand: from the next task on it runs on the one they took.
  expect(await start(on, signedOut, [working, chosen])).toMatchObject({
    harnessInstanceId: working,
  });
});

it("starts the Home's own task on the model set for new tasks, wherever an account has it", async () => {
  const environmentId = createId("environment");
  const harnessInstanceId = createId("harnessInstance");
  const model = (modelId: string) =>
    ModelSelectionSchema.parse({ modelId, providerId: "anthropic", options: {} });
  const listed = ["claude-haiku-5", "claude-opus-6"].map((id) => ({
    ...model(id),
    displayName: id,
    isDefault: false,
    options: [],
  }));
  const start = async (wanted: string, unavailableReason?: string) => {
    const models = [
      { ...listed[0]!, isDefault: true },
      { ...listed[1]!, unavailableReason },
    ];
    const store = {
      getExecutionPreferences: async () => ({
        accessMode: "auto",
        defaultModel: ModelDefaultSchema.parse({
          driverKind: "claude",
          modelSelection: model(wanted),
        }),
        history: [{ environmentId, harnessInstanceId, modelSelection: model("claude-haiku-5") }],
      }),
      getAgentHomeSettings: async () => ({ settings: {} }),
      listHarnessInstances: async () => [
        {
          id: harnessInstanceId,
          driverKind: "claude",
          environmentId,
          isDefault: true,
          sourceId: "anthropic",
          enabled: true,
          providedBy: null,
          removedAt: null,
        },
      ],
      listHarnessCatalogs: async () => [
        { harnessInstanceId, catalog: { status: "ready", models } },
      ],
    };
    const selection = await newTaskSelection(store as never, createId("user"), environmentId);
    return selection?.modelSelection.modelId;
  };
  expect(await start("claude-opus-6")).toBe("claude-opus-6");
  expect(await start("claude-opus-9")).toBe("claude-haiku-5");
  // The person's limits turned it off.
  expect(await start("claude-opus-6", "Off in AI settings")).toBe("claude-haiku-5");
});

it("starts a first task by itself only on a free model whose maker keeps nothing", async () => {
  const environmentId = createId("environment");
  const harnessInstanceId = createId("harnessInstance");
  const free = (modelId: string) =>
    ModelSelectionSchema.parse({ modelId, providerId: "opencode", options: {} });
  const start = async (offered: readonly string[], history: readonly object[] = []) => {
    const catalog = {
      status: "ready",
      models: offered.map((modelId, index) => ({
        ...free(modelId),
        displayName: modelId,
        isDefault: index === 0,
        options: [],
      })),
    };
    const store = {
      getExecutionPreferences: async () => ({ accessMode: "auto", history }),
      getAgentHomeSettings: async () => ({ settings: {} }),
      listHarnessInstances: async () => [
        { id: harnessInstanceId, environmentId, isDefault: true, enabled: true, removedAt: null },
      ],
      listHarnessCatalogs: async () => [{ harnessInstanceId, catalog }],
    };
    return (await newTaskSelection(store as never, createId("user"), environmentId))?.modelSelection
      .modelId;
  };
  const last = { environmentId, harnessInstanceId, modelSelection: free("big-pickle") };
  expect(await start(["big-pickle", "hy4-flash-free"])).toBe("hy4-flash-free");
  // Used before only because it was the one Opensteer started on.
  expect(await start(["big-pickle", "hy4-flash-free"], [last])).toBe("hy4-flash-free");
  // None left to start on by itself, but one the person picked still runs.
  expect(await start(["big-pickle"])).toBeUndefined();
  expect(await start(["big-pickle"], [{ ...last, picked: true }])).toBe("big-pickle");
});
