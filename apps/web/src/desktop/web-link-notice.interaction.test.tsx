// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { WebLinkFailure } from "../components/app-shell.js";
import { PopUpProvider } from "../components/pop-up.js";
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const name = (button: HTMLButtonElement) => button.getAttribute("aria-label") ?? button.textContent;
it.each(["Try again", "Close"])("offers a visible %s action for an open failure", async (label) => {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const actions = { retry: vi.fn(async () => undefined), dismiss: vi.fn(async () => undefined) };
  const clear = vi.fn();
  try {
    await act(async () =>
      root.render(
        <PopUpProvider>
          <WebLinkFailure failure={{ words: "Browser unavailable", actions }} onResolve={clear} />
        </PopUpProvider>,
      ),
    );
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Browser unavailable");
    const buttons = Array.from(document.querySelectorAll("button"));
    expect(buttons.map(name)).toEqual(["Try again", "Close"]);
    await act(async () => buttons.find((button) => name(button) === label)!.click());
    expect(label === "Try again" ? actions.retry : actions.dismiss).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    node.remove();
  }
});
