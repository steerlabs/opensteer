import { describe, expect, it, vi } from "vitest";
import { LayoutPhaseStore } from "./workspace-context.js";

describe("LayoutPhaseStore", () => {
  it("tells the dock's motion and the seams apart, so neither ends the other's", () => {
    const layout = new LayoutPhaseStore();
    const heard = vi.fn();
    layout.subscribe(() => heard(layout.get()));

    layout.set("settling");
    layout.hold(true);
    // The dock finishing its slide leaves a held seam dragging.
    layout.set("settled");
    expect(layout.get()).toBe("dragging");

    layout.set("settling");
    layout.hold(true);
    layout.hold(false);
    // One seam coming to rest leaves the other's drag.
    expect(layout.get()).toBe("dragging");
    layout.hold(false);
    // The last seam at rest hands back to the dock still sliding.
    expect(layout.get()).toBe("settling");
    layout.set("settled");
    expect(layout.get()).toBe("settled");

    expect(heard.mock.calls).toEqual([["settling"], ["dragging"], ["settling"], ["settled"]]);
  });
});
