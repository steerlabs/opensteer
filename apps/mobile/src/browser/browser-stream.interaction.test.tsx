// @vitest-environment happy-dom

import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  GestureResponderEvent,
  PanResponderCallbacks,
  PanResponderGestureState,
} from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BrowserCommand,
  BrowserFrameStore,
  BrowserSessionSummary,
  BrowserWatchState,
  HostClient,
  HostSnapshot,
} from "@opensteer/client/host";
import { BrowserCursorStore } from "@opensteer/client/host";
import { useTabStill } from "@opensteer/client/react";
import { tabFixture, tabStoreFixture } from "@opensteer/client/test-support";
import { mockBrowserPoolReport } from "@opensteer/client/mock";
import {
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  TargetedBrowserClientMessageSchema,
} from "@opensteer/protocol";
import type { NativeMediaStatePayload } from "../computers/phone-display-native.js";
import { BrowserStream, submitBrowserCommand, type BrowserStreamProps } from "./browser-stream.js";
import { registerMobileMediaHost, registerMobileMockMedia } from "./media-host-registry.js";

const native = vi.hoisted(() => ({
  decode: undefined as (() => void) | undefined,
  gestures: null as PanResponderCallbacks | null,
  pointer: null as null | {
    move?: (event: {
      nativeEvent: { pointerType: string; buttons: number; offsetX: number; offsetY: number };
    }) => void;
    leave?:
      ((event: { nativeEvent: { pointerType: string; buttons: number } }) => void) | undefined;
    cursor?: string | undefined;
  },
  /** The stage's frame, as its view lays out: a fold or resize changes it under a finger. */
  layout: { height: 600, width: 400, x: 0, y: 0 },
  /** The surface's arrangement, as the pane the stream is drawn in reports it. */
  geometry: "side:page@0",
  /** The mounted native media surface's props, as the binary receives them. */
  surface: null as null | {
    endpointUrl: string;
    authHeader: string;
    mode: string;
    active: boolean;
    preserve?: boolean;
    upscale: boolean;
    zoomScale: number;
    onMediaState?: ((event: { nativeEvent: NativeMediaStatePayload }) => void) | undefined;
  },
  /** How many native media surfaces have been made: a new one subscribes afresh. */
  surfaces: 0,
  /** What the view told VoiceOver or TalkBack. */
  announced: [] as string[],
}));
vi.mock("../ui/pane.js", () => ({ usePaneGeometry: () => native.geometry }));
vi.mock("react-native-reanimated", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    default: {
      View: (props: {
        children?: ReactNode;
        style?: unknown;
        testID?: string;
        entering?: string;
      }) => (
        <div data-entering={props.entering} data-testid={props.testID}>
          {props.children}
        </div>
      ),
    },
    useAnimatedStyle: (worklet: () => object) => worklet(),
    useSharedValue: <T,>(initial: T) => React.useState(() => ({ value: initial }))[0],
  };
});
vi.mock("../ui/motion.js", () => ({
  appear: "now",
  dim: "reconnect",
  dimOnOpen: "opening",
  exit: undefined,
}));
vi.mock("../ui/last-picture-chip.js", () => ({
  LastPictureChip: ({ label }: { label?: string }) => <span>{label ?? "Last picture"}</span>,
}));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => null }));
vi.mock("../computers/phone-display-native.js", async () => {
  const React = await import("react");
  const MediaSurface = (props: {
    accessibilityLabel?: string;
    endpointUrl: string;
    authHeader: string;
    mode: string;
    active: boolean;
    preserve?: boolean;
    upscale: boolean;
    zoomScale: number;
    onMediaState?: (event: { nativeEvent: NativeMediaStatePayload }) => void;
  }) => {
    // One native view per mount: a remount is a new subscription.
    React.useState(() => ++native.surfaces);
    native.surface = {
      endpointUrl: props.endpointUrl,
      authHeader: props.authHeader,
      mode: props.mode,
      active: props.active,
      ...(props.preserve !== undefined ? { preserve: props.preserve } : {}),
      upscale: props.upscale,
      zoomScale: props.zoomScale,
      onMediaState: props.onMediaState,
    };
    return <div data-testid="phone-media-surface" aria-label={props.accessibilityLabel ?? ""} />;
  };
  return { nativeMediaSurfaceView: () => MediaSurface };
});

vi.mock("expo-image", () => ({
  Image: ({
    source,
    onDisplay,
  }: {
    source: { uri: string; headers?: Record<string, string> };
    onDisplay?: () => void;
  }) => (
    <img alt="" src={source.uri} data-auth={source.headers?.["Authorization"]} onLoad={onDisplay} />
  ),
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: {
    announceForAccessibility: (words: string) => native.announced.push(words),
  },
  Platform: { OS: "ios", Version: "26" },
  Image: ({
    accessibilityLabel,
    onLoad,
    source,
  }: {
    accessibilityLabel?: string;
    onLoad?: () => void;
    source: { uri: string };
  }) => {
    native.decode = onLoad;
    return <img alt={accessibilityLabel ?? ""} src={source.uri} />;
  },
  PixelRatio: { get: () => 2 },
  PanResponder: {
    create: (gestures: PanResponderCallbacks) => {
      native.gestures = gestures;
      return { panHandlers: {} };
    },
  },
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
  AppState: {
    addEventListener: () => ({ remove: () => undefined }),
  },
  StyleSheet: { create: (styles: object) => styles, absoluteFill: {} },
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  View: ({
    children,
    onLayout,
    onPointerMove,
    onPointerLeave,
    style,
    testID,
  }: {
    testID?: string;
    children?: ReactNode;
    onPointerMove?: NonNullable<typeof native.pointer>["move"];
    onPointerLeave?: NonNullable<typeof native.pointer>["leave"];
    style?: { cursor?: string }[];
    onLayout?: (event: {
      nativeEvent: { layout: { width: number; height: number; x: number; y: number } };
    }) => void;
  }) => {
    if (onPointerMove)
      native.pointer = {
        move: onPointerMove,
        leave: onPointerLeave,
        cursor: style?.find((item) => item?.cursor)?.cursor,
      };
    const { height, width, x, y } = native.layout;
    useEffect(() => {
      onLayout?.({ nativeEvent: { layout: { height, width, x, y } } });
    }, [height, onLayout, width, x, y]);
    return <div data-testid={testID}>{children}</div>;
  },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  native.gestures = null;
  native.decode = undefined;
  native.pointer = null;
  native.layout = { height: 600, width: 400, x: 0, y: 0 };
  native.geometry = "side:page@0";
  native.surface = null;
  native.surfaces = 0;
  native.announced = [];
  document.body.replaceChildren();
  vi.useRealTimers();
});

const surfaceId = BrowserSurfaceIdSchema.parse("srf_00000000-0000-4000-8000-000000000001");
const sessionId = "bsn_00000000-0000-4000-8000-000000000001";
function session(): Pick<BrowserSessionSummary, "id" | "state"> {
  return { id: sessionId, state: "ready" };
}
/** The native surface's report once a frame of its subscription is decoded. */
const liveState: NativeMediaStatePayload = {
  phase: "live",
  stale: false,
  hasPicture: true,
  geometryRevision: 7,
  viewportWidth: 800,
  viewportHeight: 1200,
  captureWidth: 800,
  captureHeight: 1200,
};
const tapPoint = {
  geometryRevision: 7,
  modifiers: [],
  surfaceId,
  viewportHeight: 1200,
  viewportWidth: 800,
  x: 0.5,
  y: 0.5,
};
function touch(x: number, y: number, dx = 0, dy = 0) {
  return {
    event: { nativeEvent: { locationX: x, locationY: y } } as GestureResponderEvent,
    gesture: { dx, dy } as PanResponderGestureState,
  };
}
/** The native surface reports exactly this, with no frame geometry unless it says so. */
const reportOnly = (state: NativeMediaStatePayload) =>
  act(() => native.surface?.onMediaState?.({ nativeEvent: state }));
const usable = () =>
  native.gestures?.onStartShouldSetPanResponder?.(
    {} as GestureResponderEvent,
    {} as PanResponderGestureState,
  ) ?? false;

function setup(interactive = true, cursor?: BrowserCursorStore) {
  // How far the phone has pinched the picture in, read when a drag moves.
  const zoom = { value: 1 };
  let feed: BrowserWatchState = { error: null, status: "connecting" };
  const listeners = new Set<() => void>();
  const frames: BrowserFrameStore = {
    ...(cursor ? { cursor } : {}),
    invalidationKey: () => 0,
    subscribe: vi.fn((_sessionId, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
  };
  const viewerRelease = vi.fn();
  const watchRelease = vi.fn();
  const onTap = vi.fn();
  // Refuses exactly as the targeted control does: a dropped feed, then the wire
  // contract. A cancel is cleanup, which a dropped feed never refuses.
  let taken = Number.POSITIVE_INFINITY;
  const send = vi.fn((_sessionId: string, command: BrowserCommand) => {
    if (command.type !== "input.cancel" && taken-- <= 0)
      throw new Error("The targeted browser control is not synchronized.");
    TargetedBrowserClientMessageSchema.parse(command);
  });
  /** The feed goes away after the page takes `after` more commands. */
  const dropFeed = (after = 0) => {
    taken = after;
  };
  const listed = {
    tabs: tabStoreFixture([tabFixture({ tabId: surfaceId, title: "A page" })]),
  } as unknown as HostSnapshot;
  const hostClient: BrowserStreamProps["hostClient"] & Pick<HostClient, "tabViewer"> = {
    getSnapshot: () => listed,
    tabViewer: (tabId) =>
      tabId === surfaceId
        ? { kind: "page", sessionId: BrowserSessionIdSchema.parse(sessionId), surfaceId }
        : null,
    browserFrames: frames,
    browserWatchFrames: frames,
    retainBrowserViewer: vi.fn(() => viewerRelease),
    retainBrowserWatch: vi.fn(() => watchRelease),
    sendBrowserCommand: send,
    browserViewerState: () => feed,
    browserWatchState: () => feed,
    subscribeBrowserWatch: (_sessionId, _tabId, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const refreshes: number[] = [];
  registerMobileMediaHost(hostClient, {
    origin: "https://host.example.test",
    authorization: {
      cached: () => "Bearer tok-media",
      current: async () => {
        refreshes.push(Date.now());
        return "Bearer tok-media";
      },
    } as never,
  });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = (
    feedState: "live" | "connecting",
    active = true,
    overrides: Partial<BrowserStreamProps> = {},
  ) =>
    act(() => {
      feed =
        feedState === "live"
          ? { admitted: true, admissionId: "admission-1", error: null, status: "live" }
          : { error: null, status: "connecting" };
      for (const listener of listeners) listener();
      root?.render(
        <BrowserStream
          active={active}
          hostClient={hostClient}
          interactive={interactive}
          label="A page, example.com"
          onTap={onTap}
          session={session()}
          tabId={surfaceId}
          zoom={zoom}
          {...overrides}
        />,
      );
    });
  /** The native surface reports its subscription's state. */
  const report = (state: Partial<NativeMediaStatePayload> = {}) =>
    act(() => native.surface?.onMediaState?.({ nativeEvent: { ...liveState, ...state } }));
  return {
    container,
    dropFeed,
    hostClient,
    listed,
    onTap,
    refreshes,
    render,
    report,
    send,
    viewerRelease,
    watchRelease,
    zoom,
  };
}

describe("a browser tab drawn by the media link", () => {
  it("waits for admission, shows the media picture, and maps a page tap", () => {
    const { container, render, report, send, hostClient } = setup();
    render("connecting");
    expect(container.textContent).toContain("Connecting…");
    expect(native.surface?.endpointUrl).toBe("wss://host.example.test/v1/media");
    expect(native.surface?.authHeader).toBe("Bearer tok-media");
    expect(native.surface?.mode).toBe("control");
    expect(hostClient.retainBrowserViewer).toHaveBeenCalledWith(sessionId, surfaceId, {
      selected: true,
    });
    render("live");
    report();
    // The picture says nothing over itself: whether an agent acts is the page's bar to show.
    expect(container.textContent).toBe("");
    const { event, gesture } = touch(200, 300);
    act(() => {
      native.gestures?.onPanResponderGrant?.(event, gesture);
      native.gestures?.onPanResponderRelease?.(event, gesture);
    });
    expect(send.mock.calls).toEqual(
      (["down", "up"] as const).map((action) => [
        sessionId,
        { ...tapPoint, action, button: "left", clickCount: 1, type: "input.pointer" },
      ]),
    );
  });

  it("dims and labels a picture from before the current subscription, and takes no touch on it", () => {
    const { container, render, report, send } = setup();
    render("live");
    // The surface shows the frame it kept while its new subscription has decoded none.
    report({ phase: "connecting", stale: true });
    expect(container.querySelector('[data-testid="browser-stale-picture"]')).not.toBeNull();
    expect(container.textContent).toContain("Last picture");
    expect(usable()).toBe(false);
    act(() => {
      native.gestures?.onPanResponderGrant?.(touch(200, 300).event, touch(200, 300).gesture);
      native.gestures?.onPanResponderRelease?.(touch(200, 300).event, touch(200, 300).gesture);
    });
    expect(send).not.toHaveBeenCalled();
    // Its first frame decoded: the picture is the page as it is now.
    report();
    expect(container.querySelector('[data-testid="browser-stale-picture"]')).toBeNull();
    expect(usable()).toBe(true);
  });

  it("uses the same authenticated preview and waits for display before releasing a card", () => {
    const { container, render, report } = setup();
    const onPicture = vi.fn();
    const still = {
      uri: "https://preview.test/tab",
      width: 390,
      height: 740,
      cacheKey: "preview-1",
      headers: { Authorization: "mock" },
    };
    render("live", true, { still, onPicture });
    expect(onPicture).not.toHaveBeenCalled();
    const img = container.querySelector("img")!;
    expect(img.getAttribute("data-auth")).toBe("mock");
    act(() => {
      img.dispatchEvent(new Event("load"));
    });
    expect(onPicture).toHaveBeenCalledOnce();
    expect(usable()).toBe(false);
    report();
    expect(container.querySelector("img")).toBeNull();
    expect(usable()).toBe(true);
  });

  it("shows the Home's still as the last picture until the first frame decodes", () => {
    const { container, render, report } = setup();
    const still = { uri: "data:image/jpeg;base64,/9j/", width: 512, height: 384 };
    render("live", true, { still });
    expect(container.querySelector(`img[src="${still.uri}"]`)).not.toBeNull();
    expect(container.textContent).toContain("Last picture");
    expect(container.textContent).not.toContain("Loading the page");
    const veil = () =>
      container
        .querySelector('[data-testid="browser-stale-picture"]')
        ?.getAttribute("data-entering");
    expect(veil()).toBe("opening");
    render("live", true, { still, stalePulse: 1 });
    expect(veil()).toBe("now");
    expect(usable()).toBe(false);
    report();
    expect(container.querySelector(`img[src="${still.uri}"]`)).toBeNull();
    expect(container.textContent).not.toContain("Last picture");
    expect(usable()).toBe(true);
    report({ phase: "connecting", stale: true });
    expect(veil()).toBe("reconnect");
  });

  it("says when the picture failed and subscribes again on Try again", () => {
    const { container, hostClient, render, report } = setup();
    render("live");
    report();
    const made = native.surfaces;
    // The Host is still asking for a picture: the last one stays, and nothing has failed.
    report({ phase: "failed", reason: "no-picture", stale: true });
    expect(container.textContent).toBe("Last picture");
    report({ phase: "connecting", stale: true });
    expect(container.textContent).toBe("Last picture");
    // The Host ended the stream for good.
    report({ phase: "failed", reason: "producer-closed", stale: true });
    expect(container.textContent).toContain("Couldn't open this page's picture");
    expect(usable()).toBe(false);
    const retry = container.querySelector("button");
    expect(retry?.textContent).toBe("Try again");
    const holds = vi.mocked(hostClient.retainBrowserViewer).mock.calls.length;
    act(() => retry!.click());
    expect(native.surfaces).toBe(made + 1);
    expect(hostClient.retainBrowserViewer).toHaveBeenCalledTimes(holds + 1);
    expect(container.textContent).not.toContain("Couldn't open");
    report();
    expect(usable()).toBe(true);
  });

  it("leaves a failed credential by itself once one arrives", async () => {
    vi.useFakeTimers();
    const { container, hostClient, render } = setup();
    let reachable = false;
    registerMobileMediaHost(hostClient, {
      origin: "https://host.example.test",
      authorization: {
        cached: () => null,
        current: async () => {
          if (!reachable) throw new Error("offline");
          return "Bearer tok-media";
        },
      } as never,
    });
    render("live");
    // Every bounded retry is spent.
    await act(async () => void (await vi.advanceTimersByTimeAsync(31_000)));
    expect(container.textContent).toContain("Couldn't open this page's picture");
    reachable = true;
    await act(async () => void (await vi.advanceTimersByTimeAsync(4 * 60_000)));
    expect(native.surface).not.toBeNull();
    expect(container.textContent).not.toContain("Couldn't open");
    expect(container.querySelector("button")).toBeNull();
  });

  it("only says a first picture is slow, keeps its viewer, and shows the frame when it comes", () => {
    vi.useFakeTimers();
    const { container, hostClient, render, report, viewerRelease } = setup();
    render("live");
    const made = native.surfaces;
    act(() => void vi.advanceTimersByTime(24_999));
    expect(container.textContent).toBe("Loading the page…");
    act(() => void vi.advanceTimersByTime(60_000));
    expect(container.textContent).toBe("Taking longer than usual…");
    expect(container.querySelector("button")).toBeNull();
    // The stream and its control are as they were: nothing let go, nothing asked again.
    expect(native.surface?.active).toBe(true);
    expect(native.surfaces).toBe(made);
    expect(viewerRelease).not.toHaveBeenCalled();
    expect(hostClient.retainBrowserViewer).toHaveBeenCalledOnce();
    report();
    expect(container.textContent).toBe("");
    expect(usable()).toBe(true);
    // Waiting again over that picture is said on its chip.
    report({ phase: "connecting", stale: true });
    expect(container.textContent).toBe("Last picture");
    act(() => void vi.advanceTimersByTime(25_000));
    expect(container.textContent).toBe("Last picture · Taking longer than usual…");
  });

  it("says a selected sleeping tab is waking over its last picture, offering no Try again", () => {
    const { container, render, report } = setup();
    render("live");
    report({ phase: "failed", reason: "asleep", stale: true });
    expect(container.querySelector('[data-testid="browser-stale-picture"]')?.textContent).toBe(
      "Waking this tab…",
    );
    expect(container.textContent).not.toContain("Couldn't open");
    expect(container.querySelector("button")).toBeNull();
    expect(usable()).toBe(false);
    // Selected, the tab wakes and its first frame decodes.
    report();
    expect(container.textContent).not.toContain("Waking this tab");
    expect(usable()).toBe(true);
  });

  it("says a selected sleeping tab with no picture yet is waking, never loading", () => {
    const { container, render } = setup();
    render("live");
    reportOnly({ phase: "failed", reason: "asleep", stale: true, hasPicture: false });
    expect(container.textContent).toBe("Waking this tab…");
  });

  it("shows a Watch of a sleeping tab as its last picture: a Watch never wakes it", () => {
    const { container, render, report } = setup(false);
    render("live");
    report({ phase: "failed", reason: "asleep", stale: true });
    expect(container.textContent).toContain("Last picture");
    expect(container.textContent).not.toContain("Waking");
  });

  it("asks for an update when the Home says this app does not speak its media link", () => {
    const { container, render, report } = setup();
    render("live");
    report({ phase: "failed", reason: "update-required", stale: true });
    expect(container.textContent).toContain("Update Opensteer");
    // Subscribing again cannot help.
    expect(container.querySelector("button")).toBeNull();
  });

  it("shows a poster as the last picture until the first frame, never as loading", () => {
    const { container, render } = setup();
    render("live");
    // The native surface draws the stream's poster: a picture with no frame geometry yet.
    reportOnly({ phase: "connecting", stale: true, hasPicture: true });
    expect(container.textContent).toBe("Last picture");
    expect(usable()).toBe(false);
  });

  it("keeps a live picture undimmed while its control socket reconnects, taking no touch then", () => {
    const { container, render, report } = setup();
    render("live");
    report();
    render("connecting");
    // The picture is the page as it is now (`browserViewState`): only input waits.
    expect(container.querySelector('[data-testid="browser-stale-picture"]')).toBeNull();
    expect(usable()).toBe(false);
    render("live");
    expect(container.querySelector('[data-testid="browser-stale-picture"]')).toBeNull();
    expect(usable()).toBe(true);
  });

  it("keeps the page's keys while its picture is stale: only a touch waits", () => {
    const { container, hostClient, render, report, send, viewerRelease } = setup();
    render("live");
    report();
    const holds = vi.mocked(hostClient.retainBrowserViewer).mock.calls.length;
    // A new subscription has decoded no frame yet: the picture is from before it.
    report({ phase: "connecting", stale: true });
    expect(container.textContent).toContain("Last picture");
    expect(usable()).toBe(false);
    // The control socket that carries keys, text and the clipboard stays held as it was, and a
    // key from the page's keyboard is taken.
    expect(hostClient.retainBrowserViewer).toHaveBeenCalledTimes(holds);
    expect(viewerRelease).not.toHaveBeenCalled();
    const key: BrowserCommand = {
      type: "input.key",
      surfaceId,
      action: "down",
      code: "KeyA",
      key: "a",
      modifiers: [],
    };
    expect(submitBrowserCommand(hostClient, sessionId, key)).toBe(true);
    expect(send).toHaveBeenLastCalledWith(sessionId, key);
  });

  it("says so when the client refuses another browser target, rather than failing the screen", () => {
    const { container, hostClient, render } = setup();
    vi.mocked(hostClient.retainBrowserViewer).mockImplementationOnce(() => {
      throw new Error("Too many browser targets are retained.");
    });
    render("live");
    // The page says it can't be shown in its own words, never the client's error text.
    expect(container.textContent).toContain("This page can’t be shown.");
    expect(container.textContent).not.toContain("targets");
    act(() => container.querySelector("button")?.click());
    expect(container.textContent).not.toContain("This page can’t be shown.");
  });

  it("keeps its viewer off screen without pictures, taking no input, and lets go when hidden", () => {
    const { hostClient, render, report, send, viewerRelease } = setup();
    render("live", true, { held: true });
    report();
    expect(hostClient.retainBrowserViewer).toHaveBeenCalledWith(sessionId, surfaceId, {});
    // Another screen goes over the page: it takes the picture, the viewer stays.
    render("live", false, { held: true });
    expect(native.surface?.active).toBe(false);
    expect(viewerRelease).toHaveBeenCalledTimes(1);
    act(() => {
      native.gestures?.onPanResponderGrant?.(touch(200, 300).event, touch(200, 300).gesture);
      native.gestures?.onPanResponderRelease?.(touch(200, 300).event, touch(200, 300).gesture);
    });
    expect(send).not.toHaveBeenCalled();
    render("live", true, { held: true });
    expect(native.surface?.active).toBe(true);
    render("live", false);
    expect(native.surface).not.toBeNull();
    expect(viewerRelease).toHaveBeenCalledTimes(3);
  });

  it("watches a page passively and labels its stale picture", () => {
    const { hostClient, render, report, container } = setup(false);
    render("live");
    expect(native.surface?.mode).toBe("watch");
    expect(hostClient.retainBrowserViewer).not.toHaveBeenCalled();
    expect(hostClient.retainBrowserWatch).toHaveBeenCalledOnce();
    report();
    expect(container.textContent).not.toContain("Last picture");
    report({ phase: "connecting", stale: true });
    expect(container.textContent).toContain("Last picture");
  });

  it("refreshes its media credential when the native surface says it expired", async () => {
    const { refreshes, render, report } = setup();
    render("live");
    // The credential read every surface starts with settles first.
    await vi.waitFor(() => expect(refreshes.length).toBe(1));
    await act(async () => {
      await Promise.resolve();
    });
    const before = refreshes.length;
    await act(async () => {
      report({ phase: "failed", reason: "auth-expired", stale: true });
      await Promise.resolve();
    });
    expect(refreshes.length).toBeGreaterThan(before);
  });

  it("reads an expired credential being refreshed as connecting, never a failure to retry", async () => {
    const { container, render, report } = setup();
    render("live");
    report();
    await act(async () => {
      report({ phase: "failed", reason: "auth-expired", stale: true });
      await Promise.resolve();
    });
    expect(container.textContent).toBe("Last picture");
    expect(container.querySelector("button")).toBeNull();
    // The refreshed credential reconnects by itself and its first frame decodes.
    report();
    expect(container.textContent).toBe("");
  });

  it("upscales an uncropped picture and fits a cropped one", () => {
    const { render, report } = setup();
    render("live");
    report();
    expect(native.surface?.upscale).toBe(true);
    report({ captureRevision: 3 });
    expect(native.surface?.upscale).toBe(true);
    report({ captureRevision: 3, cropWidth: 640, cropHeight: 480 });
    expect(native.surface?.upscale).toBe(false);
  });

  it("reports settled zoom to the same native surface and returns to 1×", () => {
    const { render } = setup();
    render("live");
    expect(native.surface?.zoomScale).toBe(1);
    render("live", true, { zoomScale: 3 });
    expect(native.surface?.zoomScale).toBe(3);
    render("live", true, { zoomScale: 1 });
    expect(native.surface?.zoomScale).toBe(1);
    expect(native.surfaces).toBe(1);
  });
});

describe("touches on a media picture", () => {
  function ready() {
    const view = setup();
    view.render("live");
    view.report();
    return view;
  }

  it("drops a touch begun before the picture changed size, rather than aiming it at the old geometry", () => {
    const { render, send } = ready();
    act(() => {
      native.gestures?.onPanResponderGrant?.(touch(200, 300).event, touch(200, 300).gesture);
    });
    // The window folds while the finger is down: the picture is redrawn smaller.
    native.layout = { height: 450, width: 300, x: 0, y: 0 };
    render("live");
    act(() => {
      native.gestures?.onPanResponderRelease?.(touch(150, 225).event, touch(150, 225).gesture);
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("ends a gesture when the drawn geometry changes", () => {
    const { report, send } = ready();
    const first = touch(200, 300);
    act(() => {
      native.gestures?.onPanResponderGrant?.(first.event, first.gesture);
    });
    report({ geometryRevision: 8 });
    act(() => {
      native.gestures?.onPanResponderRelease?.(first.event, first.gesture);
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("stops reporting fling travel when a control outside the picture ends input", () => {
    vi.useFakeTimers();
    const { render, report, send } = setup();
    const onTravel = vi.fn();
    render("live", true, { inputEpoch: "start", onTravel });
    report();
    act(() => {
      const first = touch(200, 300);
      native.gestures?.onPanResponderGrant?.(first.event, first.gesture);
      vi.advanceTimersByTime(20);
      const { event, gesture } = touch(200, 240, 0, -60);
      native.gestures?.onPanResponderMove?.(event, gesture);
      native.gestures?.onPanResponderRelease?.(event, gesture);
      vi.advanceTimersByTime(50);
    });
    expect(onTravel).toHaveBeenNthCalledWith(1, 60);
    expect(onTravel.mock.calls.length).toBeGreaterThan(1);
    render("live", true, { inputEpoch: "expanded", onTravel });
    onTravel.mockClear();
    send.mockClear();
    act(() => void vi.advanceTimersByTime(1200));
    expect(onTravel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps delivering wheel events for consecutive flicks on the same geometry", () => {
    vi.useFakeTimers();
    const { send } = ready();
    for (let i = 0; i < 2; i++) {
      send.mockClear();
      act(() => {
        const first = touch(200, 300);
        native.gestures?.onPanResponderGrant?.(first.event, first.gesture);
        vi.advanceTimersByTime(20);
        const { event, gesture } = touch(200, 240, 0, -60);
        native.gestures?.onPanResponderMove?.(event, gesture);
        native.gestures?.onPanResponderRelease?.(event, gesture);
      });
      expect(send).toHaveBeenCalledWith(
        sessionId,
        expect.objectContaining({ type: "input.wheel", deltaY: 120 }),
      );
      act(() => void vi.advanceTimersByTime(150));
    }
  });

  it("scrolls the page under a drag without clicking it, as far as the finger went on the page", () => {
    const { send, zoom } = ready();
    act(() => {
      native.gestures?.onPanResponderGrant?.(touch(200, 300).event, touch(200, 300).gesture);
      const { event, gesture } = touch(190, 280, -10, -20);
      native.gestures?.onPanResponderMove?.(event, gesture);
      native.gestures?.onPanResponderRelease?.(event, gesture);
    });
    // The picture is drawn at half size, so a finger's 10 by 20 points move the page 20 by 40.
    expect(send.mock.calls).toEqual([
      [sessionId, { ...tapPoint, deltaX: 20, deltaY: 40, type: "input.wheel" }],
    ]);
    zoom.value = 2;
    send.mockClear();
    act(() => {
      native.gestures?.onPanResponderGrant?.(touch(200, 300).event, touch(200, 300).gesture);
      const { event, gesture } = touch(190, 280, -10, -20);
      native.gestures?.onPanResponderMove?.(event, gesture);
      native.gestures?.onPanResponderRelease?.(event, gesture);
    });
    expect(send.mock.calls).toEqual([
      [sessionId, { ...tapPoint, deltaX: 10, deltaY: 20, type: "input.wheel" }],
    ]);
  });

  it("scales a drag on an uncropped Electron frame by its viewport and retains its capture revision", () => {
    const { render, report, send } = setup();
    native.layout = { width: 800, height: 600, x: 0, y: 0 };
    render("live");
    report({
      viewportWidth: 320,
      viewportHeight: 240,
      captureWidth: 159,
      captureHeight: 120,
      captureRevision: 9,
    });
    const first = touch(100, 150);
    const move = touch(80, 110, -20, -40);
    act(() => {
      native.gestures?.onPanResponderGrant?.(first.event, first.gesture);
      native.gestures?.onPanResponderMove?.(move.event, move.gesture);
      native.gestures?.onPanResponderRelease?.(move.event, move.gesture);
    });
    expect(send.mock.calls).toEqual([
      [
        sessionId,
        {
          ...tapPoint,
          x: 0.125,
          y: 0.25,
          viewportWidth: 320,
          viewportHeight: 240,
          captureRevision: 9,
          deltaX: 8,
          deltaY: 16,
          type: "input.wheel",
        },
      ],
    ]);
  });

  it("discards a terminated touch without sending a remote press or release", () => {
    const { onTap, send } = ready();
    const { event, gesture } = touch(200, 300);
    act(() => {
      native.gestures?.onPanResponderGrant?.(event, gesture);
      native.gestures?.onPanResponderTerminate?.(event, gesture);
      native.gestures?.onPanResponderRelease?.(event, gesture);
    });
    expect(send).not.toHaveBeenCalled();
    expect(onTap).not.toHaveBeenCalled();
  });

  it("lets go of a press whose release the page refused", () => {
    const { dropFeed, onTap, send } = ready();
    dropFeed(1);
    const { event, gesture } = touch(200, 300);
    act(() => {
      native.gestures?.onPanResponderGrant?.(event, gesture);
      native.gestures?.onPanResponderRelease?.(event, gesture);
    });
    const click = { ...tapPoint, button: "left", clickCount: 1, type: "input.pointer" };
    expect(send.mock.calls).toEqual([
      [sessionId, { ...click, action: "down" }],
      [sessionId, { ...click, action: "up" }],
      [sessionId, { surfaceId, type: "input.cancel" }],
    ]);
    expect(onTap).not.toHaveBeenCalled();
  });

  it("takes no touch on a picture reported without its geometry revision", () => {
    const { send } = ready();
    const { geometryRevision: _revision, ...unrevised } = liveState;
    act(() => native.surface?.onMediaState?.({ nativeEvent: unrevised }));
    act(() => {
      native.gestures?.onPanResponderGrant?.(touch(200, 300).event, touch(200, 300).gesture);
      native.gestures?.onPanResponderRelease?.(touch(200, 300).event, touch(200, 300).gesture);
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("consumes a long press as secondary click, never as a tap or wheel", () => {
    vi.useFakeTimers();
    const { container, onTap, send } = ready();
    act(() => {
      native.gestures?.onPanResponderGrant?.(touch(200, 300).event, touch(200, 300).gesture);
    });
    expect(container.querySelector('[data-testid="browser-touch-contact"]')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(500);
    });
    act(() => {
      native.gestures?.onPanResponderRelease?.(touch(200, 300).event, touch(200, 300).gesture);
    });
    expect(send.mock.calls.map(([, command]) => command)).toEqual(
      ["down", "up"].map((action) => ({
        ...tapPoint,
        action,
        button: "right",
        clickCount: 1,
        type: "input.pointer",
      })),
    );
    expect(onTap).not.toHaveBeenCalled();
  });

  it("discards queued iPad hover when the stage moves without resizing", async () => {
    vi.useFakeTimers();
    const view = setup(true, new BrowserCursorStore());
    view.render("live", true, { documentId: "doc" });
    view.report();
    view.send.mockClear();
    act(() =>
      native.pointer!.move!({
        nativeEvent: { pointerType: "mouse", buttons: 0, offsetX: 100, offsetY: 250 },
      }),
    );
    native.layout.x = 10;
    view.render("live", true, { documentId: "doc" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(view.send.mock.calls.map(([, command]) => command.type)).toEqual(["cursor.reset"]);
  });
});

describe("a Cloud Computer's browser waking", () => {
  const pool = (listed: HostSnapshot, scene: Parameters<typeof mockBrowserPoolReport>[0]) => {
    const tab = listed.tabs.get(surfaceId as never);
    if (tab?.kind !== "page") throw new Error("Not a page tab");
    Object.assign(listed, {
      browserPools: [mockBrowserPoolReport(scene, tab.computer.computerId, surfaceId)],
    });
  };

  it("names a fresh start on the last picture at once, and says it aloud", () => {
    const { container, listed, render, report } = setup();
    render("live");
    report();
    pool(listed, "starting");
    render("connecting");
    report({ phase: "connecting", stale: true });
    expect(container.textContent).toContain("Last picture · Starting browser…");
    expect(native.announced).toEqual(["Last picture · Starting browser…"]);
  });

  it("says nothing without a picture until the wait is worth a word, then one line", () => {
    const { container, listed, render } = setup();
    pool(listed, "waking");
    render("connecting");
    expect(container.textContent).not.toContain("Connecting");
    expect(container.textContent).not.toContain("Waking");
    pool(listed, "restarting");
    render("connecting");
    expect(container.textContent).toContain("Restarting browser…");
    expect(native.announced).toEqual(["Restarting browser…"]);
  });
});

/*
 * The mock app draws a mock Home's page through a stand-in for the native media surface, so the
 * page takes the same path, state and input rules as a real one.
 */
describe("the mock Home's page through the media surface stand-in", () => {
  it("only declares the page live and takes a tap once the image is decoded", async () => {
    const { MockHostClient, mockConnectedAgents } = await import("@opensteer/client/mock");
    const host = new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("seeded") });
    registerMobileMockMedia(host, {
      read: host.mockMediaPicture,
      subscribe: host.subscribeMockMedia,
    });
    try {
      host.mockAgentWork({ question: false });
      await host.load();
      const tabId = "mock-tab-1-0";
      const page = host
        .getSnapshot()
        .browserSessions.find((candidate) =>
          (candidate as unknown as { surfaces?: readonly { id: string }[] }).surfaces?.some(
            (surface) => surface.id === tabId,
          ),
        )!;
      const container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
      await act(async () =>
        root!.render(
          <BrowserStream
            active
            hostClient={host}
            interactive
            label="Travel"
            session={page}
            tabId={tabId}
          />,
        ),
      );
      await vi.waitFor(() =>
        expect(container.querySelector('img[src^="data:image/png;base64,"]')).not.toBeNull(),
      );
      expect(native.surface, "a mock Home needs no native media link").toBeNull();
      expect(usable()).toBe(false);
      act(() => native.decode?.());
      expect(container.textContent).not.toContain("Loading the page");
      expect(container.textContent).not.toContain("Last picture");
      await vi.waitFor(() => expect(usable()).toBe(true));
    } finally {
      host.dispose();
    }
  });
});

describe("visual priority, aspect seeding, recoverable rebinds, and stable gestures", () => {
  it("prioritizes a newer native poster over an older cached still and seeds page aspect from poster size", () => {
    const onPageSize = vi.fn();
    const { container, render } = setup();
    const cachedStill = { uri: "file:///cached-still.jpg", width: 1440, height: 900 };
    render("live", true, { still: cachedStill, onPageSize });

    // Before native poster or live frame arrives, the matching cached still is visible.
    expect(container.querySelector('img[src="file:///cached-still.jpg"]')).not.toBeNull();

    // Native poster arrives with portrait dimensions: hides the older cached still and seeds aspect.
    act(() =>
      native.surface?.onMediaState?.({
        nativeEvent: {
          phase: "connecting",
          stale: true,
          hasPicture: true,
          posterWidth: 390,
          posterHeight: 844,
        },
      }),
    );
    expect(container.querySelector('img[src="file:///cached-still.jpg"]')).toBeNull();
    expect(onPageSize).toHaveBeenCalledWith({ width: 390, height: 844 });
  });

  it("keeps the same-target native surface mounted across recoverable session rebinds", () => {
    const { render, report } = setup();
    render("live");
    report();
    expect(native.surfaces).toBe(1);
    expect(native.surface?.preserve).toBe(true);

    // Recoverable rebind to a new BrowserSessionId for the same tabId preserves the mounted surface.
    const reboundSession = {
      ...session(),
      id: BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000099"),
    };
    render("live", true, { session: reboundSession });
    expect(native.surfaces).toBe(1);
    expect(native.surface?.preserve).toBe(true);
  });

  it("cancels an active drag cleanly when stage geometry changes mid-gesture", () => {
    const { render, report, send } = setup();
    render("live");
    report();
    send.mockClear();

    const start = touch(200, 300);
    act(() => {
      native.gestures?.onPanResponderGrant?.(start.event, start.gesture);
    });
    // Mid-gesture layout resize changes stage dimensions before the finger moves.
    native.layout = { height: 480, width: 320, x: 0, y: 0 };
    render("live");

    const moved = touch(200, 340);
    act(() => {
      native.gestures?.onPanResponderMove?.(moved.event, {
        ...moved.gesture,
        dx: 0,
        dy: 40,
      });
      native.gestures?.onPanResponderRelease?.(moved.event, {
        ...moved.gesture,
        dx: 0,
        dy: 40,
      });
    });

    // Must cancel the disrupted gesture instead of dispatching a wheel or click under stale geometry.
    expect(send).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "input.wheel" }),
    );
    expect(send).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "input.pointer" }),
    );
  });

  it("suppresses the old cached still across same-tab session rebinds while the preserved native frame is on screen", () => {
    const { container, render, report } = setup();
    const cachedStill = { uri: "file:///old-cached-still.jpg", width: 800, height: 600 };
    render("live", true, { still: cachedStill });
    expect(container.querySelector(`img[src="${cachedStill.uri}"]`)).not.toBeNull();

    // Live native frame renders and replaces the cached still.
    report();
    expect(container.querySelector(`img[src="${cachedStill.uri}"]`)).toBeNull();
    expect(container.textContent).toBe("");
    expect(usable()).toBe(true);

    // Recoverable session rebind (new session.id, same tabId): the mounted native surface preserves
    // the live frame on screen, so the old cached still must NEVER flash back over it.
    const reboundSession = {
      ...session(),
      id: BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000088"),
    };
    render("live", true, { session: reboundSession, still: cachedStill });
    expect(native.surfaces).toBe(1);
    expect(container.querySelector(`img[src="${cachedStill.uri}"]`)).toBeNull();
    expect(container.textContent).not.toContain("Connecting");
    expect(container.textContent).toContain("Last picture");
    expect(usable()).toBe(false);

    // Once the rebound session decodes a live frame, staleness clears normally.
    report();
    expect(container.querySelector(`img[src="${cachedStill.uri}"]`)).toBeNull();
    expect(container.textContent).toBe("");
    expect(usable()).toBe(true);
  });

  it("purges the cached tab still on protected and stays blank across subsequent session rebinds until live resumes", async () => {
    const { container, hostClient, listed, render, report } = setup();
    const cachedStill = { uri: "file:///protected-still.jpg", width: 800, height: 600 };
    // Populate the shared tab-still cache for `hostClient` so we verify `forgetTabStill` purges it.
    Object.assign(listed, { connection: "connected" });
    Object.assign(hostClient, {
      subscribe: () => () => undefined,
      readBrowserTabStill: vi.fn(async () => ({
        still: { image: cachedStill.uri, width: 800, height: 600, revision: "rev-1" },
        unchanged: false,
      })),
    });

    let observedStill: { readonly uri: string } | null = null;
    function StillObserver() {
      observedStill = useTabStill(hostClient as unknown as HostClient, surfaceId, "stamp-1");
      return null;
    }
    const observerHost = document.createElement("div");
    document.body.append(observerHost);
    const observerRoot = createRoot(observerHost);
    try {
      await act(async () => {
        observerRoot.render(<StillObserver />);
      });
      await vi.waitFor(() => expect(observedStill?.uri).toBe(cachedStill.uri));

      const onPicture = vi.fn();
      render("live", true, { still: cachedStill, onPicture });
      report();
      expect(onPicture).toHaveBeenLastCalledWith("ready");

      // Host reports protected: cached still must be purged via forgetTabStill and hidden immediately.
      reportOnly({ phase: "protected", reason: "minimized", stale: true, hasPicture: false });
      expect(onPicture).toHaveBeenLastCalledWith("protected");
      expect(observedStill).toBeNull();
      expect(container.querySelector(`img[src="${cachedStill.uri}"]`)).toBeNull();

      // Rebinding session.id right after protected (even if caller still passes a stale `still` prop
      // and native reports connecting) must stay blank — never leaking the cached still.
      const reboundSession = {
        ...session(),
        id: BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000077"),
      };
      render("live", true, { session: reboundSession, still: cachedStill });
      expect(container.querySelector(`img[src="${cachedStill.uri}"]`)).toBeNull();
      reportOnly({ phase: "connecting", stale: true, hasPicture: false });
      expect(container.querySelector(`img[src="${cachedStill.uri}"]`)).toBeNull();

      // Once a non-protected live frame arrives, normal live display resumes.
      report();
      expect(container.querySelector(`img[src="${cachedStill.uri}"]`)).toBeNull();
      expect(usable()).toBe(true);
    } finally {
      act(() => observerRoot.unmount());
      observerHost.remove();
    }
  });

  it("forwards native touch event timestamps so fling velocity is independent of JS arrival jitter", () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(globalThis, "requestAnimationFrame")
      .mockImplementation((callback: FrameRequestCallback) => {
        rafQueue.push(callback);
        return rafQueue.length;
      });
    const cancelRafSpy = vi
      .spyOn(globalThis, "cancelAnimationFrame")
      .mockImplementation(() => undefined);
    let nowMs = 1_000;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    try {
      const { render, report, send } = setup();
      render("live");
      report();
      send.mockClear();

      // Both start and move arrive in the exact same JS tick (performance.now() === 1000),
      // while nativeEvent.timestamp advances by 16 ms across a fast flick.
      const startEvent = {
        nativeEvent: { locationX: 200, locationY: 300, timestamp: 5_000 },
      } as GestureResponderEvent;
      const moveEvent = {
        nativeEvent: { locationX: 200, locationY: 240, timestamp: 5_016 },
      } as GestureResponderEvent;
      const moveGesture = { dx: 0, dy: -60 } as PanResponderGestureState;

      act(() => {
        native.gestures?.onPanResponderGrant?.(startEvent, {
          dx: 0,
          dy: 0,
        } as PanResponderGestureState);
        native.gestures?.onPanResponderMove?.(moveEvent, moveGesture);
        native.gestures?.onPanResponderRelease?.(moveEvent, moveGesture);
      });

      const initialWheelCount = send.mock.calls.filter(
        ([, cmd]) => cmd.type === "input.wheel",
      ).length;
      expect(initialWheelCount).toBe(1);

      // Advance animation frame by 16 ms: fling momentum MUST fire using native timestamp velocity!
      nowMs += 16;
      act(() => {
        for (const cb of rafQueue.splice(0)) cb(nowMs);
      });
      const afterFlingWheelCount = send.mock.calls.filter(
        ([, cmd]) => cmd.type === "input.wheel",
      ).length;
      expect(afterFlingWheelCount).toBeGreaterThan(initialWheelCount);
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
      perfSpy.mockRestore();
    }
  });

  it("ignores adaptive captureWidth/captureHeight-only media state updates on browser pages", () => {
    const { render, report } = setup();
    const onPageSize = vi.fn();
    render("live", true, { onPageSize });
    report({
      viewportWidth: 669,
      viewportHeight: 845,
      captureWidth: 1338,
      captureHeight: 1690,
      geometryRevision: 1,
    });
    const callsAfterInitial = onPageSize.mock.calls.length;
    const surfaceBefore = native.surface;
    // Adaptive bitrate/scale changes only alter captureWidth/Height; viewport & geometry stay identical.
    report({
      viewportWidth: 669,
      viewportHeight: 845,
      captureWidth: 2006,
      captureHeight: 2534,
      geometryRevision: 1,
    });
    expect(onPageSize.mock.calls.length).toBe(callsAfterInitial);
    // No React re-render was triggered, so native surface props object reference did not change.
    expect(native.surface).toBe(surfaceBefore);
  });
});
