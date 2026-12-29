// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StreamedContextMenu } from "./streamed-context-menu.js";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
it("offers only the runtime-authorized menu and dispatches the selected link action", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const action = vi.fn();
  act(() =>
    root.render(
      <StreamedContextMenu
        left={40}
        top={60}
        editable
        selection
        linkUrl="https://example.test/link"
        onAction={action}
        onDismiss={() => undefined}
      />,
    ),
  );
  expect(
    [...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent),
  ).toEqual(["Cut", "Copy", "Paste", "Select All", "Copy Link Address", "Open Link in New Tab"]);
  act(() => container.querySelectorAll<HTMLButtonElement>("button")[5]!.click());
  expect(action).toHaveBeenCalledExactlyOnceWith("open-link");

  // Non-http(s) links keep Copy Link Address without offering Open Link in New Tab.
  act(() =>
    root.render(
      <StreamedContextMenu
        left={40}
        top={60}
        editable={false}
        selection={false}
        linkUrl="javascript:void(0)"
        onAction={action}
        onDismiss={() => undefined}
      />,
    ),
  );
  expect(
    [...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent),
  ).toEqual(["Cut", "Copy", "Paste", "Select All", "Copy Link Address"]);
  act(() => root.unmount());
  container.remove();
});

it("opens with no row chosen, and the arrows choose one", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <StreamedContextMenu
        left={40}
        top={60}
        editable
        selection={false}
        onAction={() => undefined}
        onDismiss={() => undefined}
      />,
    ),
  );
  const menu = container.querySelector<HTMLElement>('[role="menu"]')!;
  expect(document.activeElement).toBe(menu);
  const chosen = (key: string) => {
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
    return document.activeElement?.textContent;
  };
  expect(chosen("ArrowDown")).toBe("Paste");
  menu.focus();
  expect(chosen("ArrowUp")).toBe("Select All");
  expect(chosen("ArrowUp")).toBe("Paste");
  act(() => root.unmount());
  container.remove();
});
