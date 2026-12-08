import { createId, ModelSelectionSchema } from "@opensteer/core";
import { expect, it } from "vitest";
import { newTaskSelection } from "./new-task-selection.js";

/**
 * Final review. An interface update's task runs "with the mode and model the person's new tasks
 * get". The person's own composer resolves the account they last used on a computer against the
 * accounts that can run there now, and falls back to the computer's default
 * (`selectionForExecutionComputer`, packages/client/src/host/execution-computers.ts). The Home's
 * `newTaskSelection` returns the remembered account whatever became of it, so once the person
 * turns that account off (or removes it) and works with another, `thread.create` refuses the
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
