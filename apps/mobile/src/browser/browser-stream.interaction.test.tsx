// @vitest-environment happy-dom

import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  GestureResponderEvent,
  PanResponderCallbacks,
  PanResponderGestureState,
} from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BrowserCommand,
  BrowserFrameStore,
  BrowserFrameView,
  BrowserSessionSummary,
  HostClient,
  HostSnapshot,
} from "@opensteer/client/host";
import {
  BrowserCursorStore,
  BrowserWatchStore,
  browserTabPicture,
  browserViewerGraceMs,
  type WebSocketClient,
} from "@opensteer/client/host";
import { tabFixture, tabStoreFixture } from "@opensteer/client/test-support";
import { mockBrowserPoolReport } from "@opensteer/client/mock";
import {
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  TargetedBrowserClientMessageSchema,
} from "@opensteer/protocol";
import type {
  BrowserVideoMetadata,
  NativeMediaStatePayload,
  PictureMetadata,
  PictureOutcome,
} from "../computers/phone-display-native.js";
import { BrowserStream, type BrowserStreamProps } from "./browser-stream.js";
import { registerMobileMediaHost } from "./media-host-registry.js";
import { getBrowserLastPicture, rememberBrowserLastPicture } from "@opensteer/client/host";

const native = vi.hoisted(() => ({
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
  /** Which presenter the installed binary offers: Image data URIs, or the native picture view. */
  presenter: "image" as "image" | "picture",
  /** Whether the installed binary exposes the unified native `/v1/media` `PhoneMediaSurface` view. */
  mediaPlane: false,
  mediaSurfaceProps: null as null | {
    endpointUrl: string;
    authHeader: string;
    mode: string;
    active: boolean;
    preserve?: boolean;
    upscale: boolean;
    onMediaState?: ((event: { nativeEvent: NativeMediaStatePayload }) => void) | undefined;
  },
  /** Whether the installed binary exposes the hardware H.264 `PhoneBrowserVideo` view. */
  videoCapable: false,
  /** Queued native video decodes, settled by tests. */
  videoDecoded: [] as {
    view: number;
    bytes: Uint8Array;
    metadata: BrowserVideoMetadata;
    settle: (accepted: boolean) => void;
  }[],
  videoResets: [] as { view: number; epoch: number }[],
  videoClears: [] as { view: number; epoch: number }[],
  videoHandlers: null as null | {
    onFrameEnqueued?:
      | ((event: {
          nativeEvent: { epoch: number; seq: number; width: number; height: number };
        }) => void)
      | undefined;
    onDecodeError?:
      ((event: { nativeEvent: { epoch: number; reason: string } }) => void) | undefined;
    onShown?: ((event: { nativeEvent: { epoch: number } }) => void) | undefined;
    onCleared?: ((event: { nativeEvent: { epoch: number } }) => void) | undefined;
  },
  /**
   * The native picture views' queues, as PictureQueue.swift holds each: per view, the delivery
   * decoding first, then at most one waiting, each settled once.
   */
  presented: [] as {
    view: number;
    bytes: Uint8Array;
    metadata: PictureMetadata;
    settle: (outcome: PictureOutcome) => void;
  }[],
  /** Each mounted view's generation, by its tag: 0 when it is made. */
  views: new Map<number, { generation: number }>(),
  /** The view mounted last: the one a test reads the generation of. */
  latest: 0,
  get generation(): number {
    return this.views.get(this.latest)?.generation ?? 0;
  },
  /** Whether Expo's component has its tag yet (componentDidMount): before, a call is refused. */
  tagged: true,
  /** Whether the native view exists yet: a call by its tag before then finds no view. */
  mounted: true,
  /** Whether the view is in its window with the app in front: one that is not drops pictures. */
  showing: true,
  cleared: null as null | ((event: { nativeEvent: { generation: number } }) => void),
  /** The view's word that it can draw again, after leaving its window or the foreground. */
  shown: null as null | ((event: { nativeEvent: { generation: number } }) => void),
  renders: 0,
  /** What the view told VoiceOver or TalkBack. */
  announced: [] as string[],
}));
vi.mock("../ui/pane.js", () => ({ usePaneGeometry: () => native.geometry }));
vi.mock("react-native-reanimated", () => ({
  default: { View: (props: { children?: ReactNode }) => <div>{props.children}</div> },
}));
vi.mock("../ui/motion.js", () => ({ appear: undefined, dim: undefined, exit: undefined }));
vi.mock("../ui/last-picture-chip.js", () => ({
  LastPictureChip: ({ label }: { label?: string }) => <span>{label ?? "Last picture"}</span>,
}));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => null }));
vi.mock("../computers/phone-display-native.js", async () => {
  const React = await import("react");
  const { viewFunctionsOf } = await import("../platform/view-functions.js");
  let tags = 0;
  // Drops every delivery of one view not yet shown, as its queue's clear and deinit do.
  const dropAll = (tag: number) => {
    for (const job of native.presented.filter((job) => job.view === tag)) {
      native.presented.splice(native.presented.indexOf(job), 1);
      job.settle("dropped");
    }
  };
  // As PhoneDisplayModule.swift's clearForView and presentForView answer, with
  // PictureQueue.swift's rules: no view yet, nothing cleared and the picture dropped; a view
  // not showing drops the picture and keeps its generation; a stale clear changes nothing; an
  // older generation is dropped and a newer one taken as its clear would have; one decoding and
  // the newest waiting.
  const clear = (tag: number, generation: number) => {
    const view = native.views.get(tag);
    if (view === undefined || generation < view.generation) return;
    view.generation = generation;
    dropAll(tag);
  };
  const byTag = {
    viewTagFunctions: 1,
    clearForView: async (tag: number, generation: number) => {
      if (native.mounted) clear(tag, generation);
    },
    presentForView: (tag: number, bytes: Uint8Array, metadata: PictureMetadata) =>
      new Promise<PictureOutcome>((settle) => {
        const view = native.views.get(tag);
        if (
          view === undefined ||
          !native.mounted ||
          !native.showing ||
          metadata.generation < view.generation
        ) {
          settle("dropped");
          return;
        }
        if (metadata.generation > view.generation) clear(tag, metadata.generation);
        const queued = native.presented.filter((job) => job.view === tag);
        if (queued.length > 1) {
          native.presented.splice(native.presented.indexOf(queued[1]!), 1);
          queued[1]!.settle("dropped");
        }
        native.presented.push({ view: tag, bytes, metadata, settle });
      }),
    resetBrowserVideoForView: async (tag: number, epoch: number) => {
      if (native.mounted) native.videoResets.push({ view: tag, epoch });
    },
    clearBrowserVideoForView: async (tag: number, epoch: number) => {
      if (native.mounted) native.videoClears.push({ view: tag, epoch });
    },
    decodeBrowserVideoForView: (tag: number, bytes: Uint8Array, metadata: BrowserVideoMetadata) =>
      new Promise<boolean>((settle) => {
        if (!native.mounted || !native.showing) {
          settle(false);
          return;
        }
        native.videoDecoded.push({ view: tag, bytes, metadata, settle });
      }),
  };
  const BrowserVideo = React.forwardRef(
    (
      props: {
        accessibilityLabel?: string;
        onFrameEnqueued?: (event: {
          nativeEvent: { epoch: number; seq: number; width: number; height: number };
        }) => void;
        onDecodeError?: (event: { nativeEvent: { epoch: number; reason: string } }) => void;
        onShown?: (event: { nativeEvent: { epoch: number } }) => void;
        onCleared?: (event: { nativeEvent: { epoch: number } }) => void;
      },
      ref,
    ) => {
      native.videoHandlers = {
        onFrameEnqueued: props.onFrameEnqueued,
        onDecodeError: props.onDecodeError,
        onShown: props.onShown,
        onCleared: props.onCleared,
      };
      const [tag] = React.useState(() => ++tags);
      React.useImperativeHandle(ref, () => ({
        get nativeTag() {
          return native.tagged ? tag : null;
        },
        resetBrowserVideo: () => Promise.reject(new Error("called with the view as its argument")),
        clearBrowserVideo: () => Promise.reject(new Error("called with the view as its argument")),
        decodeBrowserVideo: () => Promise.reject(new Error("called with the view as its argument")),
      }));
      return props.accessibilityLabel ? <video aria-label={props.accessibilityLabel} /> : null;
    },
  );
  const Picture = React.forwardRef(
    (
      props: {
        accessibilityLabel?: string;
        onCleared?: (event: { nativeEvent: { generation: number } }) => void;
        onShown?: (event: { nativeEvent: { generation: number } }) => void;
      },
      ref,
    ) => {
      native.cleared = props.onCleared ?? null;
      native.shown = props.onShown ?? null;
      native.renders++;
      // A native view of its own, made at generation 0 and gone with its deliveries.
      const [tag] = React.useState(() => {
        const made = ++tags;
        native.views.set(made, { generation: 0 });
        native.latest = made;
        return made;
      });
      React.useLayoutEffect(
        () => () => {
          dropAll(tag);
          native.views.delete(tag);
        },
        [tag],
      );
      // Expo's component instance: its tag once mounted, and view functions iOS never calls.
      React.useImperativeHandle(ref, () => ({
        get nativeTag() {
          return native.tagged ? tag : null;
        },
        clear: () => Promise.reject(new Error("called with the view as its argument")),
        present: () => Promise.reject(new Error("called with the view as its argument")),
      }));
      // Something is on screen exactly while the view says what it shows.
      return props.accessibilityLabel ? <img alt={props.accessibilityLabel} /> : null;
    },
  );
  const MediaSurface = (props: {
    accessibilityLabel?: string;
    endpointUrl: string;
    authHeader: string;
    mode: string;
    active: boolean;
    preserve?: boolean;
    upscale: boolean;
    onMediaState?: (event: { nativeEvent: NativeMediaStatePayload }) => void;
  }) => {
    native.mediaSurfaceProps = {
      endpointUrl: props.endpointUrl,
      authHeader: props.authHeader,
      mode: props.mode,
      active: props.active,
      ...(props.preserve !== undefined ? { preserve: props.preserve } : {}),
      upscale: props.upscale,
      onMediaState: props.onMediaState,
    };
    return <div data-testid="phone-media-surface" aria-label={props.accessibilityLabel ?? ""} />;
  };
  return {
    browserVideoBinary: () => native.videoCapable,
    mediaPlaneBinary: () => native.mediaPlane,
    nativeMediaSurfaceView: () => (native.mediaPlane ? MediaSurface : null),
    nativePictureView: () => (native.presenter === "picture" ? Picture : null),
    nativeBrowserVideoView: () => (native.videoCapable ? BrowserVideo : null),
    // The app's adapter itself, over this binary's calls by tag.
    pictureFunctions: (instance: unknown) =>
      viewFunctionsOf(byTag, instance as never, ["clear", "present"]),
    browserVideoFunctions: (instance: unknown) =>
      viewFunctionsOf(byTag, instance as never, [
        "resetBrowserVideo",
        "clearBrowserVideo",
        "decodeBrowserVideo",
      ]),
  };
});

vi.mock("react-native", () => ({
  AccessibilityInfo: {
    announceForAccessibility: (words: string) => native.announced.push(words),
  },
  Platform: { OS: "ios", Version: "26" },
  Image: ({
    accessibilityLabel,
    onError,
    onLoad,
    source,
  }: {
    accessibilityLabel?: string;
    onError: () => void;
    onLoad: () => void;
    source: { uri: string };
  }) => <img alt={accessibilityLabel ?? ""} onError={onError} onLoad={onLoad} src={source.uri} />,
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
  StyleSheet: { create: (styles: object) => styles },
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
        cursor: style?.find((item) => item.cursor)?.cursor,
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
  native.pointer = null;
  native.layout = { height: 600, width: 400, x: 0, y: 0 };
  native.geometry = "side:page@0";
  native.presenter = "image";
  native.mediaPlane = false;
  native.mediaSurfaceProps = null;
  native.videoCapable = false;
  native.videoDecoded = [];
  native.videoResets = [];
  native.videoClears = [];
  native.videoHandlers = null;
  native.presented = [];
  native.views.clear();
  native.latest = 0;
  native.tagged = true;
  native.mounted = true;
  native.showing = true;
  native.cleared = null;
  native.shown = null;
  native.renders = 0;
  native.announced = [];
  document.body.replaceChildren();
  vi.useRealTimers();
});

const surfaceId = BrowserSurfaceIdSchema.parse("srf_00000000-0000-4000-8000-000000000001");
function session(viewerState: BrowserSessionSummary["viewerState"]): BrowserSessionSummary {
  return {
    access: "read-write",
    attachedRunIds: [],
    dialog: null,
    error: null,
    id: "bsn_00000000-0000-4000-8000-000000000001",
    origin: "agent",
    placement: { kind: "runner", runnerId: "runner-a" },
    profileId: null,
    runtimeId: "runtime-a",
    state: "ready",
    viewerError: null,
    viewerState,
    watchViewerError: null,
    watchViewerState: "synchronized",
  };
}
function frame(): BrowserFrameView {
  return {
    data: Uint8Array.from([0xff, 0xd8, 0xff]).buffer,
    header: {
      encoding: "jpeg",
      watchToken: "00000000-0000-4000-8000-000000000001",
      frameId: 1,
      geometryRevision: 7,
      rasterHeight: 600,
      rasterWidth: 800,
      surfaceId,
      viewportHeight: 600,
      viewportWidth: 800,
    },
  };
}
function setup(interactive = true, cursor?: BrowserCursorStore) {
  // How far the phone has pinched the picture in, read when a drag moves.
  const zoom = { value: 1 };
  let picture: BrowserFrameView | null = null;
  let invalidation = 0;
  let streaming = false;
  let feed = {
    frame: null as BrowserFrameView | null,
    error: null,
    status: "connecting" as "connecting" | "live",
  };
  let watch = { frame: null as BrowserFrameView | null, error: null, status: "live" as const };
  const listeners = new Set<() => void>();
  const demand = { update: vi.fn(), release: vi.fn() };
  const rasterDemand = vi.fn(() => demand);
  const frames: BrowserFrameStore = {
    ...(cursor ? { cursor } : {}),
    invalidationKey: () => invalidation,
    rasterDemand,
    claim: vi.fn(),
    get: vi.fn(() => picture),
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
    if (command.type === "stream.subscribe") streaming = true;
    if (command.type === "stream.unsubscribe") streaming = false;
  });
  /** The feed goes away after the page takes `after` more commands. */
  const dropFeed = (after = 0) => {
    taken = after;
  };
  // The listed, awake page tab this device activated into the session.
  const listed = {
    browserMediaAvailable: native.mediaPlane,
    tabs: tabStoreFixture([tabFixture({ tabId: surfaceId, title: "A page" })]),
  } as unknown as HostSnapshot;
  const hostClient: BrowserStreamProps["hostClient"] & Pick<HostClient, "tabViewer"> = {
    acceptBrowserWatchFrame: vi.fn(),
    getSnapshot: () => listed,
    tabViewer: (tabId) =>
      tabId === surfaceId
        ? { kind: "page", sessionId: BrowserSessionIdSchema.parse(sessionId), surfaceId }
        : null,
    browserFrames: frames,
    browserWatchFrames: frames,
    retainBrowserViewer: vi.fn(() => {
      streaming = true;
      return viewerRelease;
    }),
    retainBrowserWatch: vi.fn(() => watchRelease),
    sendBrowserCommand: send,
    browserViewerState: () => feed,
    browserWatchState: () => watch,
    subscribeBrowserWatch: (_sessionId, _tabId, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = (
    viewerState: BrowserSessionSummary["viewerState"],
    active = true,
    overrides: Partial<BrowserStreamProps> = {},
  ) =>
    act(() => {
      feed = { ...feed, status: viewerState === "synchronized" ? "live" : "connecting" };
      root?.render(
        <BrowserStream
          key={overrides.tabId ?? surfaceId}
          active={active}
          hostClient={hostClient}
          interactive={interactive}
          label="A page, example.com"
          onTap={onTap}
          session={session(viewerState)}
          tabId={surfaceId}
          zoom={zoom}
          {...overrides}
        />,
      );
    });
  const emit = (
    target = surfaceId,
    header: Partial<BrowserFrameView["header"]> = {},
    data: BrowserFrameView["data"] = frame().data,
  ) =>
    act(() => {
      if (!streaming && interactive) return;
      picture = { ...frame(), data, header: { ...frame().header, surfaceId: target, ...header } };
      feed = { ...feed, frame: picture };
      watch = { ...watch, frame: picture };
      for (const listener of listeners) listener();
    });
  /** The view finishes decoding the newest picture it holds, and draws it. */
  const decode = async (outcome: PictureOutcome = "presented") => {
    if (native.presenter === "image")
      return act(() => {
        const image = [...container.querySelectorAll("img")].at(-1);
        if (!image) throw new Error("The subscribed stream did not deliver an image.");
        image.dispatchEvent(new Event(outcome === "presented" ? "load" : "error"));
      });
    await act(async () => {
      const picture = native.presented.shift();
      if (!picture) throw new Error("The subscribed stream did not deliver a picture.");
      // As PictureQueue.complete: a waiting picture under another fence supersedes this one.
      const superseded =
        outcome === "presented" &&
        native.presented[0] !== undefined &&
        native.presented[0].metadata.fence !== picture.metadata.fence;
      picture.settle(superseded ? "dropped" : outcome);
    });
  };
  return {
    container,
    demand,
    rasterDemand,
    decode,
    dropFeed,
    emit,
    hostClient,
    /** The snapshot the client reads, so a test can say what the Home reports. */
    listed,
    onTap,
    render,
    send,
    viewerRelease,
    watchRelease,
    gap(revoke = false) {
      act(() => {
        picture = null;
        if (revoke) invalidation++;
        for (const listener of listeners) listener();
      });
    },
    zoom,
  };
}

/** A viewer socket of the real targeted store, answered as the Home answers it. */
class TargetSocket implements WebSocketClient {
  binaryType: "arraybuffer" | "blob" = "blob";
  readyState = 0;
  readonly sent: string[] = [];
  readonly #listeners = new Map<string, Set<(event: never) => void>>();
  addEventListener(type: string, listener: (event: never) => void): void {
    const listeners = this.#listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(type, listeners);
  }
  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.#emit("close", { code, reason });
  }
  open(): void {
    act(() => {
      this.readyState = 1;
      this.#emit("open", {});
    });
  }
  admit(): void {
    act(() =>
      this.#emit("message", {
        data: JSON.stringify({
          type: "browser.snapshot",
          sessionId,
          state: "ready",
          access: "read-write",
          targetedStreamingVersion: 1,
          dialog: null,
          surfaces: [{ id: surfaceId, active: true, title: "A page", url: "https://example.com" }],
        }),
      }),
    );
  }
  picture(sequence: number): void {
    const header = new TextEncoder().encode(
      JSON.stringify({
        ...frame().header,
        frameId: sequence,
        watchToken: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
      }),
    );
    const bytes = new Uint8Array(4 + header.length + 4);
    new DataView(bytes.buffer).setUint32(0, header.length);
    bytes.set(header, 4);
    bytes.set([0xff, 0xd8, 0xff, 0xd9], 4 + header.length);
    act(() => this.#emit("message", { data: bytes.buffer }));
  }
  send(data: string): void {
    this.sent.push(data);
  }
  #emit(type: string, event: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event as never);
  }
}

/** The page over the client's own targeted store: its holds, sockets and pictures are real. */
function realStore() {
  const sockets: TargetSocket[] = [];
  const store = new BrowserWatchStore(
    () => {
      const socket = new TargetSocket();
      sockets.push(socket);
      return socket;
    },
    "control",
    undefined,
    () => 100,
  );
  const frames: BrowserFrameStore = {
    invalidationKey: store.invalidationKey,
    claim: (session, surface, token) => store.claim(session, surface, token),
    accept: (session, surface, token) => store.accept(session, surface, token),
    get: (session, surface) => store.get(session, surface).frame,
    rasterDemand: (session, surface) => store.rasterDemand(session, surface),
    subscribe: (session, listener, surface) => store.subscribe(session, surface!, listener),
  };
  const listed = {
    tabs: tabStoreFixture([tabFixture({ tabId: surfaceId, title: "A page" })]),
  } as unknown as HostSnapshot;
  const hostClient: BrowserStreamProps["hostClient"] = {
    acceptBrowserWatchFrame: (session, token, surface) => store.accept(session, surface, token),
    getSnapshot: () => listed,
    browserFrames: frames,
    browserWatchFrames: frames,
    retainBrowserViewer: (session, surface, options) => store.retain(session, surface, options),
    retainBrowserWatch: () => () => undefined,
    sendBrowserCommand: (session, command) => store.send(session, surfaceId, command),
    browserViewerState: (session, surface) => store.status(session, surface),
    subscribeBrowserViewer: (session, surface, listener) =>
      store.subscribeStatus(session, surface, listener),
    browserWatchState: () => ({ frame: null, status: "unavailable", error: null }),
    subscribeBrowserWatch: () => () => undefined,
  };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = (active: boolean) =>
    act(() => {
      root?.render(
        <BrowserStream
          active={active}
          held
          hostClient={hostClient}
          interactive
          label="A page, example.com"
          session={session("synchronized")}
          tabId={surfaceId}
          zoom={{ value: 1 }}
        />,
      );
    });
  const decode = async () => {
    if (native.presenter === "image")
      return act(() => {
        const image = [...container.querySelectorAll("img")].at(-1);
        if (!image) throw new Error("The store delivered no image.");
        image.dispatchEvent(new Event("load"));
      });
    await act(async () => {
      const picture = native.presented.shift();
      if (!picture) throw new Error("The store delivered no picture.");
      picture.settle("presented");
    });
  };
  return { container, decode, render, sockets, store };
}

const sessionId = session("synchronized").id;
const tapPoint = {
  geometryRevision: 7,
  modifiers: [],
  surfaceId,
  viewportHeight: 600,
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

describe.each(["image", "picture"] as const)(
  "mobile browser stream lifecycle (%s)",
  (presenter) => {
    beforeEach(() => {
      native.presenter = presenter;
    });

    it("bounds pending frame and decode waits and retries the same page", async () => {
      vi.useFakeTimers();
      const { container, decode, emit, hostClient, render, send, viewerRelease } = setup();
      const deadline = Date.now() + 1000;
      hostClient.browserPresentationDeadline = () => deadline;
      try {
        render("synchronized");
        if (presenter === "picture") emit();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
        expect(container.textContent).toContain("could not be shown");
        expect(viewerRelease).toHaveBeenCalled();
        const retry = container.querySelector("button");
        expect(retry).not.toBeNull();
        act(() => retry!.click());
        expect(container.textContent).not.toContain("could not be shown");
        emit(surfaceId, { frameId: 2, watchToken: "00000000-0000-4000-8000-000000000002" });
        await decode();
        expect(container.querySelector("img")?.getAttribute("alt")).toBe("A page, example.com");
        expect(hostClient.retainBrowserViewer).toHaveBeenLastCalledWith(
          sessionId,
          surfaceId,
          expect.any(Object),
        );
        expect(send).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("matches raster detail to its pane without retaking the feed, and releases it on hide", async () => {
      const { demand, rasterDemand, decode, emit, hostClient, render, send } = setup();
      render("synchronized");
      expect(rasterDemand).toHaveBeenCalledExactlyOnceWith(sessionId, surfaceId);
      expect(demand.update).toHaveBeenLastCalledWith(2);
      emit();
      await decode();
      expect(demand.update).toHaveBeenLastCalledWith(1);
      native.layout = { height: 450, width: 300, x: 0, y: 0 };
      render("synchronized");
      expect(demand.update).toHaveBeenLastCalledWith(0.75);
      native.layout = { height: 600, width: 800, x: 0, y: 0 };
      render("synchronized");
      expect(demand.update).toHaveBeenLastCalledWith(2);
      expect(hostClient.retainBrowserViewer).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
      render("synchronized", false);
      expect(demand.release).toHaveBeenCalledTimes(1);
    });

    it("waits for synchronization, shows a requested frame, and maps a page tap", async () => {
      const { container, decode, emit, render, send } = setup();
      render("connecting");
      expect(send).not.toHaveBeenCalled();
      expect(container.textContent).toContain("Connecting…");
      render("synchronized");
      emit();
      await decode();
      // The picture says nothing over itself: whether an agent acts is the page's bar to show.
      expect(container.textContent).toBe("");
      expect(container.querySelector('img[alt="A page, example.com"]')).not.toBeNull();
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

    it("says so when the client refuses another browser target, rather than failing the screen", () => {
      const { container, hostClient, render } = setup();
      vi.mocked(hostClient.retainBrowserViewer).mockImplementationOnce(() => {
        throw new Error("Too many browser capture targets are retained.");
      });
      render("synchronized");
      // The page says it can't be shown in its own words, never the client's error text.
      expect(container.textContent).toContain("This page can’t be shown.");
      expect(container.textContent).not.toContain("capture targets");
      const retry = container.querySelector("button");
      expect(retry).not.toBeNull();
      act(() => retry?.click());
      expect(container.textContent).not.toContain("This page can’t be shown.");
    });

    it("keeps its viewer and last picture off screen, taking no input, and shows it again on the same viewer", async () => {
      const { container, decode, emit, hostClient, render, send, viewerRelease } = setup();
      const shown = () => container.querySelector('img[alt="A page, example.com"]') !== null;
      render("synchronized", true, { held: true });
      emit();
      await decode();
      expect(shown()).toBe(true);
      expect(hostClient.retainBrowserViewer).toHaveBeenCalledWith(sessionId, surfaceId, {
        picture: false,
      });
      const holds = vi.mocked(hostClient.retainBrowserViewer).mock.calls.length;

      render("synchronized", false, { held: true });
      expect(viewerRelease).toHaveBeenCalledTimes(1);
      expect(shown()).toBe(true);
      const { event, gesture } = touch(200, 300);
      act(() => {
        native.gestures?.onPanResponderGrant?.(event, gesture);
        native.gestures?.onPanResponderRelease?.(event, gesture);
      });
      expect(send).not.toHaveBeenCalled();

      render("synchronized", true, { held: true });
      expect(shown()).toBe(true);
      expect(hostClient.retainBrowserViewer).toHaveBeenCalledTimes(holds + 1);
      expect(viewerRelease).toHaveBeenCalledTimes(1);

      render("synchronized", false);
      expect(shown()).toBe(false);
      expect(viewerRelease).toHaveBeenCalledTimes(3);
    });

    it("lets go of its kept viewer once off screen past the grace, keeping the last picture through its return (real store)", async () => {
      vi.useFakeTimers();
      try {
        const real = realStore();
        const { container, render, sockets } = real;
        const shown = () => container.querySelector('img[alt="A page, example.com"]') !== null;
        render(true);
        expect(sockets).toHaveLength(1);
        sockets[0]!.open();
        sockets[0]!.admit();
        sockets[0]!.picture(1);
        await real.decode();
        expect(shown()).toBe(true);

        // Another screen goes over the page: its picture stops, its pictureless viewer stays.
        render(false);
        act(() => {
          vi.advanceTimersByTime(browserViewerGraceMs - 1);
        });
        expect(sockets[0]!.readyState, "a quick look at another screen reconnects nothing").toBe(1);
        // Past the grace nobody can see it: the Home must not count it as a viewer any more.
        act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(sockets.filter((socket) => socket.readyState !== 3)).toHaveLength(0);
        expect(shown(), "the last picture stays while the page is off screen").toBe(true);

        // Shown again: it takes its viewer at once, and shows the last picture until a new one.
        render(true);
        expect(sockets).toHaveLength(2);
        expect(shown(), "the page came back blank instead of its last picture").toBe(true);
        sockets[1]!.open();
        sockets[1]!.admit();
        expect(shown()).toBe(true);
        sockets[1]!.picture(2);
        await real.decode();
        expect(shown()).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("drops a touch begun before the picture changed size, rather than aiming it at the old geometry", async () => {
      const { decode, emit, render, send } = setup();
      render("synchronized");
      emit();
      await decode();
      act(() => {
        native.gestures?.onPanResponderGrant?.(touch(200, 300).event, touch(200, 300).gesture);
      });
      // The window folds while the finger is down: the picture is redrawn smaller.
      native.layout = { height: 450, width: 300, x: 0, y: 0 };
      render("synchronized");
      act(() => {
        native.gestures?.onPanResponderRelease?.(touch(150, 225).event, touch(150, 225).gesture);
      });
      expect(send).not.toHaveBeenCalled();

      // A drag already scrolling stops scrolling at the resize, and nothing clicks.
      act(() => {
        native.gestures?.onPanResponderGrant?.(touch(150, 225).event, touch(150, 225).gesture);
        native.gestures?.onPanResponderMove?.(
          touch(140, 205, -10, -20).event,
          touch(140, 205, -10, -20).gesture,
        );
      });
      expect(send).toHaveBeenCalledTimes(1);
      native.layout = { height: 600, width: 400, x: 0, y: 0 };
      native.geometry = "side:page@0";
      render("synchronized");
      act(() => {
        native.gestures?.onPanResponderMove?.(
          touch(130, 185, -20, -40).event,
          touch(130, 185, -20, -40).gesture,
        );
        native.gestures?.onPanResponderRelease?.(
          touch(130, 185, -20, -40).event,
          touch(130, 185, -20, -40).gesture,
        );
      });
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("drops a touch when the picture moved without changing size, or its pane was rearranged", async () => {
      const { decode, emit, render, send } = setup();
      render("synchronized");
      emit();
      await decode();
      const tapAt = (x: number, y: number) => {
        act(() => {
          native.gestures?.onPanResponderRelease?.(touch(x, y).event, touch(x, y).gesture);
        });
      };
      // The stage keeps its size but moves: a vertical bar or a sidebar moved the pane.
      act(() => {
        native.gestures?.onPanResponderGrant?.(touch(200, 300).event, touch(200, 300).gesture);
      });
      native.layout = { height: 600, width: 400, x: 80, y: 0 };
      render("synchronized");
      tapAt(200, 300);
      expect(send).not.toHaveBeenCalled();
      // The surface was rearranged around an unchanged stage: a posture or region change.
      act(() => {
        native.gestures?.onPanResponderGrant?.(touch(200, 300).event, touch(200, 300).gesture);
      });
      native.geometry = "tabletop:page@0";
      render("synchronized");
      tapAt(200, 300);
      expect(send).not.toHaveBeenCalled();
      // An undisturbed tap still lands.
      act(() => {
        native.gestures?.onPanResponderGrant?.(touch(200, 300).event, touch(200, 300).gesture);
      });
      tapAt(200, 300);
      expect(send).toHaveBeenCalledTimes(2);
    });

    it("ends a gesture when the drawn geometry changes or a second contact joins", async () => {
      const { decode, emit, render, send } = setup();
      render("synchronized");
      emit();
      await decode();
      const first = touch(200, 300);
      await act(async () => {
        await native.gestures?.onPanResponderGrant?.(first.event, first.gesture);
      });
      emit(surfaceId, {
        frameId: 2,
        geometryRevision: 8,
        watchToken: "00000000-0000-4000-8000-000000000002",
      });
      await decode();
      await act(async () => {
        await native.gestures?.onPanResponderRelease?.(first.event, first.gesture);
      });
      expect(send).not.toHaveBeenCalled();
      const multi = {
        ...first.event,
        nativeEvent: {
          ...first.event.nativeEvent,
          touches: [first.event.nativeEvent, { ...first.event.nativeEvent, identifier: 2 }],
        },
      } as GestureResponderEvent;
      for (const phase of ["onPanResponderStart", "onPanResponderMove"] as const) {
        act(() => {
          native.gestures?.onPanResponderGrant?.(first.event, first.gesture);
          native.gestures?.[phase]?.(
            multi,
            phase === "onPanResponderStart" ? first.gesture : touch(200, 330, 0, 30).gesture,
          );
          native.gestures?.onPanResponderRelease?.(first.event, first.gesture);
        });
        expect(send).not.toHaveBeenCalled();
      }
    });

    it("scrolls the page under a drag without clicking it, as far as the finger went on the page", async () => {
      const { decode, emit, render, send, zoom } = setup();
      render("synchronized");
      emit();
      await decode();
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
      // Pinched in twice as far, the same drag covers half as much of the page.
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

    it("drops a touch when the feed has gone before the view could redraw", async () => {
      const { decode, dropFeed, emit, onTap, render } = setup();
      render("synchronized");
      emit();
      await decode();
      dropFeed();
      expect(() =>
        act(() => {
          native.gestures?.onPanResponderGrant?.(touch(200, 300).event, touch(200, 300).gesture);
          native.gestures?.onPanResponderRelease?.(touch(200, 300).event, touch(200, 300).gesture);
          native.gestures?.onPanResponderGrant?.(touch(200, 300).event, touch(200, 300).gesture);
          const { event, gesture } = touch(190, 280, -10, -20);
          native.gestures?.onPanResponderMove?.(event, gesture);
          native.gestures?.onPanResponderRelease?.(event, gesture);
        }),
      ).not.toThrow();
      expect(onTap).not.toHaveBeenCalled();
    });

    it("discards a terminated touch without sending a remote press or release", async () => {
      const { decode, emit, onTap, render, send } = setup();
      render("synchronized");
      emit();
      await decode();
      const { event, gesture } = touch(200, 300);
      act(() => {
        native.gestures?.onPanResponderGrant?.(event, gesture);
        native.gestures?.onPanResponderTerminate?.(event, gesture);
        native.gestures?.onPanResponderRelease?.(event, gesture);
      });
      expect(send).not.toHaveBeenCalled();
      expect(onTap).not.toHaveBeenCalled();
    });

    it("lets go of a press whose release the page refused", async () => {
      const { decode, dropFeed, emit, onTap, render, send } = setup();
      render("synchronized");
      emit();
      await decode();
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

    it("takes no touch on a picture drawn without its geometry", async () => {
      const { decode, emit, render, send } = setup();
      render("synchronized");
      emit(surfaceId, { geometryRevision: undefined });
      await decode();
      const { event, gesture } = touch(200, 300);
      act(() => {
        native.gestures?.onPanResponderGrant?.(event, gesture);
        native.gestures?.onPanResponderRelease?.(event, gesture);
      });
      expect(send).not.toHaveBeenCalled();
    });

    it("restarts the stream only after reconnecting, and releases a hidden viewer", async () => {
      const { container, decode, emit, render, send, viewerRelease } = setup();
      render("synchronized");
      emit();
      await decode();
      render("connecting");
      expect(send).not.toHaveBeenCalled();
      expect(
        native.gestures?.onStartShouldSetPanResponder?.(
          {} as GestureResponderEvent,
          {} as PanResponderGestureState,
        ),
      ).toBe(false);
      // The last picture stays, marked as such, with no words about the connection.
      expect(container.textContent).toContain("Last picture");
      expect(container.textContent).not.toContain("Connecting");
      render("synchronized");
      expect(container.textContent).not.toContain("Last picture");
      expect(send).not.toHaveBeenCalled();
      render("synchronized", false);
      expect(container.querySelector("img")).toBeNull();
      expect(viewerRelease).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
    });

    it("retains and subscribes to the exact tab and rejects a sibling picture", async () => {
      const { container, emit, hostClient, render, viewerRelease } = setup();
      render("synchronized");
      expect(hostClient.retainBrowserViewer).toHaveBeenCalledWith(
        session("synchronized").id,
        surfaceId,
        {
          captureRegion: true,
          rasterDemand: true,
          frameWindow: presenter === "picture",
          selected: true,
        },
      );
      expect(hostClient.browserFrames.subscribe).toHaveBeenCalledWith(
        session("synchronized").id,
        expect.any(Function),
        surfaceId,
      );
      emit(BrowserSurfaceIdSchema.parse("other-page"));
      expect(container.querySelector("img")).toBeNull();
      render("synchronized", false);
      expect(viewerRelease).toHaveBeenCalledOnce();
    });

    it("returns exact-tab credit and releases the viewer when leaving during decode", async () => {
      const { emit, hostClient, render, viewerRelease } = setup();
      render("synchronized");
      emit();
      act(() => root?.unmount());
      root = null;
      expect(viewerRelease).toHaveBeenCalledOnce();
      expect(hostClient.acceptBrowserWatchFrame).toHaveBeenCalledWith(
        session("synchronized").id,
        "00000000-0000-4000-8000-000000000001",
        surfaceId,
      );
    });

    it("keeps one picture for the tab's row as it leaves, never per frame or from before a revocation", async () => {
      const { decode, emit, gap, hostClient, render } = setup();
      const kept = () => browserTabPicture(hostClient, surfaceId)?.uri ?? null;
      render("synchronized");
      emit();
      await decode();
      emit(surfaceId, { frameId: 2 }, new Uint8Array([0xff, 0xd8, 0x00]));
      await decode();
      expect(kept()).toBeNull();
      render("synchronized", false);
      expect(kept()).toBe("data:image/jpeg;base64,/9gA");

      render("synchronized");
      emit(surfaceId, { frameId: 3 });
      await decode();
      gap(true);
      render("synchronized", false);
      expect(kept()).toBeNull();

      render("synchronized");
      emit(surfaceId, { frameId: 4 });
      await decode();
      act(() => root?.unmount());
      root = null;
      expect(kept()).toBe("data:image/jpeg;base64,/9j/");
    });

    it("uses only the passive feed for a preview", async () => {
      const { decode, emit, hostClient, render, send, watchRelease } = setup(false);
      render("synchronized");
      emit();
      await decode();
      expect(hostClient.retainBrowserWatch).toHaveBeenCalledWith(
        session("synchronized").id,
        surfaceId,
        { captureRegion: true, rasterDemand: true, frameWindow: presenter === "picture" },
      );
      expect(hostClient.retainBrowserViewer).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      render("synchronized", false);
      expect(watchRelease).toHaveBeenCalledOnce();
    });
  },
);

describe("native browser picture presenter", () => {
  beforeEach(() => {
    native.presenter = "picture";
  });
  const tokenA = "00000000-0000-4000-8000-000000000001";
  const tokenB = "00000000-0000-4000-8000-00000000000b";
  const tap = () =>
    act(() => {
      const { event, gesture } = touch(200, 300);
      native.gestures?.onPanResponderGrant?.(event, gesture);
      native.gestures?.onPanResponderRelease?.(event, gesture);
    });

  it("aims input at the picture the view drew, not the newest received, and returns each receipt once", async () => {
    const { emit, decode, hostClient, render, send } = setup();
    render("synchronized");
    emit();
    expect(hostClient.browserFrames.claim).toHaveBeenCalledWith(sessionId, surfaceId, tokenA);
    expect(hostClient.acceptBrowserWatchFrame).not.toHaveBeenCalled();
    await decode();
    emit(surfaceId, { frameId: 2, geometryRevision: 8, watchToken: tokenB });
    expect(
      native.presented.map(({ bytes, metadata }) => ({ bytes: [...bytes], metadata })),
    ).toEqual([
      {
        bytes: [0xff, 0xd8, 0xff],
        metadata: {
          cornerRadius: 15,
          fence: `${surfaceId}:800:600:8:`,
          generation: native.generation,
          height: 600,
          regionHeight: 600,
          regionWidth: 800,
          upscale: true,
          width: 800,
        },
      },
    ]);
    tap();
    expect(send.mock.calls.map(([, command]) => command)).toEqual([
      expect.objectContaining({ action: "down", geometryRevision: 7 }),
      expect.objectContaining({ action: "up", geometryRevision: 7 }),
    ]);
    await decode();
    send.mockClear();
    tap();
    expect(send.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ geometryRevision: 8 }));
    render("synchronized", false);
    expect(vi.mocked(hostClient.acceptBrowserWatchFrame).mock.calls).toEqual([
      [sessionId, tokenA, surfaceId],
      [sessionId, tokenB, surfaceId],
    ]);
  });

  it("renders for a drawn picture, never for a delivery alone", async () => {
    const { decode, emit, render } = setup();
    render("synchronized");
    emit();
    await decode();
    const renders = native.renders;
    emit(surfaceId, { frameId: 2, watchToken: tokenB });
    emit(surfaceId, { frameId: 3, watchToken: tokenB });
    expect(native.presented).toHaveLength(2);
    expect(native.renders).toBe(renders);
    await decode();
    expect(native.renders).toBe(renders + 1);
  });

  it("clears pixels and input when the view drops them by itself", async () => {
    const { container, decode, emit, render } = setup();
    render("synchronized");
    emit();
    await decode();
    expect(container.querySelector("img")).not.toBeNull();
    act(() => native.cleared?.({ nativeEvent: { generation: native.generation } }));
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("Loading the page…");
    expect(
      native.gestures?.onStartShouldSetPanResponder?.(
        {} as GestureResponderEvent,
        {} as PanResponderGestureState,
      ),
    ).toBe(false);
  });

  it("draws its picture again when the view can show again, returning its receipt only once", async () => {
    const { container, decode, emit, hostClient, render } = setup();
    render("synchronized", true, { held: true });
    emit();
    await decode();
    // A screen over the page takes the view out of its window, which drops its pixels.
    render("synchronized", false, { held: true });
    act(() => native.cleared?.({ nativeEvent: { generation: native.generation } }));
    expect(container.querySelector("img")).toBeNull();
    render("synchronized", true, { held: true });
    expect(native.presented).toHaveLength(0);
    act(() => native.shown?.({ nativeEvent: { generation: native.generation } }));
    expect(native.presented.map(({ bytes }) => [...bytes])).toEqual([[0xff, 0xd8, 0xff]]);
    await decode();
    expect(container.querySelector("img")).not.toBeNull();
    // Showing again with the picture still drawn draws nothing more.
    act(() => native.shown?.({ nativeEvent: { generation: native.generation } }));
    expect(native.presented).toHaveLength(0);
    expect(hostClient.acceptBrowserWatchFrame).toHaveBeenCalledExactlyOnceWith(
      sessionId,
      tokenA,
      surfaceId,
    );
    expect(hostClient.browserFrames.claim).toHaveBeenCalledOnce();
  });

  // The review's note 10: the view says it can show again while the page is hidden; the page
  // shown later waits for a new delivery rather than drawing one it returned while hidden.
  it("waits for a new delivery after the view could show again while the page was hidden", async () => {
    const { decode, emit, render } = setup();
    render("synchronized");
    emit();
    await decode();
    // Hidden: not drawn, so a delivery is returned at once.
    render("synchronized", false);
    emit(surfaceId, { frameId: 2, watchToken: tokenB });
    act(() => native.shown?.({ nativeEvent: { generation: native.generation } }));
    render("synchronized");
    expect(native.presented).toHaveLength(0);
  });

  // A page opened while the app comes to the foreground, or before its view has its window:
  // the view drops the first picture, and a still page sends no other.
  it("offers a picture the view dropped again once the view can show it", async () => {
    native.presenter = "picture";
    const { container, decode, emit, render } = setup();
    render("synchronized");
    emit();
    await decode("dropped");
    expect(container.textContent).toContain("Loading the page…");
    act(() => native.shown?.({ nativeEvent: { generation: native.generation } }));
    expect(native.presented.map(({ bytes }) => [...bytes])).toEqual([[0xff, 0xd8, 0xff]]);
    await decode();
    expect(container.textContent).not.toContain("Loading the page…");
  });

  // A walk cannot see why a page stays on "Loading the page…": a development build says.
  it("traces every picture the view is offered and answers, and what a page waits for", async () => {
    const { setPictureTraceSink } = await import("./picture-trace.js");
    const lines: string[] = [];
    const previous = setPictureTraceSink((line) => lines.push(line));
    vi.useFakeTimers();
    try {
      native.presenter = "picture";
      const { container, decode, emit, render } = setup();
      render("synchronized");
      emit();
      await decode("dropped");
      expect(lines).toEqual([
        expect.stringMatching(
          /^\[opensteer-picture\] offered surface=\S+ picture=1 size=800x600 bytes=3 generation=\d+$/u,
        ),
        expect.stringMatching(
          /^\[opensteer-picture\] answered surface=\S+ picture=1 outcome=dropped$/u,
        ),
      ]);
      expect(container.textContent).toContain("Loading the page…");
      expect(container.textContent).not.toContain("development");
      await act(async () => vi.advanceTimersByTimeAsync(4000));
      expect(lines.at(-1)).toMatch(
        /^\[opensteer-picture\] waiting surface=\S+ feed=live the view dropped every picture so far \(1\)$/u,
      );
      expect(container.textContent).toContain(
        "Loading the page… (development: the view dropped every picture so far (1))",
      );
    } finally {
      setPictureTraceSink(previous);
    }
  });

  // Before Expo's component has its tag, a call by tag is refused before it reaches the view:
  // the walk must read that as a dropped picture, and the picture must still appear.
  it("counts a picture refused before its view has a tag as dropped, and offers it again", async () => {
    const { setPictureTraceSink } = await import("./picture-trace.js");
    const lines: string[] = [];
    const previous = setPictureTraceSink((line) => lines.push(line));
    vi.useFakeTimers();
    try {
      native.presenter = "picture";
      native.tagged = false;
      const { container, decode, emit, render } = setup();
      render("synchronized");
      emit();
      await act(async () => undefined);
      expect(native.presented).toHaveLength(0);
      expect(lines).toContainEqual(
        expect.stringMatching(
          /^\[opensteer-picture\] answered surface=\S+ picture=1 outcome=dropped reason=refused$/u,
        ),
      );
      await act(async () => vi.advanceTimersByTimeAsync(4000));
      expect(lines.at(-1)).toMatch(/the view dropped every picture so far \(1\)$/u);
      native.tagged = true;
      act(() => native.shown?.({ nativeEvent: { generation: native.generation } }));
      expect(native.presented.map(({ bytes }) => [...bytes])).toEqual([[0xff, 0xd8, 0xff]]);
      await decode();
      expect(container.textContent).not.toContain("Loading the page…");
    } finally {
      setPictureTraceSink(previous);
    }
  });

  it("says nothing of its pictures where it does not trace", async () => {
    const { setPictureTraceSink } = await import("./picture-trace.js");
    const previous = setPictureTraceSink(null);
    vi.useFakeTimers();
    try {
      native.presenter = "picture";
      const { container, decode, emit, render } = setup();
      render("synchronized");
      emit();
      await decode("dropped");
      await act(async () => vi.advanceTimersByTimeAsync(4000));
      expect(container.textContent).toContain("Loading the page…");
      expect(container.textContent).not.toContain("development");
    } finally {
      setPictureTraceSink(previous);
    }
  });

  // The walk's page that never painted: the view's clear came before the view existed, so the
  // view still stood at an older generation and said so when it joined its window.
  it("paints once a view that missed its clear can show, taking the generation with the picture", async () => {
    native.presenter = "picture";
    native.mounted = false;
    const { container, decode, emit, render } = setup();
    render("synchronized");
    emit();
    // No view to take it: the picture is dropped at once.
    await act(async () => undefined);
    expect(native.presented).toHaveLength(0);
    expect(container.textContent).toContain("Loading the page…");
    expect(native.generation).toBe(0);
    native.mounted = true;
    act(() => native.shown?.({ nativeEvent: { generation: native.generation } }));
    expect(native.presented).toHaveLength(1);
    // The picture carries the generation the page is at, which the view takes.
    expect(native.generation).toBe(native.presented[0]!.metadata.generation);
    await decode();
    expect(container.textContent).not.toContain("Loading the page…");
  });

  it("draws its picture again when the view drops it and can show again in one batch", async () => {
    const { container, decode, emit, render } = setup();
    render("synchronized", true, { held: true });
    emit();
    await decode();
    act(() => {
      native.cleared?.({ nativeEvent: { generation: native.generation } });
      native.shown?.({ nativeEvent: { generation: native.generation } });
    });
    expect(native.presented.map(({ bytes }) => [...bytes])).toEqual([[0xff, 0xd8, 0xff]]);
    await decode();
    expect(container.querySelector("img")).not.toBeNull();
  });

  it("does not restore a cleared picture when its presented promise arrives late", async () => {
    const { container, decode, emit, hostClient, render } = setup();
    render("synchronized");
    emit();
    act(() => native.cleared?.({ nativeEvent: { generation: native.generation } }));
    await decode();
    expect(container.querySelector("img")).toBeNull();
    expect(hostClient.acceptBrowserWatchFrame).toHaveBeenCalledExactlyOnceWith(
      sessionId,
      tokenA,
      surfaceId,
    );
    emit(surfaceId, { frameId: 2, watchToken: tokenB });
    await decode();
    expect(container.querySelector("img")).not.toBeNull();
  });

  it("returns a failed or abandoned picture's receipt once and never draws it late", async () => {
    const { container, decode, emit, hostClient, render } = setup();
    render("synchronized");
    emit();
    await decode("failed");
    expect(container.querySelector("img")).toBeNull();
    emit(surfaceId, { frameId: 2, watchToken: tokenB });
    const abandoned = native.presented[0];
    // Another tab comes in front before the view finishes: its picture is never drawn here.
    emit(BrowserSurfaceIdSchema.parse("srf_00000000-0000-4000-8000-000000000002"), {
      watchToken: "00000000-0000-4000-8000-00000000000c",
    });
    await act(async () => abandoned?.settle("presented"));
    expect(container.querySelector("img")).toBeNull();
    // Each delivery's receipt returns exactly once, whichever path settled it.
    expect(
      vi
        .mocked(hostClient.acceptBrowserWatchFrame)
        .mock.calls.map(([, token]) => token)
        .toSorted(),
    ).toEqual([tokenA, tokenB, "00000000-0000-4000-8000-00000000000c"]);
  });
});

describe.each(["image", "picture"] as const)("passive Run preview on %s", (presenter) => {
  it("restores only the returning tab's presented picture and forgets revoked unmounted tabs", async () => {
    native.presenter = presenter;
    const preview = setup(false);
    const b = BrowserSurfaceIdSchema.parse("srf_00000000-0000-4000-8000-000000000002");
    const render = (tabId = surfaceId) =>
      preview.render("synchronized", true, {
        preserveLastFrame: true,
        tabId,
        label: tabId === surfaceId ? "A" : "B",
      });
    render();
    preview.emit();
    await preview.decode();
    preview.gap();
    render(b);
    expect(preview.container.textContent).toContain("Loading the page");
    expect(preview.container.querySelector('img[alt="B"]')).toBeNull();
    preview.emit(b, { frameId: 2 }, new Uint8Array([0xff, 0xd8, 0x00]));
    await preview.decode();
    preview.gap();
    render();
    expect(preview.container.textContent).not.toContain("Loading the page");
    expect(preview.container.querySelector('img[alt="A"]')).not.toBeNull();
    expect(preview.container.querySelector('img[alt="A"]')!.getAttribute("src")).toBe(
      "data:image/jpeg;base64,/9j/",
    );
    render(b);
    expect(preview.container.querySelector('img[alt="B"]')!.getAttribute("src")).toBe(
      "data:image/jpeg;base64,/9gA",
    );
    expect(preview.watchRelease).toHaveBeenCalledTimes(3);
    preview.gap(true);
    render();
    expect(preview.container.querySelector('img[alt="A"]')).toBeNull();
    expect(preview.container.textContent).toContain("Loading the page");
  });

  it("holds the drawn frame across gaps, then clears on revocation, session changes and inactivity", async () => {
    native.presenter = presenter;
    const preview = setup(false);
    const render = (active = true, targetSession = sessionId) =>
      preview.render("synchronized", active, {
        preserveLastFrame: true,
        session: { ...session("synchronized"), id: targetSession },
      });
    render();
    preview.emit();
    await preview.decode();
    const picture = preview.container.querySelector('img[alt="A page, example.com"]');
    expect(picture).not.toBeNull();
    preview.gap();
    expect(preview.container.querySelector('img[alt="A page, example.com"]')).toBe(picture);
    preview.gap(true);
    expect(preview.container.querySelector('img[alt="A page, example.com"]')).toBeNull();
    preview.emit(surfaceId, { frameId: 2, watchToken: "00000000-0000-4000-8000-000000000002" });
    await preview.decode();
    expect(preview.container.querySelector('img[alt="A page, example.com"]')).not.toBeNull();
    preview.gap();
    render(true, "bsn_00000000-0000-4000-8000-000000000002");
    expect(preview.container.querySelector('img[alt="A page, example.com"]')).toBeNull();
    render(false);
    expect(preview.container.querySelector("img")).toBeNull();
    expect(preview.watchRelease).toHaveBeenCalledTimes(2);
  });
});

it("applies iOS link hover only for the current pointer and resets on leave and reconnect", async () => {
  vi.useFakeTimers();
  const cursor = new BrowserCursorStore();
  const { emit, decode, render, send } = setup(true, cursor);
  try {
    render("synchronized", true, { documentId: "doc" });
    emit();
    await decode();
    act(() =>
      native.pointer!.move!({
        nativeEvent: { pointerType: "mouse", buttons: 0, offsetX: 100, offsetY: 250 },
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    const command = send.mock.calls
      .map((call) => call[1])
      .findLast((command) => command.type === "input.pointer");
    if (command?.type !== "input.pointer" || command.cursorSequence === undefined)
      throw new Error("No hover point was sent");
    const hint = {
      type: "browser.cursor" as const,
      consumerToken: "00000000-0000-4000-8000-000000000001",
      surfaceId,
      cursorSequence: command.cursorSequence,
      documentId: "doc",
      geometryRevision: 7,
      captureRevision: 0,
      cursor: "pointer" as const,
    };
    act(() => cursor.receive(sessionId, hint));
    expect(native.pointer!.cursor).toBe("pointer");
    act(() => native.pointer!.leave!({ nativeEvent: { pointerType: "mouse", buttons: 0 } }));
    expect(
      send.mock.calls
        .map(([, command]) => command)
        .filter((command) => command.type === "input.pointer"),
    ).toEqual([command, { ...command, action: "leave", cursorSequence: undefined }]);
    expect(native.pointer!.cursor).toBe("auto");
    act(() => cursor.receive(sessionId, hint));
    expect(native.pointer!.cursor).toBe("auto");
    render("disconnected");
    expect(native.pointer!.cursor).toBe("auto");
  } finally {
    vi.useRealTimers();
  }
});

it("leaves iPad hover once, discards queued moves, and preserves held buttons and touches", async () => {
  vi.useFakeTimers();
  const { emit, decode, render, send } = setup(true, new BrowserCursorStore());
  render("synchronized");
  emit();
  await decode();
  const move = () =>
    native.pointer!.move!({
      nativeEvent: { pointerType: "mouse", buttons: 0, offsetX: 100, offsetY: 250 },
    });
  const leave = (buttons = 0) =>
    native.pointer!.leave!({ nativeEvent: { pointerType: "mouse", buttons } });
  const pointers = () =>
    send.mock.calls
      .map(([, command]) => command)
      .filter((command) => command.type === "input.pointer");
  send.mockClear();
  act(() => {
    move();
    leave();
    leave();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20);
  });
  expect(pointers()).toEqual([
    expect.objectContaining({ action: "leave", button: "none", surfaceId, geometryRevision: 7 }),
  ]);
  send.mockClear();
  act(() => {
    move();
    leave(1);
  });
  expect(pointers()).toEqual([]);
  act(() => {
    move();
    native.gestures?.onPanResponderStart?.(touch(200, 300).event, touch(200, 300).gesture);
    leave();
  });
  expect(pointers()).toEqual([]);
});

describe("mobile finger gestures", () => {
  beforeEach(() => vi.useFakeTimers());
  const grant = () =>
    void act(() =>
      native.gestures?.onPanResponderGrant?.(touch(200, 300).event, touch(200, 300).gesture),
    );
  const move = (dy: number) =>
    void act(() =>
      native.gestures?.onPanResponderMove?.(
        touch(200, 300 + dy, 0, dy).event,
        touch(200, 300 + dy, 0, dy).gesture,
      ),
    );
  const release = () =>
    void act(() =>
      native.gestures?.onPanResponderRelease?.(touch(200, 300).event, touch(200, 300).gesture),
    );
  async function ready() {
    const view = setup();
    view.render("synchronized");
    view.emit();
    await view.decode();
    return view;
  }
  it("consumes a long press as secondary click, never as a tap or wheel", async () => {
    const { send, onTap, container } = await ready();
    grant();
    expect(container.querySelector('[data-testid="browser-touch-contact"]')).not.toBeNull();
    expect(send).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(500);
    });
    move(-50);
    release();
    expect(container.querySelector('[data-testid="browser-touch-contact"]')).toBeNull();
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
  it.each([
    "new touch",
    "pinch",
    "navigation",
    "geometry",
    "background",
    "disconnect",
    "rejection",
    "termination",
    "unmount",
  ])("ends fling on %s", async (reason) => {
    const { send, render, dropFeed } = await ready();
    grant();
    act(() => {
      vi.advanceTimersByTime(16);
    });
    move(-20);
    act(() => {
      vi.advanceTimersByTime(16);
    });
    move(-40);
    release();
    act(() => {
      vi.advanceTimersByTime(16);
    });
    expect(send.mock.calls.at(-1)?.[1]).toMatchObject({ type: "input.wheel" });
    expect(send).toHaveBeenCalledTimes(3);
    if (reason === "new touch") grant();
    if (reason === "pinch")
      void act(() =>
        native.gestures?.onPanResponderStart?.(
          { nativeEvent: { touches: [{}, {}] } } as unknown as GestureResponderEvent,
          touch(0, 0).gesture,
        ),
      );
    if (reason === "navigation") render("synchronized", true, { inputEpoch: "next-document" });
    if (reason === "geometry") {
      native.layout.width = 350;
      render("synchronized");
    }
    if (reason === "background") render("synchronized", false);
    if (reason === "disconnect") render("connecting");
    if (reason === "rejection") dropFeed();
    if (reason === "termination")
      void act(() =>
        native.gestures?.onPanResponderTerminate?.(touch(200, 300).event, touch(200, 300).gesture),
      );
    if (reason === "unmount")
      act(() => {
        root?.unmount();
        root = null;
      });
    send.mockClear();
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(send.mock.calls.filter(([, command]) => command.type === "input.wheel")).toHaveLength(
      reason === "rejection" ? 1 : 0,
    );
  });
});

it("discards queued iPad hover when the stage moves without resizing", async () => {
  vi.useFakeTimers();
  const { emit, decode, render, send } = setup(true, new BrowserCursorStore());
  render("synchronized", true, { documentId: "doc" });
  emit();
  await decode();
  send.mockClear();
  act(() =>
    native.pointer!.move!({
      nativeEvent: { pointerType: "mouse", buttons: 0, offsetX: 100, offsetY: 250 },
    }),
  );
  native.layout.x = 10;
  render("synchronized", true, { documentId: "doc" });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20);
  });
  expect(send.mock.calls.map(([, command]) => command.type)).toEqual(["cursor.reset"]);
});

describe("a browser without a pool", () => {
  // Written against the commit before a Cloud Computer's browser could sleep; never rewritten.
  it("draws its page and its last picture exactly as before", async () => {
    const { container, decode, emit, render } = setup();
    render("synchronized");
    emit();
    await decode();
    const live = container.innerHTML;
    render("connecting");
    expect({ live, stale: container.innerHTML }).toMatchSnapshot();
    expect(native.announced).toEqual([]);
  });
});

describe("a Cloud Computer's browser waking", () => {
  const report = (listed: HostSnapshot, scene: Parameters<typeof mockBrowserPoolReport>[0]) => {
    const tab = listed.tabs.get(surfaceId as never);
    if (tab?.kind !== "page") throw new Error("Not a page tab");
    Object.assign(listed, {
      browserPools: [mockBrowserPoolReport(scene, tab.computer.computerId, surfaceId)],
    });
  };

  it("names a fresh start on the last picture at once, and says it aloud", async () => {
    const { container, decode, emit, listed, render } = setup();
    render("synchronized");
    emit();
    await decode();
    report(listed, "starting");
    render("connecting");
    expect(container.textContent).toContain("Last picture · Starting browser…");
    expect(native.announced).toEqual(["Last picture · Starting browser…"]);
  });

  it("keeps a waking picture as it was through the quiet moment", async () => {
    const { container, decode, emit, listed, render } = setup();
    render("synchronized");
    emit();
    await decode();
    report(listed, "waking");
    render("connecting");
    expect(container.textContent).toContain("Last picture");
    expect(container.textContent).not.toContain("Waking");
    expect(native.announced).toEqual([]);
  });

  it("says nothing without a picture until the wait is worth a word, then one line", () => {
    const { container, listed, render } = setup();
    report(listed, "waking");
    render("connecting");
    // Not the connection's own words: the browser is waking, and under a moment says nothing.
    expect(container.textContent).not.toContain("Connecting");
    expect(container.textContent).not.toContain("Waking");
    report(listed, "restarting");
    render("connecting");
    expect(container.textContent).toContain("Restarting browser…");
    expect(native.announced).toEqual(["Restarting browser…"]);
  });

  it("shows an awake Cloud Computer browser exactly like any other", async () => {
    const plain = setup();
    plain.render("synchronized");
    plain.emit();
    await plain.decode();
    plain.render("connecting");
    const before = plain.container.innerHTML;
    act(() => root?.unmount());
    const pooled = setup();
    report(pooled.listed, "awake");
    pooled.render("synchronized");
    pooled.emit();
    await pooled.decode();
    pooled.render("connecting");
    expect(pooled.container.innerHTML).toBe(before);
  });
});

/*
 * The phone walk's page that stayed on "Loading the page…" while the mock Home reported a
 * live picture: the mock Home's own feed, through the native picture view, as a phone opens it.
 */
describe("the mock Home's page through the native picture view", () => {
  it("asks the view to present the tab's picture, and shows it once presented", async () => {
    const { MockHostClient, mockConnectedAgents } = await import("@opensteer/client/mock");
    native.presenter = "picture";
    const host = new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("seeded") });
    try {
      host.mockAgentWork({ question: false });
      await host.load();
      const tabId = "mock-tab-1-0";
      // The mock's session summaries carry the surfaces they hold.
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
      await vi.waitFor(() => expect(native.presented.length).toBeGreaterThan(0));
      const first = native.presented[0]!;
      expect(first.metadata).toMatchObject({ height: 600, width: 960 });
      const generation = native.generation;
      await act(async () => first.settle("presented"));
      await vi.waitFor(() => expect(container.textContent).not.toContain("Loading the page"));
      // The mock world changes on: the page stays drawn, never cleared under it.
      const thread = host.getSnapshot().threads[0]!;
      const clears: number[] = [];
      for (let step = 0; step < 5; step += 1) {
        await act(async () => {
          await host.renameThread(thread.id, `Renamed ${step}`);
        });
        for (const { settle } of native.presented.splice(0))
          await act(async () => settle("presented"));
        clears.push(native.generation);
      }
      expect(new Set(clears)).toEqual(new Set([generation]));
      expect(container.textContent).not.toContain("Loading the page");
    } finally {
      host.dispose();
    }
  });
});

describe("hardware H.264 browser video surface", () => {
  function setupVideo(interactive = true) {
    native.presenter = "picture";
    native.videoCapable = true;
    let latest: BrowserFrameView | null = null;
    const storeListeners = new Set<() => void>();
    const videoListeners = new Set<(frame: BrowserFrameView) => void>();
    const requestKeyframe = vi.fn();
    const fallbackVideoToJpeg = vi.fn();
    const frames: BrowserFrameStore = {
      mode: interactive ? "control" : "watch",
      invalidationKey: () => 0,
      claim: vi.fn(),
      get: vi.fn(() => latest),
      subscribe: vi.fn((_sessionId, listener) => {
        storeListeners.add(listener);
        return () => storeListeners.delete(listener);
      }),
      subscribeVideo: vi.fn((_sessionId, _surfaceId, listener) => {
        videoListeners.add(listener);
        return () => videoListeners.delete(listener);
      }),
      requestKeyframe,
      fallbackVideoToJpeg,
    };
    const listed = {
      tabs: tabStoreFixture([tabFixture({ tabId: surfaceId, title: "A page" })]),
    } as unknown as HostSnapshot;
    const acceptBrowserWatchFrame = vi.fn();
    const retainBrowserViewer = vi.fn(() => vi.fn());
    const retainBrowserWatch = vi.fn(() => vi.fn());
    const hostClient: BrowserStreamProps["hostClient"] = {
      acceptBrowserWatchFrame,
      getSnapshot: () => listed,
      browserFrames: frames,
      browserWatchFrames: frames,
      retainBrowserViewer,
      retainBrowserWatch,
      sendBrowserCommand: vi.fn(),
      browserViewerState: () => ({ frame: latest, error: null, status: "live" as const }),
      browserWatchState: () => ({ frame: latest, error: null, status: "live" as const }),
      subscribeBrowserViewer: (_s, _t, listener) => {
        storeListeners.add(listener);
        return () => storeListeners.delete(listener);
      },
      subscribeBrowserWatch: (_s, _t, listener) => {
        storeListeners.add(listener);
        return () => storeListeners.delete(listener);
      },
    };
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const render = (active = true, overrides: Partial<BrowserStreamProps> = {}) =>
      act(() => {
        root!.render(
          <BrowserStream
            active={active}
            hostClient={hostClient}
            interactive={interactive}
            label="A page, example.com"
            session={session("synchronized")}
            tabId={surfaceId}
            {...overrides}
          />,
        );
      });
    const emitJpeg = (frameId: number, watchToken: string) => {
      const next: BrowserFrameView = {
        data: Uint8Array.from([0xff, 0xd8, 0xff, frameId]).buffer,
        header: {
          encoding: "jpeg",
          frameId,
          surfaceId,
          geometryRevision: 7,
          watchToken,
          viewportWidth: 800,
          viewportHeight: 600,
          rasterWidth: 800,
          rasterHeight: 600,
        },
      };
      latest = next;
      act(() => {
        for (const listener of Array.from(storeListeners)) listener();
      });
      return next;
    };
    const emitH264 = (
      frameId: number,
      watchToken: string,
      opts: { key?: boolean; generation?: number; seq?: number; pts?: number } = {},
    ) => {
      const next: BrowserFrameView = {
        data: Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x65, frameId]).buffer,
        header: {
          encoding: "h264",
          codec: "avc1.640033",
          key: opts.key ?? true,
          generation: opts.generation ?? 1,
          seq: opts.seq ?? 1,
          pts: opts.pts ?? frameId * 16_666,
          frameId,
          surfaceId,
          geometryRevision: 7,
          watchToken,
          viewportWidth: 800,
          viewportHeight: 600,
          rasterWidth: 800,
          rasterHeight: 600,
        },
      };
      latest = next;
      act(() => {
        for (const listener of Array.from(storeListeners)) listener();
        for (const listener of Array.from(videoListeners)) listener(next);
      });
      return next;
    };
    return {
      container,
      frames,
      render,
      emitJpeg,
      emitH264,
      acceptBrowserWatchFrame,
      retainBrowserViewer,
      retainBrowserWatch,
      requestKeyframe,
      fallbackVideoToJpeg,
    };
  }

  it("opts into video: true when binary supports PhoneBrowserVideo and decodes via view tag", async () => {
    const h = setupVideo(true);
    h.render(true);
    expect(h.retainBrowserViewer).toHaveBeenCalledWith(
      session("synchronized").id,
      surfaceId,
      expect.objectContaining({ video: true, frameWindow: true }),
    );
    h.emitH264(1, "tok-h264-1", { key: true, seq: 1 });
    expect(native.videoDecoded).toHaveLength(1);
    expect(native.presented).toHaveLength(0);
    expect(h.acceptBrowserWatchFrame).not.toHaveBeenCalled();

    await act(async () => {
      native.videoDecoded.shift()!.settle(true);
    });
    expect(h.acceptBrowserWatchFrame).toHaveBeenCalledTimes(1);
    expect(h.acceptBrowserWatchFrame).toHaveBeenCalledWith(
      session("synchronized").id,
      "tok-h264-1",
      surfaceId,
    );
    expect(h.container.querySelector("video")?.getAttribute("aria-label")).toBe(
      "A page, example.com",
    );
  });

  it("arbitrates JPEG stills and H.264 frames by unified frameId without letting stale JPEG win", async () => {
    const h = setupVideo(true);
    h.render(true);
    // Initial JPEG frameId 1 begins decoding slowly.
    h.emitJpeg(1, "tok-jpeg-1");
    expect(native.presented).toHaveLength(1);
    // H.264 frameId 2 arrives and completes first.
    h.emitH264(2, "tok-h264-2", { key: true, seq: 1 });
    await act(async () => {
      native.videoDecoded.shift()!.settle(true);
    });
    expect(h.container.querySelector("video")).not.toBeNull();
    expect(h.container.querySelector("img")).toBeNull();

    // Stale JPEG frameId 1 finishes later: H.264 frameId 2 stays visible!
    await act(async () => {
      native.presented.shift()!.settle("presented");
    });
    expect(h.container.querySelector("video")).not.toBeNull();
    expect(h.container.querySelector("img")).toBeNull();

    // Newer settle JPEG frameId 3 completes: JPEG takes over cleanly.
    h.emitJpeg(3, "tok-jpeg-3");
    await act(async () => {
      native.presented.shift()!.settle("presented");
    });
    expect(h.container.querySelector("img")?.getAttribute("alt")).toBe("A page, example.com");
    expect(h.container.querySelector("video")).toBeNull();
  });

  it("settles H.264 watch tokens immediately while held/inactive so Host ACK never stalls", async () => {
    const h = setupVideo(true);
    h.render(false, {
      held: false,
      session: { id: session("synchronized").id, state: "starting" },
    });
    // Render active=true but session not ready yet (visible=false)
    h.render(true, { session: { id: session("synchronized").id, state: "starting" } });
    h.emitH264(1, "tok-hidden-1", { key: true, seq: 1 });
    expect(native.videoDecoded).toHaveLength(0);
    expect(h.acceptBrowserWatchFrame).toHaveBeenCalledWith(
      session("synchronized").id,
      "tok-hidden-1",
      surfaceId,
    );
  });

  it("requests keyframe on foreground onShown and falls back to JPEG on 2 consecutive decode errors", async () => {
    const h = setupVideo(true);
    h.render(true);
    h.emitH264(1, "tok-1", { key: true, seq: 1 });
    const first = native.videoDecoded.shift()!;
    await act(async () => first.settle(true));
    const initialEpoch = first.metadata.epoch;

    // Foreground return asks for a fresh IDR.
    act(() => {
      native.videoHandlers?.onShown?.({ nativeEvent: { epoch: initialEpoch } });
    });
    expect(h.requestKeyframe).toHaveBeenCalledTimes(1);

    // 1st decode error: resets decoder to newer epoch & requests keyframe, no fallback yet.
    act(() => {
      native.videoHandlers?.onDecodeError?.({
        nativeEvent: { epoch: initialEpoch, reason: "corrupt-nal" },
      });
    });
    expect(h.requestKeyframe).toHaveBeenCalledTimes(2);
    expect(h.fallbackVideoToJpeg).not.toHaveBeenCalled();
    expect(native.videoResets.at(-1)?.epoch).toBe(initialEpoch + 1);

    // Recovery frame uses the bumped epoch and is accepted into the decoder input queue
    // (as Android MediaCodec does before async decode failure, or iOS before async layer failure).
    // Input acceptance or immediate enqueue MUST NOT erase consecutiveErrors before sustained output.
    h.emitH264(2, "tok-2", { key: true, generation: 2, seq: 1 });
    const recovery = native.videoDecoded.shift()!;
    expect(recovery.metadata.epoch).toBe(initialEpoch + 1);
    await act(async () => recovery.settle(true));
    act(() => {
      native.videoHandlers?.onFrameEnqueued?.({
        nativeEvent: { epoch: initialEpoch + 1, seq: 1, width: 800, height: 600 },
      });
    });

    // 2nd consecutive decode error still triggers sticky fallback to JPEG!
    act(() => {
      native.videoHandlers?.onDecodeError?.({
        nativeEvent: { epoch: initialEpoch + 1, reason: "decoder-failed" },
      });
    });
    expect(h.fallbackVideoToJpeg).toHaveBeenCalledTimes(1);
    expect(h.fallbackVideoToJpeg).toHaveBeenCalledWith(session("synchronized").id, surfaceId);
  });

  it("never stores H.264 frames in LastPicture cache, preserving the latest JPEG still", async () => {
    const h = setupVideo(false);
    h.render(true, { preserveLastFrame: true });
    // Present a JPEG still first.
    const jpeg = h.emitJpeg(1, "tok-jpeg-cache");
    await act(async () => {
      native.presented.shift()!.settle("presented");
    });
    expect(getBrowserLastPicture(h.frames, session("synchronized").id, surfaceId)?.frame).toBe(
      jpeg,
    );
    // Then present an H.264 frame: LastPicture must keep the JPEG still, never overwrite with H.264.
    h.emitH264(2, "tok-h264-nocache", { key: true, seq: 1 });
    await act(async () => {
      native.videoDecoded.shift()!.settle(true);
    });
    expect(getBrowserLastPicture(h.frames, session("synchronized").id, surfaceId)?.frame).toBe(
      jpeg,
    );
  });

  it("avoids re-rendering on consecutive same-geometry H.264 chunks and retries a rejected IDR after 750ms", async () => {
    vi.useFakeTimers();
    const h = setupVideo(true);
    h.render(true);
    h.emitH264(1, "tok-1", { key: true, seq: 1 });
    await act(async () => {
      native.videoDecoded.shift()!.settle(true);
    });
    const rendersAfterFirst = native.renders;
    // Consecutive same-geometry delta frames must NOT re-render the view tree!
    for (let i = 2; i <= 5; i += 1) {
      h.emitH264(i, `tok-${i}`, { key: false, seq: i });
      await act(async () => {
        native.videoDecoded.shift()!.settle(true);
      });
    }
    expect(native.renders).toBe(rendersAfterFirst);

    // A periodic JPEG still with an older frameId (frame 3) arriving while H.264 already
    // accepted frame 5 MUST NOT flash over live video!
    h.emitJpeg(3, "tok-stale-still-3");
    await act(async () => {
      native.presented.shift()!.settle("presented");
    });
    expect(h.container.querySelector("video")).not.toBeNull();
    expect(h.container.querySelector("img")).toBeNull();

    // If a delta drops (sets needsKeyframe) and the requested IDR is itself rejected,
    // bounded retries ask for another keyframe (max 2 retries), then stop looping.
    h.emitH264(6, "tok-6", { key: false, seq: 6 });
    await act(async () => {
      native.videoDecoded.shift()!.settle(false);
    });
    expect(h.requestKeyframe).toHaveBeenCalledTimes(1);

    h.emitH264(7, "tok-7", { key: true, generation: 2, seq: 1 });
    await act(async () => {
      native.videoDecoded.shift()!.settle(false);
    });
    expect(h.requestKeyframe).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(750);
    });
    expect(h.requestKeyframe).toHaveBeenCalledTimes(2);

    // 2nd rejected IDR schedules the 2nd and final retry at 1500 ms.
    h.emitH264(8, "tok-8", { key: true, generation: 3, seq: 1 });
    await act(async () => {
      native.videoDecoded.shift()!.settle(false);
    });
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(h.requestKeyframe).toHaveBeenCalledTimes(3);

    // 3rd rejected IDR hits the retry cap (no endless loop while offscreen/hidden).
    h.emitH264(9, "tok-9", { key: true, generation: 4, seq: 1 });
    await act(async () => {
      native.videoDecoded.shift()!.settle(false);
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(h.requestKeyframe).toHaveBeenCalledTimes(3);

    // Once native fires onCleared (view hidden), rejected frames do NOT request keyframes;
    // when onShown fires, recovery resets and requests a fresh IDR immediately.
    act(() => {
      native.videoHandlers?.onCleared?.({ nativeEvent: { epoch: 1 } });
    });
    h.emitH264(10, "tok-10", { key: true, generation: 5, seq: 1 });
    await act(async () => {
      native.videoDecoded.shift()!.settle(false);
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(h.requestKeyframe).toHaveBeenCalledTimes(3);
    act(() => {
      native.videoHandlers?.onShown?.({ nativeEvent: { epoch: 1 } });
    });
    expect(h.requestKeyframe).toHaveBeenCalledTimes(4);
  });

  it("uses unified PhoneMediaSurface (/v1/media), passes picture:false on Control WS, forwards captureRevision on input, and blocks taps when stale", async () => {
    native.mediaPlane = true;
    const h = setup(true);
    const retainSpy = vi.spyOn(h.hostClient, "retainBrowserViewer");
    registerMobileMediaHost(h.hostClient, {
      origin: "https://host.example.test",
      authorization: {
        cached: () => "Bearer tok-media-1",
        current: async () => "Bearer tok-media-1",
      } as never,
    });
    const onPageSize = vi.fn();
    const onPresentedGeometry = vi.fn();

    h.render("synchronized", true, { onPageSize, onPresentedGeometry });
    await act(async () => {
      await Promise.resolve();
    });

    expect(h.container.querySelector('[data-testid="phone-media-surface"]')).not.toBeNull();
    expect(native.mediaSurfaceProps?.endpointUrl).toBe("wss://host.example.test/v1/media");
    expect(native.mediaSurfaceProps?.authHeader).toBe("Bearer tok-media-1");
    expect(retainSpy).toHaveBeenCalledWith(
      session("synchronized").id,
      surfaceId,
      expect.objectContaining({ picture: false, selected: true }),
    );

    // Native surface reports live H.264 frame with exact captureRevision=4, geometryRevision=9.
    act(() => {
      native.mediaSurfaceProps?.onMediaState?.({
        nativeEvent: {
          status: "live",
          hasLiveFrame: true,
          stale: false,
          codec: 1,
          epoch: 65537,
          configEpoch: 65537,
          geometryRevision: 9,
          captureRevision: 4,
          viewportWidth: 800,
          viewportHeight: 600,
          captureWidth: 1600,
          captureHeight: 1200,
          cropWidth: 800,
          cropHeight: 600,
        },
      });
    });

    expect(onPageSize).toHaveBeenCalledWith({ width: 800, height: 600 });
    expect(onPresentedGeometry).toHaveBeenCalledWith(9);
    expect(native.gestures?.onStartShouldSetPanResponder?.({} as never, {} as never)).toBe(true);

    // Native surface reports stale (reconnecting): PanResponder MUST refuse taps!
    act(() => {
      native.mediaSurfaceProps?.onMediaState?.({
        nativeEvent: {
          status: "connecting",
          hasLiveFrame: true,
          stale: true,
          codec: 1,
          epoch: 65537,
          configEpoch: 65537,
          geometryRevision: 9,
          captureRevision: 4,
          viewportWidth: 800,
          viewportHeight: 600,
          captureWidth: 1600,
          captureHeight: 1200,
          cropWidth: 800,
          cropHeight: 600,
        },
      });
    });
    expect(native.gestures?.onStartShouldSetPanResponder?.({} as never, {} as never)).toBe(false);

    // Hard update-required surfaces a clear update message.
    act(() => {
      native.mediaSurfaceProps?.onMediaState?.({
        nativeEvent: {
          status: "update-required",
          reason: "Update Opensteer to view this browser tab.",
          hasLiveFrame: false,
          stale: false,
        },
      });
    });
    expect(h.container.textContent).toContain("Update Opensteer to view this browser tab.");
  });

  it("P0-2, P1-3, P1-7: waits for initial auth token, refreshes on auth-expired, and matches crop/upscale parity", async () => {
    native.mediaPlane = true;
    const h = setup(true);
    const retainSpy = vi.spyOn(h.hostClient, "retainBrowserViewer");
    let tokenCount = 0;
    let resolveFirst!: (token: string) => void;
    const firstPromise = new Promise<string>((resolve) => {
      resolveFirst = resolve;
    });
    registerMobileMediaHost(h.hostClient, {
      origin: "https://host.example.test",
      authorization: {
        cached: () => null,
        current: async () => {
          tokenCount += 1;
          if (tokenCount === 1) return firstPromise;
          return `Bearer tok-refreshed-${tokenCount}`;
        },
      },
    });

    h.render("synchronized", true);

    // P1-7: Before initial token resolves, PhoneMediaSurface does NOT mount with empty authHeader,
    // yet retainBrowserViewer ALREADY holds picture: false so it never flaps to legacy JPEG!
    expect(h.container.querySelector('[data-testid="phone-media-surface"]')).toBeNull();
    expect(retainSpy).toHaveBeenCalledWith(
      session("synchronized").id,
      surfaceId,
      expect.objectContaining({ picture: false, selected: true }),
    );

    await act(async () => {
      resolveFirst("Bearer tok-initial");
      await Promise.resolve();
    });
    expect(native.mediaSurfaceProps?.authHeader).toBe("Bearer tok-initial");

    // P1-3: Uncropped frame (no cropWidth/cropHeight) sets upscale=true; cropped frame sets upscale=false.
    act(() => {
      native.mediaSurfaceProps?.onMediaState?.({
        nativeEvent: {
          status: "live",
          hasLiveFrame: true,
          stale: false,
          codec: 1,
          epoch: 65537,
          configEpoch: 65537,
          geometryRevision: 3,
          viewportWidth: 800,
          viewportHeight: 600,
          captureWidth: 1600,
          captureHeight: 1200,
        },
      });
    });
    expect(native.mediaSurfaceProps?.upscale).toBe(true);

    act(() => {
      native.mediaSurfaceProps?.onMediaState?.({
        nativeEvent: {
          status: "live",
          hasLiveFrame: true,
          stale: false,
          codec: 1,
          epoch: 65537,
          configEpoch: 65537,
          geometryRevision: 3,
          captureRevision: 7,
          viewportWidth: 800,
          viewportHeight: 600,
          captureWidth: 1600,
          captureHeight: 1200,
          cropWidth: 640,
          cropHeight: 480,
        },
      });
    });
    expect(native.mediaSurfaceProps?.upscale).toBe(false);

    // P0-2: auth-expired triggers reactive authorization.current() refresh and passes new authHeader!
    await act(async () => {
      native.mediaSurfaceProps?.onMediaState?.({
        nativeEvent: {
          status: "auth-expired",
          reason: "Media authorization expired",
          hasLiveFrame: true,
          stale: true,
        },
      });
      await Promise.resolve();
    });
    expect(native.mediaSurfaceProps?.authHeader).toBe("Bearer tok-refreshed-2");
  });

  it("P0-3: falls back cleanly to legacy retain when Host lacks browser-media-v1 or Runner answers media-plane-unsupported", async () => {
    native.mediaPlane = true;
    const h = setup(true);
    // Simulate older Host without browser-media-v1 capability:
    (
      h.hostClient.getSnapshot() as unknown as { browserMediaAvailable: boolean }
    ).browserMediaAvailable = false;
    const retainSpy = vi.spyOn(h.hostClient, "retainBrowserViewer");
    registerMobileMediaHost(h.hostClient, {
      origin: "https://host.example.test",
      authorization: {
        cached: () => "Bearer tok-legacy",
        current: async () => "Bearer tok-legacy",
      } as never,
    });

    h.render("synchronized", true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(h.container.querySelector('[data-testid="phone-media-surface"]')).toBeNull();
    expect(retainSpy).toHaveBeenCalledWith(
      session("synchronized").id,
      surfaceId,
      expect.not.objectContaining({ picture: false }),
    );

    // Now simulate new Host + older Runner that rejects /v1/media with media-plane-unsupported:
    const h2 = setup(true);
    const retainSpy2 = vi.spyOn(h2.hostClient, "retainBrowserViewer");
    registerMobileMediaHost(h2.hostClient, {
      origin: "https://host.example.test",
      authorization: {
        cached: () => "Bearer tok-mixed",
        current: async () => "Bearer tok-mixed",
      } as never,
    });
    h2.render("synchronized", true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(h2.container.querySelector('[data-testid="phone-media-surface"]')).not.toBeNull();

    act(() => {
      native.mediaSurfaceProps?.onMediaState?.({
        nativeEvent: {
          status: "unavailable",
          reason: "media-plane-unsupported",
          hasLiveFrame: false,
          stale: false,
        },
      });
    });
    expect(h2.container.querySelector('[data-testid="phone-media-surface"]')).toBeNull();
    expect(retainSpy2.mock.calls.at(-1)?.[2]).not.toMatchObject({ picture: false });
  });

  it("does not overwrite a valid cached preview with empty-byte metadata frames from native /v1/media JPEG streams", async () => {
    native.mediaPlane = true;
    const h = setup(true);
    const synced = session("synchronized");
    registerMobileMediaHost(h.hostClient, {
      origin: "https://host.example.test",
      authorization: {
        cached: () => "Bearer tok-jpeg-preview",
        current: async () => "Bearer tok-jpeg-preview",
      } as never,
    });

    // Seed a valid cached JPEG preview before the native /v1/media surface reports a live JPEG frame.
    const validPreview: BrowserFrameView = {
      data: new Uint8Array([0xff, 0xd8, 0xaa, 0xff, 0xd9]),
      header: {
        encoding: "jpeg",
        frameId: 1,
        geometryRevision: 1,
        rasterWidth: 640,
        rasterHeight: 400,
        surfaceId,
        viewportWidth: 800,
        viewportHeight: 600,
      },
    };
    rememberBrowserLastPicture(h.hostClient.browserFrames, synced.id, surfaceId, validPreview);
    expect(getBrowserLastPicture(h.hostClient.browserFrames, synced.id, surfaceId)?.frame).toBe(
      validPreview,
    );

    h.render("synchronized", true, { preserveLastFrame: true });
    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      native.mediaSurfaceProps?.onMediaState?.({
        nativeEvent: {
          status: "live",
          hasLiveFrame: true,
          stale: false,
          codec: 2, // JPEG on native /v1/media (zero bytes cross JS bridge)
          epoch: 65537,
          configEpoch: 65537,
          geometryRevision: 1,
          viewportWidth: 800,
          viewportHeight: 600,
          captureWidth: 640,
          captureHeight: 400,
        },
      });
    });

    // Cached preview remains the valid JPEG image, never replaced by an empty-byte buffer.
    const cached = getBrowserLastPicture(h.hostClient.browserFrames, synced.id, surfaceId);
    expect(cached?.frame).toBe(validPreview);
    expect(cached?.frame.data.byteLength).toBe(validPreview.data.byteLength);

    // Unmounting an interactive surface also skips saving metadata-only empty buffers.
    h.render("synchronized", true, { preserveLastFrame: false });
    act(() => {
      native.mediaSurfaceProps?.onMediaState?.({
        nativeEvent: {
          status: "live",
          hasLiveFrame: true,
          stale: false,
          codec: 2,
          epoch: 65537,
          configEpoch: 65537,
          geometryRevision: 2,
          viewportWidth: 800,
          viewportHeight: 600,
          captureWidth: 640,
          captureHeight: 400,
        },
      });
    });
    act(() => root?.unmount());
    root = null;
    const afterLeave = getBrowserLastPicture(h.hostClient.browserFrames, synced.id, surfaceId);
    expect(afterLeave?.frame).toBe(validPreview);
  });
});
