import { createId, ModelDefaultSchema, ModelSelectionSchema } from "@opensteer/core";
import { expect, it } from "vitest";
import { newTaskSelection } from "./new-task-selection.js";

/**
 * Final review. An interface update's task runs "with the mode and model the person's new tasks
 * get". The person's own composer resolves the account they last used on a computer against the
 * accounts that can run there now, and falls back to the computer's default
 * (`selectionForExecutionComputer`, packages/client/src/host/execution-computers.ts). The Home's
 * `newTaskSelection` returns the remembered account whatever became of it, so once the person
 * turns that account off (or removes it) and works with another, `thread.start` refuses the
 * update's task as a conflict, which the update reads as "not yet": a forced update then waits
 * for an account that is not coming back, while the person's own new tasks start fine.
 */
it("starts the Home's own task on an account that can run it when the one last used is turned off", async () => {
  const environmentId = createId("environment");
  const off = createId("harnessInstance");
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
  const harness = (id: string, enabled: boolean) => ({
    id,
    environmentId,
    isDefault: enabled,
    sourceId: "codex",
    enabled,
    providedBy: null,
    removedAt: null,
  });
  const store = {
    getExecutionPreferences: async () => ({
      accessMode: "auto",
      history: [{ environmentId, harnessInstanceId: off, modelSelection: model }],
    }),
    getAgentHomeSettings: async () => ({ settings: {} }),
    listHarnessInstances: async () => [harness(off, false), harness(working, true)],
    listHarnessCatalogs: async () => [
      { harnessInstanceId: off, catalog },
      { harnessInstanceId: working, catalog },
    ],
    getHarnessCatalog: async () => catalog,
  };
  const selection = await newTaskSelection(store as never, createId("user"), environmentId);
  expect(selection?.harnessInstanceId).toBe(working);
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
