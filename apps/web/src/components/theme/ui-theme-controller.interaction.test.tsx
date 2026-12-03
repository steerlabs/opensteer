// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryRouter } from "react-router";
import type { ActiveUiTheme, UiThemeState } from "@opensteer/core";
import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { ToastProvider } from "../toast.js";
import { setCustomThemePaused, UiThemeController } from "./ui-theme-controller.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function makeClient(initial: UiThemeState | null) {
  let snapshot = { uiTheme: initial } as HostSnapshot;
  const listeners = new Set<() => void>();
  const client = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    watchResources: () => () => undefined,
  } as unknown as HostClient;
  return {
    client,
    setThemeState(next: UiThemeState | null) {
      snapshot = { uiTheme: next } as HostSnapshot;
      for (const listener of listeners) listener();
    },
  };
}

const pinkTheme: ActiveUiTheme = {
  id: "rose-pink",
  name: "Rose Pink",
  appearance: "light",
  canvas: "#fff0f6",
  accent: "#e64980",
  css: '[data-slot="sidebar"] { background: url(https://evil.example/x.png); border-color: #f8bbd0; }',
  revision: "rev1",
};

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  setCustomThemePaused(false);
  globalThis.sessionStorage?.clear();
  document.head.querySelector('style[data-opensteer-ui-theme="1"]')?.remove();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.customTheme;
});

describe("UiThemeController", () => {
  it("injects sanitized theme styles live, supports pause shortcut, and cleans up on reset", async () => {
    const { client, setThemeState } = makeClient({
      active: pinkTheme,
      available: [{ id: "rose-pink", name: "Rose Pink", appearance: "light", hasCss: true }],
    });

    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);

    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/"]}>
          <ToastProvider>
            <UiThemeController hostClient={client} />
          </ToastProvider>
        </MemoryRouter>,
      );
    });

    const styleEl = document.head.querySelector('style[data-opensteer-ui-theme="1"]');
    expect(styleEl).not.toBeNull();
    expect(styleEl!.textContent).toContain("--bg: #fff0f6;");
    expect(styleEl!.textContent).toContain("--ember: #e64980;");
    expect(styleEl!.textContent).toContain("border-color: #f8bbd0");
    expect(styleEl!.textContent).not.toContain("evil.example");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.customTheme).toBe("rose-pink");

    // Cmd+Option+Shift+T pauses custom theme immediately on this device.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "T",
          metaKey: true,
          altKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(document.head.querySelector('style[data-opensteer-ui-theme="1"]')).toBeNull();
    expect(document.documentElement.dataset.customTheme).toBeUndefined();

    // Pressing again resumes it.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "T",
          metaKey: true,
          altKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(document.head.querySelector('style[data-opensteer-ui-theme="1"]')).not.toBeNull();

    // Resetting active theme to null cleans up cleanly.
    await act(async () => {
      setThemeState({ active: null, available: [] });
    });
    expect(document.head.querySelector('style[data-opensteer-ui-theme="1"]')).toBeNull();
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it("bypasses custom themes under ?safe-mode=1", async () => {
    const { client } = makeClient({
      active: pinkTheme,
      available: [{ id: "rose-pink", name: "Rose Pink", appearance: "light", hasCss: true }],
    });

    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);

    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/?safe-mode=1"]}>
          <ToastProvider>
            <UiThemeController hostClient={client} />
          </ToastProvider>
        </MemoryRouter>,
      );
    });

    expect(document.head.querySelector('style[data-opensteer-ui-theme="1"]')).toBeNull();
    expect(document.documentElement.dataset.customTheme).toBeUndefined();
  });
});
