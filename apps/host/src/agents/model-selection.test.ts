import {
  AllowedModelsSchema,
  ModelSelectionSchema,
  type AllowedModels,
  type ModelAccess,
} from "@opensteer/core";
import { HarnessModelDescriptorSchema } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import {
  findModel,
  matchModelSelection,
  runModelSelection,
  storedModelSelection,
} from "./model-selection.js";

const limitedTo = (allowed: AllowedModels | null): ModelAccess => ({
  account: { providedBy: null, models: null },
  allowed,
  policy: null,
});
const unlimited = limitedTo(null);
const model = HarnessModelDescriptorSchema.parse({
  displayName: "GPT-6 Sol",
  isDefault: true,
  modelId: "gpt-6-sol",
  nativeModelId: "openai/gpt-6-sol",
  options: [
    {
      defaultValue: "medium",
      id: "effort",
      label: "Reasoning",
      type: "select",
      values: [
        { label: "Low", value: "low" },
        { label: "Medium", value: "medium" },
      ],
    },
    { defaultValue: false, id: "fast", label: "Fast mode", type: "toggle" },
  ],
  providerId: "openai",
});

function selection(options: Record<string, boolean | string | number> = {}) {
  return ModelSelectionSchema.parse({
    modelId: model.modelId,
    nativeModelId: "supplied-native-id",
    options,
    providerId: model.providerId,
  });
}

describe("Host model selection", () => {
  it("refuses a listed model that needs configuration, new or saved", () => {
    const unavailable = { ...model, unavailableReason: "Set the server context length" };
    for (const choice of ["new", "saved"] as const)
      expect(matchModelSelection([unavailable], selection(), choice, unlimited)).toEqual({
        kind: "model-unavailable",
        reason: unavailable.unavailableReason,
      });
  });

  it("admits the canonical pair and replaces a supplied native id with the catalog's", () => {
    const requested = selection({ effort: "low" });
    expect(matchModelSelection([model], requested, "new", unlimited)).toEqual({
      kind: "offered",
      model,
      selection: requested,
    });
    expect(storedModelSelection(requested, model)).toEqual({
      modelId: model.modelId,
      nativeModelId: "openai/gpt-6-sol",
      options: { effort: "low" },
      providerId: model.providerId,
    });
  });

  it("finds a model by id before an alias, and hands back the id", () => {
    const newer = HarnessModelDescriptorSchema.parse({
      ...model,
      aliases: ["sol", "gpt-6-sol-20251001"],
      modelId: "gpt-7-sol",
    });
    const wanted = (modelId: string) => ModelSelectionSchema.parse({ ...selection(), modelId });
    expect(findModel([newer, model], wanted("gpt-6-sol"))).toBe(model);
    expect(findModel([newer, { ...model, aliases: ["gpt-7-sol"] }], wanted("gpt-7-sol"))).toBe(
      newer,
    );
    for (const alias of ["sol", "SOL", "gpt-6-sol-20251001"])
      expect(matchModelSelection([model, newer], wanted(alias), "saved", unlimited)).toMatchObject({
        kind: "offered",
        selection: { modelId: "gpt-7-sol" },
      });
  });

  it("passes an id nobody lists on to the engine, with its options", () => {
    const unknown = ModelSelectionSchema.parse({ ...selection({ effort: "max" }), modelId: "x" });
    for (const choice of ["new", "saved"] as const) {
      const match = matchModelSelection([model], unknown, choice, unlimited);
      expect(match).toEqual({ kind: "unlisted", selection: unknown });
      if (match.kind !== "unlisted") continue;
      // The native id the Host stored still runs; one a client supplied is never stored.
      expect(runModelSelection(match.selection, match.model)).toEqual(unknown);
      expect(storedModelSelection(match.selection, match.model)).not.toHaveProperty(
        "nativeModelId",
      );
    }
  });

  it("refuses a new choice from a lab the account has no models of, and still runs a saved one", () => {
    const foreign = ModelSelectionSchema.parse({ ...selection(), providerId: "anthropic" });
    expect(matchModelSelection([model], foreign, "new", unlimited)).toEqual({
      kind: "model-unavailable",
      reason: "This account has no anthropic models",
    });
    expect(matchModelSelection([model], foreign, "saved", unlimited).kind).toBe("unlisted");
  });

  it("holds every choice to the person's limits, listed or not", () => {
    const unknown = ModelSelectionSchema.parse({ ...selection(), modelId: "gpt-7" });
    const only = limitedTo(
      AllowedModelsSchema.parse([{ providerId: "openai", modelId: "gpt-6-sol" }]),
    );
    const aliased = { ...model, aliases: ["sol"] };
    const alias = ModelSelectionSchema.parse({ ...selection(), modelId: "sol" });
    for (const choice of ["new", "saved"] as const) {
      expect(matchModelSelection([aliased], unknown, choice, only)).toMatchObject({
        kind: "model-unavailable",
        reason: "This model is disabled in AI settings.",
      });
      expect(matchModelSelection([aliased], alias, choice, only).kind).toBe("offered");
      expect(
        matchModelSelection(
          [aliased],
          unknown,
          choice,
          limitedTo(AllowedModelsSchema.parse([{ providerId: "openai" }])),
        ).kind,
      ).toBe("unlisted");
    }
  });

  it("refuses a fresh option id the catalog does not list but carries a saved one", () => {
    const requested = selection({ thinking: true });
    expect(matchModelSelection([model], requested, "new", unlimited)).toMatchObject({
      kind: "option-unavailable",
      optionId: "thinking",
    });
    const saved = matchModelSelection([model], requested, "saved", unlimited);
    expect(saved).toMatchObject({ kind: "offered", selection: { options: { thinking: true } } });
    expect(runModelSelection(requested, model).options).toEqual({
      effort: "medium",
      fast: false,
      thinking: true,
    });
  });

  it.each([
    { options: { effort: "retired" }, optionId: "effort" },
    { options: { effort: true }, optionId: "effort" },
    { options: { fast: "true" }, optionId: "fast" },
    { options: { fast: 1 }, optionId: "fast" },
  ])(
    "refuses an invalid new value and runs a saved one at its default",
    ({ options, optionId }) => {
      const requested = selection(options);
      expect(matchModelSelection([model], requested, "new", unlimited)).toMatchObject({
        kind: "option-unavailable",
        optionId,
      });
      const saved = matchModelSelection([model], requested, "saved", unlimited);
      expect(saved).toMatchObject({ kind: "offered", selection: { options: {} } });
      if (saved.kind === "offered")
        expect(runModelSelection(saved.selection, saved.model).options).toEqual({
          effort: "medium",
          fast: false,
        });
    },
  );

  it("materializes missing defaults while preserving explicit values", () => {
    const requested = selection({ effort: "low", fast: true });
    expect(runModelSelection(requested, model)).toEqual({
      modelId: model.modelId,
      nativeModelId: model.nativeModelId,
      options: { effort: "low", fast: true },
      providerId: model.providerId,
    });
    expect(runModelSelection(selection(), model).options).toEqual({
      effort: "medium",
      fast: false,
    });
  });

  it("drops a previous endpoint's native id when the current catalog has no native id", () => {
    const withoutNative = HarnessModelDescriptorSchema.parse({
      ...model,
      nativeModelId: undefined,
    });
    expect(runModelSelection(selection(), withoutNative)).toEqual({
      modelId: model.modelId,
      options: { effort: "medium", fast: false },
      providerId: model.providerId,
    });
  });
});
