// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { placeList, type BrowserCommand } from "@opensteer/client/host";
import {
  DesktopBrowserPresentationIdSchema,
  type DesktopBrowserPresentationBridge,
  type DesktopBrowserPresentationEvent,
} from "@opensteer/protocol/desktop";
import {
  element,
  goTo,
  mount,
  pageTab,
  tabSearch,
  until,
} from "../workspace/workspace.interaction.test-support.js";
import type { NativeBrowserPlacement } from "./native-browser-presentation.js";
import { viewerPictures } from "./picture-source.test-support.js";

it("streams a parked native page until Fit returns it to the Mac's stage", async () => {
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
      Object.assign(source, { browserTargetControlAvailable: async () => true });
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
