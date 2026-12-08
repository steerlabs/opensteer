import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { WebContents } from "electron";
import type { NativePresentationSource, PresentedSurface } from "@opensteer/browser-runtime-core";
import { BrowserSessionIdSchema, BrowserSurfaceIdSchema } from "@opensteer/protocol";
import type { ElectronAppWindow } from "../app/electron-window.js";
import { desktopBridgeChannels } from "../bridge/desktop-bridge-channels.js";
import type { DesktopBrowserSocketObservation } from "../connections/host-transport.js";
import type { DesktopAutofillScene } from "@opensteer/protocol/desktop";
import type { NativePlacement, NativeStageOptions } from "./electron-browser-launcher.js";
import { DesktopBrowserPresentationManager } from "./browser-presentation.js";

const powerMonitorMock = vi.hoisted(() => {
  const listeners = new Map<string, Set<() => void>>();
  return {
    on(event: string, listener: () => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    off(event: string, listener: () => void) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string) {
      for (const listener of listeners.get(event) ?? []) listener();
    },
  };
});
vi.mock("electron", () => ({
  clipboard: {},
  Menu: { getApplicationMenu: () => null, buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
  powerMonitor: powerMonitorMock,
}));
vi.mock("./electron-browser-launcher.js", () => ({
  electronPagePresentation: (page: { native: unknown }) => page.native,
}));
const glass = vi.hoisted(() => ({
  update: vi.fn(),
  close: vi.fn(),
}));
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
const appMenuMock = vi.hoisted(() => ({
  desktopBrowserAppFocusShortcut: vi.fn((_input: unknown) => false),
  desktopBrowserAppShortcut: vi.fn((_input: unknown) => false),
  workspaceTabCommand: vi.fn((_input: unknown) => null),
}));
vi.mock("../app/application-menu.js", () => appMenuMock);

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
  let observeControl = (_event: {
    type: "presentation";
    connectionId: string;
    ownerId: number;
    sessionId: typeof sessionId;
    mode: "control";
    surfaceId: string | null;
  }) => {};
  let input = () => {};
  let humanInput = () => {};
  const passkeyConsumerToken = vi.fn<() => string | null>(() => null);
  const viewerConsumerToken = vi.fn<
    (ownerId: number, connectionId: string, surfaceId: string) => string | null
  >(() => null);
  const closeSocketsForOwner = vi.fn();
  const manager = new DesktopBrowserPresentationManager({
    transport: {
      passkeyConsumerToken,
      viewerConsumerToken,
      observeBrowserSockets: (fn) => {
        observe = fn;
        return () => {};
      },
      observeBrowserControl: (fn) => {
        observeControl = fn as typeof observeControl;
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
  const appView = {};
  const children: unknown[] = [appView];
  const window = Object.assign(new EventEmitter(), {
    webContents: contents,
    appView,
    isDestroyed: () => false,
    isFocused: (): boolean => true,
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
    isDestroyed: () => false,
    getURL: () => "https://origin.test/page",
    getZoomFactor: () => 1,
    setIgnoreMenuShortcuts: vi.fn(),
    stopFindInPage: vi.fn(),
    isFocused: (): boolean => true,
    focus: vi.fn(),
    findInPage: vi.fn(),
  });
  const native = {
    view: { webContents: pageContents },
    // As the launcher does: the view joins the window at placement, then it reports.
    mount: vi.fn(
      (
        targetWindow: { contentView: { addChildView(v: unknown): void } },
        _stage: unknown,
        placed: (placement: NativePlacement) => void,
        _options?: NativeStageOptions & { readonly hidden?: boolean },
      ) => {
        targetWindow.contentView.addChildView(native.view);
        placed({
          bounds: rect,
          crop: { right: false, bottom: false },
          emulation: null,
          parked: false,
        });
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
    release: vi.fn<PresentedSurface["release"]>(),
    follow: vi.fn<PresentedSurface["follow"]>(async () => undefined),
    adoptViewportHolder: vi.fn<PresentedSurface["adoptViewportHolder"]>(),
    geometry: (): ReturnType<PresentedSurface["geometry"]> => null,
  };
  const source = {
    hasSession: (id: string) => id === sessionId,
    presentSurface: vi.fn(() => surface as unknown as PresentedSurface),
  };
  const unregister = manager.registerSource(source as unknown as NativePresentationSource);
  const sender = contents as unknown as WebContents;
  const request = { sessionId, surfaceId, rect };
  const socket = (
    type: "admitted" | "closed",
    connectionId = "control",
    ownerId = 1,
    code?: number,
  ) =>
    observe({
      type,
      connectionId,
      ownerId,
      sessionId,
      mode: "control",
      ...(code !== undefined ? { code } : {}),
    });
  const controlPresentation = (
    presentedSurfaceId: string | null,
    connectionId = "control",
    selected?: boolean,
    ownerId = 1,
  ) =>
    observeControl({
      type: "presentation",
      connectionId,
      ownerId,
      sessionId,
      mode: "control",
      surfaceId: presentedSurfaceId,
      ...(selected !== undefined ? { selected } : {}),
    });
  return {
    manager,
    window,
    sender,
    request,
    socket,
    controlPresentation,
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
          isDestroyed: () => false,
          isFocused: () => false,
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
      parked: true,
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
  f.native.mount.mockImplementation((_window, _stage, placed) =>
    placed({
      bounds: committed,
      crop: { right: false, bottom: false },
      emulation: null,
      parked: false,
    }),
  );
  let holder: string | null = null;
  f.surface.geometry = () => ({
    geometry: { person: { width: rect.width, height: rect.height }, agent: null },
    geometryRevision: 7,
    sizeHolder: holder,
  });
  const placements = () =>
    f.contents.send.mock.calls.map(([, event]) => event).filter((event) => event.type === "placed");
  f.socket("admitted");
  const target = await f.manager.present(f.sender, { ...f.request, rect: initial });
  holder = `native:${target.presentationId}`;
  expect(placements()).toHaveLength(1);
  f.contents.send.mockClear();

  const moved = { ...initial, x: 45 };
  await f.manager.update(f.sender, { ...target, rect: moved });
  const beforeCompletion = placements();
  expect(f.native.setStage).toHaveBeenLastCalledWith(moved, { focused: true });
  expect(f.surface.follow).toHaveBeenCalledOnce();
  committed = moved;
  const placed = f.native.mount.mock.calls[0]![2];
  placed({
    bounds: committed,
    crop: { right: false, bottom: false },
    emulation: null,
    parked: false,
  });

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
  placed({
    bounds: initial,
    crop: { right: false, bottom: false },
    emulation: null,
    parked: false,
  });
  expect(placements()).toEqual(published);
});

it.each([
  { pageFocused: true, windowFocused: true, handsBack: true },
  { pageFocused: true, windowFocused: false, handsBack: false },
  { pageFocused: false, windowFocused: true, handsBack: false },
])(
  "hands back focus after unmount only when the page and window held it ($pageFocused, $windowFocused)",
  async ({ pageFocused, windowFocused, handsBack }) => {
    const f = fixture();
    f.socket("admitted");
    const target = await f.manager.present(f.sender, f.request);
    const page = f.native.view.webContents;
    vi.spyOn(page, "isFocused").mockReturnValue(pageFocused);
    vi.spyOn(f.window, "isFocused").mockReturnValue(windowFocused);
    f.native.unmount.mockImplementation(() => {
      vi.mocked(page.isFocused).mockReturnValue(false);
    });
    f.contents.focus.mockClear();

    f.manager.release(f.sender, target);

    expect(f.native.unmount).toHaveBeenCalledOnce();
    expect(f.contents.focus).toHaveBeenCalledTimes(handsBack ? 1 : 0);
    if (handsBack) expect(f.contents.focus).toHaveBeenCalledAfter(f.native.unmount);
  },
);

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
  expect(f.window.contentView.children).toEqual([f.window.appView, f.native.view]);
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
        isDestroyed: () => false,
        isFocused: () => false,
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
  // The outgoing page stays mounted (inert, without glass or passkeys) until the incoming
  // page attaches at placement, avoiding a blank-stage flash during resize switches.
  expect(f.native.unmount).not.toHaveBeenCalled();
  expect(f.window.contentView.children).toContain(f.native.view);
  expect(f.window.contentView.children).not.toContain(next.view);
  expect(
    f.manager.passkeyBinding(f.sender.id, f.request.sessionId, f.request.surfaceId),
  ).toBeNull();
  expect(glass.update).toHaveBeenLastCalledWith(null, null, true);
  // Ordinary keyboard and mouse input on the outgoing page is intercepted while B waits for placement.
  const keyEvent = { preventDefault: vi.fn() };
  f.native.view.webContents.emit("before-input-event", keyEvent, {
    type: "keyDown",
    key: "a",
    code: "KeyA",
    alt: false,
    control: false,
    meta: false,
    shift: false,
  });
  expect(keyEvent.preventDefault).toHaveBeenCalledOnce();
  const mouseEvent = { preventDefault: vi.fn() };
  f.native.view.webContents.emit("before-mouse-event", mouseEvent, { type: "mouseDown" });
  expect(mouseEvent.preventDefault).toHaveBeenCalledOnce();
  f.window.contentView.addChildView(next.view);
  next.mount.mock.calls[0]![2]({
    bounds: rect,
    crop: { right: false, bottom: false },
    emulation: null,
    parked: false,
  });
  expect(f.native.unmount).toHaveBeenCalledOnce();
  expect(f.window.contentView.children.at(-1)).toBe(next.view);
});

it("disposes a closing outgoing page during a switch without ending the incoming page", async () => {
  const f = fixture();
  f.socket("admitted");
  const target = await f.manager.present(f.sender, f.request);
  const nextId = BrowserSurfaceIdSchema.parse("bsf_00000000-0000-4000-8000-000000000004");
  const next = {
    ...f.native,
    view: {
      webContents: Object.assign(new EventEmitter(), {
        isCrashed: () => false,
        isDestroyed: () => false,
        isFocused: () => false,
        getZoomFactor: () => 1,
        stopFindInPage: vi.fn(),
      }),
    },
    mount: vi.fn<(window: unknown, stage: unknown, placed: (p: NativePlacement) => void) => void>(),
    unmount: vi.fn(),
  };
  f.source.presentSurface.mockReturnValue({
    ...f.surface,
    surfaceId: nextId,
    page: { ...f.surface.page, native: next },
    onEvent: vi.fn(() => () => {}),
    release: vi.fn(),
  } as unknown as PresentedSurface);

  await f.manager.update(f.sender, { presentationId: target.presentationId, surfaceId: nextId });
  // Outgoing page closes before incoming page finishes placing.
  f.native.view.webContents.emit("render-process-gone");
  expect(f.native.unmount).toHaveBeenCalledOnce();
  expect(next.unmount).not.toHaveBeenCalled();

  const hostView = f.window.contentView;
  hostView.addChildView(next.view);
  next.mount.mock.calls[0]![2]({
    bounds: rect,
    crop: { right: false, bottom: false },
    emulation: null,
    parked: false,
  });
  expect(hostView.children.at(-1)).toBe(next.view);
  expect(next.unmount).not.toHaveBeenCalled();
});

it("keeps a visible tab interactive across background control sockets while blocking input during retarget and A->B->C", async () => {
  const f = fixture();
  f.socket("admitted", "main");
  f.controlPresentation(surfaceId, "main");
  const target = await f.manager.present(f.sender, f.request);

  // Background control socket (e.g. background tab reload) in the same session does NOT block A.
  f.socket("admitted", "bg");
  f.controlPresentation("bg-surface", "bg", false);
  const keyOnA = { preventDefault: vi.fn() };
  f.native.view.webContents.emit("before-input-event", keyOnA, {
    type: "keyDown",
    key: "a",
    code: "KeyA",
    alt: false,
    control: false,
    meta: false,
    shift: false,
  });
  expect(keyOnA.preventDefault).not.toHaveBeenCalled();
  f.socket("closed", "bg");

  // Demoting the last selected socket (e.g. switching away while a background reload keeps it open)
  // leaves surfaces empty, yet A MUST immediately block input while the next tab's socket opens.
  f.controlPresentation(null, "main", false);
  const keyAfterDemote = { preventDefault: vi.fn() };
  f.native.view.webContents.emit("before-input-event", keyAfterDemote, {
    type: "keyDown",
    key: "a",
    code: "KeyA",
    alt: false,
    control: false,
    meta: false,
    shift: false,
  });
  expect(keyAfterDemote.preventDefault).toHaveBeenCalledOnce();

  // Main control socket starts retargeting away from A (surfaceId: null) BEFORE #swap runs:
  // A immediately blocks keyboard/mouse input during Host admission wait.
  f.controlPresentation(null, "main");
  const keyDuringAdmission = { preventDefault: vi.fn() };
  f.native.view.webContents.emit("before-input-event", keyDuringAdmission, {
    type: "keyDown",
    key: "a",
    code: "KeyA",
    alt: false,
    control: false,
    meta: false,
    shift: false,
  });
  expect(keyDuringAdmission.preventDefault).toHaveBeenCalledOnce();

  // Rapid A -> B -> C: B is mounted while main socket has already retargeted to C (null);
  // B's delayed placement commit MUST still block input because no socket holds B.
  const bId = BrowserSurfaceIdSchema.parse("bsf_00000000-0000-4000-8000-000000000005");
  const bNative = {
    ...f.native,
    view: {
      webContents: Object.assign(new EventEmitter(), {
        isCrashed: () => false,
        isDestroyed: () => false,
        isFocused: () => false,
        getZoomFactor: () => 1,
        stopFindInPage: vi.fn(),
      }),
    },
    mount: vi.fn<(window: unknown, stage: unknown, placed: (p: NativePlacement) => void) => void>(),
    unmount: vi.fn(),
  };
  f.source.presentSurface.mockReturnValue({
    ...f.surface,
    surfaceId: bId,
    page: { ...f.surface.page, native: bNative },
    release: vi.fn(),
  } as unknown as PresentedSurface);
  await f.manager.update(f.sender, { presentationId: target.presentationId, surfaceId: bId });
  f.window.contentView.addChildView(bNative.view);
  bNative.mount.mock.calls[0]![2]({
    bounds: rect,
    crop: { right: false, bottom: false },
    emulation: null,
    parked: false,
  });
  const keyOnStaleB = { preventDefault: vi.fn() };
  bNative.view.webContents.emit("before-input-event", keyOnStaleB, {
    type: "keyDown",
    key: "b",
    code: "KeyB",
    alt: false,
    control: false,
    meta: false,
    shift: false,
  });
  expect(keyOnStaleB.preventDefault).toHaveBeenCalledOnce();
});

it("promotes a switched native view immediately without waiting on renderer paint", async () => {
  const onError = vi.fn();
  const f = fixture(onError);
  f.socket("admitted");
  const target = await f.manager.present(f.sender, f.request);
  const hostView = f.window.contentView;
  expect(hostView.children.at(-1)).toBe(f.native.view);

  const nextId = BrowserSurfaceIdSchema.parse("bsf_00000000-0000-4000-8000-000000000003");
  const next = {
    ...f.native,
    view: {
      webContents: Object.assign(new EventEmitter(), {
        isCrashed: () => false,
        isDestroyed: () => false,
        isFocused: () => false,
        getZoomFactor: () => 1,
        stopFindInPage: vi.fn(),
      }),
    },
    mount: vi.fn(
      (
        targetWindow: { contentView: { addChildView(v: unknown): void } },
        _stage: unknown,
        placed: (placement: NativePlacement) => void,
      ) => {
        targetWindow.contentView.addChildView(next.view);
        placed({
          bounds: rect,
          crop: { right: false, bottom: false },
          emulation: null,
          parked: false,
        });
      },
    ),
    unmount: vi.fn(),
    waitForPaint: vi.fn(() => new Promise<void>(() => {})),
  };
  f.source.presentSurface.mockReturnValue({
    ...f.surface,
    surfaceId: nextId,
    page: { ...f.surface.page, native: next },
    release: vi.fn(),
  } as unknown as PresentedSurface);
  await f.manager.update(f.sender, { presentationId: target.presentationId, surfaceId: nextId });
  expect(onError).not.toHaveBeenCalled();
  expect(next.waitForPaint).not.toHaveBeenCalled();
  expect(f.native.unmount).toHaveBeenCalledOnce();
  expect(next.unmount).not.toHaveBeenCalled();
  expect(hostView.children.at(-1)).toBe(next.view);
});

it("keeps an unplaced incoming page out of the window until its placement arrives", async () => {
  const onError = vi.fn();
  const f = fixture(onError);
  const waitForPaint = vi.fn(() => new Promise<void>(() => {}));
  f.native.waitForPaint = waitForPaint;
  let deliverPlacement!: (placement: NativePlacement) => void;
  f.native.mount = vi.fn((targetWindow, _stage, placed) => {
    deliverPlacement = (placement) => {
      // As the launcher does: the view joins the window at placement, then it reports.
      targetWindow.contentView.addChildView(f.native.view);
      placed(placement);
    };
  });
  f.socket("admitted");
  await f.manager.present(f.sender, f.request);

  const hostView = f.window.contentView;
  expect(waitForPaint).not.toHaveBeenCalled();
  expect(hostView.children).not.toContain(f.native.view);

  deliverPlacement({
    bounds: rect,
    crop: { right: false, bottom: false },
    emulation: null,
    parked: false,
  });
  expect(onError).not.toHaveBeenCalled();
  expect(hostView.children.at(-1)).toBe(f.native.view);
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
  } else {
    if (reason === "blur") {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
    }
    f.window.emit(reason);
    if (reason === "blur") vi.advanceTimersByTime(0);
  }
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

it("dismisses autofill and emits window-focus: false when the main window blurs", async () => {
  onPlatform("darwin");
  const f = await autofillFixture();
  f.contents.send.mockClear();
  (f.window as { isFocused: () => boolean }).isFocused = () => false;
  f.window.emit("blur");
  expect(f.manager.windowFocused(f.sender)).toBe(false);
  expect(f.contents.send).toHaveBeenCalledWith(expect.any(String), {
    type: "autofill-dismiss",
    presentationId: f.target.presentationId,
    sceneRevision: 1,
  });
  expect(f.contents.send).toHaveBeenCalledWith(expect.any(String), {
    type: "window-focus",
    focused: false,
  });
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

it("marks autofill observations of non-app shortcuts as autofillOnly so menu accelerators do not double-run", async () => {
  onPlatform("darwin");
  const f = await autofillFixture();
  f.contents.send.mockClear();
  const preventDefault = vi.fn();
  f.native.view.webContents.emit(
    "before-input-event",
    { preventDefault },
    {
      type: "keyDown",
      key: "s",
      code: "KeyS",
      alt: false,
      control: false,
      meta: true,
      shift: false,
    },
  );
  expect(preventDefault).not.toHaveBeenCalled();
  expect(f.contents.send).toHaveBeenCalledWith(
    desktopBridgeChannels.browserPresentationEvent,
    expect.objectContaining({
      type: "key",
      autofillOnly: true,
      key: expect.objectContaining({ key: "s", meta: true }),
    }),
  );

  f.contents.send.mockClear();
  appMenuMock.desktopBrowserAppShortcut.mockReturnValueOnce(true);
  f.native.view.webContents.emit(
    "before-input-event",
    { preventDefault },
    {
      type: "keyDown",
      key: "l",
      code: "KeyL",
      alt: false,
      control: false,
      meta: true,
      shift: false,
    },
  );
  expect(preventDefault).toHaveBeenCalledOnce();
  const [forwarded] = f.contents.send.mock.calls.filter((call) => call[1].type === "key");
  expect(forwarded?.[1]).toMatchObject({
    type: "key",
    key: expect.objectContaining({ key: "l", meta: true }),
  });
  expect(forwarded?.[1].autofillOnly).toBeUndefined();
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

it("waits for matching ledger geometry before emitting placed on focused pane resize", async () => {
  onPlatform("darwin");
  const f = fixture();
  let geometry = {
    geometry: { person: { width: rect.width, height: rect.height }, agent: null },
    geometryRevision: 1,
    sizeHolder: null,
  };
  let surfaceListener: Parameters<PresentedSurface["onEvent"]>[0] | null = null;
  f.surface.geometry = () => geometry;
  (f.surface as unknown as { onEvent: (listener: typeof surfaceListener) => () => void }).onEvent =
    (listener) => {
      surfaceListener = listener;
      return () => {
        surfaceListener = null;
      };
    };
  let deliverPlacement: ((placement: NativePlacement) => void) | null = null;
  f.native.mount.mockImplementation((_window, _stage, placed) => {
    deliverPlacement = placed;
    placed({ bounds: rect, crop: { right: false, bottom: false }, emulation: null, parked: false });
  });
  f.native.waitForPaint = () => Promise.resolve();
  f.socket("admitted");
  const target = await f.manager.present(f.sender, f.request);
  await Promise.resolve();

  const resized = { ...rect, width: rect.width - 120 };
  await f.manager.update(f.sender, { ...target, rect: resized });
  f.contents.send.mockClear();
  deliverPlacement!({
    bounds: resized,
    crop: { right: false, bottom: false },
    emulation: null,
    parked: false,
  });

  // The renderer "placed" event waits for the matching geometry revision.
  expect(
    f.contents.send.mock.calls.map(([, event]) => event).filter((event) => event.type === "placed"),
  ).toEqual([]);

  geometry = {
    geometry: { person: { width: resized.width, height: resized.height }, agent: null },
    geometryRevision: 2,
    sizeHolder: null,
  };
  surfaceListener!({ type: "geometry", ...geometry });
  expect(
    f.contents.send.mock.calls.map(([, event]) => event).filter((event) => event.type === "placed"),
  ).toEqual([expect.objectContaining({ type: "placed", geometryRevision: 2, bounds: resized })]);
});

it("orders appView above the native page and hides PageGlass while an overlay is held", async () => {
  onPlatform("darwin");
  glass.update.mockClear();
  const f = fixture();
  f.socket("admitted");
  const target = await f.manager.present(f.sender, f.request);
  await Promise.resolve();
  const scene = {
    croppedBottom: false,
    croppedRight: true,
    cursors: [],
    geometryRevision: 0,
    reducedMotion: true,
  };
  f.manager.setGlass(f.sender, { ...target, scene });
  expect(f.window.contentView.children.at(-1)).toBe(f.native.view);
  expect(glass.update).toHaveBeenLastCalledWith(rect, scene, true);

  const overlayId = "00000000-0000-4000-8000-000000000010";
  f.manager.acquireOverlay(f.sender, { overlayId });
  expect(f.window.contentView.children.at(-1)).toBe(f.window.appView);
  expect(glass.update).toHaveBeenLastCalledWith(rect, scene, false);

  f.manager.releaseOverlay(f.sender, { overlayId });
  expect(f.window.contentView.children.at(-1)).toBe(f.native.view);
  expect(glass.update).toHaveBeenLastCalledWith(rect, scene, true);
});

it("keeps a remote Fit parked until release, then re-places and follows the focused stage", async () => {
  onPlatform("darwin");
  const f = fixture();
  const local = "local";
  const remote = "remote";
  f.viewerConsumerToken.mockReturnValue(local);
  let geometry: NonNullable<ReturnType<PresentedSurface["geometry"]>> = {
    geometry: { person: { width: rect.width, height: rect.height }, agent: null },
    geometryRevision: 1,
    sizeHolder: null,
  };
  const listeners = new Set<Parameters<PresentedSurface["onEvent"]>[0]>();
  f.surface.geometry = () => geometry;
  (f.surface as unknown as PresentedSurface).onEvent = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  f.socket("admitted");
  const target = await f.manager.present(f.sender, f.request);
  expect(f.surface.follow).toHaveBeenCalledExactlyOnceWith(expect.any(Function), local);
  const [, , placed, options] = f.native.mount.mock.calls[0]!;
  expect(options?.holdsSize?.(local)).toBe(true);
  expect(options?.holdsSize?.(remote)).toBe(false);
  expect(options?.holdsSize?.(`native:${target.presentationId}`)).toBe(true);
  f.surface.follow.mockClear();
  f.native.setStage.mockClear();
  f.native.setParked.mockClear();

  for (const [index, size] of [
    { width: 700, height: 500 },
    { width: 1440, height: 900 },
  ].entries()) {
    const parked = size.width > rect.width;
    const bounds = { x: parked ? 0 : 50, y: 0, ...size };
    f.contents.send.mockClear();
    placed({ bounds, crop: { right: false, bottom: false }, emulation: null, parked });
    geometry = {
      geometry: { person: size, agent: null },
      geometryRevision: index + 2,
      sizeHolder: remote,
    };
    for (const listener of listeners) listener({ type: "geometry", ...geometry });
    expect(f.contents.send.mock.calls.map(([, event]) => event)).toContainEqual(
      expect.objectContaining({ type: "placed", parked, bounds, geometryRevision: index + 2 }),
    );
  }
  expect(f.native.setStage).toHaveBeenCalledExactlyOnceWith(rect, { focused: true });
  expect(f.native.setParked).not.toHaveBeenCalled();
  expect(f.surface.follow).not.toHaveBeenCalled();

  f.window.emit("focus");
  await f.manager.update(f.sender, { ...target, rect: { ...rect, width: 750 } });
  expect(f.surface.follow).not.toHaveBeenCalled();

  const stage = { ...rect, width: 750 };
  f.native.setStage.mockClear();
  geometry = { ...geometry, sizeHolder: null };
  for (const listener of listeners) listener({ type: "geometry", ...geometry });
  expect(f.native.setStage).toHaveBeenCalledExactlyOnceWith(stage, { focused: true });
  expect(f.surface.follow).toHaveBeenCalledExactlyOnceWith(expect.any(Function), local);
  const [follow] = f.surface.follow.mock.calls[0]!;
  expect(typeof follow === "function" && follow()).toEqual({ width: 750, height: 600 });
});

it.each([null, "local", "remote"])(
  "follows the applied viewport on focus gain and unlock if permitted (%s)",
  async (sizeHolder) => {
    onPlatform("darwin");
    const f = fixture();
    let focused = false;
    Object.assign(f.window, { isFocused: () => focused });
    f.viewerConsumerToken.mockReturnValue("local");
    let size = { width: 650, height: 550 };
    f.surface.geometry = () => ({
      geometry: { person: size, agent: null },
      geometryRevision: 1,
      sizeHolder,
    });
    f.socket("admitted");
    const target = await f.manager.present(f.sender, f.request);
    expect(f.native.mount).toHaveBeenLastCalledWith(
      f.window,
      rect,
      expect.any(Function),
      expect.objectContaining({ focused: false, hidden: false }),
    );
    const stage = { ...rect, width: 760 };
    await f.manager.update(f.sender, { ...target, rect: stage });
    expect(f.surface.follow).not.toHaveBeenCalled();
    focused = true;
    f.window.emit("focus");
    if (sizeHolder === "remote") expect(f.surface.follow).not.toHaveBeenCalled();
    else {
      expect(f.surface.follow).toHaveBeenCalledExactlyOnceWith(expect.any(Function), "local");
      const [follow] = f.surface.follow.mock.calls[0]!;
      expect(typeof follow === "function" && follow()).toEqual({ width: 760, height: 600 });
    }
    f.surface.follow.mockClear();
    size = { width: stage.width, height: stage.height };
    const [, , placed] = f.native.mount.mock.calls[0]!;
    f.contents.send.mockClear();
    powerMonitorMock.emit("lock-screen");
    expect(f.native.setParked).toHaveBeenLastCalledWith(true);
    expect(f.native.setStage).toHaveBeenLastCalledWith(stage, { focused: false });
    placed({
      bounds: stage,
      crop: { right: false, bottom: false },
      emulation: null,
      parked: true,
      overflowParked: false,
    });
    expect(
      f.contents.send.mock.calls
        .map(([, event]) => event)
        .filter((event) => event.type === "placed"),
    ).toContainEqual(expect.objectContaining({ type: "placed", parked: false }));
    // Unlocking without changing stage size must not emit a transient parked: true
    // before the launcher's async reconcile reports parked: false.
    f.contents.send.mockClear();
    powerMonitorMock.emit("unlock-screen");
    expect(
      f.contents.send.mock.calls
        .map(([, event]) => event)
        .filter((event) => event.type === "placed"),
    ).toContainEqual(expect.objectContaining({ type: "placed", parked: false }));
    f.surface.follow.mockClear();
    powerMonitorMock.emit("lock-screen");
    const unlockedStage = { ...stage, height: 640 };
    await f.manager.update(f.sender, { ...target, rect: unlockedStage });
    expect(f.surface.follow).not.toHaveBeenCalled();
    powerMonitorMock.emit("unlock-screen");
    expect(f.native.setParked).toHaveBeenLastCalledWith(false);
    expect(f.native.setStage).toHaveBeenLastCalledWith(unlockedStage, { focused: true });
    if (sizeHolder === "remote") expect(f.surface.follow).not.toHaveBeenCalled();
    else expect(f.surface.follow).toHaveBeenCalledExactlyOnceWith(expect.any(Function), "local");
  },
);

it("adopts the fallback when the control subscription is confirmed and recognizes both local tokens", async () => {
  const f = fixture();
  const tokens = new Map<string, string>();
  f.viewerConsumerToken.mockImplementation((_owner, connection) => tokens.get(connection) ?? null);
  f.socket("admitted", "first");
  f.socket("admitted", "second");
  const target = await f.manager.present(f.sender, f.request);
  const fallback = `native:${target.presentationId}`;
  expect(f.surface.follow).toHaveBeenCalledExactlyOnceWith(expect.any(Function), fallback);
  let sizeHolder = fallback;
  f.surface.geometry = () => ({
    geometry: { person: { width: rect.width, height: rect.height }, agent: null },
    geometryRevision: 1,
    sizeHolder,
  });
  f.surface.adoptViewportHolder.mockImplementation((holder) => {
    if (sizeHolder === fallback) sizeHolder = holder;
  });

  tokens.set("first", "local-first");
  f.controlPresentation(surfaceId, "first", true);
  expect(f.surface.adoptViewportHolder).toHaveBeenCalledExactlyOnceWith("local-first");
  expect(sizeHolder).toBe("local-first");
  tokens.set("second", "local-second");
  f.controlPresentation(surfaceId, "second", false);
  const options = f.native.mount.mock.calls[0]![3]!;
  expect(options.holdsSize?.("local-first")).toBe(true);
  expect(options.holdsSize?.("local-second")).toBe(true);
  expect(options.holdsSize?.("remote")).toBe(false);
  await f.manager.update(f.sender, { ...target, rect: { ...rect, width: 760 } });
  expect(f.surface.follow).toHaveBeenLastCalledWith(expect.any(Function), "local-first");
});

it("follows a return to the applied size while a different stage size is still in flight", async () => {
  const f = fixture();
  f.viewerConsumerToken.mockReturnValue("local");
  f.surface.geometry = () => ({
    geometry: { person: { width: rect.width, height: rect.height }, agent: null },
    geometryRevision: 1,
    sizeHolder: "local",
  });
  f.socket("admitted");
  const target = await f.manager.present(f.sender, f.request);
  const writing = Promise.withResolvers<void>();
  f.surface.follow.mockReturnValueOnce(writing.promise);
  try {
    await f.manager.update(f.sender, { ...target, rect: { ...rect, width: 750 } });
    await f.manager.update(f.sender, { ...target, rect });
    expect(f.surface.follow).toHaveBeenCalledTimes(2);
    const [follow] = f.surface.follow.mock.calls[1]!;
    expect(typeof follow === "function" && follow()).toEqual({ width: 800, height: 600 });
  } finally {
    writing.resolve();
  }
});

it("releases the outgoing page's local viewport hold when switching tabs", async () => {
  const f = fixture();
  const next = fixture();
  const nextId = BrowserSurfaceIdSchema.parse("page-next");
  const incoming = { ...next.surface, surfaceId: nextId };
  f.source.presentSurface.mockReturnValueOnce(f.surface as unknown as PresentedSurface);
  f.source.presentSurface.mockReturnValueOnce(incoming as unknown as PresentedSurface);
  f.viewerConsumerToken.mockImplementation((_owner, _socket, surface) =>
    surface === surfaceId ? "local" : null,
  );
  f.socket("admitted");
  const target = await f.manager.present(f.sender, f.request);
  f.surface.geometry = () => ({
    geometry: { person: { width: rect.width, height: rect.height }, agent: null },
    geometryRevision: 1,
    sizeHolder: "local",
  });
  await f.manager.update(f.sender, { ...target, surfaceId: nextId });
  expect(f.surface.release).toHaveBeenCalledExactlyOnceWith(new Set(["local"]));
  expect(incoming.release).not.toHaveBeenCalled();
});

it.each([
  [4003, "access-ended"],
  [1006, "released"],
] as const)(
  "ends the native presentation with the reason for socket close %s",
  async (code, reason) => {
    const f = fixture();
    f.socket("admitted");
    const target = await f.manager.present(f.sender, f.request);

    f.socket("closed", "control", f.contents.id, code);
    expect(f.native.unmount).toHaveBeenCalledOnce();
    expect(f.contents.send).toHaveBeenCalledWith(desktopBridgeChannels.browserPresentationEvent, {
      type: "ended",
      presentationId: target.presentationId,
      reason,
    });
    await expect(f.manager.present(f.sender, f.request)).rejects.toMatchObject({
      reason: "not-admitted",
    });

    if (code === 1006) {
      f.socket("admitted", "replacement");
      const replacement = await f.manager.present(f.sender, f.request);
      expect(replacement.presentationId).not.toBe(target.presentationId);
      expect(f.native.mount).toHaveBeenCalledTimes(2);
    }
  },
);
