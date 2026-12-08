import { describe, expect, it } from "vitest";
import { isBrowserPageKey, workspaceActionForKey, workspaceTabKey } from "./shortcuts.js";

describe("workspace and page shortcuts", () => {
  const chord = (key: string, modifiers?: Partial<KeyboardEvent>) => ({
    key,
    code: "",
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...modifiers,
  });

  it.each([
    ["k", "search", "search"],
    ["\\", "sidebar", "sidebar"],
    ["s", "sidebar", null],
    ["n", "new-task", "new-task"],
    [".", "computer", "computer"],
  ])("routes %s once at the workspace", (key, desktop, web) => {
    const event = chord(key);
    expect(workspaceActionForKey(event, true)).toBe(desktop);
    expect(workspaceActionForKey(event, false)).toBe(web);
    expect(isBrowserPageKey(event)).toBe(false);
  });

  it("only assigns shifted Copy Link on desktop", () => {
    expect(workspaceActionForKey(chord("C", { shiftKey: true }), true)).toBe("copy-link");
    expect(workspaceActionForKey(chord("C", { shiftKey: true }), false)).toBeNull();
    expect(workspaceActionForKey(chord("c"), true)).toBeNull();
    expect(isBrowserPageKey(chord("C", { shiftKey: true }))).toBe(false);
  });

  it("routes page navigation and find independently of workspace commands", () => {
    for (const event of [
      chord("l"),
      chord("r"),
      chord("R", { shiftKey: true }),
      chord("["),
      chord("]"),
      chord("f"),
      chord("g"),
      chord("G", { shiftKey: true }),
      chord("Escape", { metaKey: false }),
      chord("F6", { metaKey: false }),
    ]) {
      expect(workspaceActionForKey(event, true)).toBeNull();
      expect(isBrowserPageKey(event)).toBe(true);
    }
    expect(workspaceActionForKey(chord("ArrowUp", { altKey: true }), true)).toBe("task");
    expect(workspaceActionForKey(chord("ArrowDown", { altKey: true }), true)).toBe("task");
  });
});

describe("workspace tab switch keys", () => {
  it.each([
    ["ArrowLeft", "ArrowLeft", true, false, "previous-tab"],
    ["ArrowRight", "ArrowRight", true, false, "next-tab"],
    ["{", "BracketLeft", false, true, "previous-tab"],
    ["}", "BracketRight", false, true, "next-tab"],
    ["[", "BracketLeft", false, true, "previous-tab"],
    ["]", "BracketRight", false, true, "next-tab"],
  ])("maps %s (%s), alt=%s shift=%s", (key, code, altKey, shiftKey, type) => {
    expect(
      workspaceTabKey({
        key,
        code,
        altKey,
        shiftKey,
        metaKey: true,
        ctrlKey: false,
      } as KeyboardEvent),
    ).toEqual({ type });
  });
  it("does not confuse history navigation or caret movement with tab switching", () => {
    for (const [key, code, metaKey, altKey, shiftKey] of [
      ["[", "BracketLeft", true, false, false],
      ["ArrowLeft", "ArrowLeft", false, true, false],
      ["ArrowRight", "ArrowRight", true, true, true],
    ] as const)
      expect(
        workspaceTabKey({ key, code, metaKey, altKey, shiftKey, ctrlKey: false } as KeyboardEvent),
      ).toBeNull();
  });
});
