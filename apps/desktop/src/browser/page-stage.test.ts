import { EventEmitter } from "node:events";
import { describe, expect, it, onTestFinished, vi } from "vitest";

const windows = vi.hoisted(
  () =>
    [] as {
      options: Record<string, unknown>;
      events: EventEmitter;
      bounds: { x: number; y: number; width: number; height: number };
      setBounds: ReturnType<typeof vi.fn>;
      showInactive: ReturnType<typeof vi.fn>;
      moveAbove: ReturnType<typeof vi.fn>;
      hide: ReturnType<typeof vi.fn>;
      focus: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
      isFocused: ReturnType<typeof vi.fn>;
    }[],
);

vi.mock("electron", () => ({
  BaseWindow: class {
    readonly events = new EventEmitter();
    readonly contentView = { children: [] as unknown[], addChildView: vi.fn() };
    bounds = { x: 0, y: 0, width: 0, height: 0 };
    destroyed = false;
    setBounds = vi.fn((next: { x: number; y: number; width: number; height: number }) => {
      this.bounds = { ...next };
    });
    showInactive = vi.fn();
    moveAbove = vi.fn();
    hide = vi.fn();
    focus = vi.fn();
    destroy = vi.fn(() => {
      this.destroyed = true;
    });
    isDestroyed = () => this.destroyed;
    isFocused = vi.fn(() => false);
    on = (event: string, listener: (...args: unknown[]) => void) => this.events.on(event, listener);
    off = (event: string, listener: (...args: unknown[]) => void) =>
      this.events.off(event, listener);
    constructor(options: Record<string, unknown>) {
      windows.push({
        options,
        events: this.events,
        bounds: this.bounds,
        setBounds: this.setBounds,
        showInactive: this.showInactive,
        moveAbove: this.moveAbove,
        hide: this.hide,
        focus: this.focus,
        destroy: this.destroy,
        isFocused: this.isFocused,
      });
    }
  },
}));

const { PageStage } = await import("./page-stage.js");

function onPlatform(platform: NodeJS.Platform): void {
  const actual = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...actual, value: platform });
  onTestFinished(() => {
    Object.defineProperty(process, "platform", actual);
  });
}

describe("PageStage", () => {
  it("matches exact screen bounds relative to parent content origin and uses moveAbove when backgrounded on macOS", () => {
    onPlatform("darwin");
    windows.length = 0;
    let origin = { x: 100, y: 80, width: 1200, height: 800 };
    let groupFocused = false;
    const parent = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      isFocused: () => groupFocused,
      getContentBounds: () => origin,
      getMediaSourceId: () => "window:42:0",
    });
    const onFocusChange = vi.fn();
    const onOrdered = vi.fn();
    const stage = new PageStage(parent as unknown as Electron.BaseWindow, {
      isGroupFocused: () => groupFocused,
      onFocusChange,
      onOrdered,
    });
    const win = windows.at(-1)!;
    expect(win.options).toMatchObject({
      parent,
      transparent: true,
      frame: false,
      focusable: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      closable: false,
      thickFrame: false,
      hasShadow: false,
      show: false,
      skipTaskbar: true,
      backgroundColor: "#00000000",
    });

    // While backgrounded on macOS, never call showInactive (would raise group over active app).
    stage.update({ x: 260, y: 48, width: 900, height: 700 }, true);
    expect(win.setBounds).toHaveBeenCalledWith({ x: 360, y: 128, width: 900, height: 700 });
    expect(win.showInactive).not.toHaveBeenCalled();
    expect(win.moveAbove).toHaveBeenCalledWith("window:42:0");
    expect(onOrdered).toHaveBeenCalledOnce();
    expect(stage.isVisible()).toBe(true);

    // Moving parent updates screen coordinates cleanly.
    origin = { x: 200, y: 120, width: 1200, height: 800 };
    parent.emit("move");
    expect(win.setBounds).toHaveBeenLastCalledWith({ x: 460, y: 168, width: 900, height: 700 });

    // Focusing group attaches as child via showInactive and re-orders overlays above stage.
    groupFocused = true;
    parent.emit("focus");
    expect(win.showInactive).toHaveBeenCalledOnce();
    expect(onOrdered).toHaveBeenCalledTimes(2);

    // Overlay hiding hides the stage window.
    stage.update({ x: 260, y: 48, width: 900, height: 700 }, false);
    expect(win.hide).toHaveBeenCalledOnce();
    expect(stage.isVisible()).toBe(false);

    // Focus/blur on stage notifies owner.
    win.events.emit("focus");
    win.events.emit("blur");
    expect(onFocusChange.mock.calls).toEqual([[true], [false]]);

    stage.close();
    expect(win.destroy).toHaveBeenCalledOnce();
  });
});
