// @vitest-environment happy-dom
import { controlledClientSession } from "@opensteer/client/test-support";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { composerField } from "./composer-editor.test-support.js";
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
