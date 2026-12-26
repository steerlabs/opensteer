import { describe, expect, it } from "vitest";
import { companyPolicy } from "./company-policy.js";
import { AllowedModelsSchema } from "./execution-preferences.js";
import { catalogDefaultModelSelection, needsEndpointChoice } from "./model-candidates.js";
import { applyModelAccess, matchModelSelection, type ModelAccess } from "./model-selection.js";
import { enforceableAccessMode, ModelSelectionSchema } from "./models.js";

const acme = companyPolicy({ limits: { access: null, companyOnly: [] } }, "Acme");
const own = { providedBy: null, models: null };
const access = (more: Partial<ModelAccess> = {}): ModelAccess => ({
  account: own,
  allowed: null,
  policy: null,
  ...more,
});
const given = (...models: string[]) =>
  access({ account: { providedBy: "ai", models: new Set(models) }, policy: acme });
const pick = (modelId: string, providerId = "openai") =>
  ModelSelectionSchema.parse({ modelId, options: {}, providerId });
const listed = (modelId: string, isDefault = false) => ({
  ...pick(modelId),
  displayName: modelId,
  isDefault,
  options: [],
});
const models = [listed("gpt-6-sol", true), listed("gpt-6-luna"), listed("acme-large")];

describe("a catalog under limits", () => {
  it("is the same object where nothing is limited, and never changes the Runner's own", () => {
    const catalog = { status: "ready", models };
    expect(applyModelAccess(catalog, access())).toBe(catalog);
    expect(applyModelAccess(catalog, given("acme-large")).models[0]).toEqual({
      ...models[0],
      isDefault: false,
      unavailableReason: "Not allowed by Acme.",
      withheld: true,
    });
    expect(models[0]).not.toHaveProperty("unavailableReason");
  });

  it("says of the person's own limit exactly what it always did", () => {
    const allowed = AllowedModelsSchema.parse([{ providerId: "anthropic" }]);
    const limited = applyModelAccess({ models }, access({ allowed }));
    expect(limited.models).toStrictEqual(
      models.map((model) => ({
        ...model,
        unavailableReason: "This model is disabled in AI settings.",
      })),
    );
  });

  it("keeps what a model says of itself, unless the company withholds it anyway", () => {
    const needsSetup = {
      ...listed("gpt-6-sol"),
      needsContextWindow: true as const,
      unavailableReason: "Set the context length",
    };
    const allowed = AllowedModelsSchema.parse([{ providerId: "anthropic" }]);
    const limited = (limits: ModelAccess) => applyModelAccess({ models: [needsSetup] }, limits);
    expect(limited(access({ allowed })).models[0]).toBe(needsSetup);
    expect(limited(given("gpt-6-sol")).models[0]).toBe(needsSetup);
    // Setting it would change nothing, so it does not say that it is the only thing missing.
    expect(limited(given("acme-large")).models[0]).toEqual({
      ...listed("gpt-6-sol"),
      unavailableReason: "Not allowed by Acme.",
      withheld: true,
    });
  });

  it("starts a company's account on the first model its rules name that runs", () => {
    const start = (limits: ModelAccess) =>
      catalogDefaultModelSelection(applyModelAccess({ status: "ready", models }, limits))?.modelId;
    // The engine's own default, where the company has it.
    expect(start(given("gpt-6-luna", "gpt-6-sol"))).toBe("gpt-6-sol");
    expect(start(given("not-offered", "acme-large", "gpt-6-luna"))).toBe("acme-large");
    expect(start(given("not-offered"))).toBeUndefined();
    // The person's own limit picks nothing for them.
    const allowed = AllowedModelsSchema.parse([{ providerId: "openai", modelId: "gpt-6-luna" }]);
    expect(start(access({ allowed }))).toBeUndefined();
  });
});

describe("a choice under limits", () => {
  it("refuses a model the company did not name, listed or not, new or saved", () => {
    for (const choice of ["new", "saved"] as const) {
      const kind = (modelId: string, limits: ModelAccess) =>
        matchModelSelection(models, pick(modelId), choice, limits);
      expect(kind("gpt-6-luna", given("gpt-6-luna")).kind).toBe("offered");
      for (const modelId of ["gpt-6-sol", "unknown"])
        expect(kind(modelId, given("gpt-6-luna"))).toEqual({
          kind: "model-unavailable",
          reason: "Not allowed by Acme.",
        });
      // It named one the gateway does not list: the engine answers for that.
      expect(kind("gpt-7", given("gpt-7")).kind).toBe("unlisted");
    }
  });

  it("refuses every model of a personal account while only the company's may work", () => {
    const policy = companyPolicy({ limits: { access: null, companyOnly: ["accounts"] } }, "Acme");
    for (const modelId of ["gpt-6-sol", "unknown"])
      expect(matchModelSelection(models, pick(modelId), "saved", access({ policy }))).toEqual({
        kind: "model-unavailable",
        reason: "Not allowed by Acme.",
      });
  });

  it("takes a list that already carries the limits at its word", () => {
    expect(matchModelSelection(models, pick("gpt-6-sol"), "saved", null).kind).toBe("offered");
    expect(matchModelSelection(models, pick("unknown"), "saved", null).kind).toBe(
      "model-unavailable",
    );
  });
});

it("needs the person's word for an endpoint of their own, not for the company's", () => {
  const sourceId = "openai-compatible";
  expect(needsEndpointChoice({ sourceId })).toBe(true);
  expect(needsEndpointChoice({ sourceId, company: { required: true } })).toBe(false);
});

describe("the mode an engine runs work in", () => {
  it("is exactly the one asked for without a ceiling", () => {
    expect(enforceableAccessMode(["approval-required"], "auto", null)).toBeNull();
    expect(enforceableAccessMode(["auto"], "auto", null)).toBe("auto");
    expect(enforceableAccessMode(undefined, "auto", null)).toBe("auto");
  });

  it("is at most the ceiling, else the engine's next stricter one, else none", () => {
    const every = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const;
    expect(enforceableAccessMode(every, "full-access", "auto")).toBe("auto");
    expect(enforceableAccessMode(every, "approval-required", "auto")).toBe("approval-required");
    expect(enforceableAccessMode(undefined, "full-access", "auto")).toBe("auto");
    expect(enforceableAccessMode(["full-access", "approval-required"], "full-access", "auto")).toBe(
      "approval-required",
    );
    expect(enforceableAccessMode(["full-access"], "full-access", "auto")).toBeNull();
  });
});
