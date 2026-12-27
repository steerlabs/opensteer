import { EventEmitter } from "node:events";
import { createId, type DeploymentId } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import type {
  BaseWindow,
  Input,
  Menu,
  MenuItem,
  MenuItemConstructorOptions,
  MessageBoxOptions,
  WebContents,
} from "electron";
import type { DesktopUpdateState } from "@opensteer/protocol/desktop";
import { desktopBridgeChannels } from "../bridge/desktop-bridge-channels.js";
import {
  sendHeldTabClose,
  workspaceTabCommand,
  desktopBrowserAppFocusShortcut,
  desktopBrowserAppShortcut,
  createDesktopApplicationMenu,
  offerDesktopUpdate,
  showDesktopHomeUiMenu,
  showDesktopUpdateMenuItem,
} from "./application-menu.js";

const { build, showMessageBox } = vi.hoisted(() => ({
  build: vi.fn((template: unknown) => template),
  showMessageBox: vi.fn(async (options: MessageBoxOptions) => ({ response: options.cancelId })),
}));
vi.mock("electron", () => ({ Menu: { buildFromTemplate: build }, dialog: { showMessageBox } }));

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
    const focus = vi.fn();
    const workspace = { isDestroyed: () => false } as unknown as BaseWindow;
    const auxiliary = { isDestroyed: () => false } as unknown as BaseWindow;
    const destroyed = { isDestroyed: () => true } as unknown as BaseWindow;
    const contents = { isDestroyed: () => false, send, focus } as unknown as WebContents;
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
      expect(focus).not.toHaveBeenCalled();
      click({} as MenuItem, workspace, {} as KeyboardEvent);
      expect(send).toHaveBeenCalledOnce();
      if (label === "New Tab") expect(focus).toHaveBeenCalledBefore(send);
      else expect(focus).not.toHaveBeenCalled();
      send.mockClear();
    }
  });
  it("marks a held close key, which the menu could not say, and leaves every press to the menu", () => {
    const send = vi.fn();
    const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false, send });
    sendHeldTabClose(contents as unknown as WebContents);
    const press = (key: string, isAutoRepeat: boolean) => {
      const preventDefault = vi.fn();
      const mac = process.platform === "darwin";
      const input = { type: "keyDown", key, isAutoRepeat, meta: mac, control: !mac };
      contents.emit("before-input-event", { preventDefault }, input);
      return preventDefault.mock.calls.length > 0;
    };
    expect(press("w", false)).toBe(false);
    expect(press("t", true)).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(press("w", true)).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith(desktopBridgeChannels.workspaceTabCommand, {
      type: "close-tab",
      held: true,
    });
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
  it("asks once before restarting from the Mac menu and respects Later", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const updates = {
      check: vi.fn(),
      download: vi.fn(),
      restart: vi.fn(),
      restartUnasked: vi.fn(),
    };
    createDesktopApplicationMenu({ updates, workspaceContents: () => null });
    const template = build.mock.calls.at(-1)![0] as MenuItemConstructorOptions[];
    const items = template[0]!.submenu as MenuItemConstructorOptions[];
    const restart = items.find((item) => item.id === "restart-to-update")!.click!;
    const click = async () => {
      restart({} as MenuItem, undefined, {} as KeyboardEvent);
      await new Promise((answered) => setImmediate(answered));
    };

    showMessageBox.mockClear();
    await click();
    expect(updates.restart).not.toHaveBeenCalled();
    expect(showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        buttons: ["Restart to Update", "Later"],
        cancelId: 1,
        detail: expect.stringContaining("Finish sign-ins first."),
      }),
    );

    showMessageBox.mockResolvedValueOnce({ response: 0 });
    await click();
    expect(showMessageBox).toHaveBeenCalledTimes(2);
    expect(updates.restart).toHaveBeenCalledOnce();
    expect(updates.restartUnasked).not.toHaveBeenCalled();

    const unasked = new Error("no question");
    showMessageBox.mockRejectedValueOnce(unasked);
    await click();
    expect(updates.restart).toHaveBeenCalledOnce();
    expect(updates.restartUnasked).toHaveBeenCalledExactlyOnceWith(unasked);
  });

  it.each([
    ["Download and Restart", 0],
    ["Download", 1],
    ["Later", 2],
  ] as const)("asks once after a check finds a download and honors %s", async (_, response) => {
    const download = vi.fn();
    const restart = vi.fn();
    showMessageBox.mockClear().mockResolvedValueOnce({ response });
    await offerDesktopUpdate({ release: "Opensteer 1.1", restart, download });
    expect(showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        buttons: ["Download and Restart", "Download", "Later"],
        cancelId: 2,
        detail: expect.stringContaining("Finish sign-ins first."),
      }),
    );
    expect(restart).toHaveBeenCalledTimes(response === 0 ? 1 : 0);
    expect(download).toHaveBeenCalledTimes(response === 1 ? 1 : 0);
  });

  it("shows the one update item the state allows", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const updates = {
      check: vi.fn(),
      download: vi.fn(),
      restart: vi.fn(),
      restartUnasked: vi.fn(),
    };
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
    expect(shown({ status: "downloaded", preparing: true })).toEqual([
      "Restart to Update (disabled)",
    ]);
    expect(shown({ status: "downloaded", reservedBy: "remote" })).toEqual([
      "Restart to Update (disabled)",
    ]);
    expect(shown({ status: "unavailable" })).toEqual(["Check for Updates…"]);
    for (const id of ["check-for-updates", "download-update"])
      items.find((item) => item.id === id)!.click!({} as MenuItem, undefined, {} as KeyboardEvent);
    expect(updates.check).toHaveBeenCalledOnce();
    expect(updates.download).toHaveBeenCalledOnce();
    expect(updates.restart).not.toHaveBeenCalled();
  });
});

describe("View → Standard Opensteer", () => {
  it("offers recovery for the selected build and a review shortcut after the Home switches to Standard", () => {
    const homeUi = { useStandard: vi.fn(), settings: vi.fn(), reload: vi.fn() };
    createDesktopApplicationMenu({ workspaceContents: () => null, homeUi });
    const template = build.mock.calls.at(-1)![0] as MenuItemConstructorOptions[];
    const view = template.find((item) => item.label === "View")!
      .submenu as MenuItemConstructorOptions[];
    const find = (id: string) => view.find((item) => item.id === id)!;
    const menu = { getMenuItemById: find } as unknown as Menu;
    const visible = () => view.filter((item) => item.visible !== false).map((item) => item.label);
    const click = (id: string) => find(id).click!({} as MenuItem, undefined, {} as KeyboardEvent);
    const deploymentId = createId("deployment") as DeploymentId;
    const id = "uib_" + crypto.randomUUID();
    showDesktopHomeUiMenu(menu, { deploymentId, activeBuildId: id, restoreBuildId: null });
    expect(visible()).toEqual(["Use Standard…", "Interface Settings…", "Reload Opensteer"]);
    expect(find("standard-opensteer").type).not.toBe("checkbox");
    click("standard-opensteer");
    expect(homeUi.useStandard).toHaveBeenCalledOnce();
    showDesktopHomeUiMenu(menu, { deploymentId, activeBuildId: null, restoreBuildId: id });
    expect(visible()).toEqual(["Use Custom", "Interface Settings…", "Reload Opensteer"]);
    click("restore-opensteer");
    click("interface-settings");
    expect(homeUi.settings.mock.calls).toEqual([[true], [false]]);
    click("reload-home-ui");
    expect(homeUi.reload).toHaveBeenCalledOnce();
    showDesktopHomeUiMenu(menu, { deploymentId, activeBuildId: null, restoreBuildId: null });
    expect(visible()).toEqual(["Interface Settings…", "Reload Opensteer"]);
    showDesktopHomeUiMenu(menu, { deploymentId: null, activeBuildId: null, restoreBuildId: null });
    expect(visible()).toEqual(["Reload Opensteer"]);
  });

  it("has no View menu where nothing switches the window's UI", () => {
    createDesktopApplicationMenu({ workspaceContents: () => null });
    const template = build.mock.calls.at(-1)![0] as MenuItemConstructorOptions[];
    expect(template.some((item) => item.label === "View")).toBe(false);
  });

  it("keeps the Remove Browser Exit menu item hidden until this Mac is chosen", () => {
    const forget = vi.fn();
    createDesktopApplicationMenu({
      workspaceContents: () => null,
      exit: { visible: false, forget },
    });
    const template = build.mock.calls.at(-1)![0] as MenuItemConstructorOptions[];
    const appMenu = template.find((item) => item.role === "appMenu");
    if (process.platform !== "darwin") {
      expect(appMenu).toBeUndefined();
      return;
    }
    const submenu = (appMenu?.submenu ?? []) as MenuItemConstructorOptions[];
    const item = submenu.find((entry) => entry.id === "forget-browser-exit");
    expect(item?.label).toBe("Remove Browser Exit from This Mac");
    expect(item?.visible).toBe(false);
    expect(forget).not.toHaveBeenCalled();
  });
});
