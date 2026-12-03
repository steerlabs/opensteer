// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from "vitest";
import { installEditingObserver } from "./editing-dom.js";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it("attaches scroll/resize viewport observers only while an editable field is focused", () => {
  const rafCallbacks: FrameRequestCallback[] = [];
  vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
    rafCallbacks.push(cb);
    return rafCallbacks.length;
  });
  vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => undefined);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);

  const flushRaf = () => {
    for (const cb of rafCallbacks.splice(0)) cb(performance.now());
  };

  const docAdd = vi.spyOn(document, "addEventListener");
  const docRemove = vi.spyOn(document, "removeEventListener");
  const winAdd = vi.spyOn(window, "addEventListener");
  const winRemove = vi.spyOn(window, "removeEventListener");

  const owner = installEditingObserver(vi.fn(), {
    personFill: true,
    personSave: false,
    initialRemote: true,
  });

  try {
    // At rest (no editable field focused), zero scroll or resize listeners are attached.
    expect(docAdd.mock.calls.some(([type]) => type === "scroll")).toBe(false);
    expect(winAdd.mock.calls.some(([type]) => type === "resize")).toBe(false);

    // Focusing an editable field attaches passive scroll & resize listeners.
    const input = document.createElement("input");
    input.type = "text";
    document.body.append(input);
    input.focus();
    document.dispatchEvent(new Event("focusin", { bubbles: true }));
    flushRaf();

    expect(docAdd.mock.calls.some(([type]) => type === "scroll")).toBe(true);
    expect(winAdd.mock.calls.some(([type]) => type === "resize")).toBe(true);

    // Blurring detaches them cleanly so scrolling/resizing incurs zero observer work.
    input.blur();
    window.dispatchEvent(new Event("blur"));
    flushRaf();

    expect(docRemove.mock.calls.some(([type]) => type === "scroll")).toBe(true);
    expect(winRemove.mock.calls.some(([type]) => type === "resize")).toBe(true);
  } finally {
    owner.stop();
  }
});
