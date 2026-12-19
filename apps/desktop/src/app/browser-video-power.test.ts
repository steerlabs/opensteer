import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { ElectronAppWindow } from "./electron-window.js";
import { DesktopAppOriginPolicy } from "./navigation-policy.js";
import { BrowserVideoPower } from "./browser-video-power.js";

function setup() {
  let next = 0;
  const blocker = { start: vi.fn(() => next++), stop: vi.fn() };
  const policy = new DesktopAppOriginPolicy();
  const video = new BrowserVideoPower(blocker, policy);
  const attach = (id: number) => {
    const window = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), { id }),
      isVisible: vi.fn(() => true),
      isDestroyed: () => false,
      isMinimized: vi.fn(() => false),
    });
    video.attach(window as unknown as ElectronAppWindow);
    video.setOrigin(id, "one", "https://frame.example");
    return window;
  };
  return { blocker, video, attach };
}

it("holds only the leased frame in its own visible window and drops it on revocation", () => {
  const { video, blocker, attach } = setup();
  const a = attach(7);
  const b = attach(8);
  video.set(7, "unknown", true);
  video.set(9, "one", true);
  b.isMinimized.mockReturnValue(true);
  video.set(8, "one", true);
  expect(blocker.start).not.toHaveBeenCalled();
  video.set(7, "one", true);
  video.set(7, "one", true);
  expect(blocker.start).toHaveBeenCalledExactlyOnceWith("prevent-display-sleep");
  b.isMinimized.mockReturnValue(false);
  video.set(8, "one", true);
  video.setOrigin(7, "one", null);
  video.set(7, "one", true);
  a.emit("closed");
  expect(blocker.stop).toHaveBeenCalledExactlyOnceWith(0);
  expect(blocker.start).toHaveBeenCalledTimes(2);
  video.set(8, "one", false);
  expect(blocker.stop).toHaveBeenLastCalledWith(1);
});

it("cleans up without renderer cooperation on hide, minimize, navigation, crash and close", () => {
  const { video, blocker, attach } = setup();
  const win = attach(7);
  const start = () => video.set(7, "one", true);
  start();
  win.emit("hide");
  win.isVisible.mockReturnValue(false);
  start();
  win.isVisible.mockReturnValue(true);
  win.emit("show");
  expect(blocker.start).toHaveBeenCalledOnce();
  expect(blocker.stop).toHaveBeenCalledExactlyOnceWith(0);
  start();
  win.emit("minimize");
  expect(blocker.stop).toHaveBeenLastCalledWith(1);
  start();
  win.webContents.emit("did-start-navigation", { isMainFrame: false });
  win.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  expect(blocker.stop).toHaveBeenCalledTimes(2);
  win.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  expect(blocker.stop).toHaveBeenLastCalledWith(2);
  video.setOrigin(7, "one", "https://frame.example");
  start();
  win.webContents.emit("render-process-gone");
  expect(blocker.stop).toHaveBeenLastCalledWith(3);
  video.setOrigin(7, "one", "https://frame.example");
  start();
  win.emit("closed");
  win.webContents.emit("destroyed");
  start();
  expect(blocker.start).toHaveBeenCalledTimes(5);
  expect(blocker.stop.mock.calls).toEqual([[0], [1], [2], [3], [4]]);
});
