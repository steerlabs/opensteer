import { describe, expect, it } from "vitest";
import {
  emptyExecutionPreferences,
  modelAccessCovers,
  AllowedModelsSchema,
  chosenOn,
  ExecutionPreferencesViewSchema,
  ExecutionPreferencesSchema,
  executionHistoryLimit,
  rememberExecutionChoice,
  type ExecutionSelection,
} from "./execution-preferences.js";
import { createId } from "./ids.js";
import { ModelSelectionSchema } from "./models.js";

const mainEnvironment = createId("environment");
const codexAccount = createId("harnessInstance");
const cursorAccount = createId("harnessInstance");

function selection(
  modelId: string,
  options: Record<string, boolean | string> = {},
  harnessInstanceId = codexAccount,
): ExecutionSelection {
  return {
    environmentId: mainEnvironment,
    harnessInstanceId,
    modelSelection: ModelSelectionSchema.parse({ modelId, options, providerId: "openai" }),
  };
}

describe("rememberExecutionChoice", () => {
  it("puts the newest selection at the front", () => {
    const first = rememberExecutionChoice(emptyExecutionPreferences, {
      selection: selection("gpt-5.6-sol"),
    });
    const second = rememberExecutionChoice(first, { selection: selection("gpt-5.6-mini") });
    expect(second.history.map((entry) => entry.modelSelection.modelId)).toEqual([
      "gpt-5.6-mini",
      "gpt-5.6-sol",
    ]);
  });

  it("replaces an earlier entry for the same choice so the newest options win", () => {
    const first = rememberExecutionChoice(emptyExecutionPreferences, {
      selection: selection("gpt-5.6-sol", { effort: "low" }),
    });
    const second = rememberExecutionChoice(first, {
      selection: selection("gpt-5.6-sol", { effort: "high" }),
    });
    expect(second.history).toHaveLength(1);
    expect(second.history[0]?.modelSelection.options).toEqual({ effort: "high" });
  });

  it("keeps one model on two accounts as two entries", () => {
    const first = rememberExecutionChoice(emptyExecutionPreferences, {
      selection: selection("gpt-5.6-sol", { effort: "low" }, codexAccount),
    });
    const second = rememberExecutionChoice(first, {
      selection: selection("gpt-5.6-sol", { effort: "high" }, cursorAccount),
    });
    expect(second.history).toHaveLength(2);
    expect(second.history.map((entry) => entry.harnessInstanceId)).toEqual([
      cursorAccount,
      codexAccount,
    ]);
  });

  it("counts a free model as a choice only once the person picked it", () => {
    const free = (modelId: string): ExecutionSelection => ({
      ...selection(modelId),
      modelSelection: ModelSelectionSchema.parse({ modelId, options: {}, providerId: "opencode" }),
    });
    const chosen = (preferences: typeof emptyExecutionPreferences) =>
      chosenOn(preferences.history, mainEnvironment)[0]?.modelSelection.modelId;
    const own = rememberExecutionChoice(emptyExecutionPreferences, {
      selection: selection("gpt-5.6-sol"),
    });
    const started = rememberExecutionChoice(own, { selection: free("big-pickle") });
    // Where the last task ran is still known, and so is the choice before it.
    expect(started.history[0]?.modelSelection.modelId).toBe("big-pickle");
    expect(chosen(started)).toBe("gpt-5.6-sol");
    const picked = rememberExecutionChoice(started, {
      picked: true,
      selection: free("big-pickle"),
    });
    expect(chosen(picked)).toBe("big-pickle");
    // Starting the next task on it does not take the pick back.
    const again = rememberExecutionChoice(picked, { selection: free("big-pickle") });
    expect(chosen(again)).toBe("big-pickle");
    expect(ExecutionPreferencesSchema.parse(again)).toEqual(again);
    expect(ExecutionPreferencesViewSchema.parse(again)).toEqual(again);
  });

  it("trims the history to the limit, dropping the oldest", () => {
    let preferences = emptyExecutionPreferences;
    for (let index = 0; index < executionHistoryLimit + 6; index += 1) {
      preferences = rememberExecutionChoice(preferences, {
        selection: selection(`model-${index}`),
      });
    }
    expect(preferences.history).toHaveLength(executionHistoryLimit);
    expect(preferences.history[0]?.modelSelection.modelId).toBe(
      `model-${executionHistoryLimit + 5}`,
    );
    expect(preferences.history.some((entry) => entry.modelSelection.modelId === "model-0")).toBe(
      false,
    );
  });

  it("replaces the access mode without touching the history", () => {
    const remembered = rememberExecutionChoice(emptyExecutionPreferences, {
      selection: selection("gpt-5.6-sol"),
    });
    const next = rememberExecutionChoice(remembered, { accessMode: "approval-required" });
    expect(next.accessMode).toBe("approval-required");
    expect(next.history).toEqual(remembered.history);
  });

  it("keeps the remembered access mode when a choice names only a selection", () => {
    const withMode = rememberExecutionChoice(emptyExecutionPreferences, {
      accessMode: "approval-required",
    });
    expect(
      rememberExecutionChoice(withMode, { selection: selection("gpt-5.6-sol") }).accessMode,
    ).toBe("approval-required");
  });

  it("pins, unpins, hides, and unhides models cleanly", () => {
    const entry = {
      driverKind: "codex" as const,
      modelId: "gpt-6.3-astra" as const,
      providerId: "openai" as const,
    } as Parameters<typeof rememberExecutionChoice>[1]["favorite"] extends
      { readonly entry: infer E } | undefined
      ? E
      : never;
    const pinned = rememberExecutionChoice(emptyExecutionPreferences, {
      favorite: { entry, pinned: true },
    });
    expect(pinned.favorites).toEqual([entry]);
    expect(pinned.hiddenModels).toEqual([]);
    const hidden = rememberExecutionChoice(pinned, {
      hiddenModel: { entry, hidden: true },
    });
    expect(hidden.favorites).toEqual([]);
    expect(hidden.hiddenModels).toEqual([entry]);
    const repinned = rememberExecutionChoice(hidden, {
      favorite: { entry, pinned: true },
    });
    expect(repinned.favorites).toEqual([entry]);
    expect(repinned.hiddenModels).toEqual([]);
    const unpinned = rememberExecutionChoice(repinned, {
      favorite: { entry, pinned: false },
    });
    expect(unpinned.favorites).toEqual([]);
  });
});

it("keeps limits across normal history updates and detects provider-wide expansion", () => {
  const models = AllowedModelsSchema.parse([{ providerId: "openai", modelId: "first" }]);
  const provider = AllowedModelsSchema.parse([{ providerId: "openai" }]);
  const saved = rememberExecutionChoice(emptyExecutionPreferences, { allowedModels: models });
  const future = { ...saved, allowedModels: [{ ...models[0], hint: "new" }] };
  expect(ExecutionPreferencesViewSchema.parse(future)).toEqual(saved);
  expect(ExecutionPreferencesSchema.safeParse(future).success).toBe(false);
  expect(rememberExecutionChoice(saved, { selection: selection("second") }).allowedModels).toEqual(
    models,
  );
  expect(modelAccessCovers(models, provider)).toBe(false);
  expect(modelAccessCovers(provider, models)).toBe(true);
  expect(modelAccessCovers(models, null)).toBe(false);
  expect(rememberExecutionChoice(saved, { allowedModels: null })).toEqual(
    emptyExecutionPreferences,
  );
});
