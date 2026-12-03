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

it("attaches and detaches viewport observers when autofill activates and releases with remote editing off", () => {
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
  const emitted: Array<Record<string, unknown>> = [];

  const owner = installEditingObserver(
    (payload) => {
      emitted.push(JSON.parse(payload) as Record<string, unknown>);
    },
    {
      personFill: true,
      personSave: false,
      initialRemote: false,
    },
  );

  try {
    let fieldY = 120;
    const input = document.createElement("input");
    input.type = "password";
    input.style.visibility = "visible";
    input.style.display = "block";
    vi.spyOn(input, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          x: 20,
          y: fieldY,
          width: 200,
          height: 32,
          top: fieldY,
          left: 20,
          right: 220,
          bottom: fieldY + 32,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    document.body.append(input);

    // Focus with remote editing off: listeners stay detached while idle.
    input.focus();
    document.dispatchEvent(new Event("focusin", { bubbles: true }));
    flushRaf();
    expect(docAdd.mock.calls.some(([type]) => type === "scroll")).toBe(false);

    // Trusted ArrowDown activates autofill binding and attaches scroll observers immediately.
    const arrowDown = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true });
    Object.defineProperty(arrowDown, "isTrusted", { value: true });
    input.dispatchEvent(arrowDown);

    expect(docAdd.mock.calls.some(([type]) => type === "scroll")).toBe(true);
    const activatedEvent = emitted.find((entry) => entry.kind === "person-fill");
    expect(activatedEvent).toMatchObject({
      kind: "person-fill",
      activated: true,
      box: { x: 20, y: 120, width: 200, height: 32 },
    });

    // Scrolling updates the autofill popup coordinates so it continues following the field.
    fieldY = 80;
    document.dispatchEvent(new Event("scroll"));
    flushRaf();

    const fillEvents = emitted.filter((entry) => entry.kind === "person-fill");
    expect(fillEvents.at(-1)).toMatchObject({
      kind: "person-fill",
      activated: false,
      box: { x: 20, y: 80, width: 200, height: 32 },
    });

    // Releasing the binding detaches the viewport listeners when remote editing is off.
    owner.release(String(activatedEvent?.bindingId));
    expect(docRemove.mock.calls.some(([type]) => type === "scroll")).toBe(true);
  } finally {
    owner.stop();
  }
});
