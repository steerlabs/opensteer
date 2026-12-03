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

function adoptedThemeCssText(): string {
  return Array.from(document.adoptedStyleSheets ?? [])
    .map((sheet) =>
      Array.from(sheet.cssRules)
        .map((rule) => rule.cssText)
        .join("\n"),
    )
    .join("\n");
}

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  setCustomThemePaused(false);
  globalThis.sessionStorage?.clear();
  document.adoptedStyleSheets = [];
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.customTheme;
});

describe("UiThemeController", () => {
  it("applies palette via constructable stylesheet without inline <style>, gates raw CSS on approved revision, supports pause shortcut, and cleans up on reset", async () => {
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

    // Strict CSP (`style-src 'self'`): never inject an inline `<style>` tag.
    expect(document.head.querySelector("style")).toBeNull();
    expect(document.adoptedStyleSheets).toHaveLength(1);
    const unapprovedCss = adoptedThemeCssText();
    expect(unapprovedCss).toContain("--bg: #fff0f6");
    expect(unapprovedCss).toContain("--ember: #e64980");
    // Unapproved raw `css` is NOT injected until explicitly enabled for this revision.
    expect(unapprovedCss).not.toContain("border-color");
    expect(unapprovedCss).not.toContain("evil.example");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.customTheme).toBe("rose-pink");

    // Approving the active revision enables sanitized custom CSS live.
    await act(async () => {
      setThemeState({
        active: pinkTheme,
        available: [{ id: "rose-pink", name: "Rose Pink", appearance: "light", hasCss: true }],
        approvedCssRevision: "rev1",
      });
    });
    expect(document.head.querySelector("style")).toBeNull();
    const approvedCss = adoptedThemeCssText();
    expect(approvedCss).toContain("border-color");
    expect(approvedCss).not.toContain("evil.example");

    // Editing the theme file on disk (new revision) immediately drops custom CSS while keeping palette.
    await act(async () => {
      setThemeState({
        active: { ...pinkTheme, revision: "rev2" },
        available: [{ id: "rose-pink", name: "Rose Pink", appearance: "light", hasCss: true }],
        approvedCssRevision: "rev1",
      });
    });
    const staleCss = adoptedThemeCssText();
    expect(staleCss).toContain("--bg: #fff0f6");
    expect(staleCss).not.toContain("border-color");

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
    expect(document.adoptedStyleSheets).toHaveLength(0);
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
    expect(document.adoptedStyleSheets).toHaveLength(1);

    // Resetting active theme to null cleans up cleanly.
    await act(async () => {
      setThemeState({ active: null, available: [] });
    });
    expect(document.adoptedStyleSheets).toHaveLength(0);
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it("bypasses custom themes under ?safe-mode=1", async () => {
    const { client } = makeClient({
      active: pinkTheme,
      available: [{ id: "rose-pink", name: "Rose Pink", appearance: "light", hasCss: true }],
      approvedCssRevision: "rev1",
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

    expect(document.head.querySelector("style")).toBeNull();
    expect(document.adoptedStyleSheets).toHaveLength(0);
    expect(document.documentElement.dataset.customTheme).toBeUndefined();
  });
});
