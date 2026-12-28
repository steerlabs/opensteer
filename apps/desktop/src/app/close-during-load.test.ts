import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { DesktopConfiguration } from "../config.js";
import { desktopAppEntryUrl } from "./app-protocol.js";
import { DesktopMainProcess } from "./desktop-main-process.js";
import { ElectronWindowFactory, type ElectronAppWindow } from "./electron-window.js";

vi.mock("electron", () => ({
  app: { getVersion: () => "0.1.0" },
  shell: { openExternal: vi.fn(async () => undefined) },
  BaseWindow: class extends EventEmitter {
    contentView = { addChildView: vi.fn(), setBackgroundColor: vi.fn() };
    destroy = vi.fn();
    getContentBounds = () => ({ x: 0, y: 0, width: 800, height: 600 });
    isDestroyed = vi.fn(() => false);
    isFullScreen = vi.fn(() => false);
    show = vi.fn();
  },
  WebContentsView: class {
    webContents = Object.assign(new EventEmitter(), {
      isDestroyed: vi.fn(() => false),
      loadURL: vi.fn(),
      close: vi.fn(),
      send: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    });
    setBackgroundColor = vi.fn();
    setBounds = vi.fn();
  },
}));

it("starts background services when Close cancels the first window load", async () => {
  let window!: ElectronAppWindow;
  const windows = new ElectronWindowFactory(
    { mode: "production" } as unknown as DesktopConfiguration,
    {
      bridgeToken: "token",
      preloadPath: "/preload.cjs",
      quit: vi.fn(),
      entry: { url: async () => desktopAppEntryUrl, failed: () => null },
      onCreated: (created) => {
        window = created;
        vi.mocked(window.webContents.loadURL).mockImplementation(
          () =>
            new Promise<void>((_resolve, reject) => {
              vi.mocked(window.webContents.close).mockImplementation(() => {
                reject(new Error("ERR_ABORTED (-3)"));
              });
            }),
        );
      },
    },
  );
  const services = { start: vi.fn(async () => undefined), stop: async () => undefined };
  const main = new DesktopMainProcess({ services, windows });
  const starting = main.start();
  await Promise.resolve();
  expect(window.webContents.loadURL).toHaveBeenCalledWith(desktopAppEntryUrl);
  vi.mocked(window.isDestroyed).mockReturnValue(true);
  window.emit("closed");
  expect(window.webContents.close).toHaveBeenCalledOnce();
  await expect(starting).resolves.toBeUndefined();
  expect(services.start).toHaveBeenCalledOnce();
  await main.stop();
});

it("still destroys and fails when the first window fails to load while still open", async () => {
  let window!: ElectronAppWindow;
  const windows = new ElectronWindowFactory(
    { mode: "production" } as unknown as DesktopConfiguration,
    {
      bridgeToken: "token",
      preloadPath: "/preload.cjs",
      quit: vi.fn(),
      entry: { url: async () => desktopAppEntryUrl, failed: () => null },
      onCreated: (created) => {
        window = created;
        vi.mocked(window.webContents.loadURL).mockRejectedValue(new Error("ERR_FAILED"));
      },
    },
  );
  const services = { start: vi.fn(async () => undefined), stop: async () => undefined };
  const main = new DesktopMainProcess({ services, windows });
  await expect(main.start()).rejects.toThrow(
    "The desktop window could not load its bundled application.",
  );
  expect(window.destroy).toHaveBeenCalled();
  expect(services.start).not.toHaveBeenCalled();
});
