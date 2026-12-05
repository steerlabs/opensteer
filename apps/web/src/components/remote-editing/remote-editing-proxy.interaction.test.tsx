// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  EditingClipboardPayloadItem,
  EditingOperation,
  EditingTargetAbilities,
} from "@opensteer/client/editing";
import type { EditingContext } from "@opensteer/protocol/editing";
import { RemoteEditingProxy, type RemoteEditingProxyHandle } from "./remote-editing-proxy.js";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const abilities: EditingTargetAbilities = {
  composition: true,
  rangeEdits: true,
  commands: true,
  clipboard: "full",
};
const context: EditingContext = {
  contextId: "00000000-0000-4000-8000-000000000001",
  field: {
    kind: "text",
    multiline: true,
    sensitive: false,
    inputMode: "email",
    enterKeyHint: "send",
    autocapitalize: "words",
  },
  caret: { x: 0.2, y: 0.3, height: 0.03 },
};
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "opensteerDesktop");
});
function setup(
  options: {
    context?: EditingContext | null;
    insideForm?: boolean;
    abilities?: EditingTargetAbilities;
    enabled?: boolean;
    onKey?: (event: KeyboardEvent) => boolean;
    /** The wire delivers the page's own clipboard writes, as a browser page's does. */
    pageWrites?: boolean;
  } = {},
) {
  const container = document.createElement(options.insideForm ? "form" : "div");
  document.body.append(container);
  root = createRoot(container);
  const operations: EditingOperation[] = [];
  const leave = vi.fn();
  let handle: RemoteEditingProxyHandle | null = null;
  let pageWrite: ((items: readonly EditingClipboardPayloadItem[]) => void) | null = null;
  const wire = {
    send: vi.fn(async (operation: EditingOperation) => {
      operations.push(operation);
      return undefined;
    }),
    ...(options.pageWrites
      ? {
          subscribeClipboard: (
            onWritten: (items: readonly EditingClipboardPayloadItem[]) => void,
          ) => {
            pageWrite = onWritten;
            return () => {
              pageWrite = null;
            };
          },
        }
      : {}),
  };
  const render = (next: typeof options = {}) =>
    act(() => {
      root?.render(
        <RemoteEditingProxy
          abilities={next.abilities ?? options.abilities ?? abilities}
          caret={{ left: 120, top: 65, height: 18 }}
          context={
            next.context === undefined
              ? options.context === undefined
                ? context
                : options.context
              : next.context
          }
          enabled={next.enabled ?? options.enabled ?? true}
          label="Remote keyboard"
          onKey={options.onKey}
          onLeave={leave}
          platform="mac"
          ref={(value) => {
            handle = value;
          }}
          wire={wire}
        />,
      );
    });
  render();
  const element = () =>
    container.querySelector<HTMLTextAreaElement | HTMLInputElement>("textarea,input")!;
  return {
    container,
    operations,
    wire,
    leave,
    element,
    render,
    focusTouch: () => act(() => handle?.focus(true)),
    pointerDown: () => act(() => handle?.pointerDown()),
    activate: () => act(() => handle?.activate()),
    pageWrite: (items: readonly EditingClipboardPayloadItem[]) => act(() => pageWrite?.(items)),
    pasteFromMenu: (contextId?: string) => act(() => handle?.pasteFromMenu(contextId)),
  };
}
function input(
  element: HTMLTextAreaElement | HTMLInputElement,
  value: string,
  composing = false,
  inputType = "insertText",
) {
  act(() => {
    element.value = value;
    element.setSelectionRange(value.length, value.length);
    element.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType, isComposing: composing, data: value }),
    );
  });
}
function composition(element: HTMLElement, type: string, data = "") {
  const event = new CompositionEvent(type, { bubbles: true, data });
  Object.defineProperty(event, "data", { value: data });
  act(() => {
    element.dispatchEvent(event);
  });
}

describe("real shared proxy element", () => {
  it.each([
    {
      name: "range-editable text",
      target: abilities,
      fieldContext: context,
      spellcheck: "true",
      autocomplete: null,
      autocorrect: "on",
      capitalization: "words",
      tag: "TEXTAREA",
    },
    {
      name: "local preedit with range edits",
      target: { ...abilities, composition: false },
      fieldContext: context,
      spellcheck: "true",
      autocomplete: null,
      autocorrect: "on",
      capitalization: "words",
      tag: "TEXTAREA",
    },
    {
      name: "sensitive password",
      target: abilities,
      fieldContext: { ...context, field: { ...context.field!, sensitive: true } },
      spellcheck: "false",
      autocomplete: "off",
      autocorrect: "off",
      capitalization: "off",
      tag: "INPUT",
    },
    {
      name: "legacy text",
      target: { ...abilities, rangeEdits: false },
      fieldContext: context,
      spellcheck: "false",
      autocomplete: "off",
      autocorrect: "off",
      capitalization: "off",
      tag: "TEXTAREA",
    },
    {
      name: "legacy password",
      target: { ...abilities, rangeEdits: false },
      fieldContext: { ...context, field: { ...context.field!, sensitive: true } },
      spellcheck: "false",
      autocomplete: "off",
      autocorrect: "off",
      capitalization: "off",
      tag: "INPUT",
    },
    {
      name: "non-editable surface",
      target: abilities,
      fieldContext: { ...context, field: null },
      spellcheck: "false",
      autocomplete: "off",
      autocorrect: "off",
      capitalization: "off",
      tag: "TEXTAREA",
    },
    {
      name: "no target context",
      target: abilities,
      fieldContext: null,
      spellcheck: "false",
      autocomplete: "off",
      autocorrect: "off",
      capitalization: "off",
      tag: "TEXTAREA",
    },
    {
      name: "text without capitalization hint",
      target: abilities,
      fieldContext: {
        ...context,
        field: { kind: "text" as const, multiline: true, sensitive: false },
      },
      spellcheck: "true",
      autocomplete: null,
      autocorrect: "on",
      capitalization: "off",
      tag: "TEXTAREA",
    },
    {
      name: "password without keyboard hints",
      target: abilities,
      fieldContext: {
        ...context,
        field: { kind: "text" as const, multiline: false, sensitive: true },
      },
      spellcheck: "false",
      autocomplete: "off",
      autocorrect: "off",
      capitalization: "off",
      tag: "INPUT",
    },
  ])(
    "keyboard suggestions follow mirror authority: $name",
    ({ target, fieldContext, spellcheck, autocomplete, autocorrect, capitalization, tag }) => {
      const { element, container } = setup({
        abilities: target,
        context: fieldContext,
        insideForm: true,
      });
      expect(element().tagName).toBe(tag);
      expect(element().getAttribute("autocomplete")).toBe(autocomplete);
      expect(element().getAttribute("spellcheck")).toBe(spellcheck);
      expect(element().getAttribute("autocorrect")).toBe(autocorrect);
      expect(element().getAttribute("autocapitalize")).toBe(capitalization);
      expect(element().getAttribute("writingsuggestions")).toBe(target.rangeEdits ? null : "false");
      expect(element().getAttribute("inputmode")).toBe(
        fieldContext?.field ? (fieldContext.field.inputMode ?? null) : "none",
      );
      expect(element().getAttribute("enterkeyhint")).toBe(
        fieldContext?.field?.enterKeyHint ?? null,
      );
      expect(element().getAttribute("name")).toBeNull();
      expect(element().getAttribute("id")).toBeNull();
      // Happy DOM 20 ignores explicit form owners; the native probe checks form === null.
      expect(element().getAttribute("form")).toBe("");
      expect(container.querySelector("label")).toBeNull();
      if (tag === "INPUT") expect(element().getAttribute("type")).toBe("password");
    },
  );
  it("sends a printable key with text once and keeps its native echo as context", () => {
    const { element, operations } = setup();
    const field = element();
    act(() => {
      field.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "a", code: "KeyA" }),
      );
    });
    input(field, "a");
    expect(operations).toMatchObject([{ kind: "key", keystroke: { text: "a" } }]);
    expect(field.value).toBe("a");
  });
  it("never clears preedit in input/composition handlers and commits repeated syllables", () => {
    const { element, operations } = setup();
    const field = element();
    composition(field, "compositionstart");
    input(field, "한", true, "insertCompositionText");
    expect(field.value).toBe("한");
    composition(field, "compositionend", "한");
    composition(field, "compositionstart");
    input(field, "한한", true, "insertCompositionText");
    composition(field, "compositionend", "한");
    expect(operations.filter((op) => op.kind === "edit")).toHaveLength(2);
  });
  // CU5, CW9: a composition the wire refused before it left is told back to the reducer, so its
  // next update is a fresh start again (it restates what it replaces) instead of an update the
  // page never saw the start of.
  it("sends a composition the wire refused again as a fresh start", async () => {
    const { element, operations, wire } = setup();
    let refuse = true;
    wire.send.mockImplementation(async (operation: EditingOperation) => {
      if (operation.kind === "compose" && refuse) {
        refuse = false;
        throw new Error("The socket is closed.");
      }
      operations.push(operation);
      return undefined;
    });
    const field = element();
    composition(field, "compositionstart");
    input(field, "한", true, "insertCompositionText");
    // The wire's refusal comes back before the person goes on.
    await act(async () => undefined);
    input(field, "한글", true, "insertCompositionText");
    const composes = operations.filter((operation) => operation.kind === "compose");
    expect(composes).toHaveLength(1);
    expect(composes[0]).toMatchObject({ composition: { text: "한글", before: "", after: "" } });
  });
  it("says a refusal of input that never left in its own words, and only an unknown outcome as unconfirmed", async () => {
    // Real Mac, 200 characters at once: the client refused the batches past its 128 unanswered;
    // they never left, yet the person read "Couldn't confirm this change."
    const { DisplayEditingRefusal } = await import("@opensteer/client/integrations");
    const { container, element, wire } = setup();
    wire.send.mockImplementationOnce(async () => {
      throw new DisplayEditingRefusal("capacity", "This device is still catching up. Try again.");
    });
    input(element(), "a");
    await act(async () => undefined);
    expect(container.textContent).toContain("This device is still catching up. Try again.");
    expect(container.textContent).not.toContain("Couldn’t confirm");
    expect(container.textContent).not.toContain("Couldn't confirm");
    wire.send.mockImplementationOnce(async () => {
      throw new Error("The answer was lost.");
    });
    input(element(), "ab");
    await act(async () => undefined);
    expect(container.textContent).toMatch(/Couldn.t confirm this change/);
  });
  it("takes back a refusal of input that never left once the device has answered what was waiting", async () => {
    // Real Mac, one long burst: "This device is still catching up. Try again." appeared at once and
    // was still there more than 20 s later, after the device had caught up and typing worked.
    const { DisplayEditingRefusal } = await import("@opensteer/client/integrations");
    const { container, element, wire } = setup();
    const waiting: (() => void)[] = [];
    wire.send.mockImplementation(
      () => new Promise<undefined>((resolve) => waiting.push(() => resolve(undefined))),
    );
    input(element(), "a");
    input(element(), "ab");
    wire.send.mockImplementationOnce(async () => {
      throw new DisplayEditingRefusal("capacity", "This device is still catching up. Try again.");
    });
    input(element(), "abc");
    await act(async () => undefined);
    // True while the device is still answering what it was sent.
    expect(container.textContent).toContain("This device is still catching up. Try again.");
    await act(async () => waiting.shift()!());
    expect(container.textContent).toContain("This device is still catching up. Try again.");
    // Everything waiting has been answered: the device takes input again, and the words go.
    await act(async () => waiting.shift()!());
    expect(container.textContent).not.toContain("still catching up");
  });
  it("shows a stopped burst's plain stop notice in its own words and keeps it shown", async () => {
    const { DisplayEditingStopped } = await import("@opensteer/client/integrations");
    const { container, element, wire } = setup();
    const message = "Typing stopped. Some of it may not have arrived: check the text.";
    wire.send.mockImplementationOnce(async () => {
      throw new DisplayEditingStopped(message);
    });
    input(element(), "a");
    await act(async () => undefined);
    expect(container.textContent).toContain(message);
    expect(container.textContent).not.toContain("Couldn't confirm");
    expect(container.textContent).not.toContain("Try again");
  });
  it("uses remote caret and field hints, then replaces sensitive fields with a password proxy", () => {
    const { element, render } = setup();
    expect(element().style.left).toBe("120px");
    expect(element().inputMode).toBe("email");
    expect(element().getAttribute("enterkeyhint")).toBe("send");
    render({ context: { ...context, field: { ...context.field!, sensitive: true } } });
    expect(element().tagName).toBe("INPUT");
    expect(element().getAttribute("type")).toBe("password");
  });
  it("opens a touch keyboard only for editables and leaves on unmodified F6 only", () => {
    const { element, focusTouch, render, leave, operations } = setup({ context: null });
    focusTouch();
    expect(document.activeElement).not.toBe(element());
    render({ context });
    focusTouch();
    expect(document.activeElement).toBe(element());
    act(() => {
      element().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "F6",
          code: "F6",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(leave).not.toHaveBeenCalled();
    expect(operations.at(-1)).toMatchObject({ kind: "key", keystroke: { key: "F6" } });
    act(() => {
      element().dispatchEvent(
        new KeyboardEvent("keydown", { key: "F6", code: "F6", bubbles: true, cancelable: true }),
      );
    });
    expect(leave).toHaveBeenCalledOnce();
  });
  it("retires a composing textarea when a sensitive context replaces its DOM element", () => {
    const { element, render, operations } = setup();
    const old = element();
    old.focus();
    composition(old, "compositionstart");
    input(old, "한", true, "insertCompositionText");
    render({
      context: {
        ...context,
        contextId: crypto.randomUUID(),
        field: { ...context.field!, sensitive: true },
      },
    });
    const next = element();
    act(() => {
      next.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "b", code: "KeyB" }),
      );
    });
    input(next, "b");
    expect(operations.filter((operation) => operation.kind === "edit")).toHaveLength(1);
    expect(operations.at(-1)).toMatchObject({ kind: "key", keystroke: { text: "b" } });
  });
  it("asks the native text control to end composition before pointer focus moves", () => {
    const { element, pointerDown, operations } = setup();
    const field = element();
    field.focus();
    composition(field, "compositionstart");
    input(field, "한", true, "insertCompositionText");
    pointerDown();
    expect(document.activeElement).not.toBe(field);
    composition(field, "compositionend", "한");
    expect(operations.filter((operation) => operation.kind === "edit")).toHaveLength(1);
  });
  it("keeps a press the chooser took from the page, repeats included, until its release or a blur", () => {
    let shown = true;
    // The chooser takes Return once and closes, as choosing a login does.
    const { element, operations } = setup({
      onKey: (event) => {
        if (!shown || event.key !== "Enter") return false;
        shown = false;
        return true;
      },
    });
    const enter = (type: "keydown" | "keyup", repeat = false) =>
      act(() => {
        element().dispatchEvent(
          new KeyboardEvent(type, {
            key: "Enter",
            code: "Enter",
            repeat,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    enter("keydown");
    enter("keydown", true);
    enter("keyup");
    expect(operations).toEqual([]);
    shown = true;
    enter("keydown");
    act(() => {
      element().dispatchEvent(new FocusEvent("blur"));
    });
    enter("keydown");
    expect(
      operations.map((operation) =>
        operation.kind === "key" ? operation.keystroke.action : operation.kind,
      ),
    ).toEqual(["down"]);
  });

  it("releases an admitted key when the viewer becomes disabled", () => {
    const { element, render, operations } = setup();
    act(() => {
      element().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    render({ enabled: false });
    expect(
      operations.map((operation) =>
        operation.kind === "key" ? operation.keystroke.action : operation.kind,
      ),
    ).toEqual(["down", "up"]);
  });
  it("uses the desktop native paste command from the streamed menu", async () => {
    const paste = vi.fn(async () => undefined);
    Object.defineProperty(window, "opensteerDesktop", {
      configurable: true,
      value: { pasteViewerClipboard: paste },
    });
    const { pasteFromMenu, operations } = setup();
    pasteFromMenu();
    await act(async () => Promise.resolve());
    expect(paste).toHaveBeenCalledOnce();
    expect(operations).toEqual([]);
  });
  it("stamps web pasteFromMenu with the menu's context after focus moved", async () => {
    const read = vi.fn(async () => [
      {
        types: ["text/plain"],
        getType: async () => new Blob(["secret"], { type: "text/plain" }),
      },
    ]);
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { read },
    });
    const other: EditingContext = {
      ...context,
      contextId: "00000000-0000-4000-8000-000000000002",
      field: { ...context.field!, sensitive: true },
    };
    const { pasteFromMenu, render, operations } = setup();
    render({ context: other });
    pasteFromMenu(context.contextId);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(operations).toMatchObject([{ kind: "paste", contextId: context.contextId }]);
  });
  it("stamps desktop menu Paste and Cmd+V with the pre-IPC context if focus moves mid-IPC", async () => {
    const paste = vi.fn(async () => undefined);
    const write = vi.fn(async () => undefined);
    Object.defineProperty(window, "opensteerDesktop", {
      configurable: true,
      value: { pasteViewerClipboard: paste, writeViewerClipboard: write },
    });
    const other: EditingContext = {
      ...context,
      contextId: "00000000-0000-4000-8000-000000000002",
      field: { ...context.field!, sensitive: true },
    };
    const trustedPaste = (text: string) => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "isTrusted", { value: true });
      Object.defineProperty(event, "clipboardData", {
        value: { types: ["text/plain"], getData: () => text, files: [] },
      });
      return event;
    };
    const { element, pasteFromMenu, render, operations } = setup();
    // 1) Menu paste opened in Field A (`context`), clicked after focus moved to Field B (`other`).
    render({ context: other });
    pasteFromMenu(context.contextId);
    await act(async () => Promise.resolve());
    act(() => {
      element().dispatchEvent(trustedPaste("from-menu"));
    });
    expect(operations).toMatchObject([{ kind: "paste", contextId: context.contextId }]);

    // 2) Electron Cmd+V pressed in Field B (`other`), focus moves to Field C before IPC delivers DOM paste.
    const third: EditingContext = {
      ...context,
      contextId: "00000000-0000-4000-8000-000000000003",
      field: { ...context.field!, sensitive: false },
    };
    act(() => {
      element().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "v",
          code: "KeyV",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    render({ context: third });
    await act(async () => Promise.resolve());
    act(() => {
      element().dispatchEvent(trustedPaste("from-shortcut"));
    });
    expect(operations.at(-1)).toMatchObject({ kind: "paste", contextId: other.contextId });

    // 3) S10: if native paste resolves without firing a DOM paste event, pendingNativePaste is
    // cleared so a later unrelated paste in another field uses that field's live context, not the
    // stale pre-IPC context.
    vi.useFakeTimers();
    try {
      const fourth: EditingContext = {
        ...context,
        contextId: "00000000-0000-4000-8000-000000000004",
        field: { ...context.field!, sensitive: false },
      };
      pasteFromMenu(third.contextId);
      await act(async () => {
        await vi.runAllTimersAsync();
      });
      render({ context: fourth });
      act(() => {
        element().dispatchEvent(trustedPaste("later-unrelated"));
      });
      expect(operations.at(-1)).toMatchObject({ kind: "paste", contextId: fourth.contextId });
    } finally {
      vi.useRealTimers();
    }
  });
  it("arms a website's Copy on a click, Enter or Space for a text-only clipboard target", async () => {
    let representations: Record<string, Promise<Blob>> = {};
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(data: Record<string, Promise<Blob>>) {
          representations = data;
        }
      },
    );
    const write = vi.fn(async () => {
      await Promise.all(Object.values(representations));
    });
    vi.stubGlobal("navigator", { ...navigator, clipboard: { write } });
    const { activate, element, pageWrite } = setup({
      abilities: { ...abilities, clipboard: "text" },
      pageWrites: true,
    });
    // A click on the page (its pointer-up) arms the write under that gesture.
    activate();
    expect(write).toHaveBeenCalledTimes(1);
    await pageWrite([
      { type: "text/plain", bytes: new TextEncoder().encode("https://site.test/share") },
    ]);
    await act(async () => undefined);
    expect(await (await representations["text/plain"]!).text()).toBe("https://site.test/share");
    // So does Enter on a focused Copy button.
    act(() => {
      element().dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Enter", code: "Enter" }),
      );
    });
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("offers a one-tap Copy when the browser refuses a page's write without a gesture", async () => {
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(_data: unknown) {}
      },
    );
    let allowed = false;
    const write = vi.fn(async () => {
      if (!allowed) throw new DOMException("No user gesture.", "NotAllowedError");
    });
    vi.stubGlobal("navigator", { ...navigator, clipboard: { write } });
    const { container, pageWrite } = setup({
      abilities: { ...abilities, clipboard: "text" },
      pageWrites: true,
    });
    // The page wrote long after any gesture: the browser refuses, and nothing is said as failed.
    await pageWrite([{ type: "text/plain", bytes: new TextEncoder().encode("late link") }]);
    await act(async () => undefined);
    const chip = container.querySelector<HTMLButtonElement>("[data-remote-copy-chip]");
    expect(chip?.textContent).toBe("Copy");
    expect(container.querySelector(".remote-editing-error")).toBeNull();
    // The chip's own tap is the gesture: it writes, and goes.
    allowed = true;
    await act(async () => {
      chip!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      chip!.click();
    });
    expect(write).toHaveBeenCalledTimes(2);
    expect(container.querySelector("[data-remote-copy-chip]")).toBeNull();
  });

  it("renders local preedit when the target has no composition ability", () => {
    const { element, container, operations } = setup({
      abilities: { ...abilities, composition: false },
    });
    composition(element(), "compositionstart");
    input(element(), "かな", true, "insertCompositionText");
    expect(container.querySelector("[data-remote-preedit]")?.textContent).toBe("かな");
    expect(operations).toEqual([]);
  });
  it("dispatches copy and cut on web keydown even with an empty proxy field and ignores auto-repeat", () => {
    const { element, operations } = setup({
      abilities: { ...abilities, clipboard: "text" },
    });
    const field = element();
    const copyEvent = new KeyboardEvent("keydown", {
      key: "c",
      code: "KeyC",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    const repeatEvent = new KeyboardEvent("keydown", {
      key: "c",
      code: "KeyC",
      metaKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    const cutEvent = new KeyboardEvent("keydown", {
      key: "x",
      code: "KeyX",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      field.dispatchEvent(copyEvent);
      field.dispatchEvent(repeatEvent);
      field.dispatchEvent(cutEvent);
    });
    expect(copyEvent.defaultPrevented).toBe(true);
    expect(repeatEvent.defaultPrevented).toBe(true);
    expect(cutEvent.defaultPrevented).toBe(true);
    expect(operations).toMatchObject([{ kind: "copy" }, { kind: "cut" }]);
  });
});
