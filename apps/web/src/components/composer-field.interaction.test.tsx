// @vitest-environment happy-dom
import { controlledClientSession } from "@opensteer/client/test-support";
import { act, StrictMode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { composerField } from "./composer-editor.test-support.js";
import type { ComposerEditorControl } from "./composer-editor.js";
// Transform the composer's dependencies during collection. Each test imports a fresh copy below.
import "./composer.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

function type(field: HTMLTextAreaElement, text: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const enter = (field: HTMLElement, init: KeyboardEventInit = {}) =>
  act(async () => {
    field.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", ...init }),
    );
  });

/** Hold this field's editor until the test lets it load. */
async function early() {
  vi.resetModules();
  const line = Promise.withResolvers<void>();
  vi.doMock("./composer-editor.js", async (original) => {
    await line.promise;
    return original<typeof import("./composer-editor.js")>();
  });
  const { Composer } = await import("./composer.js");
  const { ComposerField } = await import("./composer-field.js");
  const { loadTheRest } = await import("./later.js");
  const arrive = async () => {
    line.resolve();
    // Vitest can report settled imports while the mock is still resolving the real editor.
    // Join the field's own load so it cannot fill the next test's mock cache.
    await loadTheRest();
  };
  onTestFinished(arrive);
  const node = document.body.appendChild(document.createElement("div"));
  root = createRoot(node);
  return { node, Composer, ComposerField, arrive };
}

it("takes and sends a message before the editor's code is here, and hands its words over", async () => {
  const { node, Composer, arrive } = await early();
  const send = vi.fn(async () => undefined);
  const { connection } = controlledClientSession();
  await act(async () =>
    root.render(<Composer connection={connection} onSend={send} placeholder="Reply…" />),
  );
  const field = node.querySelector("textarea")!;
  expect(field.placeholder).toBe("Reply…");
  field.focus();

  type(field, "にほん");
  await enter(field, { isComposing: true });
  await enter(field, { shiftKey: true });
  expect(send).not.toHaveBeenCalled();
  type(field, "First");
  await enter(field);
  expect(send).toHaveBeenCalledExactlyOnceWith("First", expect.anything());
  expect(field.value).toBe("");

  // The editor arrives while the next message is being written: nothing moves under the hands.
  type(field, "Second, still being");
  await act(arrive);
  expect(node.querySelector("textarea")).toBe(field);
  expect(document.activeElement).toBe(field);
  type(field, "Second, still being written");

  act(() => field.blur());
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(node.querySelector("textarea")).toBeNull();
  });
  expect(composerField(node).textContent).toBe("Second, still being written");
});

it("leaves the focus where the person put it when the editor comes after they left the field", async () => {
  const { node, Composer, arrive } = await early();
  const elsewhere = document.body.appendChild(document.createElement("button"));
  const { connection } = controlledClientSession();
  await act(async () =>
    root.render(
      <Composer
        autoFocus
        connection={connection}
        onSend={async () => undefined}
        placeholder="Reply…"
      />,
    ),
  );
  const field = node.querySelector("textarea")!;
  expect(document.activeElement).toBe(field);
  type(field, "A draft");
  act(() => elsewhere.focus());
  await act(arrive);
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(node.querySelector("textarea")).toBeNull();
  });
  expect(composerField(node).textContent).toBe("A draft");
  expect(document.activeElement).toBe(elsewhere);
});

it("resumes paused work, brings back the last message, and takes focus from outside", async () => {
  const { node, Composer } = await early();
  const { connection } = controlledClientSession();
  const resume = vi.fn(async () => undefined);
  const send = vi.fn(async () => undefined);
  const inputRef: { current: HTMLElement | null } = { current: null };
  await act(async () =>
    root.render(
      <Composer
        connection={connection}
        inputRef={inputRef}
        lastMessage={() => "Said before"}
        onResume={resume}
        onSend={send}
        placeholder="Reply…"
      />,
    ),
  );
  const field = node.querySelector("textarea")!;
  expect(inputRef.current).toBe(field);
  await enter(field);
  expect(resume).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  act(() => {
    field.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowUp" }),
    );
  });
  expect(field.value).toBe("Said before");
  expect(field.selectionStart).toBe("Said before".length);
});

it("shows dictation's words at the cursor, and lets the editor in once they are settled", async () => {
  const { node, ComposerField, arrive } = await early();
  const editor: { current: ComposerEditorControl | null } = { current: null };
  const change = vi.fn();
  const render = (value: string) =>
    act(async () =>
      root.render(
        <ComposerField
          fieldAttributes={{}}
          onChange={change}
          ref={(control) => void (editor.current = control)}
          value={value}
        />,
      ),
    );
  await render("a bad day");
  const field = node.querySelector("textarea")!;
  act(() => editor.current!.setSelection({ start: 2, end: 5 }));
  const base = editor.current!.readSnapshot();
  expect(base).toMatchObject({ text: "a bad day", selection: { start: 2, end: 5 } });

  await act(async () =>
    editor.current!.preview({ ...base, text: "a good day", selection: { start: 6, end: 6 } }),
  );
  expect(field.value).toBe("a good day");
  expect(field.selectionStart).toBe(6);
  expect(change).not.toHaveBeenCalled();
  await act(arrive);
  expect(node.querySelector("textarea")).toBe(field);

  await act(async () => {
    editor.current!.restore(base);
    editor.current!.replace({ start: 0, end: base.text.length }, "a great day");
  });
  expect(change).toHaveBeenCalledExactlyOnceWith("a great day", "api");
  await render("a great day");
  await vi.waitFor(() => expect(node.querySelector("textarea")).toBeNull());
  expect(composerField(node).textContent).toBe("a great day");
});

it("keeps the height around the field while the editor takes its place", async () => {
  const { node, ComposerField, arrive } = await early();
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = ".composer-editor { display: contents }";
  onTestFinished(() => style.remove());
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 700, 91),
  );
  onTestFinished(() => void vi.restoreAllMocks());
  await act(async () =>
    root.render(
      <div className="box">
        <ComposerField fieldAttributes={{}} onChange={() => {}} value="" />
      </div>,
    ),
  );
  const box = node.querySelector<HTMLElement>(".box")!;
  const held: string[] = [];
  // As the line's own fitting is told of the change: the box must still be held then.
  const watch = new MutationObserver(() => held.push(box.style.minHeight));
  watch.observe(box, { childList: true, subtree: true });
  onTestFinished(() => watch.disconnect());
  await act(arrive);
  await vi.waitFor(() => expect(node.querySelector("textarea")).toBeNull());
  expect(held[0]).toBe("91px");
  expect(box.style.minHeight).toBe("");
});

it("leaves the field to an input method that has begun a word, and comes once it gave up", async () => {
  const { node, ComposerField, arrive } = await early();
  await act(async () =>
    root.render(<ComposerField fieldAttributes={{}} onChange={() => {}} value="" />),
  );
  const field = node.querySelector("textarea")!;
  const compose = (type: string) =>
    act(async () => void field.dispatchEvent(new CompositionEvent(type, { bubbles: true })));
  act(() => field.focus());
  await compose("compositionstart");
  await act(arrive);
  await act(async () => {});
  expect(node.querySelector("textarea")).toBe(field);
  expect(document.activeElement).toBe(field);
  await compose("compositionend");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(node.querySelector("textarea")).toBeNull();
  });
});

it("never takes away a field the person went into after the editor was here", async () => {
  const { node, ComposerField, arrive } = await early();
  function Draft() {
    const [value, setValue] = useState("");
    return <ComposerField fieldAttributes={{}} onChange={setValue} value={value} />;
  }
  await act(async () => root.render(<Draft />));
  let entered!: HTMLElement;
  // React may draw later than it is told to, as on a slow computer: here, when `act` ends.
  await act(async () => {
    await arrive();
    entered = node.querySelector("textarea") ?? composerField(node);
    entered.focus();
    if (entered instanceof HTMLTextAreaElement) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        entered,
        "Half a",
      );
      entered.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  expect(entered.isConnected).toBe(true);
  expect(document.activeElement).toBe(entered);
});

it("keeps the focus in the editor when React puts it back a second time", async () => {
  const { node, ComposerField, arrive } = await early();
  await act(async () =>
    root.render(
      <StrictMode>
        <ComposerField fieldAttributes={{}} onChange={() => {}} value="" />
      </StrictMode>,
    ),
  );
  act(() => node.querySelector("textarea")!.focus());
  await act(arrive);
  await vi.waitFor(() => expect(node.querySelector("textarea")).toBeNull());
  expect(document.activeElement).toBe(composerField(node));
});
