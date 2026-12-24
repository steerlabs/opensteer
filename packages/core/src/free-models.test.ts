import { expect, it } from "vitest";
import { freeModelLine } from "./free-models.js";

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
  expect(freeModelLine(model("big-pickle", "somebody-else"))).toBeNull();
});
