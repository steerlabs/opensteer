import { EventEmitter } from "node:events";
import { menuBarWords, type MenuBarStatus } from "@opensteer/client/computers";
import type {
  BrowserWindow,
  IpcMain,
  IpcMainInvokeEvent,
  Menu,
  MenuItemConstructorOptions,
  NativeImage,
  Screen,
  Tray,
} from "electron";
import { describe, expect, it, vi } from "vitest";
import { appRoutes, appRouteScript } from "./app-route.js";
import { menuBarChannels } from "./menu-bar-channels.js";
import {
  DesktopMenuBar,
  menuBarGlyph,
  menuBarPopoverBounds,
  menuBarPopoverSize,
  menuBarPopoverUrl,
  taskbarPopoverBounds,
} from "./menu-bar.js";

const status = (change: Partial<MenuBarStatus> = {}): MenuBarStatus => ({
  schemaVersion: 3,
  title: "Opensteer",
  homes: [],
  moreHomes: null,
  noHome: "This Mac isn’t added to Opensteer yet.",
  needsYou: null,
  rightNow: [],
  thisMac: null,
  thisMacNote: null,
  stop: { phase: "running", stoppedAt: null, offline: null, problem: null, confirmed: null },
  openAtLogin: { on: true, available: true },
  icon: { attention: false, unreachable: false, stopped: false },
  ...change,
});

function fixture(
  options: {
    readonly platform?: NodeJS.Platform;
    readonly item?: { x: number; y: number; width: number; height: number };
    readonly display?: {
      readonly bounds: { x: number; y: number; width: number; height: number };
      readonly workArea: { x: number; y: number; width: number; height: number };
    };
  } = {},
) {
  let current = status();
  let icon = current.icon;
  const listeners = new Set<() => void>();
  const service = {
    changed: () => {
      for (const listener of listeners) listener();
    },
    icon: vi.fn(() => icon),
    refresh: vi.fn(async () => undefined),
    setSwitch: vi.fn(async () => undefined),
    status: vi.fn(async () => current),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const tray = Object.assign(new EventEmitter(), {
    setToolTip: vi.fn(),
    setImage: vi.fn(),
    setContextMenu: vi.fn(),
    getBounds: () => options.item ?? { x: 1000, y: 0, width: 24, height: 24 },
    destroy: vi.fn(),
  });
  const mainFrame = { url: menuBarPopoverUrl };
  const contents = Object.assign(new EventEmitter(), {
    mainFrame,
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    isDevToolsOpened: () => false,
  });
  let visible = false;
  const popover = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
    isVisible: () => visible,
    setBounds: vi.fn(),
    loadURL: vi.fn(async () => undefined),
    show: () => {
      visible = true;
      popover.emit("show");
    },
    hide: () => {
      visible = false;
      popover.emit("hide");
    },
    focus: vi.fn(),
    destroy: vi.fn(),
  });
  const handlers = new Map<string, (event: IpcMainInvokeEvent, input: unknown) => unknown>();
  const actions = {
    stop: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    setOpenAtLogin: vi.fn(async () => undefined),
    openApp: vi.fn(async () => undefined),
    openRow: vi.fn(async () => undefined),
    openNeedsYou: vi.fn(async () => undefined),
    openSettings: vi.fn(async () => undefined),
    quitCompletely: vi.fn(async () => undefined),
  };
  const log = vi.fn();
  const menus: MenuItemConstructorOptions[][] = [];
  const setTemplateImage = vi.fn();
  const createImage = vi.fn(
    (_bitmap: Buffer, _scale: number) => ({ setTemplateImage }) as unknown as NativeImage,
  );
  const menuBar = new DesktopMenuBar({
    service,
    actions,
    ipcMain: {
      handle: (channel: string, handler: (event: IpcMainInvokeEvent, input: unknown) => unknown) =>
        handlers.set(channel, handler),
      removeHandler: (channel: string) => handlers.delete(channel),
    } as unknown as Pick<IpcMain, "handle" | "removeHandler">,
    screen: {
      getDisplayMatching: () =>
        options.display ?? {
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          workArea: { x: 0, y: 25, width: 1440, height: 875 },
        },
    } as unknown as Pick<Screen, "getDisplayMatching">,
    platform: options.platform ?? "darwin",
    createTray: () => tray as unknown as Tray,
    createImage,
    createMenu: (template) => {
      menus.push(template);
      return template as unknown as Menu;
    },
    createWindow: () => popover as unknown as BrowserWindow,
    webPreferences: {},
    log,
  });
  const call = (channel: string, input?: unknown, frame: object = mainFrame) =>
    handlers.get(channel)!(
      { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent,
      input,
    );
  return {
    actions,
    call,
    contents,
    createImage,
    setTemplateImage,
    handlers,
    log,
    menuBar,
    menus,
    popover,
    service,
    set: (next: MenuBarStatus) => {
      current = next;
      icon = next.icon;
      service.changed();
    },
    tray,
  };
}

it("redraws the status item from main's own snapshot, reading no full status while the popover is closed", async () => {
  const { contents, menuBar, service, set, tray } = fixture();
  menuBar.start();
  expect(tray.setImage).not.toHaveBeenCalled();
  set(status({ icon: { attention: false, unreachable: false, stopped: true } }));
  expect(tray.setImage).toHaveBeenCalledTimes(1);
  set(status({ icon: { attention: false, unreachable: false, stopped: true } }));
  expect(tray.setImage).toHaveBeenCalledTimes(1);
  expect(service.status).not.toHaveBeenCalled();
  expect(contents.send).not.toHaveBeenCalled();
});

it("pushes the Stop result on reopen even if the popover immediately blurs", async () => {
  const { contents, menuBar, popover, service, set } = fixture();
  const stopping = status({
    stop: { phase: "stopping", stoppedAt: null, offline: null, problem: null, confirmed: null },
  });
  const unconfirmed = status({
    stop: {
      phase: "stopped",
      stoppedAt: null,
      offline: null,
      problem: "Couldn’t confirm everything stopped",
      confirmed: null,
    },
    icon: { attention: false, unreachable: false, stopped: true },
  });
  try {
    menuBar.start();
    set(stopping);
    await menuBar.open();
    expect(contents.send).toHaveBeenLastCalledWith(menuBarChannels.statusChanged, stopping);

    await menuBar.toggle();
    expect(popover.isVisible()).toBe(false);
    set(unconfirmed);
    await vi.waitFor(() =>
      expect(contents.send).toHaveBeenLastCalledWith(menuBarChannels.statusChanged, unconfirmed),
    );
    expect(service.refresh).toHaveBeenCalledTimes(1);

    popover.focus.mockImplementationOnce(() => popover.emit("blur"));
    await menuBar.open();
    expect(popover.isVisible()).toBe(false);
    expect(contents.send).toHaveBeenLastCalledWith(menuBarChannels.statusChanged, unconfirmed);
  } finally {
    menuBar.dispose();
  }
});

it("advances the popover Stop state when a Stop fails after blur hides the popover", async () => {
  const { contents, menuBar, popover, service, set } = fixture();
  const stopping = status({
    stop: { phase: "stopping", stoppedAt: null, offline: null, problem: null, confirmed: null },
  });
  const unconfirmed = status({
    stop: {
      phase: "stopped",
      stoppedAt: null,
      offline: null,
      problem: "Couldn’t confirm everything stopped",
      confirmed: null,
    },
    icon: { attention: false, unreachable: false, stopped: true },
  });
  try {
    menuBar.start();
    set(stopping);
    await menuBar.open();
    await vi.waitFor(() =>
      expect(contents.send).toHaveBeenLastCalledWith(menuBarChannels.statusChanged, stopping),
    );

    await menuBar.toggle();
    expect(popover.isVisible()).toBe(false);

    // Reopen while Stop is still in flight; the window immediately loses focus and hides.
    popover.focus.mockImplementationOnce(() => popover.emit("blur"));
    await menuBar.open();
    expect(popover.isVisible()).toBe(false);

    // Proof fails to arrive after blur already hid the popover.
    set(unconfirmed);
    await vi.waitFor(() =>
      expect(contents.send).toHaveBeenLastCalledWith(menuBarChannels.statusChanged, unconfirmed),
    );
    expect(popover.isVisible()).toBe(false);
    expect(service.refresh).toHaveBeenCalledTimes(2);

    // Opening the popover later shows the failed Stop state immediately.
    await menuBar.open();
    expect(popover.isVisible()).toBe(true);
    await vi.waitFor(() =>
      expect(contents.send).toHaveBeenLastCalledWith(menuBarChannels.statusChanged, unconfirmed),
    );
  } finally {
    menuBar.dispose();
  }
});

it("pushes each change to the open popover, one full status at a time, folding the rest into one", async () => {
  const { contents, menuBar, service, set } = fixture();
  menuBar.start();
  await menuBar.open();
  await vi.waitFor(() => expect(contents.send).toHaveBeenCalledTimes(1));
  const held = Promise.withResolvers<void>();
  const base = service.status.getMockImplementation()!;
  service.status.mockImplementation(async () => {
    await held.promise;
    return await base();
  });
  const next = status({ icon: { attention: true, unreachable: false, stopped: false } });
  set(next);
  await vi.waitFor(() => expect(service.status).toHaveBeenCalledTimes(2));
  set(next);
  set(next);
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  // One full status in flight; the changes that arrive meanwhile wait for it.
  expect(service.status).toHaveBeenCalledTimes(2);
  held.resolve();
  await vi.waitFor(() =>
    expect(contents.send).toHaveBeenLastCalledWith(menuBarChannels.statusChanged, next),
  );
  // At most one more, for everything that arrived meanwhile.
  expect(service.status.mock.calls.length).toBeLessThanOrEqual(3);
});

it("logs a status that could not be worked out instead of rejecting", async () => {
  const { log, menuBar, service, set } = fixture();
  menuBar.start();
  await menuBar.open();
  service.status.mockRejectedValueOnce(new Error("The deployment route changed."));
  set(status());
  await vi.waitFor(() =>
    expect(log).toHaveBeenCalledWith("desktop.menu-bar.redraw-failed", {
      message: "The deployment route changed.",
    }),
  );
});

it("routes the popover's asks to the task, the first question waiting and Settings, from its own frame only", async () => {
  const { actions, call, menuBar } = fixture();
  menuBar.start();
  await menuBar.open();
  const target = { deploymentId: "dep_home", threadId: "thr_test" };
  await call(menuBarChannels.openRow, target);
  expect(actions.openRow).toHaveBeenCalledWith(target);
  await call(menuBarChannels.openNeedsYou, "dep_home");
  expect(actions.openNeedsYou).toHaveBeenCalledWith("dep_home");
  await call(menuBarChannels.openSettings);
  expect(actions.openSettings).toHaveBeenCalledOnce();
  await expect(call(menuBarChannels.openRow, target, { url: menuBarPopoverUrl })).rejects.toThrow(
    /Only the Opensteer menu bar/,
  );
});

it("opens the app's own routes in place, through its router", () => {
  expect(appRouteScript(appRoutes.settings)).toBe(
    'history.pushState(null, "", "/settings"); dispatchEvent(new PopStateEvent("popstate"));',
  );
  expect(appRoutes.needsYou).toBe("/?needs-you");
});

it("refreshes attention while the popover is open and stops when the popover hides", async () => {
  vi.useFakeTimers();
  const { menuBar, service } = fixture();
  try {
    menuBar.start();
    await menuBar.open();
    expect(service.refresh).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(service.refresh).toHaveBeenCalledTimes(2);
    await menuBar.toggle();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(service.refresh).toHaveBeenCalledTimes(2);
  } finally {
    menuBar.dispose();
    vi.useRealTimers();
  }
});

it("refreshes the Home on reopen even when panel show reports hidden or does not emit", async () => {
  vi.useFakeTimers();
  const { menuBar, popover, service } = fixture();
  try {
    menuBar.start();
    await menuBar.open();
    expect(service.refresh).toHaveBeenCalledTimes(1);

    await menuBar.toggle();
    expect(popover.isVisible()).toBe(false);

    // macOS NSPanel can emit "show" before becoming visible (or while deactivated).
    const originalShow = popover.show;
    popover.show = () => {
      popover.emit("show");
    };
    await menuBar.open();
    expect(service.refresh).toHaveBeenCalledTimes(2);
    // Must not leak the 15s open-popover refresh timer when the window stayed hidden.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(service.refresh).toHaveBeenCalledTimes(2);

    // Or omit "show" entirely on reopen.
    popover.show = () => {};
    await menuBar.open();
    expect(service.refresh).toHaveBeenCalledTimes(3);
    popover.show = originalShow;
  } finally {
    menuBar.dispose();
    vi.useRealTimers();
  }
});

it("starts the 15s refresh timer from open() when the panel becomes visible without a visible show event, and stops on hide", async () => {
  vi.useFakeTimers();
  const { menuBar, popover, service } = fixture();
  try {
    menuBar.start();
    await menuBar.open();
    expect(service.refresh).toHaveBeenCalledTimes(1);

    await menuBar.toggle();
    expect(popover.isVisible()).toBe(false);

    // Case 1: "show" fires while isVisible() is still false, then focus() activates the panel.
    let visible = false;
    const originalShow = popover.show;
    const originalHide = popover.hide;
    const originalIsVisible = popover.isVisible;
    popover.isVisible = () => visible;
    popover.hide = () => {
      visible = false;
      popover.emit("hide");
    };
    popover.show = () => {
      popover.emit("show");
    };
    popover.focus.mockImplementationOnce(() => {
      visible = true;
    });
    await menuBar.open();
    expect(popover.isVisible()).toBe(true);
    expect(service.refresh).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(service.refresh).toHaveBeenCalledTimes(3);

    popover.hide();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(service.refresh).toHaveBeenCalledTimes(3);

    // Case 2: "show" does not fire at all on reopen, while the panel becomes visible.
    popover.show = () => {
      visible = true;
    };
    await menuBar.open();
    expect(popover.isVisible()).toBe(true);
    expect(service.refresh).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(service.refresh).toHaveBeenCalledTimes(5);

    popover.hide();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(service.refresh).toHaveBeenCalledTimes(5);

    popover.show = originalShow;
    popover.hide = originalHide;
    popover.isVisible = originalIsVisible;
  } finally {
    menuBar.dispose();
    vi.useRealTimers();
  }
});

it("refreshes the Home after Stop and Resume finish from the popover", async () => {
  const { actions, call, menuBar, service } = fixture();
  try {
    menuBar.start();
    await menuBar.open();
    expect(service.refresh).toHaveBeenCalledTimes(1);

    await call(menuBarChannels.stop);
    expect(actions.stop).toHaveBeenCalledOnce();
    expect(service.refresh).toHaveBeenCalledTimes(2);

    await call(menuBarChannels.resume);
    expect(actions.resume).toHaveBeenCalledOnce();
    expect(service.refresh).toHaveBeenCalledTimes(3);
  } finally {
    menuBar.dispose();
  }
});

it("destroys the hidden popover renderer after idle time and cancels destruction when reopened in time", async () => {
  vi.useFakeTimers();
  const { contents, menuBar, popover, service, set } = fixture();
  try {
    menuBar.start();
    await menuBar.open();
    expect(popover.isVisible()).toBe(true);

    // Hide, then reopen before the 60s idle grace expires: popover stays alive.
    await menuBar.toggle();
    expect(popover.isVisible()).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(popover.destroy).not.toHaveBeenCalled();

    await menuBar.open();
    expect(popover.isVisible()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(popover.destroy).not.toHaveBeenCalled();

    // Hide and let the 60s idle grace expire: popover is destroyed and background pushes stop.
    await menuBar.toggle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(popover.destroy).toHaveBeenCalledOnce();
    contents.send.mockClear();
    const statusCallsBefore = service.status.mock.calls.length;
    set(status({ icon: { attention: true, unreachable: false, stopped: false } }));
    await Promise.resolve();
    expect(service.status.mock.calls.length).toBe(statusCallsBefore);
    expect(contents.send).not.toHaveBeenCalled();
  } finally {
    menuBar.dispose();
    vi.useRealTimers();
  }
});

it.each([
  ["darwin", "this Mac"],
  ["win32", "this PC"],
  ["linux", "this computer"],
])("uses the local computer name on %s without changing user content", (platform, local) => {
  expect(menuBarWords("menubar.stopAll", {}, platform)).toBe(`Stop everything on ${local}`);
  expect(menuBarWords("menubar.stopped.confirmed", { home: "This Mac" }, platform)).toBe(
    `This Mac shows ${local} as stopped too.`,
  );
});

it.each(["win32", "linux"] as const)("draws contrasting fill and outline on %s", (platform) => {
  const { menuBar, createImage, setTemplateImage } = fixture({ platform });
  menuBar.start();
  const bitmap = createImage.mock.calls[0]![0];
  const pixels = new Uint32Array(bitmap.buffer, bitmap.byteOffset, bitmap.byteLength / 4);
  expect(pixels).toContain(0xffffffff);
  expect(pixels).toContain(0xff000000);
  expect(pixels).toContain(0);
  expect(setTemplateImage).not.toHaveBeenCalled();
  menuBar.dispose();
});

it("keeps the original macOS template bitmap", () => {
  const { menuBar, createImage, setTemplateImage } = fixture();
  menuBar.start();
  expect(createImage).toHaveBeenCalledWith(menuBarGlyph(32, status().icon), 2);
  expect(setTemplateImage).toHaveBeenCalledWith(true);
  menuBar.dispose();
});

describe("on macOS", () => {
  it("opens the popover under the menu bar item, from clicks, with no menu of its own", async () => {
    const { handlers, menuBar, popover, tray } = fixture({ platform: "darwin" });
    menuBar.start();
    expect(tray.listenerCount("click")).toBe(1);
    expect(tray.listenerCount("right-click")).toBe(1);
    expect(handlers.size).toBeGreaterThan(0);
    tray.emit("click");
    await vi.waitFor(() => expect(popover.isVisible()).toBe(true));
    expect(popover.setBounds).toHaveBeenCalledWith(
      menuBarPopoverBounds(
        { x: 1000, y: 0, width: 24, height: 24 },
        { x: 0, y: 25, width: 1440, height: 875 },
      ),
    );
    expect(popover.setBounds).toHaveBeenCalledWith({ x: 862, y: 28, width: 300, height: 560 });
    expect(tray.setContextMenu).not.toHaveBeenCalled();
    menuBar.dispose();
  });
});

describe("on Windows", () => {
  const display = {
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  };
  const { width, height } = menuBarPopoverSize;

  it("opens above a taskbar at the bottom, centred on the item and inside the work area", () => {
    expect(taskbarPopoverBounds({ x: 1700, y: 1048, width: 24, height: 24 }, display)).toEqual({
      x: 1562,
      y: 1040 - height - 8,
      width,
      height,
    });
    // An item near the screen's edge keeps the popover on screen.
    expect(taskbarPopoverBounds({ x: 1890, y: 1048, width: 24, height: 24 }, display).x).toBe(
      1920 - width - 8,
    );
  });

  it("opens below a taskbar at the top, and beside one at the left or right", () => {
    const top = {
      bounds: display.bounds,
      workArea: { x: 0, y: 40, width: 1920, height: 1040 },
    };
    expect(taskbarPopoverBounds({ x: 1700, y: 8, width: 24, height: 24 }, top)).toEqual({
      x: 1562,
      y: 48,
      width,
      height,
    });
    const left = { bounds: display.bounds, workArea: { x: 62, y: 0, width: 1858, height: 1080 } };
    expect(taskbarPopoverBounds({ x: 19, y: 900, width: 24, height: 24 }, left)).toEqual({
      x: 70,
      y: 1080 - height - 8,
      width,
      height,
    });
    const right = { bounds: display.bounds, workArea: { x: 0, y: 0, width: 1858, height: 1080 } };
    expect(taskbarPopoverBounds({ x: 1877, y: 300, width: 24, height: 24 }, right)).toEqual({
      x: 1858 - width - 8,
      y: 32,
      width,
      height,
    });
  });

  it("finds a taskbar that hides itself by the display edge nearest the item", () => {
    const autoHidden = { bounds: display.bounds, workArea: display.bounds };
    expect(taskbarPopoverBounds({ x: 1700, y: 1050, width: 24, height: 24 }, autoHidden)).toEqual({
      x: 1562,
      y: 1050 - height - 8,
      width,
      height,
    });
  });

  it("consumes the click that caused blur but allows the next click or a later click", async () => {
    vi.useFakeTimers();
    const { menuBar, popover, tray } = fixture({ platform: "win32" });
    try {
      menuBar.start();
      await menuBar.open();
      popover.emit("blur");
      tray.emit("click");
      await vi.advanceTimersByTimeAsync(20);
      expect(popover.isVisible()).toBe(false);
      tray.emit("click");
      await vi.advanceTimersByTimeAsync(0);
      expect(popover.isVisible()).toBe(true);
      popover.emit("blur");
      await vi.advanceTimersByTimeAsync(300);
      tray.emit("right-click");
      await vi.advanceTimersByTimeAsync(0);
      expect(popover.isVisible()).toBe(true);
    } finally {
      menuBar.dispose();
      vi.useRealTimers();
    }
  });

  it("places the popover beside the taskbar when the item is clicked", async () => {
    const item = { x: 1700, y: 1048, width: 24, height: 24 };
    const { menuBar, popover, tray, service } = fixture({ platform: "win32", item, display });
    menuBar.start();
    tray.emit("click");
    await vi.waitFor(() => expect(popover.isVisible()).toBe(true));
    expect(popover.setBounds).toHaveBeenCalledWith(taskbarPopoverBounds(item, display));
    expect(service.status).toHaveBeenCalledWith("win32");
    expect(tray.setContextMenu).not.toHaveBeenCalled();
    menuBar.dispose();
  });
});

describe("on Linux", () => {
  const labels = (menu: MenuItemConstructorOptions[]) =>
    menu.filter((item) => item.type !== "separator").map((item) => item.label);
  const click = (menu: MenuItemConstructorOptions[], label: string) =>
    (menu.find((item) => item.label === label)!.click as () => void)();

  it("shows the item's own menu instead of a popover it could not place", async () => {
    const { handlers, menuBar, menus, popover, service, tray } = fixture({ platform: "linux" });
    menuBar.start();
    expect(tray.listenerCount("click")).toBe(0);
    expect(tray.listenerCount("right-click")).toBe(0);
    expect(handlers.size).toBe(0);
    await vi.waitFor(() => expect(tray.setContextMenu).toHaveBeenCalledOnce());
    expect(service.refresh).toHaveBeenCalledOnce();
    expect(labels(menus.at(-1)!)).toEqual([
      "Stop everything on this computer",
      "Open Opensteer",
      "Settings…",
      "Open at login",
      "Quit",
    ]);
    expect(menus.at(-1)!.find((item) => item.label === "Open at login")).toMatchObject({
      type: "checkbox",
      checked: true,
    });
    expect(popover.setBounds).not.toHaveBeenCalled();
    menuBar.dispose();
    expect(tray.destroy).toHaveBeenCalledOnce();
  });

  it("rebuilds the menu as the status changes: waiting questions, Stop and Resume, login", async () => {
    const { menuBar, menus, set, tray } = fixture({ platform: "linux" });
    menuBar.start();
    await vi.waitFor(() => expect(tray.setContextMenu).toHaveBeenCalledOnce());
    set(
      status({
        needsYou: { line: "1 waiting for your answer", deploymentId: "dep_home", partial: false },
        stop: { phase: "stopped", stoppedAt: null, offline: null, problem: null, confirmed: null },
        openAtLogin: { on: false, available: false },
        icon: { attention: true, unreachable: false, stopped: true },
      }),
    );
    await vi.waitFor(() =>
      expect(labels(menus.at(-1)!)).toEqual([
        "1 waiting for your answer",
        "Resume",
        "Open Opensteer",
        "Settings…",
        "Quit",
      ]),
    );
    expect(tray.setImage).toHaveBeenCalled();
    set(
      status({
        stop: { phase: "stopping", stoppedAt: null, offline: null, problem: null, confirmed: null },
      }),
    );
    await vi.waitFor(() =>
      expect(
        menus.at(-1)!.find((item) => item.label === "Stopping agents on this computer…"),
      ).toEqual({
        label: "Stopping agents on this computer…",
        enabled: false,
      }),
    );
    menuBar.dispose();
  });

  it("carries out each choice, and reads again what Stop, Resume and login changed", async () => {
    const { actions, log, menuBar, menus, service, tray } = fixture({ platform: "linux" });
    menuBar.start();
    await vi.waitFor(() => expect(tray.setContextMenu).toHaveBeenCalledOnce());
    const menu = menus.at(-1)!;
    service.refresh.mockClear();
    click(menu, "Stop everything on this computer");
    await vi.waitFor(() => expect(service.refresh).toHaveBeenCalledOnce());
    expect(actions.stop).toHaveBeenCalledOnce();
    click(menu, "Open at login");
    await vi.waitFor(() => expect(service.refresh).toHaveBeenCalledTimes(2));
    expect(actions.setOpenAtLogin).toHaveBeenCalledWith(false);
    click(menu, "Open Opensteer");
    click(menu, "Settings…");
    actions.quitCompletely.mockRejectedValueOnce(new Error("busy"));
    click(menu, "Quit");
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith("desktop.menu-bar.action-failed", { message: "busy" }),
    );
    expect(actions.openApp).toHaveBeenCalledOnce();
    expect(actions.openSettings).toHaveBeenCalledOnce();
    expect(service.refresh).toHaveBeenCalledTimes(2);
    menuBar.dispose();
  });
});
