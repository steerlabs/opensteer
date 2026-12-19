import { describe, expect, it } from "vitest";
import { createPickerNavState, railShortcutTarget, reducePickerNav } from "./picker-navigation.js";

describe("picker navigation reducer", () => {
  it("wraps vertical movement across models and options", () => {
    const ctx = { modelCount: 3, optionCount: 2 };
    let state = createPickerNavState(0);

    state = reducePickerNav(state, { type: "move-up" }, ctx).state;
    expect(state.activeIndex).toBe(2);

    state = reducePickerNav(state, { type: "move-down" }, ctx).state;
    expect(state.activeIndex).toBe(0);

    state = reducePickerNav(state, { type: "focus-options" }, ctx).state;
    expect(state.focusColumn).toBe("options");
    expect(state.optionIndex).toBe(0);

    state = reducePickerNav(state, { type: "move-down" }, ctx).state;
    expect(state.optionIndex).toBe(1);
    state = reducePickerNav(state, { type: "move-down" }, ctx).state;
    expect(state.optionIndex).toBe(0);
  });

  it("moves focus to options when picking a model with options, or closes when it has none", () => {
    const ctx = { modelCount: 3, optionCount: 4 };
    const pickedWithOptions = reducePickerNav(
      createPickerNavState(1),
      { type: "model-picked", hasOptions: true },
      ctx,
    );
    expect(pickedWithOptions.effect).toBe("none");
    expect(pickedWithOptions.state.focusColumn).toBe("options");

    const pickedWithoutOptions = reducePickerNav(
      createPickerNavState(1),
      { type: "model-picked", hasOptions: false },
      { modelCount: 3, optionCount: 0 },
    );
    expect(pickedWithoutOptions.effect).toBe("close");
  });

  it("steps Escape cleanly from options -> clear query -> close", () => {
    const ctx = { modelCount: 3, optionCount: 2 };
    const inOptions = { activeIndex: 1, focusColumn: "options" as const, optionIndex: 1 };

    const esc1 = reducePickerNav(inOptions, { type: "escape", hasQuery: true }, ctx);
    expect(esc1.effect).toBe("none");
    expect(esc1.state.focusColumn).toBe("models");

    const esc2 = reducePickerNav(esc1.state, { type: "escape", hasQuery: true }, ctx);
    expect(esc2.effect).toBe("clear-query");

    const esc3 = reducePickerNav(esc2.state, { type: "escape", hasQuery: false }, ctx);
    expect(esc3.effect).toBe("close");
  });

  it("maps 1-based Cmd/Alt+1..9 digits to rail targets", () => {
    const rail = ["__favorites__", "claude", "codex", "fx"];
    expect(railShortcutTarget(rail, 1)).toBe("__favorites__");
    expect(railShortcutTarget(rail, 4)).toBe("fx");
    expect(railShortcutTarget(rail, 5)).toBeNull();
    expect(railShortcutTarget(rail, 0)).toBeNull();
  });
});
