// @vitest-environment happy-dom
import { act, useEffect, useRef, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { BrowserSessionIdSchema, BrowserSurfaceIdSchema, createId } from "@opensteer/core";
import type {
  BrowserAutofillState,
  BrowserEditingTarget,
  PlaceActivity,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import {
  DesktopBrowserPresentationIdSchema,
  type DesktopBrowserPresentationEvent,
} from "@opensteer/protocol/desktop";
import { useBrowserPresentationWait } from "@opensteer/client/react";
import { NativeAgentCursors } from "./native-agent-cursors.js";
import { useNativeAutofill } from "./native-autofill.js";
import {
  nativeBrowserGeometry,
  useNativeBrowserPresentation,
  type NativeBrowserPlacement,
  type NativeProgressStore,
} from "./native-browser-presentation.js";

const bridge = vi.hoisted(() => {
  const listeners = new Set<(event: DesktopBrowserPresentationEvent) => void>();
  const present = vi.fn();
  const update = vi.fn();
  const release = vi.fn(async () => {});
  const setAutofill = vi.fn();
  const setGlass = vi.fn();
  const browserPresentation = {
    present,
    update,
    release,
    setAutofill,
    setGlass,
    onEvent: (listener: (event: DesktopBrowserPresentationEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    present,
    update,
    release,
    setAutofill,
    setGlass,
    listeners,
    desktop: { browserPresentation },
  };
});
vi.mock("../../desktop/desktop-bridge.js", () => ({
  desktopBridge: () => bridge.desktop,
}));
vi.mock("../native-browser-overlays.js", () => ({
  nativeBrowserPresented: vi.fn(),
  nativeBrowserPresentationPending: () => () => {},
  notifyNativeBrowserOutsidePointer: vi.fn(),
  useNativeBrowserLayer: () => ({ overlayOpen: false, raised: false }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  bridge.listeners.clear();
  document.body.replaceChildren();
});

it("releases a native mount with no paint at the action deadline and retries that same page", async () => {
  vi.useFakeTimers();
  bridge.present.mockReset();
  bridge.release.mockClear();
  const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000001");
  const surfaceId = BrowserSurfaceIdSchema.parse("page-1");
  const target = () => ({
    presentationId: DesktopBrowserPresentationIdSchema.parse(crypto.randomUUID()),
    revision: 0,
  });
  bridge.present.mockImplementation(async () => target());
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    top: 0,
    left: 0,
    bottom: 600,
    right: 800,
    toJSON: () => ({}),
  });
  const deadline = Date.now() + 1000;
  const client = { browserPresentationDeadline: () => deadline };
  function Page() {
    const stage = useRef<HTMLDivElement>(null);
    const wait = useBrowserPresentationWait(client, sessionId, surfaceId, true);
    const native = useNativeBrowserPresentation({
      active: !wait.error,
      handoff: wait.error ? "terminal" : "admitted",
      sessionId,
      surfaceId,
      stageRef: stage,
    });
    useEffect(() => {
      if (native.placement) wait.presented();
    }, [native.placement, wait.presented]);
    return (
      <div ref={stage}>
        {wait.error ? (
          <>
            <span role="alert">{wait.error}</span>
            <button onClick={wait.retry}>Retry viewing</button>
          </>
        ) : (
          "Opening"
        )}
      </div>
    );
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<Page />));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20);
  });
  expect(bridge.present).toHaveBeenCalledOnce();
  const first = await bridge.present.mock.results[0]!.value;
  const oldListener = [...bridge.listeners][0]!;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(980);
  });
  expect(container.textContent).toContain("could not be shown");
  expect(bridge.release).toHaveBeenCalledWith(first);
  act(() =>
    oldListener({
      type: "placed",
      presentationId: first.presentationId,
      revision: 0,
    } as unknown as DesktopBrowserPresentationEvent),
  );
  expect(container.textContent).toContain("could not be shown");
  act(() => container.querySelector("button")!.click());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20);
  });
  expect(bridge.present).toHaveBeenCalledTimes(2);
  expect(bridge.present).toHaveBeenLastCalledWith({
    sessionId,
    surfaceId,
    rect: { x: 0, y: 0, width: 800, height: 600 },
  });
});

it("updates native presentation on a microtask without waiting for requestAnimationFrame and delegates unavailable recovery", async () => {
  vi.useFakeTimers();
  bridge.present.mockReset();
  bridge.update.mockReset();
  bridge.release.mockClear();
  const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000001");
  const surfaceA = BrowserSurfaceIdSchema.parse("page-a");
  const surfaceB = BrowserSurfaceIdSchema.parse("page-b");
  const surfaceC = BrowserSurfaceIdSchema.parse("page-c");
  const presentationId = DesktopBrowserPresentationIdSchema.parse(crypto.randomUUID());
  bridge.present.mockResolvedValue({ presentationId, revision: 0 });
  bridge.update
    .mockResolvedValueOnce({ revision: 1 })
    .mockRejectedValueOnce({
      message: "Native browser presentation unavailable: page-unavailable",
      reason: "page-unavailable",
    })
    .mockRejectedValueOnce({
      message: "Native browser presentation unavailable: not-admitted",
      reason: "not-admitted",
    });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    top: 0,
    left: 0,
    bottom: 600,
    right: 800,
    toJSON: () => ({}),
  });
  const raf = vi.spyOn(globalThis, "requestAnimationFrame");
  const onUnavailable = vi.fn(() => true);
  let lastError: string | null = null;
  function Page({ surfaceId }: { readonly surfaceId: typeof surfaceA }) {
    const stage = useRef<HTMLDivElement>(null);
    const native = useNativeBrowserPresentation({
      active: true,
      handoff: "admitted",
      sessionId,
      surfaceId,
      stageRef: stage,
      onUnavailable,
    });
    lastError = native.error;
    return <div ref={stage} />;
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<Page surfaceId={surfaceA} />));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(bridge.present).toHaveBeenCalledOnce();
  expect(raf).not.toHaveBeenCalled();

  act(() => root!.render(<Page surfaceId={surfaceB} />));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(bridge.update).toHaveBeenCalledTimes(1);
  expect(bridge.update).toHaveBeenLastCalledWith({
    presentationId,
    rect: { x: 0, y: 0, width: 800, height: 600 },
    surfaceId: surfaceB,
  });
  expect(raf).not.toHaveBeenCalled();

  act(() => root!.render(<Page surfaceId={surfaceC} />));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(onUnavailable).toHaveBeenCalledTimes(1);
  expect(onUnavailable).toHaveBeenCalledWith(surfaceC);
  expect(lastError).toBeNull();

  // Non-page-unavailable IPC errors (e.g. not-admitted) must not trigger stale-binding invalidation.
  const surfaceD = BrowserSurfaceIdSchema.parse("page-d");
  bridge.present.mockRejectedValueOnce({
    message: "Native browser presentation unavailable: not-admitted",
    reason: "not-admitted",
  });
  act(() => root!.render(<Page surfaceId={surfaceD} />));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(onUnavailable).toHaveBeenCalledTimes(1);
  expect(lastError).toBe("This tab can’t be shown.");
});

it.each([
  ["access-ended", "Access to this tab ended."],
  ["released", ""],
] as const)(
  "handles the native presentation's %s close while the watcher reconnects",
  async (reason, message) => {
    bridge.present.mockReset();
    bridge.present.mockImplementation(async () => ({
      presentationId: DesktopBrowserPresentationIdSchema.parse(crypto.randomUUID()),
      revision: 0,
    }));
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 800,
      height: 600,
      top: 0,
      left: 0,
      bottom: 600,
      right: 800,
      toJSON: () => ({}),
    });
    const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000001");
    const surfaceId = BrowserSurfaceIdSchema.parse("page");
    function Page({ active = true }: { readonly active?: boolean }) {
      const stage = useRef<HTMLDivElement>(null);
      const native = useNativeBrowserPresentation({
        active,
        handoff: active ? "admitted" : "terminal",
        sessionId,
        surfaceId,
        stageRef: stage,
      });
      return <div ref={stage}>{native.error}</div>;
    }

    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<Page />));
    expect(bridge.present).toHaveBeenCalledOnce();
    const first = await bridge.present.mock.results[0]!.value;
    await act(async () => {
      for (const listener of bridge.listeners)
        listener({ type: "ended", presentationId: first.presentationId, reason });
    });
    expect(container.textContent).toBe(message);
    expect(bridge.present).toHaveBeenCalledOnce();

    // Only an explicit re-selection can present a released page again.
    if (reason === "released") {
      await act(async () => root!.render(<Page active={false} />));
      expect(bridge.present).toHaveBeenCalledOnce();
      await act(async () => root!.render(<Page />));
      expect(bridge.present).toHaveBeenCalledTimes(2);
      expect(container.textContent).toBe("");
    }
  },
);

it("keeps host renders zero during stage-filling resize while feeding live placement to autofill and cursors and settling bounds/stage shifts", async () => {
  vi.useFakeTimers();
  bridge.present.mockReset();
  bridge.setAutofill.mockClear();
  bridge.setGlass.mockClear();
  const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000001");
  const surfaceId = BrowserSurfaceIdSchema.parse("page-1");
  const presentationId = DesktopBrowserPresentationIdSchema.parse(crypto.randomUUID());
  bridge.present.mockResolvedValue({ presentationId, revision: 0 });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    top: 0,
    left: 0,
    bottom: 600,
    right: 800,
    toJSON: () => ({}),
  });

  const makePlaced = (overrides: Partial<NativeBrowserPlacement> = {}): NativeBrowserPlacement => ({
    type: "placed",
    presentationId,
    revision: 0,
    sessionId,
    surfaceId,
    appZoomFactor: 1,
    geometryRevision: 1,
    viewport: { width: 800, height: 600 },
    bounds: { x: 200, y: 40, width: 800, height: 600 },
    stage: { x: 200, y: 40, width: 800, height: 600 },
    croppedRight: false,
    croppedBottom: false,
    glass: true,
    parked: false,
    ...overrides,
  });

  let autofillState: BrowserAutofillState | null = null;
  const editingListeners = new Set<() => void>();
  const setAutofill = (next: BrowserAutofillState | null) => {
    autofillState = next;
    for (const listener of editingListeners) listener();
  };
  const editingTarget = {
    get: () => ({
      input: { mode: "none" },
      negotiated: true,
      abilities: { clipboard: false, editing: false },
      context: null,
      menu: null,
      autofill: autofillState,
      passwordSave: null,
    }),
    subscribe: (listener: () => void) => {
      editingListeners.add(listener);
      return () => {
        editingListeners.delete(listener);
      };
    },
    dismissAutofill: vi.fn(),
    fillAutofill: vi.fn(),
  } as unknown as BrowserEditingTarget;

  const hostClient = new MockHostClient({ latencyMs: 0 });
  await hostClient.load();
  const threadId = createId("thread");
  const placeKey = `browser:${sessionId}:${surfaceId}`;
  let currentActivity: PlaceActivity[] = [];
  const activityListeners = new Set<() => void>();
  vi.spyOn(hostClient, "placeActivity").mockImplementation(() => currentActivity);
  vi.spyOn(hostClient, "subscribePlaceActivity").mockImplementation((_key, listener) => {
    activityListeners.add(listener);
    return () => {
      activityListeners.delete(listener);
    };
  });
  const setActivity = (next: PlaceActivity[]) => {
    currentActivity = next;
    for (const listener of activityListeners) listener();
  };

  let hostRenders = 0;
  let lastAutofillShown = false;
  const committed: { current: NativeBrowserPlacement | null } = { current: null };
  function Host() {
    hostRenders += 1;
    const stage = useRef<HTMLDivElement>(null);
    const native = useNativeBrowserPresentation({
      active: true,
      handoff: "admitted",
      sessionId,
      surfaceId,
      stageRef: stage,
    });
    committed.current = native.placement;
    lastAutofillShown = useNativeAutofill(editingTarget, native.placement, native.placementStore);
    const geometry = nativeBrowserGeometry(native.placement);
    return (
      <div ref={stage}>
        {native.placement && geometry ? (
          <NativeAgentCursors
            geometry={geometry}
            hostClient={hostClient}
            placeKey={placeKey}
            placement={native.placement}
            placementStore={native.placementStore}
          />
        ) : null}
      </div>
    );
  }

  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  try {
    act(() => root!.render(<Host />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const emit = (event: NativeBrowserPlacement) => {
      act(() => {
        for (const listener of bridge.listeners) listener(event);
      });
    };

    // Initial placement commits immediately.
    emit(makePlaced());
    expect(committed.current?.geometryRevision).toBe(1);
    const rendersAfterInitial = hostRenders;

    // 1. With autofill closed and no cursors, a stage-filling resize tick causes ZERO host re-renders.
    emit(
      makePlaced({
        geometryRevision: 2,
        viewport: { width: 920, height: 600 },
        bounds: { x: 200, y: 40, width: 920, height: 600 },
        stage: { x: 200, y: 40, width: 920, height: 600 },
      }),
    );
    expect(hostRenders).toBe(rendersAfterInitial);
    expect(committed.current?.geometryRevision).toBe(1);

    // 2. While still within the 150ms settle window, an agent cursor arriving uses live geometry (rev 2)
    //    and subsequent resize ticks update bridge.setGlass immediately without re-rendering Host!
    act(() =>
      setActivity([
        {
          placeKey,
          tabId: surfaceId,
          threadId,
          runId: createId("run"),
          geometryRevision: 2,
          generation: 1,
          order: 1,
          seq: 1,
          at: 1,
          expiresAt: 10_000,
          pointer: { x: 0.5, y: 0.5 },
        },
      ]),
    );
    expect(bridge.setGlass).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scene: expect.objectContaining({
          geometryRevision: 2,
          cursors: [expect.objectContaining({ x: 460, y: 300 })],
        }),
      }),
    );

    const rendersBeforeCursorDrag = hostRenders;
    emit(
      makePlaced({
        geometryRevision: 3,
        viewport: { width: 1000, height: 600 },
        bounds: { x: 200, y: 40, width: 1000, height: 600 },
        stage: { x: 200, y: 40, width: 1000, height: 600 },
      }),
    );
    expect(hostRenders).toBe(rendersBeforeCursorDrag);
    expect(bridge.setGlass).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scene: expect.objectContaining({
          geometryRevision: 3,
          cursors: [expect.objectContaining({ x: 500, y: 300 })],
        }),
      }),
    );

    // 3. When autofill is open during resize, useNativeAutofill immediately receives live rev 4
    //    and stays shown without hiding or waiting 150ms!
    act(() =>
      setAutofill({
        open: true,
        highlighted: 0,
        pending: null,
        result: null,
        offer: {
          type: "browser.autofill.offer",
          consumerToken: "00000000-0000-4000-8000-000000000002",
          surfaceId,
          offerId: "offer-1",
          geometryRevision: 3,
          role: "username",
          anchor: { x: 0.1, y: 0.2, width: 0.2, height: 0.05 },
          accounts: [{ id: "acc-1", revision: 1, username: "ada", label: "Ada", ready: true }],
        },
      }),
    );
    expect(lastAutofillShown).toBe(true);
    expect(bridge.setAutofill).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scene: expect.objectContaining({
          anchor: { x: 100, y: 120, width: 200, height: 30 },
        }),
      }),
    );

    emit(
      makePlaced({
        geometryRevision: 4,
        viewport: { width: 1100, height: 600 },
        bounds: { x: 200, y: 40, width: 1100, height: 600 },
        stage: { x: 200, y: 40, width: 1100, height: 600 },
      }),
    );
    act(() =>
      setAutofill({
        open: true,
        highlighted: 0,
        pending: null,
        result: null,
        offer: {
          type: "browser.autofill.offer",
          consumerToken: "00000000-0000-4000-8000-000000000002",
          surfaceId,
          offerId: "offer-1",
          geometryRevision: 4,
          role: "username",
          anchor: { x: 0.1, y: 0.2, width: 0.2, height: 0.05 },
          accounts: [{ id: "acc-1", revision: 1, username: "ada", label: "Ada", ready: true }],
        },
      }),
    );
    expect(lastAutofillShown).toBe(true);
    expect(bridge.setAutofill).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scene: expect.objectContaining({
          anchor: { x: 110, y: 120, width: 220, height: 30 },
        }),
      }),
    );

    // Let settle complete, then emit a pure bounds/stage x/y shift with identical rev & viewport.
    act(() => setAutofill(null));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(160);
    });
    expect(committed.current?.geometryRevision).toBe(4);
    expect(committed.current?.bounds.x).toBe(200);

    emit(
      makePlaced({
        geometryRevision: 4,
        viewport: { width: 1100, height: 600 },
        bounds: { x: 260, y: 64, width: 1100, height: 600 },
        stage: { x: 260, y: 64, width: 1100, height: 600 },
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(160);
    });
    expect(committed.current?.bounds).toEqual({ x: 260, y: 64, width: 1100, height: 600 });
    expect(committed.current?.stage).toEqual({ x: 260, y: 64, width: 1100, height: 600 });
  } finally {
    hostClient.dispose();
  }
});

it("streams native navigation progress ticks through progressStore with zero host re-renders and preserves cached history", async () => {
  bridge.present.mockReset();
  const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000001");
  const surfaceId = BrowserSurfaceIdSchema.parse("page-1");
  const presentationId = DesktopBrowserPresentationIdSchema.parse(crypto.randomUUID());
  bridge.present.mockResolvedValue({ presentationId, revision: 0 });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    top: 0,
    left: 0,
    bottom: 600,
    right: 800,
    toJSON: () => ({}),
  });

  let hostRenders = 0;
  let leafRenders = 0;
  const lastNavigation: {
    current: ReturnType<typeof useNativeBrowserPresentation>["navigation"];
  } = { current: null };
  function ProgressLeaf({ store }: { readonly store: NativeProgressStore }) {
    leafRenders += 1;
    const progress = useSyncExternalStore(store.subscribe, store.get, store.get);
    return <span data-progress={progress === null ? "idle" : String(progress)} />;
  }
  function Host() {
    hostRenders += 1;
    const stage = useRef<HTMLDivElement>(null);
    const native = useNativeBrowserPresentation({
      active: true,
      handoff: "admitted",
      sessionId,
      surfaceId,
      stageRef: stage,
    });
    lastNavigation.current = native.navigation;
    return (
      <div ref={stage}>
        <ProgressLeaf store={native.progressStore} />
      </div>
    );
  }

  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<Host />));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const emitNav = (
    overrides: Partial<Extract<DesktopBrowserPresentationEvent, { type: "navigation" }>>,
  ) => {
    act(() => {
      for (const listener of bridge.listeners) {
        listener({
          type: "navigation",
          presentationId,
          revision: 0,
          sessionId,
          surfaceId,
          url: "https://example.com/",
          canGoBack: false,
          canGoForward: false,
          loading: true,
          pendingUrl: "https://example.com/",
          progress: 0.15,
          navigationError: null,
          zoomFactor: 1,
          ...overrides,
        });
      }
    });
  };

  const history = {
    index: 0,
    entries: [{ index: 0, url: "https://example.com/", title: "Example" }],
  };
  emitNav({ history, progress: 0.15 });
  expect(lastNavigation.current?.history).toEqual(history);
  expect(container.querySelector("[data-progress]")?.getAttribute("data-progress")).toBe("0.15");

  const rendersAfterStart = hostRenders;
  const leafBeforeTicks = leafRenders;

  // Progress ticks omitting unchanged history update ONLY the ProgressLeaf (0 Host re-renders).
  emitNav({ progress: 0.45 });
  emitNav({ progress: 0.75 });
  emitNav({ progress: 0.92 });
  expect(hostRenders).toBe(rendersAfterStart);
  expect(leafRenders).toBe(leafBeforeTicks + 3);
  expect(container.querySelector("[data-progress]")?.getAttribute("data-progress")).toBe("0.92");

  // Duplicate progress tick does not even re-render the leaf.
  emitNav({ progress: 0.92 });
  expect(hostRenders).toBe(rendersAfterStart);
  expect(leafRenders).toBe(leafBeforeTicks + 3);

  // When loading completes (chrome-visible change) without re-sending unchanged history,
  // the cached history stays intact and progress resets to null.
  emitNav({ loading: false, pendingUrl: null, progress: null });
  expect(hostRenders).toBe(rendersAfterStart + 1);
  expect(lastNavigation.current?.loading).toBe(false);
  expect(lastNavigation.current?.history).toEqual(history);
  expect(container.querySelector("[data-progress]")?.getAttribute("data-progress")).toBe("idle");
  emitNav({ history: null });
  emitNav({ progress: 0.25 });
  expect(lastNavigation.current?.history).toBeNull();
});
