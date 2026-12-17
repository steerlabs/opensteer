// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeDesktopWindowChrome } from "./window-controls-overlay.js";

/*
 * Ways the window's chrome can fail a person: the traffic lights' room stays empty in full
 * screen, or is gone while they stand in it; a page loaded in full screen never hears of it; an
 * old answer undoes what the window just did; an older desktop app breaks the page.
 */

const root = document.documentElement;
const fullScreen = () => root.classList.contains("electron-shell--fullscreen");
const overlaid = () => root.classList.contains("window-controls-overlay");

/** A desktop window, in or out of full screen, whose first answer comes when it is told to. */
function desktopWindow() {
  const listeners = new Set<(value: boolean) => void>();
  const reply = Promise.withResolvers<boolean>();
  const calls: string[] = [];
  return {
    calls,
    listeners,
    bridge: {
      isWindowFullScreen: () => {
        calls.push("read");
        return reply.promise;
      },
      onWindowFullScreenChanged: (listener: (value: boolean) => void) => {
        calls.push("subscribe");
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    },
    change: (value: boolean) => listeners.forEach((listener) => listener(value)),
    async answer(value: boolean | Error) {
      if (value instanceof Error) reply.reject(value);
      else reply.resolve(value);
      // Whoever read first has heard by the time this has.
      await reply.promise.catch(() => undefined);
    },
  };
}

function windowControlsOverlay(visible: boolean) {
  const overlay = Object.assign(new EventTarget(), { visible });
  vi.stubGlobal("navigator", { platform: navigator.platform, windowControlsOverlay: overlay });
  return overlay;
}

beforeEach(() => {
  vi.stubGlobal("navigator", { platform: "MacIntel" });
});

afterEach(() => {
  initializeDesktopWindowChrome()();
  root.className = "";
  document.head.replaceChildren();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("the window the page is drawn in", () => {
  it("is marked as a Mac's only on a Mac", () => {
    initializeDesktopWindowChrome();
    expect([...root.classList]).toEqual(["electron-shell", "electron-shell--macos"]);
    vi.stubGlobal("navigator", { platform: "Win32" });
    initializeDesktopWindowChrome();
    expect([...root.classList]).toEqual(["electron-shell"]);
  });

  it("follows its controls as they come and go over the page", () => {
    const overlay = windowControlsOverlay(true);
    initializeDesktopWindowChrome();
    expect(overlaid()).toBe(true);
    overlay.visible = false;
    overlay.dispatchEvent(new Event("geometrychange"));
    expect(overlaid()).toBe(false);
  });
});

describe("full screen", () => {
  it("is followed from a window, in and out", async () => {
    const desktop = desktopWindow();
    initializeDesktopWindowChrome(desktop.bridge);
    await desktop.answer(false);
    expect(fullScreen()).toBe(false);
    desktop.change(true);
    expect(fullScreen()).toBe(true);
    desktop.change(false);
    expect(fullScreen()).toBe(false);
  });

  it("is known to a page loaded in it", async () => {
    const desktop = desktopWindow();
    initializeDesktopWindowChrome(desktop.bridge);
    await desktop.answer(true);
    expect(fullScreen()).toBe(true);
    desktop.change(false);
    expect(fullScreen()).toBe(false);
  });

  it.each([true, false])("keeps a change to %s that came before an older answer", async (value) => {
    const desktop = desktopWindow();
    initializeDesktopWindowChrome(desktop.bridge);
    // Listening comes first, or a change during the read would be missed.
    expect(desktop.calls).toEqual(["subscribe", "read"]);
    desktop.change(value);
    await desktop.answer(!value);
    expect(fullScreen()).toBe(value);
  });

  it("is still followed when the first answer fails", async () => {
    const desktop = desktopWindow();
    initializeDesktopWindowChrome(desktop.bridge);
    await desktop.answer(new Error("The window has closed."));
    expect(fullScreen()).toBe(false);
    desktop.change(true);
    expect(fullScreen()).toBe(true);
  });

  it.each([
    ["no bridge", undefined],
    ["a null bridge", null],
    ["a bridge that says nothing of it", {}],
  ])("is taken as off with %s", (_, bridge) => {
    const stop = initializeDesktopWindowChrome(bridge);
    expect([...root.classList]).toEqual(["electron-shell", "electron-shell--macos"]);
    expect(stop).not.toThrow();
  });

  it("is followed through whichever half an app offers", async () => {
    const asks = desktopWindow();
    initializeDesktopWindowChrome({ isWindowFullScreen: asks.bridge.isWindowFullScreen });
    await asks.answer(true);
    expect(fullScreen()).toBe(true);

    const tells = desktopWindow();
    initializeDesktopWindowChrome({
      onWindowFullScreenChanged: tells.bridge.onWindowFullScreenChanged,
    });
    expect(fullScreen()).toBe(false);
    tells.change(true);
    expect(fullScreen()).toBe(true);
  });
});

describe("stopping", () => {
  it("lets go of the window, and of an answer still on its way", async () => {
    const overlay = windowControlsOverlay(true);
    const desktop = desktopWindow();
    const stop = initializeDesktopWindowChrome(desktop.bridge);
    stop();
    expect(desktop.listeners.size).toBe(0);
    await desktop.answer(true);
    overlay.dispatchEvent(new Event("geometrychange"));
    expect(fullScreen()).toBe(false);
    expect(overlaid()).toBe(false);
    expect(stop).not.toThrow();
  });

  it("happens to the last observation when another starts, and only to that one", async () => {
    const first = desktopWindow();
    const second = desktopWindow();
    const stopFirst = initializeDesktopWindowChrome(first.bridge);
    first.change(true);
    initializeDesktopWindowChrome(second.bridge);
    expect(first.listeners.size).toBe(0);
    expect(second.listeners.size).toBe(1);
    expect(fullScreen()).toBe(false);

    second.change(true);
    await first.answer(false);
    // A cleanup held from before has nothing left to undo.
    stopFirst();
    expect(second.listeners.size).toBe(1);
    expect(fullScreen()).toBe(true);
  });
});

describe("the room the window's controls take", () => {
  const inset = (end: "leading" | "trailing") =>
    getComputedStyle(root).getPropertyValue(`--desktop-titlebar-${end}-inset`);

  it.each([false, true])("goes back to the page in full screen, overlay %s", (visible) => {
    const style = document.createElement("style");
    style.textContent = readFileSync(join(import.meta.dirname, "../styles/desktop.css"), "utf8");
    document.head.append(style);
    // Drawn anew each time: happy-dom keeps an element's style when only an ancestor's class changes.
    const name = () => {
      document.body.innerHTML = `<h1 class="sidebar__title">Opensteer</h1>`;
      return getComputedStyle(document.querySelector(".sidebar__title")!).visibility;
    };
    windowControlsOverlay(visible);
    const desktop = desktopWindow();
    initializeDesktopWindowChrome(desktop.bridge);
    expect(inset("leading")).not.toBe("0px");
    expect(name()).toBe("hidden");

    desktop.change(true);
    expect(inset("leading")).toBe("0px");
    expect(inset("trailing")).toBe("0px");
    expect(name()).not.toBe("hidden");

    desktop.change(false);
    expect(inset("leading")).not.toBe("0px");
    expect(name()).toBe("hidden");
  });
});
