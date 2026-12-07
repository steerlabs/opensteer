// @vitest-environment happy-dom
import { act, useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { BrowserSessionIdSchema, BrowserSurfaceIdSchema } from "@opensteer/core";
import {
  DesktopBrowserPresentationIdSchema,
  type DesktopBrowserPresentationEvent,
} from "@opensteer/protocol/desktop";
import { useBrowserPresentationWait } from "@opensteer/client/react";
import { useNativeBrowserPresentation } from "./native-browser-presentation.js";

const bridge = vi.hoisted(() => {
  const listeners = new Set<(event: DesktopBrowserPresentationEvent) => void>();
  const present = vi.fn();
  const update = vi.fn();
  const release = vi.fn(async () => {});
  const browserPresentation = {
    present,
    update,
    release,
    onEvent: (listener: (event: DesktopBrowserPresentationEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { present, update, release, listeners, desktop: { browserPresentation } };
});
vi.mock("../../desktop/desktop-bridge.js", () => ({
  desktopBridge: () => bridge.desktop,
}));
vi.mock("../native-browser-overlays.js", () => ({
  nativeBrowserPresented: vi.fn(),
  nativeBrowserPresentationPending: () => () => {},
  notifyNativeBrowserOutsidePointer: vi.fn(),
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
      admissionId: "admitted",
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
      admissionId: `adm-${surfaceId}`,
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
    function Page({ admissionId }: { readonly admissionId?: string }) {
      const stage = useRef<HTMLDivElement>(null);
      const native = useNativeBrowserPresentation({
        active: true,
        handoff: admissionId ? "admitted" : "pending",
        admissionId,
        sessionId,
        surfaceId,
        stageRef: stage,
      });
      return <div ref={stage}>{native.error}</div>;
    }

    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<Page admissionId="first" />));
    expect(bridge.present).toHaveBeenCalledOnce();
    const first = await bridge.present.mock.results[0]!.value;
    await act(async () => {
      for (const listener of bridge.listeners)
        listener({ type: "ended", presentationId: first.presentationId, reason });
    });
    expect(container.textContent).toBe(message);
    expect(bridge.present).toHaveBeenCalledOnce();

    // Desktop represents a 1006 close as a released presentation. The browser
    // watcher owns the socket retry and reports admission once the Host accepts it.
    if (reason === "released") {
      await act(async () => root!.render(<Page />));
      expect(bridge.present).toHaveBeenCalledOnce();
      await act(async () => root!.render(<Page admissionId="replacement" />));
      expect(bridge.present).toHaveBeenCalledTimes(2);
      expect(container.textContent).toBe("");
    }
  },
);
