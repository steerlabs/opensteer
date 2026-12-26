import { DeviceIdSchema } from "@opensteer/core";
// @vitest-environment happy-dom
import { act, useEffect, useRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { encodeDisplayViewerFrame } from "@opensteer/protocol";
import { HostClientRequestError, PlaceActivityStore } from "@opensteer/client/host";
import { mockDeviceMachine } from "@opensteer/client/mock";
import type { MachineSummary, TabViewer } from "@opensteer/protocol";
import { tabFixture, tabStoreFixture } from "@opensteer/client/test-support";
import { createId, TabIdSchema } from "@opensteer/core";
import { useHostSelector } from "@opensteer/client/react";
import type {
  ComputerViewRemovedListener,
  HostClient,
  HostSnapshot,
  WebSocketClient,
} from "@opensteer/client/host";
import { sharedDisplayStreams, type DisplaySnapshot } from "@opensteer/client/integrations";
import type { EditingProxyEvent } from "@opensteer/client/editing";
import { useTabViewer } from "../tabs/use-tab-viewer.js";
import type { MediaSubscribeTarget } from "@opensteer/media";
import type { NativeMediaStatePayload } from "./phone-display-native.js";
import { registerMobileMediaHost } from "../browser/media-host-registry.js";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const state = vi.hoisted(() => ({
  closed: vi.fn(),
  reopen: vi.fn(),
  dispatch: vi.fn(),
  os: "android",
  mediaTarget: null as MediaSubscribeTarget | null,
  reportMedia: null as null | ((payload: NativeMediaStatePayload) => void),
  needsKeyframe: null as
    null | ((event: { nativeEvent: { epoch: string; pictureGone?: boolean } }) => void),
  binaryVersion: 1,
  retentionSupported: true,
  geometry: "side:display@0",
  epoch: "",
  /** Whether the native view exists yet: a call by its tag before then reaches nothing. */
  mounted: true,
  /** Whether Expo's component has the view's tag yet: before, the adapter refuses the call. */
  tagged: true,
  pixels: false,
  resets: [] as { epoch: string; keepPicture: boolean }[],
  ready: null as
    null | ((event: { nativeEvent: { epoch: string; width: number; height: number } }) => void),
  touch: null as null | Record<
    string,
    (event: {
      nativeEvent: { locationX: number; locationY: number; timestamp: number; touches: unknown[] };
    }) => void
  >,
  layout: null as
    null | ((event: { nativeEvent: { layout: { width: number; height: number } } }) => void),
  viewerLayout: null as
    null | ((event: { nativeEvent: { layout: { width: number; height: number } } }) => void),
  proxy: null as null | { onEvent(event: EditingProxyEvent): unknown; context: unknown },
  copy: vi.fn(async () => true),
  appState: null as null | ((value: string) => void),
  /** Frames the native decoder received, as bytes or as base64 for an older binary. */
  decoded: [] as { epoch: string; bytes?: number[]; data?: string }[],
  decodeResult: null as null | (() => Promise<boolean>),
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
  metrics: null as import("../../modules/native-layout/index.js").NativeLayoutMetrics | null,
  keyboardUp: false,
}));
vi.mock("../ui/pane.js", () => ({
  InsetView: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  useContentInsets: () => state.insets,
  usePaneClearance: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
  usePaneGeometry: () => state.geometry,
}));
vi.mock("../ui/native-layout.js", async (load) => ({
  ...(await load<typeof import("../ui/native-layout.js")>()),
  useDuoBottomBarInset: () => state.metrics?.bottomBarInset ?? null,
  useNativeLayoutMetrics: () => state.metrics,
}));
vi.mock("../ui/keyboard.js", async (load) => ({
  ...(await load<typeof import("../ui/keyboard.js")>()),
  useKeyboardVisible: () => state.keyboardUp,
}));
vi.mock("react-native", () => ({
  I18nManager: { isRTL: false },
  Platform: {
    get OS() {
      return state.os;
    },
  },
  PixelRatio: { get: () => 1 },
  useWindowDimensions: () => ({ fontScale: 1, height: 844, scale: 1, width: 390 }),
  AppState: {
    currentState: "active",
    addEventListener: (_: string, callback: (v: string) => void) => {
      state.appState = callback;
      return {
        remove() {
          state.appState = null;
        },
      };
    },
  },
  StyleSheet: { create: (v: unknown) => v, absoluteFill: {}, hairlineWidth: 1 },
  ActivityIndicator: () => null,
  View: (props: {
    children?: ReactNode;
    testID?: string;
    pointerEvents?: string;
    onLayout?: typeof state.layout;
    onTouchStart?: unknown;
  }) => {
    if (props.testID === "display-input") {
      state.touch = props as typeof state.touch;
      state.layout = props.onLayout ?? null;
    }
    if (props.testID === "display-viewer") state.viewerLayout = props.onLayout ?? null;
    return (
      <div data-testid={props.testID} data-pointer-events={props.pointerEvents}>
        {props.children}
      </div>
    );
  },
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    disabled,
  }: {
    children: ReactNode;
    onPress(): void;
    accessibilityLabel?: string;
    disabled?: boolean;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress} disabled={disabled}>
      {children}
    </button>
  ),
}));
vi.mock("expo", async () => {
  const React = await import("react");
  // Not view-functions.js, which imports this module.
  const { ViewNotMountedError } = await import("../platform/view-not-mounted.js");
  return {
    requireOptionalNativeModule: (name: string) =>
      name === "PhoneDisplay" ? { binaryPresentationVersion: state.binaryVersion } : null,
    requireNativeView: (_module: string, name?: string) =>
      name === "PhoneMediaSurface"
        ? (props: {
            readonly target: MediaSubscribeTarget;
            readonly style?: readonly ({ opacity?: number } | boolean)[];
            readonly onMediaState: (event: { nativeEvent: NativeMediaStatePayload }) => void;
          }) => {
            const [picture, setPicture] = React.useState(false);
            state.mediaTarget = props.target;
            state.reportMedia = (nativeEvent) => {
              setPicture(nativeEvent.hasPicture && nativeEvent.phase !== "protected");
              props.onMediaState({ nativeEvent });
            };
            const hidden = props.style?.some(
              (style) => typeof style === "object" && style.opacity === 0,
            );
            return <div data-native-media data-picture={picture && !hidden} />;
          }
        : React.forwardRef(
            (
              props: { onReady: typeof state.ready; onNeedsKeyframe: typeof state.needsKeyframe },
              ref,
            ) => {
              state.ready = props.onReady;
              state.needsKeyframe = props.onNeedsKeyframe;
              React.useImperativeHandle(
                ref,
                () => ({
                  // As resetForView answers: no view yet, nothing reset, and no refusal.
                  reset: async (epoch: string) => {
                    // As viewFunctionsOf answers on iOS before Expo's component has the view's tag.
                    if (!state.tagged) throw new ViewNotMountedError();
                    if (!state.mounted) return;
                    state.epoch = epoch;
                    state.pixels = false;
                    state.resets.push({ epoch, keepPicture: false });
                  },
                  ...(state.retentionSupported
                    ? {
                        resetKeepingPicture: async (epoch: string) => {
                          if (!state.tagged) throw new ViewNotMountedError();
                          if (!state.mounted) return;
                          state.epoch = epoch;
                          state.resets.push({ epoch, keepPicture: true });
                        },
                      }
                    : {}),
                  decode: async (frame: { epoch: string; data: string }) => {
                    if (state.epoch !== frame.epoch) return false;
                    state.decoded.push({ epoch: frame.epoch, data: frame.data });
                    return state.decodeResult ? state.decodeResult() : true;
                  },
                  decodeBytes: async (bytes: Uint8Array, metadata: { epoch: string }) => {
                    if (state.epoch !== metadata.epoch) return false;
                    state.decoded.push({ epoch: metadata.epoch, bytes: [...bytes] });
                    return state.decodeResult ? state.decodeResult() : true;
                  },
                }),
                // Expo's component instance, the same object for the view's life.
                [],
              );
              return <div data-native-display />;
            },
          ),
  };
});
vi.mock("expo-clipboard", () => ({
  setStringAsync: state.copy,
  StringFormat: { PLAIN_TEXT: "plain", HTML: "html" },
}));
vi.mock("../../modules/remote-text-input/src/remote-text-input.js", () => ({
  RemoteTextInput: (props: NonNullable<typeof state.proxy>) => {
    state.proxy = props;
    useEffect(
      () => () => {
        state.proxy = null;
      },
      [],
    );
    return <div />;
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ height: 844, width: 390, x: 0, y: 0 }),
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    dispatch: state.dispatch,
    goBack: () => undefined,
    isFocused: () => true,
    setOptions: () => undefined,
  }),
  useNavigationState: (select: (state: object) => unknown) =>
    select({ index: 0, routes: [{ name: "Thread" }] }),
  useRoute: () => ({ key: "display" }),
  StackActions: { replace: (name: string, params: unknown) => ({ name, params }) },
  useIsFocused: () => true,
}));
vi.mock("../sidebar/sidebar-context.js", () => ({
  useSidebarControl: () => null,
  useSidebarDocked: () => false,
  useSidebarVisible: () => false,
}));
vi.mock(
  "../browser/toolbar.js",
  async () => (await import("../../test-support/native-chrome.js")).toolbar,
);
vi.mock("../ui/glass.js", async () => (await import("../../test-support/native-chrome.js")).glass);
vi.mock(
  "react-native-gesture-handler",
  async () => (await import("../../test-support/native-chrome.js")).gestureHandler,
);
vi.mock(
  "react-native-worklets",
  async () => (await import("../../test-support/native-chrome.js")).worklets,
);

vi.mock("../voice/controls.js", () => ({ VoiceDock: () => null }));
vi.mock("../voice/use-voice-value.js", () => ({ useVoiceValue: () => false }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/task-mark.js", () => ({ TaskMark: () => null }));
// A connected agent's mark draws its provider's logo, which this journey never reads.
vi.mock("../screens/external-agent-mark.js", () => ({ ExternalAgentMark: () => null }));
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/native-chrome.js")).reanimated,
);
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  SecondaryButton: ({
    label,
    accessibilityLabel,
    onPress,
  }: {
    label: string;
    accessibilityLabel?: string;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>
      {label}
    </button>
  ),
}));
import { PlaceBarProvider } from "../browser/place-bar.js";
import { ComputerDisplay, ComputerOwnerView, decodeDisplayFrame } from "./phone-display.js";
class Socket implements WebSocketClient {
  readyState = 0;
  binaryType: "arraybuffer" | "blob" = "arraybuffer";
  sent: Record<string, unknown>[] = [];
  listeners = new Map<string, ((event: never) => void)[]>();
  addEventListener(type: string, fn: (event: never) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  emit(type: string, event: unknown) {
    for (const fn of this.listeners.get(type) ?? []) (fn as (event: unknown) => void)(event);
  }
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
    if (typeof data === "string") this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  json(data: unknown) {
    this.emit("message", { data: JSON.stringify(data) });
  }
}
const sessionId = "cus_11111111-1111-4111-8111-111111111111";
const context = {
  contextId: "00000000-0000-4000-8000-000000000001",
  field: { kind: "text", multiline: true, sensitive: false },
  caret: { x: 0.4, y: 0.5, height: 0.02 },
} as const;
let root: Root | null = null;
let socket: Socket;
let container: HTMLDivElement;
const evidence: unknown[] = [];
afterEach(async () => {
  evidence.push({ case: expect.getState().currentTestName, messages: socket?.sent });
  const dir = process.env.OPENSTEER_MOBILE_EDITING_EVIDENCE_DIR ?? "/tmp/opensteer-mobile-editing";
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/display-journey.json`, JSON.stringify(evidence, null, 2));
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  vi.restoreAllMocks();
  state.copy.mockClear();
  state.geometry = "side:display@0";
  state.proxy = null;
  state.decoded = [];
  state.epoch = "";
  state.mounted = true;
  state.tagged = true;
  state.pixels = false;
  state.resets = [];
  state.decodeResult = null;
  state.binaryVersion = 1;
  state.retentionSupported = true;
  state.mediaTarget = null;
  state.reportMedia = null;
  state.insets = { bottom: 0, left: 0, right: 0, top: 0 };
  state.metrics = null;
  state.keyboardUp = false;
});
/** iPhone Duo's cover screen, the system's own bar standing in a column at its right. */
function onDuoCover() {
  state.insets = { bottom: 20, left: 0, right: 84, top: 0 };
  state.metrics = {
    bottomBarInset: 14,
    hasHinge: true,
    height: 678,
    horizontalSizeClass: "compact",
    reservedRegions: [],
    safeArea: state.insets,
    verticalBarEdge: "right",
    verticalBarInset: 24,
    width: 466,
  };
}
async function setup(
  phone = true,
  os = "android",
  owner = false,
  interactive = true,
  screen: "display" | "task" | "owner" | "live" | "reconnect" = "display",
) {
  state.os = os;
  socket = new Socket();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const runId = createId("run"),
    threadId = createId("thread");
  const liveMachine = DeviceIdSchema.parse(createId("runner"));
  const machineId = screen === "live" || screen === "reconnect" ? liveMachine : "machine";
  const phoneTab = tabFixture({
    tabId: TabIdSchema.parse("tab_phone"),
    kind: "phone",
    title: "Phone",
    computer: { computerId: liveMachine, name: "Phone" },
  });
  const machine = {
    id: machineId,
    status: "online",
    // The viewer offers only the navigation and power the Host advertises for a phone.
    kind: phone ? "agent-phone" : "personal",
    allowedModules: ["integrations"],
    computerUse: {
      displayStreamSupported: true,
      ownerViews: owner
        ? [
            {
              viewId: "owner-view",
              generation: 1,
              state: "ready",
              target: phone
                ? { kind: "phone", display: "main" }
                : {
                    kind: "app",
                    app: { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null },
                  },
              expiresAt: "2099-01-01T00:00:00.000Z",
            },
          ]
        : [],
      state: "ready",
      sessions: [
        {
          sessionId,
          runId,
          owner: { kind: "task", threadId },
          display: phone,
          apps: [{ bundleId: "com.apple.Notes", displayName: "Notes", teamId: null }],
        },
      ],
    },
  } as MachineSummary;
  let snapshot = {
    tabs: tabStoreFixture(screen === "live" ? [phoneTab] : []),
    connection: "connected",
    session: "authenticated",
    user: { id: "person" },
    deploymentId: "deployment",
    browserPlacements: [],
    browserProfiles: [],
    browserSessions: [],
    machines: [phone && screen === "owner" ? mockDeviceMachine(machine) : machine],
  };
  const connect = vi.fn((_source: unknown, _options?: unknown) => socket);
  const listeners = new Set<() => void>();
  const removals = new Set<ComputerViewRemovedListener>();
  const ownedView = snapshot.machines[0]!.computerUse!.ownerViews?.[0];
  const move = (patch: Partial<HostSnapshot>) => {
    snapshot = { ...snapshot, ...patch } as typeof snapshot;
    listeners.forEach((listener) => listener());
  };
  const activity = new PlaceActivityStore();
  const client = {
    placeActivity: activity.get,
    subscribePlaceActivity: activity.subscribe,
    getSnapshot: () => snapshot,
    tabViewer: () => null,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeLifecycle: () => () => undefined,
    subscribeComputerViewRemoved: (listener: ComputerViewRemovedListener) => {
      removals.add(listener);
      return () => removals.delete(listener);
    },
    connectComputerDisplay: connect,
    retainComputerView: () => ({ release: () => undefined }),
    listApprovedComputerApps: vi.fn(async () => [
      {
        machineId: "machine",
        target: phone
          ? { kind: "phone", display: "main" }
          : {
              kind: "app",
              app: { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null },
            },
      },
    ]),
    activateTab: vi.fn(
      async (_tabId: unknown, options?: { readonly signal?: AbortSignal }): Promise<TabViewer> => {
        if (screen !== "reconnect" || !ownedView)
          throw new Error("Only the tab's screen opens its view again.");
        if (!options?.signal) return { kind: "window", view: ownedView };
        if (snapshot.machines[0]?.status === "offline")
          throw new HostClientRequestError({
            code: "conflict",
            reason: "computer-view-unavailable",
            status: 409,
            message: "This computer is offline.",
          });
        const view = { ...ownedView, generation: 2 };
        socket = new Socket();
        move({
          machines: [
            {
              ...snapshot.machines[0]!,
              computerUse: { ...machine.computerUse!, ownerViews: [view] },
            },
          ],
        });
        return { kind: "window", view };
      },
    ),
  } as unknown as HostClient;
  if (!phone)
    registerMobileMediaHost(client, {
      origin: "https://home.example",
      authorization: { cached: () => "Bearer test", current: async () => "Bearer test" },
    });
  const pool = sharedDisplayStreams(client);
  const retain = pool.retain.bind(pool);
  const power = vi.fn(() => true);
  let override: Partial<DisplaySnapshot> = {};
  vi.spyOn(pool, "retain").mockImplementation((target) => {
    const lease = retain(target);
    return {
      ...lease,
      getSnapshot: () => {
        const value = lease.getSnapshot();
        return Object.keys(override).length
          ? cachedBase === value && cachedOverride === override
            ? cached!
            : ((cachedBase = value),
              (cachedOverride = override),
              (cached = { ...value, ...override }))
          : value;
      },
      power,
    };
  });
  let cachedBase: DisplaySnapshot | null = null;
  let cachedOverride: Partial<DisplaySnapshot> | null = null;
  let cached: DisplaySnapshot | null = null;
  const setDisplay = (next: Partial<DisplaySnapshot>) => {
    override = next;
    socket.json({
      type: "display.state",
      state: "live",
      generation: 1,
      width: 200,
      height: 400,
      sharedInput: 1,
      editingVersion: 1,
    });
  };
  function ReopeningWindow({ active }: { active: boolean }) {
    const intent = useRef(phoneTab.tabId as typeof phoneTab.tabId | null);
    const available = useHostSelector(
      client,
      (snapshot) => snapshot.machines[0]?.status === "online",
    );
    const {
      state: answer,
      reconnect,
      retry,
    } = useTabViewer(client, phoneTab.tabId, active, intent, available);
    if (answer.status !== "ready" || answer.viewer.kind !== "window") return null;
    const { view } = answer.viewer;
    return (
      <ComputerOwnerView
        presence={{ interactive: active, shown: active }}
        hostClient={client}
        appKey="com.apple.notes"
        machineId={machineId}
        key={view.generation}
        viewId={view.viewId}
        generation={view.generation}
        onTyping={noop}
        onReopen={retry}
        reconnect={reconnect}
        tabId={phoneTab.tabId}
      />
    );
  }
  const render = async (active = true, underSheet = false) =>
    act(async () =>
      root!.render(
        screen === "live" ? (
          <ComputerDisplay
            active={active}
            hostClient={client}
            label="Phone"
            machineId={machineId}
            phone
            preserveLastFrame
            source={{ kind: "task-session", sessionId }}
          />
        ) : screen === "reconnect" ? (
          <ReopeningWindow active={active} />
        ) : screen === "task" ? (
          // A task's own session, as its live place shows it.
          <ComputerDisplay
            bar={{
              title: phone ? "Phone" : "Notes",
              detail: null,
              menu: [],
              onTyping: noop,
              tabId: phoneTab.tabId,
            }}
            active={active}
            interactive={phone}
            machineId="machine"
            phone={phone}
            label={phone ? "Phone" : "Notes"}
            hostClient={client}
            source={{
              kind: "task-session",
              sessionId,
              ...(phone ? {} : { appKey: "com.apple.notes" }),
            }}
          />
        ) : screen === "owner" ? (
          <PlaceBarProvider
            chat={null}
            tabs={<button aria-label="Tabs" />}
            verticalBar={state.metrics !== null}
          >
            <ComputerOwnerView
              presence={{ interactive: active && !underSheet, shown: active }}
              hostClient={client}
              viewId="owner-view"
              generation={1}
              machineId="machine"
              appKey={phone ? null : "com.apple.notes"}
              onReopen={state.reopen}
              onTyping={noop}
              tabId={phoneTab.tabId}
            />
          </PlaceBarProvider>
        ) : (
          <ComputerDisplay
            bar={{
              title: phone ? "Phone" : "Notes",
              detail: null,
              menu: [],
              onTyping: noop,
              tabId: phoneTab.tabId,
            }}
            active={active}
            interactive={interactive}
            machineId="machine"
            phone={phone}
            label={phone ? "Phone" : "Notes"}
            hostClient={client}
            source={
              owner
                ? { kind: "owner-view", viewId: "owner-view", generation: 1 }
                : {
                    kind: "task-session",
                    sessionId,
                    ...(phone ? {} : { appKey: "com.apple.notes" }),
                  }
            }
          />
        ),
      ),
    );
  await render();
  const paint = async () => {
    await act(async () => {
      socket.readyState = 1;
      socket.emit("open", {});
      socket.json({
        type: "display.state",
        state: "live",
        generation: 1,
        width: 200,
        height: 400,
        editingVersion: 1,
        ...(!owner || !phone ? { sharedInput: 1 } : {}),
      });
      socket.emit("message", {
        data: encodeDisplayViewerFrame(
          {
            generation: 1,
            sequence: 1,
            ptsUs: 1000,
            width: 200,
            height: 400,
            key: true,
            codec: "avc1.42C01F",
          },
          new Uint8Array([0, 0, 1, 0x65]),
        ).slice().buffer,
      });
    });
    if (!phone) await drawWindow(1);
    if (state.decoded.length) {
      state.pixels = true;
      await act(async () =>
        state.ready?.({ nativeEvent: { epoch: state.epoch, width: 200, height: 400 } }),
      );
    }
  };
  await paint();
  return {
    connect,
    render,
    power,
    setDisplay,
    move,
    paint,
    restartOwner: () => {
      if (!ownedView) throw new Error("No owner view");
      for (const listener of removals)
        listener({
          type: "host.computer-view.removed",
          generation: ownedView.generation,
          viewId: ownedView.viewId,
          machineId: liveMachine,
          reason: "disconnected",
          displayReason: "device-restarting",
        });
    },
    ownerOffline: (offline: boolean) =>
      move({
        machines: [
          {
            ...machine,
            status: offline ? "offline" : "online",
            agentsStoppedSince: "2026-11-02T12:00:00.000Z",
            computerUse: { ...machine.computerUse!, ownerViews: [] },
          },
        ],
      }),
    endOwner: () => {
      snapshot.machines[0]!.computerUse!.ownerViews![0]!.state = "closed";
    },
    client,
  };
}
async function press(label: string) {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.getAttribute("aria-label") === label || item.textContent === label,
  );
  expect(button, `Missing ${label}`).toBeDefined();
  await act(async () => button!.click());
}
function input() {
  return socket.sent.filter((m) => m.type === "display.input");
}
async function ackInputs() {
  await act(async () => {
    let acked = 0;
    while (acked < input().length) {
      socket.json({
        type: "display.input.result",
        sequence: input()[acked]!.sequence,
        outcome: "dispatched",
      });
      acked += 1;
    }
  });
}
const windowPainted = () =>
  container.querySelector("[data-native-media]")?.getAttribute("data-picture") === "true";

const drawWindow = (geometryRevision: number, width = 200, height = 400) =>
  act(() =>
    state.reportMedia?.({
      phase: "live",
      stale: false,
      hasPicture: true,
      displayWindow: true,
      geometryRevision,
      viewportWidth: width,
      viewportHeight: height,
      captureWidth: width,
      captureHeight: height,
    }),
  );

it("reconnects a Mac window through the phone viewer while agent work stays stopped", async () => {
  vi.useFakeTimers();
  try {
    const view = await setup(false, "android", true, true, "reconnect");
    expect(windowPainted()).toBe(true);
    const original = view.connect.mock.calls[0]![0];
    await act(async () => view.ownerOffline!(true));
    expect(container.textContent).not.toContain("Reconnecting…");
    await act(async () => view.restartOwner!()); // The owner removal can arrive before the display state.
    expect(container.textContent).toContain("Reconnecting…");
    expect(windowPainted()).toBe(false);
    expect(view.client.getSnapshot().machines[0]?.status).toBe("offline");
    expect(view.client.activateTab).toHaveBeenCalledTimes(1);

    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(view.client.activateTab).toHaveBeenCalledTimes(2);
    expect(view.connect).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Reconnecting…");
    await act(async () => view.ownerOffline!(false));
    expect(view.client.getSnapshot().machines[0]?.agentsStoppedSince).toBe(
      "2026-11-02T12:00:00.000Z",
    );
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(view.client.activateTab).toHaveBeenCalledTimes(3);
    expect(view.client.activateTab).toHaveBeenLastCalledWith("tab_phone", {
      signal: expect.any(AbortSignal),
    });
    expect(view.connect.mock.calls[1]![0]).toEqual({ ...(original as object), generation: 2 });
    expect(container.textContent).toContain("Reconnecting…");
    await view.paint!();

    expect(view.client.getSnapshot().machines[0]?.agentsStoppedSince).toBe(
      "2026-11-02T12:00:00.000Z",
    );
    expect(windowPainted()).toBe(true);
    expect(container.textContent).not.toContain("Reconnecting…");
  } finally {
    vi.useRealTimers();
  }
});
it("accepts input without a button, maps touch, edits, reports receipts, copies and releases on hide through the real display transport", async () => {
  const { connect, render } = await setup();
  expect(connect.mock.calls[0]?.[1]).toEqual({ editing: 1 });
  expect(container.textContent).not.toMatch(/Take over|Give back|controlling/);
  await act(async () => state.layout?.({ nativeEvent: { layout: { width: 400, height: 400 } } }));
  const touch = { nativeEvent: { locationX: 200, locationY: 200, timestamp: 10, touches: [{}] } };
  await act(async () => {
    state.touch?.onTouchStart?.(touch);
    state.touch?.onTouchEnd?.({
      ...touch,
      nativeEvent: { ...touch.nativeEvent, timestamp: 20, touches: [] },
    });
  });
  await ackInputs();
  expect(input().map((m) => m.events)).toEqual([
    [{ kind: "pointer", phase: "down", x: 0.5, y: 0.5, t: 10 }],
    [{ kind: "pointer", phase: "up", x: 0.5, y: 0.5, t: 20 }],
  ]);
  await act(async () => socket.json({ type: "display.editing", generation: 1, context }));
  await press("Keyboard");
  await act(async () =>
    state.proxy?.onEvent({
      type: "input",
      inputType: "insertText",
      composing: false,
      proxy: { value: "한👩‍💻", selectionStart: 6, selectionEnd: 6 },
    }),
  );
  expect(input().at(-1)?.events).toEqual([
    { kind: "edit", edit: { contextId: context.contextId, before: "", after: "", text: "한👩‍💻" } },
  ]);
  await act(async () =>
    socket.json({
      type: "display.input.result",
      sequence: input().at(-1)?.sequence,
      outcome: "stale",
      reason: "stale",
    }),
  );
  expect(container.textContent).toContain("The field changed");
  await act(async () => state.proxy?.onEvent({ type: "cut" }));
  expect(container.textContent).toContain("Cut isn’t supported");
  const batches = input().length;
  await act(async () =>
    state.proxy?.onEvent({
      type: "paste",
      items: [{ type: "text/html", bytes: new TextEncoder().encode("<b>x</b>") }],
    }),
  );
  expect(input()).toHaveLength(batches);
  expect(container.textContent).toContain("does not support that clipboard format");
  await act(async () => state.proxy?.onEvent({ type: "copy" }));
  const sequence = input().at(-1)?.sequence;
  await act(async () =>
    socket.json({ type: "display.clipboard", sequence, outcome: "copied", text: "selected" }),
  );
  expect(state.copy).toHaveBeenCalledExactlyOnceWith("selected", { inputFormat: "plain" });
  evidence.push({
    case: "phone-shared-input",
    messages: socket.sent,
    clipboard: "selected",
    status: "passed-scripted-component-journey",
  });
  await render(false);
  expect(socket.sent).toContainEqual({ type: "display.input-reset" });
  expect(socket.readyState).toBe(3);
});

async function holdAndType() {
  await act(async () => socket.json({ type: "display.editing", generation: 1, context }));
  await press("Keyboard");
}

it("copies sequence zero and ignores an unrelated refusal while awaiting the exact copy sequence", async () => {
  await setup();
  await holdAndType();
  await act(async () => state.proxy?.onEvent({ type: "copy" }));
  expect(input().at(-1)?.sequence).toBe(0);
  await act(async () => {
    socket.json({
      type: "display.input.result",
      sequence: 99,
      outcome: "refused",
      reason: "unsupported",
    });
    socket.json({
      type: "display.clipboard",
      sequence: 99,
      outcome: "copied",
      text: "unsolicited",
    });
    socket.json({ type: "display.clipboard", sequence: 0, outcome: "copied", text: "first" });
  });
  expect(state.copy).toHaveBeenCalledExactlyOnceWith("first", { inputFormat: "plain" });
  await act(async () => state.proxy?.onEvent({ type: "copy" }));
  await act(async () => {
    socket.json({ type: "display.clipboard", sequence: 0, outcome: "copied", text: "late" });
    socket.json({ type: "display.clipboard", sequence: 1, outcome: "copied", text: "second" });
  });
  expect(state.copy.mock.calls).toEqual([
    ["first", { inputFormat: "plain" }],
    ["second", { inputFormat: "plain" }],
  ]);
});

it("retires pending copy and editing context when the display generation changes", async () => {
  await setup();
  await holdAndType();
  await act(async () => state.proxy?.onEvent({ type: "copy" }));
  await act(async () => {
    socket.json({
      type: "display.state",
      state: "live",
      generation: 2,
      width: 200,
      height: 400,
      editingVersion: 1,
      sharedInput: 1,
    });
    socket.json({
      type: "display.clipboard",
      sequence: 0,
      outcome: "copied",
      text: "old generation",
    });
    socket.emit("message", {
      data: encodeDisplayViewerFrame(
        {
          generation: 2,
          sequence: 2,
          ptsUs: 2000,
          width: 200,
          height: 400,
          key: true,
          codec: "avc1.42C01F",
        },
        new Uint8Array([0, 0, 1, 0x65]),
      ).slice().buffer,
    });
  });
  await act(async () =>
    state.ready?.({ nativeEvent: { epoch: state.epoch, width: 200, height: 400 } }),
  );
  expect(state.copy).not.toHaveBeenCalled();
  expect(
    container.querySelector<HTMLButtonElement>('button[aria-label="Keyboard"]')?.disabled,
  ).toBe(true);
  expect(state.proxy?.context ?? null).toBeNull();
  await act(async () =>
    socket.json({
      type: "display.editing",
      generation: 2,
      context: { ...context, contextId: "00000000-0000-4000-8000-000000000002" },
    }),
  );
  await press("Keyboard");
  await act(async () => state.proxy?.onEvent({ type: "copy" }));
  await act(async () => {
    socket.json({ type: "display.clipboard", sequence: 0, outcome: "copied", text: "still old" });
    socket.json({
      type: "display.clipboard",
      sequence: input().at(-1)?.sequence,
      outcome: "copied",
      text: "new generation",
    });
  });
  expect(state.copy).toHaveBeenCalledExactlyOnceWith("new generation", { inputFormat: "plain" });
});

it("keeps an unavailable display view-only with no input buttons", async () => {
  await setup(false, "android", true);
  await act(async () =>
    socket.json({
      type: "display.state",
      state: "live",
      generation: 1,
      width: 200,
      height: 400,
      editingVersion: 1,
    }),
  );
  expect(container.textContent).not.toMatch(/Take over|Give back|controlling/);
  expect(
    container.querySelector<HTMLButtonElement>('button[aria-label="Keyboard"]')?.disabled,
  ).toBe(true);
  expect(input()).toEqual([]);
});

it("uses shared bounded paste batches and handles every split-frame receipt", async () => {
  await setup();
  await holdAndType();
  const text = "x".repeat(29999) + "🦊" + "\u0001".repeat(60001);
  await act(async () =>
    state.proxy?.onEvent({
      type: "paste",
      items: [{ type: "text/plain", bytes: new TextEncoder().encode(text) }],
    }),
  );
  await ackInputs();
  const batches = input();
  const pieces = batches.flatMap((batch) =>
    (batch.events as { text: string }[]).map((event) => event.text),
  );
  expect(pieces.join("")).toBe(text);
  expect(batches.length).toBeGreaterThan(1);
  expect(pieces.every((piece) => piece.length <= 30000 && !/[\uD800-\uDBFF]$/u.test(piece))).toBe(
    true,
  );
  for (const batch of batches) {
    expect(new TextEncoder().encode(JSON.stringify(batch)).byteLength).toBeLessThanOrEqual(
      128 * 1024,
    );
  }
});
it("takes over a Mac window using the drawn media generation and dimensions", async () => {
  const { connect } = await setup(false, "ios", true, true, "owner");
  expect(connect).toHaveBeenCalledExactlyOnceWith(
    { kind: "owner-view", viewId: "owner-view", generation: 1 },
    { editing: 1 },
  );
  expect(state.mediaTarget).toEqual({
    kind: "display",
    source: { kind: "owner-view", viewId: "owner-view", generation: 1 },
  });
  expect(container.querySelector("[data-native-display]")).toBeNull();
  expect(state.decoded).toEqual([]);
  expect(
    socket.sent.find(({ type }) =>
      ["display.ack", "display.viewport", "display.keyframe"].some((message) => message === type),
    ),
  ).toBeUndefined();
  expect(container.textContent).not.toMatch(/Take over|Give back/);

  await act(() =>
    socket.json({
      type: "display.state",
      state: "live",
      generation: 42,
      sharedInput: 1,
      width: 200,
      height: 400,
      editingVersion: 1,
    }),
  );
  expect(
    container.querySelector('[data-testid="display-input"]')?.getAttribute("data-pointer-events"),
  ).toBe("none");
  await act(() => state.layout?.({ nativeEvent: { layout: { width: 400, height: 400 } } }));
  await act(() =>
    state.touch?.onTouchStart?.({
      nativeEvent: { locationX: 100, locationY: 150, timestamp: 5, touches: [{}] },
    }),
  );
  expect(input()).toEqual([]);

  await drawWindow(42, 300, 100);
  await act(() => state.layout?.({ nativeEvent: { layout: { width: 400, height: 400 } } }));
  await act(() =>
    state.touch?.onTouchStart?.({
      nativeEvent: { locationX: 100, locationY: 150, timestamp: 10, touches: [{}] },
    }),
  );
  expect(input().at(-1)).toMatchObject({
    geometry: 42,
    events: [{ kind: "mouse", phase: "down", x: 0.25, y: expect.closeTo(0.125) }],
  });
  await ackInputs();
  await act(() => socket.json({ type: "display.editing", generation: 42, context }));
  expect(
    container.querySelector<HTMLButtonElement>('button[aria-label="Keyboard"]')?.disabled,
  ).toBe(false);

  await act(() =>
    state.reportMedia?.({
      phase: "protected",
      reason: "minimized",
      stale: true,
      hasPicture: false,
    }),
  );
  expect(windowPainted()).toBe(false);
  expect(container.textContent).toContain("Notes is minimized");
  expect(container.textContent).not.toMatch(/Retry|Open again/);
  expect(container.querySelector('[data-testid="display-input"]')).toBeNull();
  expect(
    container.querySelector<HTMLButtonElement>('button[aria-label="Keyboard"]')?.disabled,
  ).toBe(true);

  await act(() =>
    state.reportMedia?.({
      phase: "failed",
      reason: "asleep",
      stale: true,
      hasPicture: false,
    }),
  );
  expect(container.textContent).toContain("Not live right now.");
  expect(container.textContent).not.toContain("Try again");
});

it("cancels a held touch immediately on layout change even while touch-down receipt is outstanding", async () => {
  await setup();
  await act(async () => state.layout?.({ nativeEvent: { layout: { width: 400, height: 400 } } }));
  const touch = { nativeEvent: { locationX: 200, locationY: 200, timestamp: 10, touches: [{}] } };
  await act(async () => state.touch?.onTouchStart?.(touch));
  // Do NOT acknowledge touch-down before layout changes: cancel + reset must still go out immediately.
  await act(async () => state.layout?.({ nativeEvent: { layout: { width: 300, height: 400 } } }));
  expect(input().at(-1)?.events).toEqual([
    { kind: "pointer", phase: "cancel", x: 0.5, y: 0.5, t: 10 },
  ]);
  expect(socket.sent.at(-1)).toEqual({ type: "display.input-reset" });
});

it("routes phone navigation through the view queue so Home never overtakes a queued paste", async () => {
  const { setDisplay } = await setup(true, "android", true, true, "owner");
  await act(async () => setDisplay({ input: "available", power: "available" }));
  await act(async () => socket.json({ type: "display.editing", generation: 1, context }));
  await press("Keyboard");
  const payload = "p".repeat(160 * 1024);
  await act(async () =>
    state.proxy?.onEvent({
      type: "paste",
      items: [{ type: "text/plain", bytes: new TextEncoder().encode(payload) }],
    }),
  );
  // First paste batch is in flight and second chunk is still queued; press Home now.
  expect(input()).toHaveLength(1);
  await press("Home");
  // Home must wait in the queue behind the pending/queued paste rather than jumping ahead.
  expect(input()).toHaveLength(1);
  await ackInputs();
  const events = input().flatMap((batch) => batch.events as { kind: string; to?: string }[]);
  expect(events.at(-1)).toEqual({ kind: "nav", to: "home" });
  expect(events.slice(0, -1).every((event) => event.kind === "paste")).toBe(true);
});

it("resets input when its keyboard blurs", async () => {
  await setup();
  await holdAndType();
  await act(async () =>
    state.proxy?.onEvent({
      type: "compositionstart",
      proxy: { value: "", selectionStart: 0, selectionEnd: 0 },
    }),
  );
  await act(async () =>
    state.proxy?.onEvent({
      type: "compositionupdate",
      data: "に",
      proxy: { value: "に", selectionStart: 1, selectionEnd: 1 },
    }),
  );
  await act(async () => state.proxy?.onEvent({ type: "blur" }));
  expect(input()).toEqual([]);
  expect(socket.sent).toContainEqual({ type: "display.input-reset" });
});

it("cancels a held touch before the stage moves and refuses stale picture input", async () => {
  await setup();
  await act(async () => state.layout?.({ nativeEvent: { layout: { width: 400, height: 400 } } }));
  const touch = { nativeEvent: { locationX: 200, locationY: 200, timestamp: 10, touches: [{}] } };
  await act(async () => state.touch?.onTouchStart?.(touch));
  await act(async () => state.layout?.({ nativeEvent: { layout: { width: 300, height: 400 } } }));
  await ackInputs();
  expect(input().at(-1)?.events).toEqual([
    { kind: "pointer", phase: "cancel", x: 0.5, y: 0.5, t: 10 },
  ]);
  const sent = input().length;
  await act(async () => {
    socket.json({
      type: "display.state",
      state: "live",
      generation: 2,
      width: 400,
      height: 200,
      editingVersion: 1,
      sharedInput: 1,
    });
    state.touch?.onTouchEnd?.({
      ...touch,
      nativeEvent: { ...touch.nativeEvent, timestamp: 20, touches: [] },
    });
  });
  expect(input()).toHaveLength(sent);
});

it("keeps passive grid previews free of editing negotiation and take-over controls", async () => {
  const { connect } = await setup(true, "android", false, false);
  expect(connect.mock.calls[0]?.[1]).toBeUndefined();
  expect(container.querySelector('button[aria-label="Take over"]')).toBeNull();
});

it("keeps Mac task screens passive and negotiates editing for phone owner screens", async () => {
  let opened = await setup(false, "android", false, true, "task");
  expect(opened.connect.mock.calls[0]?.[1]).toBeUndefined();
  expect(container.querySelector('button[aria-label="Take over"]')).toBeNull();
  await act(async () => root!.unmount());
  root = null;
  opened = await setup(true, "android", true, true, "owner");
  expect(opened.connect.mock.calls[0]?.[1]).toEqual({ editing: 1 });
  expect(container.textContent).toContain("View only");
});

it("cancels local preedit and resets input when its screen hides", async () => {
  const { render } = await setup();
  await act(async () => socket.json({ type: "display.editing", generation: 1, context }));
  await press("Keyboard");
  await act(async () => {
    state.proxy?.onEvent({
      type: "compositionstart",
      proxy: { value: "", selectionStart: 0, selectionEnd: 0 },
    });
    state.proxy?.onEvent({
      type: "compositionupdate",
      data: "に",
      proxy: { value: "に", selectionStart: 1, selectionEnd: 1, markedRange: { start: 0, end: 1 } },
    });
  });
  await render(false);
  const committed = socket.sent.findIndex(
    (message) =>
      message.type === "display.input" && JSON.stringify(message.events).includes('"text":"に"'),
  );
  const released = socket.sent.findIndex((message) => message.type === "display.input-reset");
  expect(committed).toBe(-1);
  expect(released).toBeGreaterThanOrEqual(0);
});

it("hands the transport's frame bytes to a binary that takes them, under the epoch it was queued for", async () => {
  await setup();
  expect(state.decoded).toEqual([{ epoch: state.epoch, bytes: [0, 0, 1, 0x65] }]);
});

it.each([0, 1])(
  "submits four native frames in order without waiting for bridge replies and acknowledges in order (binary version %i)",
  async (binaryVersion) => {
    state.binaryVersion = binaryVersion;
    await setup();
    const finish: ((accepted: boolean) => void)[] = [];
    state.decodeResult = () => new Promise((resolve) => finish.push(resolve));
    await act(async () => {
      for (let sequence = 2; sequence <= 5; sequence++)
        socket.emit("message", {
          data: encodeDisplayViewerFrame(
            {
              generation: 1,
              sequence,
              ptsUs: sequence * 1000,
              width: 200,
              height: 400,
              key: false,
            },
            Uint8Array.of(sequence),
          ).slice().buffer,
        });
    });
    expect(
      state.decoded.slice(1).map((frame) => frame.bytes ?? [...Buffer.from(frame.data!, "base64")]),
    ).toEqual([[2], [3], [4], [5]]);
    expect(finish).toHaveLength(4);
    await act(async () => {
      finish[3]!(true);
      finish[1]!(true);
    });
    expect(
      socket.sent
        .filter((message) => message.type === "display.ack")
        .map((message) => message.sequence),
    ).toEqual([1]);
    await act(async () => finish[0]!(true));
    expect(
      socket.sent
        .filter((message) => message.type === "display.ack")
        .map((message) => message.sequence),
    ).toEqual([1, 2, 3]);
    await act(async () => finish[2]!(true));
    expect(
      socket.sent
        .filter((message) => message.type === "display.ack")
        .map((message) => message.sequence),
    ).toEqual([1, 2, 3, 4, 5]);
  },
);

// The review's note 9: a reset refused because the view has no tag yet waits for the view, which
// reports its epoch when it joins its window; it never says video sharing is unavailable.
it("waits for a display view that has no tag yet instead of calling video unavailable", async () => {
  state.tagged = false;
  await setup();
  await act(async () => undefined);
  expect(container!.textContent).not.toContain("Video sharing is unavailable");
  state.tagged = true;
  await act(async () => state.needsKeyframe?.({ nativeEvent: { epoch: "" } }));
  expect(state.epoch).not.toBe("");
  expect(container!.textContent).not.toContain("Video sharing is unavailable");
});

// The screen video's version of the page that never painted: its reset was made before the
// native view existed, so the view stayed at its empty epoch and refused every frame while the
// app kept asking for keys. The view says its epoch when it joins its window.
it("resets a display view that missed its reset once it joins its window, so its picture appears", async () => {
  state.mounted = false;
  await setup();
  expect(state.epoch).toBe("");
  expect(state.decoded).toEqual([]);
  state.mounted = true;
  await act(async () => state.needsKeyframe?.({ nativeEvent: { epoch: "" } }));
  expect(state.epoch).not.toBe("");
  await act(async () => {
    socket.emit("message", {
      data: encodeDisplayViewerFrame(
        {
          generation: 1,
          sequence: 2,
          ptsUs: 2000,
          width: 200,
          height: 400,
          key: true,
          codec: "avc1.42C01F",
        },
        Uint8Array.of(0, 0, 1, 0x65),
      ).slice().buffer,
    });
  });
  expect(state.decoded).toEqual([{ epoch: state.epoch, bytes: [0, 0, 1, 0x65] }]);
});

it("holds every delta after a frame it had no room for until a key arrives", async () => {
  await setup();
  const finish: ((accepted: boolean) => void)[] = [];
  state.decodeResult = () => new Promise((resolve) => finish.push(resolve));
  const send = (sequence: number, key: boolean) =>
    socket.emit("message", {
      data: encodeDisplayViewerFrame(
        {
          generation: 1,
          sequence,
          ptsUs: sequence * 1000,
          width: 200,
          height: 400,
          ...(key ? { key: true, codec: "avc1.42C01F" } : { key: false }),
        },
        Uint8Array.of(sequence),
      ).slice().buffer,
    });
  // Four frames fill the queue, so the fifth is dropped and its successors lose their reference.
  await act(async () => {
    for (let sequence = 2; sequence <= 6; sequence++) send(sequence, false);
  });
  expect(socket.sent).toContainEqual({ type: "display.keyframe" });
  await act(async () => finish.forEach((resolve) => resolve(true)));
  await act(async () => send(7, false));
  expect(state.decoded.slice(1).map((frame) => frame.bytes)).toEqual([[2], [3], [4], [5]]);
  await act(async () => send(8, true));
  expect(state.decoded.at(-1)?.bytes).toEqual([8]);
});

it.each(["phone", "window"] as const)(
  "keeps a person's own view of a %s streaming under a sheet, and takes no input there",
  async (kind) => {
    const { connect, render, setDisplay } = await setup(
      kind === "phone",
      "ios",
      true,
      true,
      "owner",
    );
    await act(async () => setDisplay({ input: "available" }));
    const connections = connect.mock.calls.length;
    const epoch = state.epoch;
    const resets = () => socket.sent.filter((message) => message.type === "display.input-reset");
    const before = resets().length;
    expect(state.touch?.pointerEvents).toBe("auto");
    await render(true, true);
    expect(socket.readyState).toBe(1);
    expect(state.epoch).toBe(epoch);
    expect(state.touch?.pointerEvents).toBe("none");
    expect(resets().length).toBeGreaterThan(before);
    await render();
    expect(connect).toHaveBeenCalledTimes(connections);
    expect(state.touch?.pointerEvents).toBe("auto");
  },
);

it("keeps native submissions bounded with a larger viewer window and fences pending work on hide", async () => {
  const { render } = await setup();
  const finish: ((accepted: boolean) => void)[] = [];
  state.decodeResult = () => new Promise((resolve) => finish.push(resolve));
  await act(async () => {
    socket.json({
      type: "display.state",
      state: "live",
      generation: 1,
      width: 200,
      height: 400,
      displayWindow: 1,
    });
    for (let sequence = 2; sequence <= 12; sequence++)
      socket.emit("message", {
        data: encodeDisplayViewerFrame(
          { generation: 1, sequence, ptsUs: sequence * 1000, width: 200, height: 400, key: false },
          Uint8Array.of(sequence),
        ).slice().buffer,
      });
  });
  expect(finish).toHaveLength(4);
  expect(state.decoded.slice(1).map((frame) => frame.bytes)).toEqual([[2], [3], [4], [5]]);
  await act(async () => finish[0]!(true));
  expect(finish).toHaveLength(5);
  expect(state.decoded.at(-1)?.bytes).toEqual([6]);
  await render(false);
  const count = state.decoded.length;
  const keyframes = socket.sent.filter((message) => message.type === "display.keyframe").length;
  await act(async () => finish.slice(1).forEach((resolve) => resolve(false)));
  expect(state.decoded).toHaveLength(count);
  expect(socket.sent.filter((message) => message.type === "display.keyframe")).toHaveLength(
    keyframes,
  );
});

it("sends standard padded base64 to a binary that predates byte frames", async () => {
  const decode = vi.fn(async () => true);
  const decodeBytes = vi.fn(async () => true);
  const metadata = { epoch: "3", width: 2, height: 2, pts: 1, key: true, replayed: false };
  const reset = async () => undefined;
  // The JavaScript bundle may be newer than the binary: without its declaration, bytes are never sent.
  await decodeDisplayFrame(
    { reset, decode, decodeBytes },
    false,
    Uint8Array.of(0xfb, 0xff),
    metadata,
  );
  await decodeDisplayFrame({ reset, decode }, true, Uint8Array.of(0xfb, 0xff, 0xfe, 1), metadata);
  expect(decodeBytes).not.toHaveBeenCalled();
  expect(decode.mock.calls).toEqual([
    [{ ...metadata, data: "+/8=" }],
    [{ ...metadata, data: "+//+AQ==" }],
  ]);
});

it("cancels a held display stroke when its pane moves without resizing", async () => {
  const { render } = await setup();
  await act(async () => state.layout?.({ nativeEvent: { layout: { width: 400, height: 400 } } }));
  const touch = { nativeEvent: { locationX: 200, locationY: 200, timestamp: 10, touches: [{}] } };
  await act(async () => state.touch?.onTouchStart?.(touch));
  state.geometry = "tabletop:display@1";
  await render();
  await ackInputs();
  expect(input().at(-1)?.events).toEqual([
    { kind: "pointer", phase: "cancel", x: 0.5, y: 0.5, t: 10 },
  ]);
  const count = input().length;
  await act(async () =>
    state.touch?.onTouchEnd?.({
      ...touch,
      nativeEvent: { ...touch.nativeEvent, timestamp: 20, touches: [] },
    }),
  );
  expect(input()).toHaveLength(count);
});

it.each(["android", "ios"])(
  "shows phone owner navigation only with input, wakes screen-off and locks live phones on %s",
  async (os) => {
    const { setDisplay, power } = await setup(true, os, true, true, "owner");
    expect(container.textContent).toContain("View only");
    for (const label of ["Phone back", "Home", "Recent apps"]) {
      expect(
        container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)?.disabled,
      ).toBe(true);
      await press(label);
    }
    expect(input()).toEqual([]);
    await act(async () => setDisplay({ input: "available", power: "available" }));
    expect(container.textContent).not.toContain("View only");
    expect(container.querySelector('button[aria-label="Phone back"]')).not.toBeNull();
    for (const [label, to] of [
      ["Phone back", "back"],
      ["Home", "home"],
      ["Recent apps", "recents"],
    ]) {
      await press(label!);
      expect(input().at(-1)?.events).toEqual([{ kind: "nav", to }]);
      await ackInputs();
    }
    await press("Lock phone");
    expect(power).toHaveBeenLastCalledWith("lock");
    await act(async () =>
      setDisplay({
        input: "unavailable",
        power: "available",
        display: {
          type: "display.state",
          state: "screen-off",
          generation: 1,
          width: 200,
          height: 400,
        },
      }),
    );
    expect(container.textContent).toContain("screen is off");
    await press("Wake phone");
    expect(power).toHaveBeenLastCalledWith("wake");
    await act(async () =>
      setDisplay({
        input: "unavailable",
        power: "available",
        display: {
          type: "display.state",
          state: "protected",
          reason: "locked-screen",
          generation: 1,
          width: 200,
          height: 400,
        },
      }),
    );
    expect(container.textContent).toContain("Unlock it on the phone.");
    expect(container.textContent).not.toContain("Wake phone");
  },
);

it("coalesces moves while preserving the latest timestamp before lift and cancellation", async () => {
  await setup();
  await act(async () => state.layout?.({ nativeEvent: { layout: { width: 400, height: 400 } } }));
  const touch = (timestamp: number, y = 200) => ({
    nativeEvent: { locationX: 200, locationY: y, timestamp, touches: [{}] },
  });
  await act(async () => {
    state.touch?.onTouchStart?.(touch(10));
    state.touch?.onTouchMove?.(touch(11, 210));
    state.touch?.onTouchMove?.(touch(12, 220));
    state.touch?.onTouchEnd?.(touch(13, 230));
  });
  await ackInputs();
  expect(input().flatMap((m) => m.events)).toEqual([
    { kind: "pointer", phase: "down", x: 0.5, y: 0.5, t: 10 },
    { kind: "pointer", phase: "move", x: 0.5, y: 0.55, t: 12 },
    { kind: "pointer", phase: "up", x: 0.5, y: 0.575, t: 13 },
  ]);
});

it.each([
  [true, "Reopen phone"],
  [false, "Reopen Notes"],
] as const)(
  "reopens an ended owner view by opening its tab again (phone: %s)",
  async (phone, label) => {
    state.reopen.mockClear();
    const { endOwner, render, client } = await setup(phone, "android", true, true, "owner");
    endOwner();
    await render();
    expect(container.textContent).toContain("This view has ended");
    await press(label);
    expect(state.reopen).toHaveBeenCalledOnce();
    expect(client.activateTab).not.toHaveBeenCalled();
    expect(state.dispatch).not.toHaveBeenCalled();
  },
);

it.each(["owner", "task"] as const)(
  "plays a Mac %s through the shared media surface on iOS",
  async (screen) => {
    const { connect } = await setup(false, "ios", screen === "owner", true, screen);
    expect(connect).toHaveBeenCalledOnce();
    expect(windowPainted()).toBe(true);
    expect(container.querySelector("[data-native-display]")).toBeNull();
    expect(state.mediaTarget).toEqual({
      kind: "display",
      source:
        screen === "owner"
          ? { kind: "owner-view", viewId: "owner-view", generation: 1 }
          : { kind: "task-session", sessionId, appKey: "com.apple.notes" },
    });
  },
);
it("revokes picture input and requests a key when the decoder loses its picture", async () => {
  await setup();
  await holdAndType();
  const before = socket.sent.length;
  await act(async () =>
    state.needsKeyframe?.({ nativeEvent: { epoch: state.epoch, pictureGone: true } }),
  );
  expect(socket.sent.slice(before)).toContainEqual({ type: "display.keyframe" });
  expect(socket.sent.slice(before)).toContainEqual({ type: "display.input-reset" });
  const keyboard = () =>
    container.querySelector<HTMLButtonElement>('button[aria-label="Keyboard"]');
  expect(keyboard()?.disabled).toBe(true);
  // A key can already be queued when the asynchronous loss event reaches JS.
  await act(async () =>
    state.ready?.({ nativeEvent: { epoch: state.epoch, width: 200, height: 400 } }),
  );
  await act(async () => socket.json({ type: "display.editing", generation: 1, context }));
  expect(keyboard()?.disabled).toBe(false);
});

function noop(): void {}

it("keeps passive native decoded pixels while the session binding is missing or offline and clears authority while released", async () => {
  const view = await setup(true, "android", false, false, "live");
  const before = state.epoch;
  const nativeView = container.querySelector("[data-native-display]");
  expect(nativeView).not.toBeNull();
  expect(container.textContent).not.toContain("Connecting");
  const snapshot = view.client.getSnapshot();
  const machine = snapshot.machines[0]!;
  for (const changed of [
    { ...machine, computerUse: { ...machine.computerUse!, sessions: [] } },
    { ...machine, status: "offline" as const },
  ]) {
    await act(async () => view.move!({ machines: [changed] }));
    expect(socket.readyState).toBe(3);
    expect(container.querySelector("[data-native-display]")).toBe(nativeView);
    expect(state.pixels).toBe(true);
    expect(container.textContent).not.toContain("Connecting");
  }
  socket = new Socket();
  await act(async () => view.move!({ machines: [machine] }));
  expect(state.pixels).toBe(true);
  expect(container.textContent).not.toContain("Connecting");
  const oldEpoch = before;
  await act(async () =>
    state.ready?.({ nativeEvent: { epoch: oldEpoch, width: 999, height: 999 } }),
  );
  await act(async () => {
    socket.readyState = 1;
    socket.emit("open", {});
    socket.emit("message", {
      data: encodeDisplayViewerFrame(
        {
          generation: 1,
          sequence: 1,
          ptsUs: 1000,
          width: 200,
          height: 400,
          key: true,
          codec: "avc1.42C01F",
        },
        Uint8Array.of(0, 0, 1, 0x65),
      ).slice().buffer,
    });
  });
  expect(state.decoded).toHaveLength(2);
  expect(state.decoded.at(-1)?.epoch).not.toBe(oldEpoch);
  expect(state.pixels).toBe(true);
  await act(async () => view.move!({ machines: [{ ...machine, computerUse: null }] }));
  expect(state.epoch).not.toBe(before);
});

it.each([
  [0, false],
  [1, false],
  [0, true],
  [1, true],
] as const)(
  "initializes the passive native decoder before its first frame (binary %i, retention %s)",
  async (binaryVersion, retentionSupported) => {
    state.binaryVersion = binaryVersion;
    state.retentionSupported = retentionSupported;
    await setup(true, "android", false, false, "live");
    expect(state.decoded).toHaveLength(1);
    expect(state.resets[0]?.epoch).toBe(state.decoded[0]?.epoch);
    expect(socket.sent).not.toContainEqual({ type: "display.keyframe" });
  },
);

it.each(["before-release", "after-release", "before-session-removal"])(
  "clears retained native pixels on capture denial %s",
  async (order) => {
    const view = await setup(true, "android", false, false, "live");
    const machine = view.client.getSnapshot().machines[0]!;
    expect(state.pixels).toBe(true);
    if (order === "after-release") {
      await act(async () =>
        view.move!({
          machines: [{ ...machine, computerUse: { ...machine.computerUse!, sessions: [] } }],
        }),
      );
      expect(socket.readyState).toBe(3);
      expect(state.pixels).toBe(true);
    }
    await act(async () =>
      view.move!({
        machines: [
          {
            ...machine,
            computerUse: {
              ...machine.computerUse!,
              sessions: order === "before-session-removal" ? machine.computerUse!.sessions : [],
              state: "permission-required",
              permissions: { accessibility: "granted", screenRecording: "denied" },
            },
          },
        ],
      }),
    );
    expect(state.pixels).toBe(false);
    expect(socket.readyState).toBe(3);
    expect(state.resets.at(-1)).toEqual({ epoch: state.epoch, keepPicture: false });
  },
);

/** The viewer's own width, as its layout reports it. */
const viewerWidth = (value: number) =>
  act(async () => state.viewerLayout?.({ nativeEvent: { layout: { height: 800, width: value } } }));
const inBar = () => container.querySelector('button[aria-label="Keyboard"]');
const inMore = () => container.querySelector('[aria-label="More"]')?.textContent ?? "";

it("keeps a phone's Keyboard with its keys under its screen at any width, apart from its bar", async () => {
  const { setDisplay } = await setup(true, "android", true, true, "owner");
  await act(async () => setDisplay({ input: "available", power: "available" }));
  const bar = () => container.querySelector('[data-testid="display-toolbar"]')!;
  for (const width of [400, 320]) {
    await viewerWidth(width);
    expect(inBar()).not.toBeNull();
    expect(container.querySelector('button[aria-label="Home"]')).not.toBeNull();
    // The bar is the one every tab has: the way out, the phone's name, Ask, Tabs and More.
    expect(bar().contains(inBar())).toBe(false);
    expect(bar().contains(container.querySelector('button[aria-label="Home"]'))).toBe(false);
    expect(inMore()).not.toContain("Keyboard");
  }
  expect(bar().textContent).toContain("Your phone");
});

// Tabs, which the place's bar gives a window, waits in More before Keyboard does (`ToolbarTabs`).
it("moves a window's Keyboard into More where its bar would leave its name no room", async () => {
  const { setDisplay } = await setup(false, "android", true, true, "owner");
  await act(async () => setDisplay({ input: "available", power: "available" }));
  await viewerWidth(400);
  expect(inBar()).not.toBeNull();
  expect(inMore()).not.toContain("Keyboard");
  await viewerWidth(320);
  expect(inBar()).toBeNull();
  expect(inMore()).toContain("Keyboard");
});

it.each([
  ["a Mac app", false],
  ["a phone", true],
] as const)(
  "stands chat and Tabs in iPhone Duo's rail beside %s, as beside a page, and puts them away while the keyboard is up",
  async (_place, phone) => {
    onDuoCover();
    const { render, setDisplay } = await setup(phone, "ios", true, true, "owner");
    await act(async () => setDisplay({ input: "available", power: "available" }));
    await viewerWidth(382);
    const part = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const dock = '[aria-label="Tabs"]';
    expect(part("place-rail")!.querySelector(dock)).not.toBeNull();
    expect(part("display-toolbar")!.querySelector(dock)).toBeNull();
    expect(container.querySelectorAll(dock)).toHaveLength(1);
    // The room they leave keeps a window's Keyboard in its bar, at a width that would send it to More.
    expect(inBar()).not.toBeNull();
    expect(inMore()).not.toContain("Keyboard");
    expect(part("place-rail")!.dataset["pointerEvents"]).toBe("box-none");

    state.keyboardUp = true;
    await render();
    expect(part("place-rail")!.dataset["pointerEvents"]).toBe("none");
    expect(part("display-toolbar")!.querySelector(dock)).toBeNull();
  },
);

it.each([
  ["a Mac app", false],
  ["a phone", true],
] as const)(
  "keeps %s's live picture, and one Tabs button, as iPhone Duo's keyboard comes and goes and it unfolds and folds",
  async (_place, phone) => {
    onDuoCover();
    const cover = { insets: state.insets, metrics: state.metrics };
    const { connect, render, setDisplay } = await setup(phone, "ios", true, true, "owner");
    await act(async () => setDisplay({ input: "available", power: "available" }));
    const picture = () =>
      container.querySelector(phone ? "[data-native-display]" : "[data-native-media]");
    const first = picture();
    const streams = connect.mock.calls.length;
    const resets = state.resets.length;
    expect(first).not.toBeNull();
    const stands = (where: "place-rail" | "display-toolbar") => {
      expect(container.querySelectorAll('[aria-label="Tabs"]')).toHaveLength(1);
      expect(
        container.querySelector(`[data-testid="${where}"] [aria-label="Tabs"]`),
      ).not.toBeNull();
      // Nothing about the stream starts over: the same view, on the same connection.
      expect(picture()).toBe(first);
      expect(connect.mock.calls).toHaveLength(streams);
      expect(state.resets).toHaveLength(resets);
    };
    stands("place-rail");
    for (const up of [true, false]) {
      state.keyboardUp = up;
      await render();
      stands("place-rail");
    }
    state.insets = { bottom: 20, left: 0, right: 0, top: 24 };
    state.metrics = {
      ...cover.metrics!,
      height: 951,
      safeArea: state.insets,
      verticalBarEdge: "none",
      width: 669,
    };
    await render();
    await viewerWidth(669);
    stands("display-toolbar");
    Object.assign(state, cover);
    await render();
    await viewerWidth(382);
    stands("place-rail");
  },
);

it("does not resubscribe or reset the decoder when only the cosmetic label prop changes", async () => {
  const view = await setup(true, "android", true, false, "live");
  const connectsBefore = view.connect.mock.calls.length;
  const resetsBefore = state.resets.length;
  const epochBefore = state.epoch;

  await act(async () => {
    root!.render(
      <ComputerDisplay
        active
        hostClient={view.client}
        label="Renamed Phone"
        machineId={view.client.getSnapshot().machines[0]!.id}
        phone
        preserveLastFrame
        source={{ kind: "task-session", sessionId }}
      />,
    );
  });

  expect(view.connect.mock.calls.length).toBe(connectsBefore);
  expect(state.resets.length).toBe(resetsBefore);
  expect(state.epoch).toBe(epochBefore);
});
