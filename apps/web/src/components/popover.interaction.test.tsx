// @vitest-environment happy-dom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Popover, PopoverSheetHost } from "./popover.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let anchor: HTMLButtonElement;
beforeEach(() => {
  const host = document.createElement("div");
  anchor = document.createElement("button");
  document.body.append(host, anchor);
  root = createRoot(host);
  const rect = new DOMRect(10, 10, 80, 32);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue(
    Object.assign([rect], { item: () => rect }),
  );
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, "opensteerDesktop");
  document.body.replaceChildren();
});

function press(target: EventTarget) {
  act(() => {
    target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
  });
}

function escape(isComposing = false) {
  act(() => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape", isComposing }),
    );
  });
}

function open(returnFocusTo: HTMLElement | null = null) {
  const close = vi.fn(() => root.render(null));
  act(() => {
    root.render(
      <Popover anchor={anchor} label="Actions" onClose={close} returnFocusTo={returnFocusTo}>
        <button onClick={close} type="button">
          Done
        </button>
      </Popover>,
    );
  });
  return close;
}

it("leaves the toggle to the trigger and restores focus on explicit close and Escape", () => {
  const trigger = document.createElement("button");
  document.body.append(trigger);
  const close = open(trigger);
  trigger.onclick = close;
  press(trigger);
  expect(close).not.toHaveBeenCalled();
  act(() => trigger.click());
  expect(close).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(trigger);

  open(trigger);
  escape();
  expect(document.activeElement).toBe(trigger);

  open();
  act(() => document.querySelector<HTMLButtonElement>(".popover button")!.click());
  expect(document.activeElement).toBe(anchor);
});

it("leaves an outside press to its target without focusing the trigger, even briefly", () => {
  const outside = document.createElement("input");
  document.body.append(outside);
  const focus = vi.spyOn(anchor, "focus");
  const close = open();
  const received = vi.fn();
  outside.addEventListener("pointerdown", received);
  press(outside);
  expect(received).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(focus).not.toHaveBeenCalled();
});

it("dismisses on window blur without returning focus", () => {
  const focus = vi.spyOn(anchor, "focus");
  const close = open();
  act(() => {
    window.dispatchEvent(new Event("blur"));
  });
  expect(close).toHaveBeenCalledOnce();
  expect(focus).not.toHaveBeenCalled();
});

it("listens for blur in the sheet's own window", () => {
  const panel = window.open("", "_blank")!;
  const trigger = panel.document.createElement("button");
  const slot = panel.document.createElement("div");
  panel.document.body.append(trigger, slot);
  const close = vi.fn(() => root.render(null));
  act(() => {
    root.render(
      <PopoverSheetHost value={{ slot, onPresent: () => () => {} }}>
        <Popover anchor={trigger} label="Actions" onClose={close}>
          <button type="button">Done</button>
        </Popover>
      </PopoverSheetHost>,
    );
  });
  window.dispatchEvent(new Event("blur"));
  expect(close).not.toHaveBeenCalled();
  act(() => {
    panel.dispatchEvent(new Event("blur"));
  });
  expect(close).toHaveBeenCalledOnce();
  expect(slot.childElementCount).toBe(0);
  panel.close();
});

it("ignores uninitialized desktop focus and dismisses once on deactivation plus blur", async () => {
  const initial = Promise.withResolvers<boolean>();
  type FocusEvent = { type: "window-focus"; focused: boolean };
  let emit!: (event: FocusEvent) => void;
  Reflect.set(window, "opensteerDesktop", {
    browserPresentation: {
      acquireOverlay: async () => {},
      releaseOverlay: async () => {},
      windowFocused: () => initial.promise,
      onEvent: (listener: typeof emit) => {
        emit = listener;
        return () => {};
      },
    },
  });
  const focus = vi.spyOn(anchor, "focus");
  const close = open();
  window.dispatchEvent(new Event("focus"));
  await act(async () => initial.resolve(false));
  expect(close).not.toHaveBeenCalled();
  expect(document.querySelector(".popover")).not.toBeNull();
  act(() => {
    emit({ type: "window-focus", focused: true });
    emit({ type: "window-focus", focused: false });
    expect(close).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event("blur"));
  });
  expect(close).toHaveBeenCalledOnce();
  expect(focus).not.toHaveBeenCalled();
});

it.each(["floating", "sheet"])(
  "gives only the deepest %s menu Escape, outside composition",
  (mode) => {
    function Submenu() {
      const [row, setRow] = useState<HTMLButtonElement | null>(null);
      return (
        <>
          <button type="button" onClick={(event) => setRow(event.currentTarget)}>
            More
          </button>
          {row && (
            <Popover
              anchor={row}
              parent={row.parentElement}
              label="More"
              onClose={() => setRow(null)}
            >
              <button type="button">Child action</button>
            </Popover>
          )}
        </>
      );
    }
    const slot = document.createElement("div");
    document.body.append(slot);
    const host = mode === "sheet" ? { slot, onPresent: () => () => {} } : null;
    const close = vi.fn(() => root.render(null));
    act(() => {
      root.render(
        <PopoverSheetHost value={host}>
          <Popover anchor={anchor} label="Actions" onClose={close}>
            <Submenu />
          </Popover>
        </PopoverSheetHost>,
      );
    });
    const row = document.querySelector<HTMLButtonElement>('[aria-label="Actions"] button')!;
    act(() => row.click());
    const child = document.querySelector('[aria-label="More"] button')!;
    expect(document.activeElement).toBe(child);
    press(child);
    escape(true);
    expect(child.isConnected).toBe(true);
    escape();
    expect(child.isConnected).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(row);
    escape();
    expect(close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(anchor);
  },
);
