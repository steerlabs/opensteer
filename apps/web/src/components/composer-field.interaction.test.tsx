// @vitest-environment happy-dom
import { controlledClientSession } from "@opensteer/client/test-support";
import { act, StrictMode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { composerField } from "./composer-editor.test-support.js";
import type { ComposerEditorControl } from "./composer-editor.js";
import { Composer } from "./composer.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/** The editor's code is on its way until this opens. */
const line = vi.hoisted(() => {
  const state = { arrived: Promise.resolve(), arrive: () => {}, wait: () => {} };
  state.wait = () => {
    state.arrived = new Promise<void>((resolve) => (state.arrive = resolve));
  };
  state.wait();
  return state;
});
const late = vi.hoisted(() => async (original: () => Promise<unknown>) => {
  await line.arrived;
  return (await original()) as object;
});
vi.mock("./composer-editor.js", late);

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

it("takes and sends a message before the editor's code is here, and hands its words over", async () => {
  const node = document.body.appendChild(document.createElement("div"));
  const send = vi.fn(async () => undefined);
  const { connection } = controlledClientSession();
  root = createRoot(node);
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
  await act(async () => {
    line.arrive();
    await vi.dynamicImportSettled();
  });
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
  vi.resetModules();
  line.wait();
  vi.doMock("./composer-editor.js", late);
  const { Composer: Fresh } = await import("./composer.js");
  const node = document.body.appendChild(document.createElement("div"));
  const elsewhere = document.body.appendChild(document.createElement("button"));
  const { connection } = controlledClientSession();
  root = createRoot(node);
  await act(async () =>
    root.render(
      <Fresh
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
  await act(async () => {
    line.arrive();
    await vi.dynamicImportSettled();
  });
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(node.querySelector("textarea")).toBeNull();
  });
  expect(composerField(node).textContent).toBe("A draft");
  expect(document.activeElement).toBe(elsewhere);
});

/** The composer's field before the editor's code is here, however often a test needs it so. */
async function early() {
  vi.resetModules();
  line.wait();
  vi.doMock("./composer-editor.js", late);
  const node = document.body.appendChild(document.createElement("div"));
  root = createRoot(node);
  return { node, ...(await import("./composer.js")), ...(await import("./composer-field.js")) };
}
const arrive = () =>
  act(async () => {
    line.arrive();
    await vi.dynamicImportSettled();
  });

it("resumes paused work, brings back the last message, and takes focus from outside", async () => {
  const { node, Composer: Early } = await early();
  const { connection } = controlledClientSession();
  const resume = vi.fn(async () => undefined);
  const send = vi.fn(async () => undefined);
  const inputRef: { current: HTMLElement | null } = { current: null };
  await act(async () =>
    root.render(
      <Early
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
  const { node, ComposerField } = await early();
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
  await arrive();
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
  const { node, ComposerField } = await early();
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
  await arrive();
  await vi.waitFor(() => expect(node.querySelector("textarea")).toBeNull());
  expect(held[0]).toBe("91px");
  expect(box.style.minHeight).toBe("");
});

it("leaves the field to an input method that has begun a word, and comes once it gave up", async () => {
  const { node, ComposerField } = await early();
  await act(async () =>
    root.render(<ComposerField fieldAttributes={{}} onChange={() => {}} value="" />),
  );
  const field = node.querySelector("textarea")!;
  const compose = (type: string) =>
    act(async () => void field.dispatchEvent(new CompositionEvent(type, { bubbles: true })));
  act(() => field.focus());
  await compose("compositionstart");
  await arrive();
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
  const { node, ComposerField } = await early();
  function Draft() {
    const [value, setValue] = useState("");
    return <ComposerField fieldAttributes={{}} onChange={setValue} value={value} />;
  }
  await act(async () => root.render(<Draft />));
  let entered!: HTMLElement;
  // React may draw later than it is told to, as on a slow computer: here, when `act` ends.
  await act(async () => {
    line.arrive();
    await vi.dynamicImportSettled();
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
  const { node, ComposerField } = await early();
  await act(async () =>
    root.render(
      <StrictMode>
        <ComposerField fieldAttributes={{}} onChange={() => {}} value="" />
      </StrictMode>,
    ),
  );
  act(() => node.querySelector("textarea")!.focus());
  await arrive();
  await vi.waitFor(() => expect(node.querySelector("textarea")).toBeNull());
  expect(document.activeElement).toBe(composerField(node));
});
