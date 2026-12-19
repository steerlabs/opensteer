import { EventEmitter } from "node:events";
import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  Display,
  Rectangle,
  WebContents,
} from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionGuideWindow } from "./permission-guide-window.js";
import type { SystemSettingsView } from "./system-settings.js";

vi.mock("electron", () => ({ shell: {} }));

const settings = { x: 300, y: 100, width: 715, height: 620 };
const inFront: SystemSettingsView = {
  asking: false,
  away: false,
  open: true,
  picker: null,
  sheets: [],
  window: settings,
};
const laptop = { x: 0, y: 33, width: 1_512, height: 886 };
const second = { x: -1_920, y: -200, width: 1_920, height: 1_080 };

class FakeWindow extends EventEmitter {
  readonly webContents = Object.assign(new EventEmitter(), {
    // As Electron has it, even at the moment a load is done.
    isLoading: () => true,
    setWindowOpenHandler: vi.fn(),
  });
  readonly focus = vi.fn();
  readonly setAlwaysOnTop = vi.fn();
  readonly setIgnoreMouseEvents = vi.fn();
  readonly setVisibleOnAllWorkspaces = vi.fn();
  readonly show = vi.fn();
  readonly loadURL = vi.fn(async (_url: string): Promise<void> => undefined);
  readonly options: BrowserWindowConstructorOptions;
  bounds: Rectangle;
  destroyed = false;
  visible = false;

  constructor(options: BrowserWindowConstructorOptions) {
    super();
    this.options = options;
    this.bounds = { height: options.height ?? 0, width: options.width ?? 0, x: 0, y: 0 };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = false;
    this.emit("closed");
  }
  getBounds = () => ({ ...this.bounds });
  hide = () => void (this.visible = false);
  isDestroyed = () => this.destroyed;
  isVisible = () => this.visible;
  setBounds = (bounds: Rectangle) => void (this.bounds = { ...bounds });
  showInactive = () => void (this.visible = true);

  /** The person drags it there. */
  moveTo(x: number, y: number): void {
    this.bounds = { ...this.bounds, x, y };
    this.emit("moved");
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function harness(prepare: (window: FakeWindow) => void = () => undefined) {
  const windows: FakeWindow[] = [];
  const onClosed = vi.fn();
  const workspace = new Map<number, (event: string, info: Record<string, unknown>) => void>();
  const cursor = { x: 0, y: 0 };
  const returnToSettings = vi.fn();
  const guide = new PermissionGuideWindow({
    onClosed,
    returnToSettings,
    screen: {
      getCursorScreenPoint: () => cursor,
      getDisplayMatching: ({ x }) => ({ workArea: x < 0 ? second : laptop }) as Display,
      getPrimaryDisplay: () => ({ workArea: laptop }) as Display,
    },
    systemPreferences: {
      subscribeWorkspaceNotification: (event, listener) => {
        expect(event).toBe("NSWorkspaceDidActivateApplicationNotification");
        workspace.set(workspace.size + 1, listener as never);
        return workspace.size;
      },
      unsubscribeWorkspaceNotification: (id) => void workspace.delete(id),
    },
    webPreferences: { contextIsolation: true, sandbox: true },
    windowFactory: (options) => {
      const window = new FakeWindow(options);
      prepare(window);
      windows.push(window);
      return window as unknown as BrowserWindow;
    },
  });
  return {
    /** An app comes to the front, this one unless said otherwise. */
    activate: (pid = process.pid) => {
      for (const listener of workspace.values())
        listener("NSWorkspaceDidActivateApplicationNotification", {
          NSWorkspaceApplicationKey: `<NSRunningApplication: 0x11400e91950 (com.opensteer.opensteer - ${pid}) LSASN:{hi=0x0;lo=0x56056}>`,
        });
    },
    cursor,
    returnToSettings,
    workspace,
    card: () => windows.findLast(({ options }) => options.title === "Turn on permissions")!,
    drag: () => windows.findLast(({ options }) => options.title === "Drag into the list"),
    guide,
    onClosed,
    windows,
  };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe("PermissionGuideWindow", () => {
  it("gives the front back to System Settings when a click on it took that", async () => {
    const { activate, card, cursor, guide, returnToSettings, workspace } = harness();
    await guide.open();
    guide.follow(inFront);
    const { x, y } = card().getBounds();
    Object.assign(cursor, { x: x + 20, y: y + 20 });
    activate();
    expect(returnToSettings).toHaveBeenCalledOnce();
    // System Settings or any other app coming to the front is none of its business.
    activate(1);

    // From the Dock or the app switcher the person is in Opensteer to stay.
    Object.assign(cursor, { x: x - 1, y: y + 20 });
    activate();
    Object.assign(cursor, { x: x + 20, y: y + 20 });
    guide.follow({ ...inFront, away: true });
    activate();
    expect(returnToSettings).toHaveBeenCalledOnce();

    guide.close();
    expect(workspace.size).toBe(0);
  });

  it("floats over System Settings on every Space and never takes the keyboard", async () => {
    const { card, drag, guide, windows } = harness();
    await guide.open();
    // It shows once there is somewhere to be.
    expect(card().isVisible()).toBe(false);
    guide.follow(inFront, true);
    await settle();
    expect(card().options).toMatchObject({
      acceptFirstMouse: true,
      alwaysOnTop: true,
      frame: false,
      fullscreenable: false,
      show: false,
      transparent: true,
      type: "panel",
      webPreferences: { contextIsolation: true, sandbox: true },
    });
    expect(card().loadURL).toHaveBeenCalledExactlyOnceWith("app://opensteer/permission-guide");
    for (const { options } of windows) expect(options.focusable).toBe(false);
    for (const window of [card(), drag()!]) {
      expect(window.isVisible()).toBe(true);
      expect(window.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ visibleOnFullScreen: true }),
      );
    }
    for (const window of windows) {
      expect(window.focus).not.toHaveBeenCalled();
      expect(window.show).not.toHaveBeenCalled();
    }
    guide.close();
  });

  it("stands right of System Settings, left when there is no room, on the display that is on", async () => {
    const { card, guide } = harness();
    await guide.open();
    const at = (window: Partial<Rectangle>) => {
      guide.follow({ ...inFront, window: { ...settings, ...window } });
      return card().bounds;
    };
    expect(at({})).toEqual({ height: 328, width: 276, x: 1_015, y: 128 });
    expect(at({ x: 700 })).toMatchObject({ x: 424, y: 128 });
    // Off the bottom, it stays whole.
    expect(at({ y: 850 })).toMatchObject({ x: 1_015, y: 591 });
    expect(at({ x: -800, y: 0 })).toMatchObject({ x: -1_076, y: 28 });
    guide.close();
  });

  it("stays where the person puts it beside System Settings, and whole on the display", async () => {
    const { card, guide } = harness();
    await guide.open();
    guide.follow(inFront);
    // macOS reports its own moves the same way; those are not the person's.
    card().emit("moved");
    guide.follow({ ...inFront, window: { ...settings, x: 310 } });
    expect(card().bounds).toMatchObject({ x: 1_025, y: 128 });

    card().moveTo(325, 400);
    guide.follow({ ...inFront, window: { ...settings, x: 410, y: 150 } });
    expect(card().bounds).toMatchObject({ x: 425, y: 450 });
    guide.follow({ ...inFront, window: { ...settings, x: 410, y: 800 } });
    expect(card().bounds).toMatchObject({ x: 425, y: 591 });
    guide.close();

    // The next one starts beside System Settings again.
    await guide.open();
    guide.follow(inFront);
    expect(card().bounds).toMatchObject({ x: 1_015, y: 128 });
    guide.close();
  });

  it("is as tall as its page says, kept whole on the display", async () => {
    const { card, guide } = harness();
    await guide.open();
    guide.follow(inFront);
    guide.fit(240);
    expect(card().bounds).toEqual({ height: 240, width: 276, x: 1_015, y: 128 });
    guide.follow({ ...inFront, window: { ...settings, y: 850 } });
    guide.fit(400);
    expect(card().bounds).toEqual({ height: 400, width: 276, x: 1_015, y: 519 });
    guide.close();
  });

  it("steps out of sight while the person is elsewhere, and comes back with System Settings", async () => {
    const { card, drag, guide } = harness();
    await guide.open();
    for (const elsewhere of [{ away: true }, { window: null }]) {
      guide.follow(inFront, true);
      await settle();
      expect([card().isVisible(), drag()!.isVisible()]).toEqual([true, true]);
      guide.follow({ ...inFront, ...elsewhere }, true);
      expect([card().isVisible(), drag()!.isVisible()]).toEqual([false, false]);
    }
    guide.follow(inFront, true);
    expect([card().isVisible(), drag()!.isVisible()]).toEqual([true, true]);
    guide.close();
  });

  it("stays out of sight until it is told where System Settings is, whatever its page does", async () => {
    const { card, guide } = harness();
    await guide.open();
    guide.follow(inFront);
    guide.close();

    await guide.open();
    guide.fit(240);
    expect(card().isVisible()).toBe(false);
    guide.follow(inFront);
    expect(card().isVisible()).toBe(true);
    guide.close();
  });

  it("stands at the side of the main display when System Settings can't be followed", async () => {
    const { card, drag, guide } = harness();
    await guide.open();
    guide.follow(null, true);
    expect(card().isVisible()).toBe(true);
    expect(card().bounds).toEqual({ height: 328, width: 276, x: 1_236, y: 312 });
    // There is no list to show the way to.
    expect(drag()).toBeUndefined();
    guide.close();
  });

  it("shows the way into the list only while dragging is the step and nothing covers the list", async () => {
    const { card, drag, guide } = harness();
    await guide.open();
    guide.follow(inFront, false);
    expect(drag()).toBeUndefined();

    guide.follow(inFront, true);
    await settle();
    expect(drag()!.isVisible()).toBe(true);
    // Every click and every drag goes through it to what is under it.
    expect(drag()!.setIgnoreMouseEvents).toHaveBeenCalledWith(true);
    // From the guide's icon on the right, across into the list on the left.
    expect(drag()!.loadURL).toHaveBeenCalledExactlyOnceWith(
      "app://opensteer/permission-guide/drag#left-up",
    );
    expect(drag()!.bounds).toEqual({ height: 107, width: 479, x: 722, y: 172 });

    guide.follow({ ...inFront, sheets: [{ x: 390, y: 160, width: 540, height: 420 }] }, true);
    expect([card().isVisible(), drag()!.isVisible()]).toEqual([true, false]);
    guide.follow(inFront, true);
    expect(drag()!.isVisible()).toBe(true);
    guide.follow(inFront, false);
    expect(drag()!.isVisible()).toBe(false);
    guide.close();
  });

  it("shows the way into the window to pick an app in, standing clear of it and over it", async () => {
    const { card, drag, guide } = harness();
    await guide.open();
    const picker = { x: 217, y: 128, width: 880, height: 448 };
    guide.follow({ ...inFront, picker }, true);
    await settle();
    expect(card().bounds).toMatchObject({ x: 1_097, y: 128 });
    expect(drag()!.bounds).toEqual({ height: 217, width: 674, x: 609, y: 183 });
    for (const window of [card(), drag()!])
      expect(window.setAlwaysOnTop).toHaveBeenCalledWith(true, "status");
    guide.close();
  });

  it("turns the way round when the guide changes sides", async () => {
    const { drag, guide } = harness();
    await guide.open();
    guide.follow(inFront, true);
    await settle();
    guide.follow({ ...inFront, window: { ...settings, x: 700 } }, true);
    expect(drag()!.isVisible()).toBe(false);
    await settle();
    expect(drag()!.isVisible()).toBe(true);
    expect(drag()!.loadURL).toHaveBeenLastCalledWith(
      "app://opensteer/permission-guide/drag#right-up",
    );
    guide.close();
  });

  it("stops showing the way once the person has the icon, until that drag must be over", async () => {
    const { drag, guide } = harness();
    await guide.open();
    guide.follow(inFront, true);
    await settle();
    guide.dragged();
    expect(drag()!.isVisible()).toBe(false);
    guide.follow({ ...inFront, window: { ...settings, x: 320 } }, true);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(drag()!.isVisible()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(drag()!.isVisible()).toBe(true);
    guide.close();
  });

  it("leaves no window and no timer behind when it closes, without saying it closed itself", async () => {
    const { guide, onClosed, windows } = harness();
    await guide.open();
    guide.follow(inFront, true);
    await settle();
    guide.dragged();
    guide.close();
    expect(windows).toHaveLength(2);
    expect(windows.every(({ destroyed }) => destroyed)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(onClosed).not.toHaveBeenCalled();
    guide.follow(inFront, true);
    expect(windows).toHaveLength(2);
  });

  it("says so when its window goes away by itself or its page dies", async () => {
    for (const end of ["closed", "crashed"] as const) {
      const { card, guide, onClosed } = harness();
      await guide.open();
      guide.follow(inFront);
      if (end === "closed") card().destroy();
      else card().webContents.emit("render-process-gone");
      expect(card().destroyed).toBe(true);
      expect(onClosed).toHaveBeenCalledOnce();
      guide.close();
    }
  });

  it("opens one window however often it is asked, and none is left when its page won't load", async () => {
    const { guide, windows } = harness();
    await guide.open();
    await guide.open();
    expect(windows).toHaveLength(1);
    guide.close();

    const broken = harness((window) =>
      window.loadURL.mockRejectedValue(new Error("ERR_FILE_NOT_FOUND")),
    );
    await expect(broken.guide.open()).rejects.toThrow("could not load");
    expect(broken.card().destroyed).toBe(true);
    expect(broken.onClosed).not.toHaveBeenCalled();
  });

  it("shows nothing when closed while its page was still loading", async () => {
    let refuse = (_error: Error): void => undefined;
    const { card, guide } = harness((window) =>
      window.loadURL.mockImplementation(() => new Promise((_resolve, reject) => (refuse = reject))),
    );
    const opening = guide.open();
    guide.follow(inFront, true);
    guide.close();
    // Destroying a window that is loading refuses its load.
    refuse(new Error("ERR_FAILED"));
    await expect(opening).resolves.toBeUndefined();
    expect(card().isVisible()).toBe(false);
  });

  it("knows its own pages from any other", async () => {
    const { card, drag, guide } = harness();
    const isOwn = (window: FakeWindow) => guide.shows(window.webContents as unknown as WebContents);
    await guide.open();
    guide.follow(inFront, true);
    await settle();
    const [page, way] = [card(), drag()!];
    expect([isOwn(page), isOwn(way)]).toEqual([true, true]);
    expect(isOwn(new FakeWindow({}))).toBe(false);
    guide.close();
    expect([isOwn(page), isOwn(way)]).toEqual([false, false]);
  });
});
