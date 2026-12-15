// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { placeList, webSearchUrl, type BrowserCommand } from "@opensteer/client/host";
import {
  DesktopBrowserPresentationIdSchema,
  type DesktopBrowserPresentationBridge,
  type DesktopBrowserPresentationEvent,
} from "@opensteer/protocol/desktop";
import {
  client,
  element,
  goTo,
  mount,
  pageTab,
  tabSearch,
  until,
} from "../workspace/workspace.interaction.test-support.js";
import type { NativeBrowserPlacement } from "./native-browser-presentation.js";
import { viewerPictures } from "./picture-source.test-support.js";

async function mountNativePage({ disconnected = false } = {}) {
  const stage = { x: 0, y: 0, width: 800, height: 600 };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(stage.x, stage.y, stage.width, stage.height),
  );
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const presentationId = DesktopBrowserPresentationIdSchema.parse(crypto.randomUUID());
  const listeners = new Set<(event: DesktopBrowserPresentationEvent) => void>();
  const bridge = {
    isLocal: vi.fn(async () => true),
    present: vi.fn<DesktopBrowserPresentationBridge["present"]>(async () => ({
      presentationId,
      revision: 0,
    })),
    update: vi.fn<DesktopBrowserPresentationBridge["update"]>(async () => ({ revision: 0 })),
    release: vi.fn(async () => undefined),
    acquireOverlay: vi.fn(async () => undefined),
    releaseOverlay: vi.fn(async () => undefined),
    focusPage: vi.fn(async () => undefined),
    find: vi.fn(async () => undefined),
    stopFind: vi.fn(async () => undefined),
    onEvent: (listener: (event: DesktopBrowserPresentationEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  vi.stubGlobal("opensteerDesktop", {
    browserPresentation: bridge,
    getLocalVisibility: async () => true,
    onLocalVisibilityChanged: () => () => undefined,
    setBadgeCount: async () => undefined,
  });
  const pictures = viewerPictures();
  const commands: BrowserCommand[] = [];
  await mount((source) => `/${tabSearch(pageTab(source))}`, {
    pictures: (source) => {
      Object.assign(source, { browserTargetControlAvailable: async () => !disconnected });
      if (disconnected)
        vi.spyOn(source, "browserViewerState").mockReturnValue({
          status: "connecting",
          error: null,
        });
      vi.spyOn(source, "sendBrowserCommand").mockImplementation((_sessionId, command) => {
        commands.push(command);
      });
      return pictures.source;
    },
  });
  const { surfaceId, sessionId } = await until("The native page was never mounted", () => {
    expect(bridge.present).toHaveBeenCalledOnce();
    return bridge.present.mock.lastCall![0];
  });
  const placement: NativeBrowserPlacement = {
    type: "placed",
    appZoomFactor: 1,
    bounds: stage,
    stage,
    croppedRight: false,
    croppedBottom: false,
    geometryRevision: 1,
    glass: false,
    presentationId,
    revision: 0,
    sessionId,
    surfaceId,
    viewport: { width: 800, height: 600 },
  };
  const place = (change: Partial<NativeBrowserPlacement> = {}) =>
    act(async () => {
      for (const listener of listeners) listener({ ...placement, ...change });
    });

  type Navigation = Extract<DesktopBrowserPresentationEvent, { type: "navigation" }>;
  const url = "https://failed.test/path";
  const navigation = (updates: Partial<Navigation>) =>
    act(async () => {
      const event: Navigation = {
        type: "navigation",
        presentationId,
        revision: 0,
        sessionId,
        surfaceId,
        url,
        loading: false,
        progress: null,
        pendingUrl: null,
        canGoBack: true,
        canGoForward: true,
        navigationError: null,
        zoomFactor: 1,
        ...updates,
      };
      for (const listener of listeners) listener(event);
    });
  return {
    place,
    pictures,
    commands,
    surfaceId,
    sessionId,
    bridge,
    navigation,
    url,
    listeners,
    presentationId,
  };
}

it("streams a parked native page until Fit returns it to the Mac's stage", async () => {
  const { place, pictures, commands, surfaceId, sessionId, bridge } = await mountNativePage();
  const view = element(".browser-view");
  const nativeHole = () => view.querySelector(".browser-page-hole");
  const fitButton = () =>
    view.querySelector<HTMLButtonElement>('button[aria-label="Fit page to view"]');
  await place();
  expect(view.classList.contains("browser-view--native")).toBe(true);
  expect(document.documentElement.classList.contains("native-browser-live")).toBe(true);
  expect(nativeHole()).not.toBeNull();
  expect(fitButton()).toBeNull();
  expect(pictures.attached()).toHaveLength(0);

  await place({ parked: false, croppedRight: true, viewport: { width: 1280, height: 600 } });
  expect(nativeHole()).not.toBeNull();
  expect(pictures.attached()).toHaveLength(0);
  const findField = () => view.querySelector('input[aria-label="Find in page"]');
  act(() => {
    element(".browser-stage", view).dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true, cancelable: true }),
    );
  });
  expect(findField()).not.toBeNull();

  await place({ parked: true, viewport: { width: 1280, height: 600 } });
  expect(view.classList.contains("browser-view--native")).toBe(false);
  expect(document.documentElement.classList.contains("native-browser-live")).toBe(false);
  expect(nativeHole()).toBeNull();
  expect(findField()).toBeNull();
  expect(bridge.stopFind).toHaveBeenCalledOnce();
  expect(fitButton()?.disabled).toBe(false);
  expect(pictures.attached()).toMatchObject([
    { detached: false, mode: "control", target: { kind: "browser", sessionId, surfaceId } },
  ]);
  await act(async () => pictures.draw({ width: 1280, height: 600, geometryRevision: 2 }));
  expect(view.querySelector(".browser-stage")?.getAttribute("data-connection")).toBe("live");
  expect(view.querySelector(".cursor-layer--middle")).not.toBeNull();
  expect(commands.some((command) => command.type === "viewport.follow")).toBe(false);

  bridge.focusPage.mockClear();
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "F6", shiftKey: true }));
  });
  expect(document.activeElement).toBe(
    element('textarea[aria-label="Browser keyboard input"]', view),
  );
  expect(bridge.focusPage).not.toHaveBeenCalled();

  act(() => fitButton()!.click());
  expect(commands).toContainEqual({ type: "viewport.set", surfaceId, width: 800, height: 600 });
  await place({ parked: false });
  expect(nativeHole()).not.toBeNull();
  expect(view.classList.contains("browser-view--native")).toBe(true);
  expect(view.querySelector("canvas")).toBeNull();
  expect(fitButton()).toBeNull();
  expect(pictures.attached()).toMatchObject([{ detached: true }]);
  expect(bridge.present).toHaveBeenCalledOnce();
  expect(bridge.release).not.toHaveBeenCalled();
});

it("replaces the native error document, keeps its editable address and offers recovery actions", async () => {
  const { place, navigation, url, commands, surfaceId } = await mountNativePage();
  await place();
  const fail = (kind: import("@opensteer/core").BrowserNavigationErrorKind) =>
    navigation({
      url: "chrome-error://chromewebdata/",
      navigationError: { kind, code: "-105", failedUrl: url },
    });
  await fail("dns");
  const address = element<HTMLInputElement>('input[aria-label="Search or enter address"]');
  expect(address.value).toBe(url);
  expect(address.disabled).toBe(false);
  expect(element(".browser-stage .browser-error").textContent).toContain(
    "Check if there is a typo in failed.test.",
  );
  expect(document.querySelector(".browser-page-hole")).toBeNull();
  const press = async (text: string) => {
    const button = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".browser-error button"),
    ).find((option) => option.textContent === text)!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
  };
  await press("Search for “failed.test”");
  expect(commands.at(-1)).toMatchObject({
    type: "navigation.go",
    surfaceId,
    url: webSearchUrl("failed.test"),
  });
  await press("Reload");
  expect(commands.at(-1)).toMatchObject({ type: "navigation.reload", surfaceId });
  await fail("tls");
  expect(element(".browser-error h2").textContent).toBe("Your connection isn’t private");
  expect(element(".browser-error code").textContent).toBe("-105");
  await press("Go back");
  expect(commands.at(-1)?.type).toBe("navigation.back");
  await fail("offline");
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  expect(commands.at(-1)?.type).toBe("navigation.reload");
  for (const [kind, headline] of [
    ["timeout", "This site can’t be reached"],
    ["connection-refused", "failed.test refused to connect"],
    ["blocked", "This page is blocked"],
    ["unknown", "This page couldn’t load"],
    ["crashed", "Aw, snap — this page stopped working"],
  ] as const) {
    await fail(kind);
    expect(element(".browser-error h2").textContent).toBe(headline);
  }
  await press("Reload page");
  expect(commands.at(-1)?.type).toBe("navigation.reload");
  await navigation({});
  expect(document.querySelector(".browser-error")).toBeNull();
  expect(document.querySelector(".browser-page-hole")).not.toBeNull();
});

it("shows exact progress, history in either direction, and native zoom commands", async () => {
  const { place, navigation, commands, surfaceId, bridge } = await mountNativePage();
  await place();
  await navigation({ loading: true, pendingUrl: "https://new.test/", progress: 0.55 });
  expect(element('.browser-toolbar [role="progressbar"]').getAttribute("aria-valuenow")).toBe("55");
  expect(element<HTMLInputElement>('input[aria-label="Search or enter address"]').value).toBe(
    "https://new.test/",
  );
  await navigation({ loading: true, progress: null });
  expect(element('.browser-toolbar [role="progressbar"]').hasAttribute("aria-valuenow")).toBe(
    false,
  );
  await navigation({
    zoomFactor: 1.25,
    history: {
      index: 23,
      entries: [21, 22, 23, 24].map((index) => ({
        index,
        url: "https://example.test/" + index,
        title: "Page " + index,
      })),
    },
  });
  expect(document.querySelector('.browser-toolbar [role="progressbar"]')).toBeNull();
  const menuItems = () =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('.browser-history [role="menuitem"]'));
  await act(async () => {
    element('button[aria-label="Go back"]').dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
  });
  expect(menuItems().map((item) => item.textContent)).toEqual(["Page 22", "Page 21"]);
  await act(async () => menuItems()[1]!.click());
  expect(commands.at(-1)).toEqual({ type: "navigation.goToHistory", surfaceId, index: 21 });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => {
      element('button[aria-label="Go forward"]').dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0 }),
      );
      vi.advanceTimersByTime(450);
    });
  } finally {
    vi.useRealTimers();
  }
  expect(menuItems().map((item) => item.textContent)).toEqual(["Page 24"]);
  await act(async () => menuItems()[0]!.click());
  expect(commands.at(-1)).toEqual({ type: "navigation.goToHistory", surfaceId, index: 24 });
  expect(element(".browser-zoom").textContent).toBe("125%");
  await act(async () => element<HTMLButtonElement>(".browser-zoom").click());
  expect(bridge.update.mock.lastCall?.[0].local?.command).toEqual({ type: "zoom.reset" });
  for (const [key, expected] of [
    ["=", { type: "zoom.set", factor: 1.35 }],
    ["-", { type: "zoom.set", factor: 1.15 }],
    ["0", { type: "zoom.reset" }],
  ] as const) {
    await act(async () => {
      element(".browser-stage").dispatchEvent(
        new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(bridge.update.mock.lastCall?.[0].local?.command).toEqual(expected);
  }
});

it("keeps a usable native page without a viewer and honors a cancelled close", async () => {
  const { place, navigation, url, commands, surfaceId, bridge, listeners, presentationId } =
    await mountNativePage({ disconnected: true });
  await place();
  await navigation({});
  expect(document.querySelector(".browser-sync")).toBeNull();
  await act(async () => client.goOffline());
  expect(element(".browser-sync").textContent).toContain("Reconnecting");
  expect(element(".browser-page-hole")).toBeTruthy();
  expect(document.querySelector(".browser-stage .place-state")).toBeNull();
  await act(async () => element<HTMLButtonElement>('button[aria-label="Reload page"]').click());
  expect(bridge.update.mock.lastCall?.[0].local).toMatchObject({
    surfaceId,
    command: { type: "navigation.reload" },
  });
  await navigation({ loading: true, pendingUrl: url, progress: 0.25 });
  await act(async () => element<HTMLButtonElement>('button[aria-label="Stop loading"]').click());
  expect(bridge.update.mock.lastCall?.[0].local?.command).toEqual({ type: "navigation.stop" });
  bridge.update.mockResolvedValueOnce({ revision: 0, closed: false });
  await act(async () => {
    for (const listener of listeners)
      listener({ type: "close-requested", revision: 0, presentationId, surfaceId });
  });
  expect(bridge.update.mock.lastCall?.[0].local?.command).toEqual({ type: "tab.requestClose" });
  expect(bridge.release).not.toHaveBeenCalled();
  expect(commands.some((command) => command.type.startsWith("navigation."))).toBe(false);
});

it.each(["X", "middle-click"])(
  "asks the exact presented page before a tab-strip %s close",
  async (gesture) => {
    localStorage.setItem("opensteer.sidebar-collapsed", "true");
    const { place, bridge, presentationId, surfaceId } = await mountNativePage();
    await place();
    const close = vi.spyOn(client, "closeTabs");
    const row = element(`.tab-strip__tab[data-place-key="${surfaceId}"]`);
    const press = () =>
      act(async () => {
        if (gesture === "X") element<HTMLButtonElement>(".tab-strip__close", row).click();
        else row.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));
      });
    bridge.update.mockResolvedValueOnce({ revision: 0, closed: false });
    await press();
    expect(bridge.update).toHaveBeenLastCalledWith({
      presentationId,
      local: { revision: 0, surfaceId, command: { type: "tab.requestClose" } },
    });
    expect(close).not.toHaveBeenCalled();
    expect(client.getSnapshot().tabs.get(surfaceId)).toBeDefined();
    bridge.update.mockResolvedValueOnce({ revision: 0, closed: true });
    await press();
    expect(close).toHaveBeenCalledExactlyOnceWith([surfaceId]);
    expect(client.getSnapshot().tabs.get(surfaceId)).toBeUndefined();
  },
);

it("shows only the selected tab's still while its binding is pending", async () => {
  const pictures = viewerPictures();
  let second = "";
  await mount(
    (source) => {
      const first = pageTab(source);
      second = placeList(source.getSnapshot()).find(
        (place) => place.kind === "page" && place.key !== first.key,
      )!.key;
      const activate = source.activateTab.bind(source);
      vi.spyOn(source, "activateTab").mockImplementation((id, opts) =>
        id === second ? new Promise(() => {}) : activate(id, opts),
      );
      vi.spyOn(source, "readBrowserTabStill").mockImplementation(async (id) => ({
        still: {
          width: 200,
          height: 100,
          revision: "r1",
          image: id === second ? "data:image/jpeg;base64,BBBB" : "data:image/jpeg;base64,AAAA",
        },
      }));
      return `/${tabSearch(first)}`;
    },
    { pictures: () => pictures.source },
  );
  await until("first page never attached", () =>
    expect(pictures.attached().some((a) => a.mode === "control")).toBe(true),
  );
  await act(async () => pictures.draw({ width: 800, height: 400, geometryRevision: 1 }));
  await act(async () => goTo!(`/?panel=browser&tab=${second}`));
  await until("the second tab's still never appeared", () =>
    expect(element<HTMLImageElement>(".browser-stage .browser-opening-still").src).toBe(
      "data:image/jpeg;base64,BBBB",
    ),
  );
  expect(document.querySelector(".browser-stage canvas")).toBeNull();
  expect(pictures.attached().filter((a) => a.mode === "control" && !a.detached)).toEqual([]);
  expect(
    pictures.attached().some((a) => a.target.kind === "browser" && a.target.surfaceId === second),
  ).toBe(false);
});
