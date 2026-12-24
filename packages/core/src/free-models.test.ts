import { expect, it } from "vitest";
import { freeModelLine } from "./free-models.js";
import { catalogDefaultModel } from "./model-candidates.js";
import { ModelSelectionSchema } from "./models.js";

const model = (modelId: string, providerId = "opencode") => ({ modelId, providerId });

it("says what a free model's maker does with what people write, and assumes the worst of others", () => {
  const mayUse = "Free, from OpenCode. What you write may be used to improve it.";
  expect(freeModelLine(model("big-pickle"))).toBe(mayUse);
  // One nobody has read about.
  expect(freeModelLine(model("brand-new-free"))).toBe(mayUse);
  expect(freeModelLine(model("hy4-flash-free"))).toBe("Free, from OpenCode.");
  expect(freeModelLine(model("muse-ember-1.1-free"))).toBe(
    "Free, from OpenCode. What you write is kept for 30 days.",
  );
  expect(freeModelLine(model("claude-opus-5-6", "anthropic"))).toBeNull();
  // An account with a key of the person's own lists it under its maker.
  expect(freeModelLine(model("muse-ember-1.1-free", "meta"))).toContain("30 days");
});

it("starts by itself only on a free model whose maker keeps nothing", () => {
  const offered = (modelId: string, providerId = "opencode") => ({
    ...ModelSelectionSchema.parse({ modelId, options: {}, providerId }),
    displayName: modelId,
    isDefault: false,
    options: [],
  });
  const starts = (recommended: ReturnType<typeof offered>, ...rest: (typeof recommended)[]) =>
    catalogDefaultModel({
      status: "ready",
      models: [{ ...recommended, isDefault: true }, ...rest],
    })?.modelId ?? null;
  const pickle = offered("big-pickle");
  expect(starts(pickle, offered("iceman-free"), offered("hy4-flash-free"))).toBe("hy4-flash-free");
  // Kept for 30 days, or nobody has read about it: the person chooses.
  expect(starts(pickle, offered("muse-ember-1.1-free"), offered("brand-new-free"))).toBeNull();
  // What an account of the person's own recommends stands.
  expect(starts(offered("claude-opus-5-6", "anthropic"), offered("hy4-flash-free"))).toBe(
    "claude-opus-5-6",
  );
});
