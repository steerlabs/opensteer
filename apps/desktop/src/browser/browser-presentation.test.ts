import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { WebContents } from "electron";
import { BrowserPaintTimeoutError } from "@opensteer/browser-runtime-core";
import type { NativePresentationSource, PresentedSurface } from "@opensteer/browser-runtime-core";
import { BrowserSessionIdSchema, BrowserSurfaceIdSchema } from "@opensteer/protocol";
import type { ElectronAppWindow } from "../app/electron-window.js";
import type { DesktopBrowserSocketObservation } from "../connections/host-transport.js";
import type { DesktopAutofillScene } from "@opensteer/protocol/desktop";
import type { NativePlacement } from "./electron-browser-launcher.js";
import { DesktopBrowserPresentationManager } from "./browser-presentation.js";

vi.mock("electron", () => ({
  clipboard: {},
  Menu: { getApplicationMenu: () => null, buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
}));
vi.mock("./electron-browser-launcher.js", () => ({
  electronPagePresentation: (page: { native: unknown }) => page.native,
}));
const glass = vi.hoisted(() => ({ update: vi.fn(), close: vi.fn() }));
const popups = vi.hoisted(
  () =>
    [] as {
      update: ReturnType<typeof vi.fn>;
      choose: (revision: number, accountId: string) => void;
      dismiss: () => void;
    }[],
);
vi.mock("./page-autofill.js", () => ({
  PageAutofill: class {
    shown = false;
    update = vi.fn((scene: unknown) => {
      this.shown = !!scene;
    });
    close = vi.fn();
    orderAboveGlass = vi.fn();
    constructor(
      _parent: unknown,
      _preload: string,
      callbacks: { choose: (revision: number, accountId: string) => void; dismiss: () => void },
    ) {
      popups.push({ update: this.update, ...callbacks });
    }
  },
}));
vi.mock("./page-glass.js", () => ({
  PageGlass: class {
    update = glass.update;
    close = glass.close;
  },
}));
vi.mock("../app/electron-window.js", () => ({ desktopQuitShortcut: () => false }));
vi.mock("../app/application-menu.js", () => ({
  desktopBrowserAppShortcut: () => false,
  workspaceTabCommand: () => null,
}));

const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000001");
const surfaceId = BrowserSurfaceIdSchema.parse("bsf_00000000-0000-4000-8000-000000000001");
const rect = { x: 0, y: 0, width: 800, height: 600 };
const managers: DesktopBrowserPresentationManager[] = [];
afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
});
/** Glass is the macOS and Windows overlay; Linux marks the page in the app instead. */
function onPlatform(platform: NodeJS.Platform): void {
  const actual = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...actual, value: platform });
  onTestFinished(() => {
    Object.defineProperty(process, "platform", actual);
  });
}
function fixture(
  onError: (error: unknown) => void = (error: unknown) => {
    throw error;
  },
) {
  let observe = (_event: DesktopBrowserSocketObservation) => {};
  let input = () => {};
  let humanInput = () => {};
  const passkeyConsumerToken = vi.fn<() => string | null>(() => null);
  const viewerConsumerToken = vi.fn<() => string | null>(() => null);
  const closeSocketsForOwner = vi.fn();
  const manager = new DesktopBrowserPresentationManager({
    transport: {
      passkeyConsumerToken,
      viewerConsumerToken,
      observeBrowserSockets: (fn) => {
        observe = fn;
        return () => {};
      },
      closeSocketsForOwner,
    },
    autofillPreload: "unused",
    glassPreload: "unused",
    onError,
    quit: vi.fn(),
  });
  managers.push(manager);
  const contents = Object.assign(new EventEmitter(), {
    id: 1,
    isDestroyed: () => false,
    send: vi.fn(),
    focus: vi.fn(),
    getZoomFactor: () => 1,
  });
  const children: unknown[] = [];
  const window = Object.assign(new EventEmitter(), {
    webContents: contents,
    appView: {},
    isDestroyed: () => false,
    isFocused: () => true,
    isVisible: () => true,
    isMinimized: () => false,
    contentView: {
      children,
      addChildView: vi.fn((view: unknown) => {
        if (children.includes(view)) children.splice(children.indexOf(view), 1);
        children.push(view);
      }),
    },
  });
  manager.attachWindow(window as unknown as ElectronAppWindow);
  const pageContents = Object.assign(new EventEmitter(), {
    isCrashed: () => false,
    getURL: () => "https://origin.test/page",
    getZoomFactor: () => 1,
    setIgnoreMenuShortcuts: vi.fn(),
    stopFindInPage: vi.fn(),
    isFocused: () => true,
    focus: vi.fn(),
    findInPage: vi.fn(),
  });
  const native = {
    view: { webContents: pageContents },
    // As the launcher does: the view joins the window at placement, then it reports.
    mount: vi.fn(
      (_window: unknown, _stage: unknown, placed: (placement: NativePlacement) => void) => {
        window.contentView.addChildView(native.view);
        placed({ bounds: rect, crop: { right: false, bottom: false }, emulation: null });
      },
    ),
    unmount: vi.fn(),
    setParked: vi.fn(),
    setStage: vi.fn(),
    isFullscreen: () => false,
    inputOutstanding: vi.fn(() => false),
    takeContextMenuTrigger: vi.fn<() => "person" | "agent" | null>(() => null),
    openInNewTab: vi.fn(),
    waitForPaint: () => new Promise<void>(() => {}),
  };
  const surface = {
    sessionId,
    surfaceId,
    passkeyInput: vi.fn(),
    viewerInput: vi.fn(),
    page: {
      native,
      isClosed: () => false,
      observePasskeyInput: (listener: () => void) => {
        input = listener;
        return () => {
          input = () => {};
        };
      },
      observeHumanInput: (listener: () => void) => {
        humanInput = listener;
        return () => {
          humanInput = () => {};
        };
      },
    },
    onEvent: () => () => {},
    release: vi.fn(),
    follow: vi.fn(async () => undefined),
    geometry: (): ReturnType<PresentedSurface["geometry"]> => null,
  };
  const source = {
    hasSession: (id: string) => id === sessionId,
    presentSurface: vi.fn(() => surface as unknown as PresentedSurface),
  };
  const unregister = manager.registerSource(source as unknown as NativePresentationSource);
  const sender = contents as unknown as WebContents;
  const request = { sessionId, surfaceId, rect };
  const socket = (type: "admitted" | "closed", connectionId = "control", ownerId = 1) =>
    observe({ type, connectionId, ownerId, sessionId, mode: "control" });
  return {
    manager,
    window,
    sender,
    request,
    socket,
    source,
    surface,
    native,
    contents,
    unregister,
    passkeyConsumerToken,
    viewerConsumerToken,
    closeSocketsForOwner,
    input: () => input(),
    humanInput: () => humanInput(),
  };
}

describe("a hidden window", () => {
  it("parks the shown tab on hide and minimise, and brings it back on show and restore", async () => {
    const f = fixture();
    f.socket("admitted");
    await f.manager.present(f.sender, f.request);
    let visible = true;
    let minimized = false;
    Object.assign(f.window, { isVisible: () => visible, isMinimized: () => minimized });
    visible = false;
    f.window.emit("hide");
    expect(f.native.setParked).toHaveBeenLastCalledWith(true);
    visible = true;
    f.window.emit("show");
    expect(f.native.setParked).toHaveBeenLastCalledWith(false);
    minimized = true;
    f.window.emit("minimize");
    expect(f.native.setParked).toHaveBeenLastCalledWith(true);
    minimized = false;
    f.window.emit("restore");
    expect(f.native.setParked).toHaveBeenLastCalledWith(false);
  });

  it("never pulls a tab that got its first frame while hidden into the hidden window", async () => {
    const f = fixture();
    f.native.waitForPaint = () => Promise.resolve();
    f.socket("admitted");
    const target = await f.manager.present(f.sender, f.request);
    await Promise.resolve();
    const nextId = BrowserSurfaceIdSchema.parse("bsf_00000000-0000-4000-8000-000000000002");
    const next = {
      ...f.native,
      view: {
        webContents: Object.assign(new EventEmitter(), {
          isCrashed: () => false,
          stopFindInPage: vi.fn(),
        }),
      },
      mount:
        vi.fn<(window: unknown, stage: unknown, placed: (p: NativePlacement) => void) => void>(),
      setParked: vi.fn(),
      unmount: vi.fn(),
      waitForPaint: () => new Promise<void>(() => {}),
    };
    f.source.presentSurface.mockImplementation(
      () =>
        ({
          ...f.surface,
          surfaceId: nextId,
          page: { ...f.surface.page, native: next },
          release: vi.fn(),
        }) as unknown as PresentedSurface,
    );
    await f.manager.update(f.sender, { presentationId: target.presentationId, surfaceId: nextId });
    Object.assign(f.window, { isVisible: () => false });
    f.window.emit("hide");
    expect(next.setParked).toHaveBeenLastCalledWith(true);
    // The launcher keeps the parked view in its own host; its first frame arrives.
    next.mount.mock.calls[0]![2]({
      bounds: rect,
      crop: { right: false, bottom: false },
      emulation: null,
    });
    expect(f.window.contentView.children).not.toContain(next.view);
  });
});

describe("native presentation authority (retired A01–A07)", () => {
  it("requires admitted control, rather than local membership, before exposing a page", async () => {
    const f = fixture();
    expect(f.manager.isLocal(sessionId)).toBe(true);
    await expect(f.manager.present(f.sender, f.request)).rejects.toThrow();
    expect(f.source.presentSurface).not.toHaveBeenCalled();
    f.socket("admitted");
    await expect(f.manager.present(f.sender, f.request)).resolves.toHaveProperty("presentationId");
  });
  it("ends authority synchronously at the last owner socket and rejects stale handles", async () => {
    const f = fixture();
    f.socket("admitted");
    f.socket("admitted", "other", 2);
    const target = await f.manager.present(f.sender, f.request);
    f.socket("closed");
    expect(f.native.unmount).toHaveBeenCalledOnce();
    expect(f.surface.release).toHaveBeenCalledOnce();
    await expect(f.manager.update(f.sender, { ...target, rect })).rejects.toThrow();
    await expect(f.manager.present(f.sender, f.request)).rejects.toThrow();
  });
  it.each(["did-start-navigation", "render-process-gone", "destroyed"])(
    "releases on renderer %s and rejects the retired token",
    async (event) => {
      const f = fixture();
      f.socket("admitted");
      const target = await f.manager.present(f.sender, f.request);
      f.contents.emit(event, {}, "https://example.test", false, true);
      expect(f.native.unmount).toHaveBeenCalledOnce();
      await expect(f.manager.update(f.sender, { ...target, rect })).rejects.toThrow();
    },
  );
  it("refuses a foreign sender and a nonlocal session before consulting a source", async () => {
    const f = fixture();
    f.socket("admitted");
    const target = await f.manager.present(f.sender, f.request);
    await expect(f.manager.update({ id: 2 } as WebContents, { ...target, rect })).rejects.toThrow();
    await expect(
      f.manager.present(f.sender, {
        ...f.request,
        sessionId: BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000002"),
      }),
    ).rejects.toThrow();
    expect(f.source.presentSurface).toHaveBeenCalledOnce();
  });
  it("ends a retired runtime and refuses a failed native page without a streaming fallback", async () => {
    const f = fixture();
    f.socket("admitted");
    const target = await f.manager.present(f.sender, f.request);
    f.unregister();
    expect(f.native.unmount).toHaveBeenCalledOnce();
    await expect(f.manager.update(f.sender, { ...target, rect })).rejects.toThrow();
    f.manager.registerSource(f.source as unknown as NativePresentationSource);
    f.source.presentSurface.mockImplementation(() => {
      throw new Error("native unavailable");
    });
    await expect(f.manager.present(f.sender, f.request)).rejects.toThrow("native unavailable");
    expect(f.contents.send.mock.calls.at(-1)?.[1]).toMatchObject({
      type: "ended",
      reason: "page-closed",
    });
  });
  it("opens a native context menu only for a consumed person trigger with no outstanding agent input (C02)", async () => {
    const { Menu } = await import("electron");
    const menus = vi.mocked(Menu.buildFromTemplate);
    menus.mockClear();
    const f = fixture();
    f.native.waitForPaint = () => Promise.resolve();
    f.socket("admitted");
    await f.manager.present(f.sender, f.request);
    await Promise.resolve();
    const show = () =>
      f.native.view.webContents.emit(
        "context-menu",
        {},
        { linkURL: "https://example.test", mediaType: "none", selectionText: "" },
      );
    for (const origin of [null, "agent"] as const) {
      f.native.takeContextMenuTrigger.mockReturnValue(origin);
      show();
      expect(menus).not.toHaveBeenCalled();
    }
    f.native.takeContextMenuTrigger.mockReturnValue("person");
    f.native.inputOutstanding.mockReturnValue(true);
    show();
    expect(menus).not.toHaveBeenCalled();
    f.native.inputOutstanding.mockReturnValue(false);
    show();
    expect(menus).toHaveBeenCalledOnce();
    const template = menus.mock.calls[0]![0];
    const openLink = template.find((item) => item.label === "Open Link in New Tab");
    expect(openLink).toBeDefined();
    openLink!.click!(undefined as never, undefined as never, undefined as never);
    expect(f.native.openInNewTab).toHaveBeenCalledExactlyOnceWith("https://example.test", {
      background: true,
    });

    // Disallowed link schemes keep Copy Link Address without offering Open Link in New Tab.
    menus.mockClear();
    f.native.takeContextMenuTrigger.mockReturnValue("person");
    const frame = { routingId: 42 };
    f.native.view.webContents.emit(
      "context-menu",
      {},
      { linkURL: "javascript:void(0)", mediaType: "none", selectionText: "", frame },
    );
    expect(menus).toHaveBeenCalledOnce();
    expect(menus.mock.calls[0]![0].map((item) => item.label)).toEqual(["Copy Link Address"]);
    const popupCall = vi.mocked(Menu.buildFromTemplate).mock.results.at(-1)?.value as {
      popup: ReturnType<typeof vi.fn>;
    };
    expect(popupCall.popup).toHaveBeenCalledWith({ window: f.window, frame });
  });
});

it("publishes committed native bounds after an origin-only stage move without a ledger event", async () => {
  const f = fixture();
  const initial = { ...rect, x: 44 };
  let committed = initial;
  const paint = Promise.withResolvers<void>();
  f.native.waitForPaint = () => paint.promise;
  f.native.mount.mockImplementation((_window, _stage, placed) =>
    placed({ bounds: committed, crop: { right: false, bottom: false }, emulation: null }),
  );
  f.surface.geometry = () => ({
    geometry: { person: { width: rect.width, height: rect.height }, agent: null },
    geometryRevision: 7,
  });
  const placements = () =>
    f.contents.send.mock.calls.map(([, event]) => event).filter((event) => event.type === "placed");
  f.socket("admitted");
  const target = await f.manager.present(f.sender, { ...f.request, rect: initial });
  expect(placements()).toEqual([]);
  paint.resolve();
  await paint.promise;
  expect(placements()).toHaveLength(1);
  f.contents.send.mockClear();

  const moved = { ...initial, x: 45 };
  await f.manager.update(f.sender, { ...target, rect: moved });
  const beforeCompletion = placements();
  expect(f.native.setStage).toHaveBeenLastCalledWith(moved, true);
  expect(f.surface.follow).toHaveBeenCalled();
  committed = moved;
  const placed = f.native.mount.mock.calls[0]![2];
  placed({ bounds: committed, crop: { right: false, bottom: false }, emulation: null });

  expect(placements().at(-1)).toMatchObject({
    type: "placed",
    ...target,
    geometryRevision: 7,
    bounds: committed,
    stage: moved,
  });
  expect(beforeCompletion).toEqual([expect.objectContaining({ bounds: initial, stage: moved })]);
  f.manager.release(f.sender, target);
  const published = placements();
  placed({ bounds: initial, crop: { right: false, bottom: false }, emulation: null });
  expect(placements()).toEqual(published);
});

it.each(["socket", "did-start-navigation", "render-process-gone", "destroyed"])(
  "hides glass synchronously and refuses stale native actions after %s revocation",
  async (reason) => {
    onPlatform("darwin");
    const f = fixture();
    f.native.waitForPaint = () => Promise.resolve();
    f.socket("admitted");
    const target = await f.manager.present(f.sender, f.request);
    await Promise.resolve();
    const scene = {
      croppedBottom: true,
      croppedRight: false,
      cursors: [],
      geometryRevision: 0,
      reducedMotion: true,
    };
    f.manager.setGlass(f.sender, { ...target, scene });
    expect(glass.update).toHaveBeenLastCalledWith(rect, scene, true);
    f.manager.acquireOverlay(f.sender, { overlayId: "00000000-0000-4000-8000-000000000001" });
    if (reason === "socket") f.socket("closed");
    else f.contents.emit(reason, {}, "https://example.test", false, true);
    expect(f.native.unmount).toHaveBeenCalledOnce();
    expect(glass.update).toHaveBeenLastCalledWith(null, null, false);
    const calls = glass.update.mock.calls.length;
    f.manager.focusPage(f.sender, target);
    f.manager.find(f.sender, { ...target, query: "needle", forward: true, findNext: false });
    f.manager.setGlass(f.sender, { ...target, scene });
    f.manager.releaseOverlay(f.sender, { overlayId: "00000000-0000-4000-8000-000000000001" });
    expect(glass.update.mock.calls.slice(calls).every((call) => call[2] === false)).toBe(true);
    expect(f.native.view.webContents.focus).not.toHaveBeenCalled();
    expect(f.native.view.webContents.findInPage).not.toHaveBeenCalled();
    expect(f.native.mount).toHaveBeenCalledOnce();
  },
);

it("never creates glass on Linux, where transparent children draw black", async () => {
  onPlatform("linux");
  glass.update.mockClear();
  const f = fixture();
  f.native.waitForPaint = () => Promise.resolve();
  f.socket("admitted");
  const target = await f.manager.present(f.sender, f.request);
  await Promise.resolve();
  const scene = {
    croppedBottom: true,
    croppedRight: false,
    cursors: [],
    geometryRevision: 0,
    reducedMotion: true,
  };
  f.manager.setGlass(f.sender, { ...target, scene });
  expect(glass.update).not.toHaveBeenCalled();
});

it("rejects a failed surface replacement update and releases the old native page (A07)", async () => {
  const f = fixture();
  f.native.waitForPaint = () => Promise.resolve();
  f.socket("admitted");
  const target = await f.manager.present(f.sender, f.request);
  await Promise.resolve();
  f.source.presentSurface.mockImplementation(() => {
    throw new Error("native unavailable");
  });
  await expect(
    f.manager.update(f.sender, {
      presentationId: target.presentationId,
      surfaceId: BrowserSurfaceIdSchema.parse("bsf_00000000-0000-4000-8000-000000000002"),
    }),
  ).rejects.toThrow("native unavailable");
  expect(f.native.unmount).toHaveBeenCalledOnce();
  expect(f.contents.send.mock.calls.at(-1)?.[1]).toMatchObject({
    type: "ended",
    reason: "page-closed",
  });
});

it("switches to an unplaced page without exposing it or keeping the old page's glass", async () => {
  onPlatform("darwin");
  const f = fixture();
  f.native.waitForPaint = () => Promise.resolve();
  f.socket("admitted");
  const target = await f.manager.present(f.sender, f.request);
  await Promise.resolve();
  const { appView, contentView } = f.window;
  expect(contentView.children).toEqual([appView, f.native.view]);
  const scene = {
    croppedBottom: true,
    croppedRight: false,
    cursors: [],
    geometryRevision: 0,
    reducedMotion: true,
  };
  f.manager.setGlass(f.sender, { ...target, scene });
  expect(glass.update).toHaveBeenLastCalledWith(rect, scene, true);
  const nextId = BrowserSurfaceIdSchema.parse("bsf_00000000-0000-4000-8000-000000000002");
  const next = {
    ...f.native,
    view: {
      webContents: Object.assign(new EventEmitter(), {
        isCrashed: () => false,
        stopFindInPage: vi.fn(),
      }),
    },
    mount: vi.fn<(window: unknown, stage: unknown, placed: (p: NativePlacement) => void) => void>(),
    unmount: vi.fn(),
    waitForPaint: () => new Promise<void>(() => {}),
  };
  f.source.presentSurface.mockImplementation(
    () =>
      ({
        ...f.surface,
        surfaceId: nextId,
        page: { ...f.surface.page, native: next },
        release: vi.fn(),
      }) as unknown as PresentedSurface,
  );
  await f.manager.update(f.sender, { presentationId: target.presentationId, surfaceId: nextId });
  expect(next.mount).toHaveBeenCalledOnce();
  expect(contentView.children).toEqual([appView, f.native.view]);
  expect(glass.update).toHaveBeenLastCalledWith(rect, null, true);
  contentView.addChildView(next.view);
  next.mount.mock.calls[0]![2]({
    bounds: rect,
    crop: { right: false, bottom: false },
    emulation: null,
  });
  expect(contentView.children).toEqual([appView, next.view, f.native.view]);
});

it("keeps the previous native view when first paint is late and retries on update", async () => {
  const onError = vi.fn();
  const f = fixture(onError);
  f.socket("admitted");
  f.native.waitForPaint = async () => {};
  const target = await f.manager.present(f.sender, f.request);
  await Promise.resolve();

  const nextId = BrowserSurfaceIdSchema.parse("bsf_00000000-0000-4000-8000-000000000003");
  const first = Promise.withResolvers<void>();
  const lateFrame = Promise.withResolvers<void>();
  const next = {
    ...f.native,
    view: {
      webContents: Object.assign(new EventEmitter(), {
        isCrashed: () => false,
        getZoomFactor: () => 1,
        stopFindInPage: vi.fn(),
      }),
    },
    unmount: vi.fn(),
    waitForPaint: vi.fn().mockReturnValueOnce(first.promise).mockReturnValue(lateFrame.promise),
  };
  f.source.presentSurface.mockReturnValue({
    ...f.surface,
    surfaceId: nextId,
    page: { ...f.surface.page, native: next },
    release: vi.fn(),
  } as unknown as PresentedSurface);
  await f.manager.update(f.sender, { presentationId: target.presentationId, surfaceId: nextId });
  const timeout = new BrowserPaintTimeoutError();
  // Production reports terminal handoff errors to main; record them here.
  const error = expect(first.promise).rejects.toBe(timeout);
  first.reject(timeout);
  await error;
  expect(onError).not.toHaveBeenCalled();
  expect(f.native.unmount).not.toHaveBeenCalled();
  expect(next.unmount).not.toHaveBeenCalled();
  await f.manager.update(f.sender, { presentationId: target.presentationId, rect });
  expect(next.waitForPaint).toHaveBeenCalledTimes(2);
  lateFrame.resolve();
  await lateFrame.promise;
  expect(f.native.unmount).toHaveBeenCalledOnce();
  expect(next.unmount).not.toHaveBeenCalled();
});

it("promotes a placed pending page on paint timeout when no incumbent page is on screen", async () => {
  const onError = vi.fn();
  const f = fixture(onError);
  const paint = Promise.withResolvers<void>();
  f.native.waitForPaint = vi.fn(() => paint.promise);
  const invalidate = vi.fn();
  (f.native.view.webContents as unknown as { invalidate: ReturnType<typeof vi.fn> }).invalidate =
    invalidate;
  f.socket("admitted");
  await f.manager.present(f.sender, f.request);

  const timeout = new BrowserPaintTimeoutError();
  const settled = expect(paint.promise).rejects.toBe(timeout);
  paint.reject(timeout);
  await settled;
  await Promise.resolve();

  expect(onError).not.toHaveBeenCalled();
  expect(invalidate).toHaveBeenCalledOnce();
  expect(f.window.contentView.children.at(-1)).toBe(f.native.view);
  expect(f.native.unmount).not.toHaveBeenCalled();
});

it("promotes a pending page when placement arrives after a paint timeout with no incumbent page", async () => {
  const onError = vi.fn();
  const f = fixture(onError);
  const paint = Promise.withResolvers<void>();
  f.native.waitForPaint = vi.fn(() => paint.promise);
  let deliverPlacement!: (placement: NativePlacement) => void;
  f.native.mount = vi.fn((_window, _stage, placed) => {
    deliverPlacement = (placement) => {
      // As the launcher does: the view joins the window at placement, then it reports.
      f.window.contentView.addChildView(f.native.view);
      placed(placement);
    };
  });
  f.socket("admitted");
  await f.manager.present(f.sender, f.request);

  const timeout = new BrowserPaintTimeoutError();
  const settled = expect(paint.promise).rejects.toBe(timeout);
  paint.reject(timeout);
  await settled;
  await Promise.resolve();
  expect(f.window.contentView.children).not.toContain(f.native.view);

  deliverPlacement({ bounds: rect, crop: { right: false, bottom: false }, emulation: null });
  expect(onError).not.toHaveBeenCalled();
  expect(f.window.contentView.children.at(-1)).toBe(f.native.view);
});

it("attributes native page input only to the window's admitted presentation consumer", async () => {
  const f = fixture();
  const token = "00000000-0000-4000-8000-000000000003";
  f.native.waitForPaint = () => Promise.resolve();
  f.socket("admitted");
  await f.manager.present(f.sender, f.request);
  await Promise.resolve();
  f.passkeyConsumerToken.mockReturnValue(token);
  f.input();
  expect(f.surface.passkeyInput).toHaveBeenLastCalledWith(token);
  expect(f.passkeyConsumerToken).toHaveBeenLastCalledWith(f.sender.id, "control", surfaceId);
  f.passkeyConsumerToken.mockReturnValue(null);
  f.input();
  expect(f.surface.passkeyInput).toHaveBeenLastCalledWith(null);
  f.socket("closed");
  f.surface.passkeyInput.mockClear();
  f.input();
  expect(f.surface.passkeyInput).not.toHaveBeenCalled();
});

it("names the viewer behind a person's input to the page, however it reached the page", async () => {
  const f = fixture();
  const token = "00000000-0000-4000-8000-000000000004";
  f.native.waitForPaint = () => Promise.resolve();
  f.socket("admitted");
  await f.manager.present(f.sender, f.request);
  await Promise.resolve();
  f.viewerConsumerToken.mockReturnValue(token);
  f.humanInput();
  expect(f.surface.viewerInput).toHaveBeenLastCalledWith(token);
  expect(f.viewerConsumerToken).toHaveBeenLastCalledWith(f.sender.id, "control", surfaceId);
  f.socket("closed");
  f.surface.viewerInput.mockClear();
  f.humanInput();
  expect(f.surface.viewerInput).not.toHaveBeenCalled();
});

it.each(["release", "replacement", "failure", "zero-size"] as const)(
  "invalidates the actual passkey presentation on %s with control still admitted",
  async (ending) => {
    const f = fixture();
    f.native.waitForPaint = () => Promise.resolve();
    f.socket("admitted");
    const target = await f.manager.present(f.sender, f.request);
    await Promise.resolve();
    const binding = f.manager.passkeyBinding(f.sender.id, sessionId, surfaceId);
    expect(binding).not.toBeNull();
    expect(binding).not.toBe("streamed");
    const changed = vi.fn();
    const unsubscribe = f.manager.observePasskeyPresentation(changed);
    try {
      if (ending === "release") f.manager.release(f.sender, target);
      if (ending === "replacement") {
        f.source.presentSurface.mockReturnValueOnce({
          ...f.surface,
          surfaceId: BrowserSurfaceIdSchema.parse("other"),
          page: { ...f.surface.page, native: { ...f.native, view: { ...f.native.view } } },
        } as unknown as PresentedSurface);
        await f.manager.update(f.sender, {
          ...target,
          surfaceId: BrowserSurfaceIdSchema.parse("other"),
        });
      }
      if (ending === "failure") {
        f.source.presentSurface.mockImplementationOnce(() => {
          throw new Error("Presentation failed");
        });
        await expect(
          f.manager.update(f.sender, {
            ...target,
            surfaceId: BrowserSurfaceIdSchema.parse("other"),
          }),
        ).rejects.toThrow("Presentation failed");
      }
      if (ending === "zero-size")
        await f.manager.update(f.sender, { ...target, rect: { ...rect, width: 0 } });
      expect(changed).toHaveBeenCalled();
      expect(f.manager.passkeyBinding(f.sender.id, sessionId, surfaceId)).not.toBe(binding);
      await expect(f.manager.present(f.sender, f.request)).resolves.toHaveProperty(
        "presentationId",
      );
    } finally {
      unsubscribe();
    }
  },
);

const autofillScene: DesktopAutofillScene = {
  accounts: [{ id: "00000000-0000-4000-8000-000000000001", username: "synthetic", label: null }],
  anchor: { x: 30, y: 40, width: 100, height: 20 },
  highlighted: 0,
  reducedMotion: true,
  role: "username",
  sceneRevision: 1,
};
async function autofillFixture() {
  onPlatform("darwin");
  const f = fixture();
  f.native.waitForPaint = () => Promise.resolve();
  f.socket("admitted");
  const target = await f.manager.present(f.sender, f.request);
  await Promise.resolve();
  f.manager.setAutofill(f.sender, { ...target, scene: autofillScene });
  return { ...f, target, popup: popups.at(-1)! };
}

it("binds autofill scenes and choices to the owning current presentation revision", async () => {
  const f = await autofillFixture();
  const calls = f.popup.update.mock.calls.length;
  f.manager.setAutofill({ id: 99 } as WebContents, {
    ...f.target,
    scene: { ...autofillScene, sceneRevision: 2 },
  });
  f.manager.setAutofill(f.sender, {
    ...f.target,
    revision: f.target.revision + 1,
    scene: { ...autofillScene, sceneRevision: 2 },
  });
  f.manager.setAutofill(f.sender, { ...f.target, scene: { ...autofillScene, sceneRevision: 0 } });
  expect(f.popup.update).toHaveBeenCalledTimes(calls);
  f.contents.send.mockClear();
  f.popup.choose(0, autofillScene.accounts[0]!.id);
  f.popup.choose(1, "00000000-0000-4000-8000-000000000002");
  expect(f.contents.send).not.toHaveBeenCalled();
  f.popup.choose(1, autofillScene.accounts[0]!.id);
  expect(f.contents.send).toHaveBeenCalledWith(expect.any(String), {
    type: "autofill-choice",
    presentationId: f.target.presentationId,
    sceneRevision: 1,
    accountId: autofillScene.accounts[0]!.id,
  });
  expect(f.popup.update).toHaveBeenLastCalledWith(null, null);
  const count = f.contents.send.mock.calls.length;
  f.popup.choose(1, autofillScene.accounts[0]!.id);
  expect(f.contents.send).toHaveBeenCalledTimes(count);
});

it.each([
  "blur",
  "hide",
  "minimize",
  "close",
  "enter-full-screen",
  "leave-full-screen",
  "overlay",
  "mouse",
  "fullscreen",
  "release",
  "replacement",
])("dismisses autofill on %s and refuses late choices", async (reason) => {
  const f = await autofillFixture();
  f.contents.send.mockClear();
  if (reason === "overlay")
    f.manager.acquireOverlay(f.sender, { overlayId: "00000000-0000-4000-8000-000000000001" });
  else if (reason === "mouse")
    f.native.view.webContents.emit("before-mouse-event", {}, { type: "mouseDown" });
  else if (reason === "fullscreen") f.native.view.webContents.emit("enter-html-full-screen");
  else if (reason === "release") f.manager.release(f.sender, f.target);
  else if (reason === "replacement") {
    f.source.presentSurface.mockImplementation(
      () =>
        ({
          ...f.surface,
          page: { ...f.surface.page, native: { ...f.native, view: { ...f.native.view } } },
        }) as unknown as PresentedSurface,
    );
    await f.manager.update(f.sender, {
      presentationId: f.target.presentationId,
      surfaceId: BrowserSurfaceIdSchema.parse("bsf_00000000-0000-4000-8000-000000000002"),
    });
  } else f.window.emit(reason);
  expect(f.popup.update).toHaveBeenLastCalledWith(null, null);
  expect(f.contents.send).toHaveBeenCalledWith(expect.any(String), {
    type: "autofill-dismiss",
    presentationId: f.target.presentationId,
    sceneRevision: 1,
  });
  f.contents.send.mockClear();
  f.popup.choose(1, autofillScene.accounts[0]!.id);
  expect(f.contents.send).not.toHaveBeenCalled();
});

it("forwards page keys once while the chooser is shown and restores page keys on dismissal", async () => {
  const f = await autofillFixture();
  f.contents.send.mockClear();
  const preventDefault = vi.fn();
  for (const key of ["ArrowDown", "a", "Enter"])
    f.native.view.webContents.emit(
      "before-input-event",
      { preventDefault },
      { type: "keyDown", key, code: key, alt: false, control: false, meta: false, shift: false },
    );
  expect(preventDefault).toHaveBeenCalledTimes(2);
  expect(f.contents.send.mock.calls.filter((call) => call[1].type === "key")).toHaveLength(3);
  f.native.inputOutstanding.mockReturnValue(true);
  f.contents.send.mockClear();
  preventDefault.mockClear();
  f.native.view.webContents.emit(
    "before-input-event",
    { preventDefault },
    { type: "keyDown", key: "Enter" },
  );
  expect(preventDefault).not.toHaveBeenCalled();
  expect(f.contents.send).not.toHaveBeenCalled();
  f.native.inputOutstanding.mockReturnValue(false);
  f.popup.dismiss();
  f.contents.send.mockClear();
  preventDefault.mockClear();
  f.native.view.webContents.emit(
    "before-input-event",
    { preventDefault },
    { type: "keyDown", key: "Enter" },
  );
  expect(preventDefault).not.toHaveBeenCalled();
  expect(f.contents.send).not.toHaveBeenCalled();
});

it("tears down presentations on window close but waits for webContents destroyed before closing Host WebSockets", async () => {
  const f = fixture();
  f.socket("admitted");
  await f.manager.present(f.sender, f.request);
  expect(f.native.unmount).not.toHaveBeenCalled();
  expect(f.closeSocketsForOwner).not.toHaveBeenCalled();

  f.window.emit("closed");
  expect(f.native.unmount).toHaveBeenCalledOnce();
  expect(f.surface.release).toHaveBeenCalledOnce();
  expect(f.closeSocketsForOwner).not.toHaveBeenCalled();

  f.contents.emit("destroyed");
  expect(f.closeSocketsForOwner).toHaveBeenCalledOnce();
  expect(f.closeSocketsForOwner).toHaveBeenCalledWith(f.contents.id);
});
