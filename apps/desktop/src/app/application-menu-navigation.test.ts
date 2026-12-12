import { describe, expect, it, vi } from "vitest";
import type {
  BaseWindow,
  Input,
  Menu,
  MenuItem,
  MenuItemConstructorOptions,
  WebContents,
} from "electron";
import type { DesktopUpdateState } from "@opensteer/protocol/desktop";
import {
  workspaceTabCommand,
  desktopBrowserAppFocusShortcut,
  desktopBrowserAppShortcut,
  createDesktopApplicationMenu,
  showDesktopHomeUiMenu,
  showDesktopUpdateMenuItem,
} from "./application-menu.js";

const { build } = vi.hoisted(() => ({ build: vi.fn((template: unknown) => template) }));
vi.mock("electron", () => ({ Menu: { buildFromTemplate: build } }));

describe("browser navigation menu", () => {
  it.each([
    ["Open Location", "L", "l", "KeyL", false],
    ["Toggle Sidebar", "\\", "\\", "Backslash", false],
    ["Toggle Sidebar", "S", "s", "KeyS", false],
    ["Copy Link", "Shift+C", "C", "KeyC", true],
  ])("forwards %s (CommandOrControl+%s) through Browser", (label, chord, key, code, shift) => {
    const browserKey = vi.fn();
    createDesktopApplicationMenu({ workspaceContents: () => null, browserKey });
    const template = build.mock.calls.at(-1)![0] as MenuItemConstructorOptions[];
    const items = template.find((item) => item.label === "Browser")!
      .submenu as MenuItemConstructorOptions[];
    const item = items.find((item) => item.accelerator === `CommandOrControl+${chord}`);
    expect(item?.label).toBe(label);
    item!.click!({} as MenuItem, undefined, {} as KeyboardEvent);
    expect(browserKey).toHaveBeenCalledExactlyOnceWith({
      key,
      code,
      shift,
      alt: false,
      meta: process.platform === "darwin",
      ctrl: process.platform !== "darwin",
    });
  });

  it("leaves Save and Shift-Copy to the page first", () => {
    for (const [key, shift] of [
      ["s", false],
      ["C", true],
    ] as const) {
      const input = {
        key,
        shift,
        alt: false,
        meta: process.platform === "darwin",
        control: process.platform !== "darwin",
      } as Input;
      expect(desktopBrowserAppShortcut(input)).toBe(false);
    }
  });

  it("keeps focus handoff for the chords that open workspace fields", () => {
    for (const key of ["l", "f", "k", "n", "t", "s", "C", "\\", "."]) {
      expect(
        desktopBrowserAppFocusShortcut({
          key,
          code: key,
          shift: key === "C",
          alt: false,
          meta: process.platform === "darwin",
          ctrl: process.platform !== "darwin",
        }),
      ).toBe(["l", "f", "k", "n", "t"].includes(key));
    }
  });

  it("workspace commands ignore auxiliary, destroyed and absent windows", () => {
    const send = vi.fn();
    const workspace = { isDestroyed: () => false } as unknown as BaseWindow;
    const auxiliary = { isDestroyed: () => false } as unknown as BaseWindow;
    const destroyed = { isDestroyed: () => true } as unknown as BaseWindow;
    const contents = { isDestroyed: () => false, send } as unknown as WebContents;
    createDesktopApplicationMenu({
      workspaceContents: (window) => (window === workspace ? contents : null),
    });
    const template = build.mock.calls.at(-1)![0] as MenuItemConstructorOptions[];
    const file = template.find((item) => item.label === "File")!
      .submenu as MenuItemConstructorOptions[];
    for (const label of ["Close Tab", "New Tab"]) {
      const click = file.find((item) => item.label === label)!.click!;
      for (const window of [undefined, auxiliary, destroyed])
        click({} as MenuItem, window, {} as KeyboardEvent);
      expect(send).not.toHaveBeenCalled();
      click({} as MenuItem, workspace, {} as KeyboardEvent);
      expect(send).toHaveBeenCalledOnce();
      send.mockClear();
    }
  });
  it("starts hard reload disabled until the selected session is known", () => {
    createDesktopApplicationMenu({ workspaceContents: () => null, browserKey: vi.fn() });
    const template = build.mock.calls.at(-1)![0] as {
      label?: string;
      submenu?: { id?: string; label?: string; enabled?: boolean }[];
    }[];
    expect(
      template
        .find((item) => item.label === "Browser")!
        .submenu!.find((item) => item.label === "Reload Without Cache"),
    ).toMatchObject({ id: "browser-hard-reload", enabled: false });
  });
  it.each([
    ["ArrowLeft", true, false, "previous-tab"],
    ["ArrowRight", true, false, "next-tab"],
    ["{", false, true, "previous-tab"],
    ["}", false, true, "next-tab"],
    ["[", false, true, "previous-tab"],
    ["]", false, true, "next-tab"],
  ])("takes tab switch %s before a native page", (key, alt, shift, type) => {
    const input = {
      type: "keyDown",
      key,
      alt,
      shift,
      meta: process.platform === "darwin",
      control: process.platform !== "darwin",
    } as Input;
    expect(workspaceTabCommand(input)).toEqual({ type });
    expect(desktopBrowserAppShortcut(input)).toBe(true);
  });
});

describe("update menu", () => {
  it("shows the one update item the state allows", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const updates = { check: vi.fn(), download: vi.fn(), restart: vi.fn() };
    createDesktopApplicationMenu({ updates, workspaceContents: () => null });
    const template = build.mock.calls.at(-1)![0] as MenuItemConstructorOptions[];
    const items = (template[0]!.submenu as MenuItemConstructorOptions[]).filter((item) =>
      item.id?.includes("update"),
    );
    const menu = {
      getMenuItemById: (id: string) => items.find((item) => item.id === id) ?? null,
    } as unknown as Parameters<typeof showDesktopUpdateMenuItem>[0];
    const shown = (state: Partial<DesktopUpdateState>) => {
      showDesktopUpdateMenuItem(menu, {
        status: "idle",
        channel: "stable",
        latestVersion: null,
        currentVersion: "0.1.396",
        availableVersion: null,
        downloadPercent: null,
        failed: null,
        ...state,
      });
      return items
        .filter((item) => item.visible !== false)
        .map((item) => `${item.label}${item.enabled === false ? " (disabled)" : ""}`);
    };
    expect(shown({ status: "up-to-date" })).toEqual(["Check for Updates…"]);
    expect(shown({ status: "checking" })).toEqual(["Check for Updates… (disabled)"]);
    expect(shown({ status: "error", failed: "check" })).toEqual(["Check for Updates…"]);
    expect(shown({ status: "available" })).toEqual(["Download Update…"]);
    expect(shown({ status: "downloading" })).toEqual(["Downloading Update… (disabled)"]);
    expect(shown({ status: "error", failed: "download" })).toEqual(["Download Update…"]);
    expect(shown({ status: "downloaded" })).toEqual(["Restart to Update"]);
    expect(shown({ status: "downloaded", reservedBy: "remote" })).toEqual([
      "Restart to Update (disabled)",
    ]);
    expect(shown({ status: "unavailable" })).toEqual(["Check for Updates…"]);
    for (const item of items) (item.click as (() => void) | undefined)?.();
    expect(updates.check).toHaveBeenCalledOnce();
    expect(updates.download).toHaveBeenCalledOnce();
    expect(updates.restart).toHaveBeenCalledOnce();
  });
});

describe("View → Standard Opensteer", () => {
  it("switches between the Home's own UI and Opensteer's own from the menu", () => {
    const setStandard = vi.fn();
    const reload = vi.fn();
    createDesktopApplicationMenu({
      workspaceContents: () => null,
      homeUi: { setStandard, reload },
    });
    const template = build.mock.calls.at(-1)![0] as MenuItemConstructorOptions[];
    const view = template.find((item) => item.label === "View")!
      .submenu as MenuItemConstructorOptions[];
    const standard = view.find((item) => item.id === "standard-opensteer")!;
    expect(standard).toMatchObject({
      label: "Standard for this session",
      type: "checkbox",
      visible: false,
    });
    standard.click!({ checked: true } as MenuItem, undefined, {} as KeyboardEvent);
    standard.click!({ checked: false } as MenuItem, undefined, {} as KeyboardEvent);
    expect(setStandard.mock.calls).toEqual([[true], [false]]);
    view.find((item) => item.id === "reload-home-ui")!.click!(
      {} as MenuItem,
      undefined,
      {} as KeyboardEvent,
    );
    expect(reload).toHaveBeenCalledOnce();
  });

  it("shows the item only while the Home has its own UI, checked while Opensteer's own is shown", () => {
    const item = { visible: false, enabled: false, checked: false };
    const menu = { getMenuItemById: (id: string) => (id === "standard-opensteer" ? item : null) };
    showDesktopHomeUiMenu(menu as unknown as Menu, { available: true, standard: true });
    expect(item).toEqual({ visible: true, enabled: true, checked: true });
    showDesktopHomeUiMenu(menu as unknown as Menu, { available: false, standard: false });
    expect(item).toEqual({ visible: false, enabled: false, checked: false });
  });

  it("has no View menu where nothing switches the window's UI", () => {
    createDesktopApplicationMenu({ workspaceContents: () => null });
    const template = build.mock.calls.at(-1)![0] as MenuItemConstructorOptions[];
    expect(template.some((item) => item.label === "View")).toBe(false);
  });
});
