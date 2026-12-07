// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { HostClient } from "@opensteer/client/host";
import { controlledClientSession } from "@opensteer/client/test-support";
import type {
  PhoneBrowserManager,
  PhonePresentationAdmission,
  PhoneTabPresentation,
} from "./manager.js";
import type { PagePresence } from "../ui/page-presence.js";
import { LocalPhoneTab } from "./local-tab.js";

const feed = vi.hoisted(() => ({
  value: { admitted: true } as { admitted: boolean; error?: unknown },
}));
const previews = vi.hoisted(() => ({ remembered: [] as unknown[], bound: [] as unknown[] }));

vi.mock("../browser/browser-stream.js", () => ({
  useBrowserFeedState: () => feed.value,
}));
vi.mock("@opensteer/client/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@opensteer/client/host")>()),
  rememberLocalTabPreview: (_client: unknown, tabId: string, shot: unknown) =>
    previews.remembered.push({ tabId, shot }),
  bindLocalTabPreviewRef: (_client: unknown, tabId: string, preview: unknown) =>
    previews.bound.push({ tabId, preview }),
}));
vi.mock("./tab-host.js", () => ({
  PhoneBrowserTabHost: ({ admission }: { admission: PhonePresentationAdmission }) => (
    <div>Presented {admission.sessionId}</div>
  ),
}));

// The real tab host, for its own re-presentation: its native view and screen chrome stand in here.
const nativeHost = vi.hoisted(() => ({ ready: null as (() => void) | null }));
vi.mock("react-native", () => ({
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "native-host" }));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ setOptions: () => undefined }),
}));
vi.mock("react-native-reanimated", () => ({
  default: { createAnimatedComponent: (component: unknown) => component },
}));
vi.mock("../../modules/phone-browser/index.js", () => ({
  PhoneBrowserHost: ({ onReady }: { onReady: () => void }) => {
    nativeHost.ready = onReady;
    return null;
  },
}));
vi.mock("../browser/floating-bar.js", () => ({
  edgeSwipe: (history: { canGoBack: boolean }) => (history.canGoBack ? "page" : "leave"),
}));
vi.mock("../browser/floating-page.js", () => ({ usePageChrome: () => null }));
vi.mock("../navigation-header.js", () => ({ useIsTopLevel: () => true }));

const admission: PhonePresentationAdmission = {
  sessionId: "session",
  surfaceId: "tab",
  bindingId: "binding",
  runtimeId: "runtime",
  targetControl: 1,
};
const front: PagePresence = { interactive: true, shown: true, held: true };
const underSheet: PagePresence = { interactive: false, shown: true, held: true };
const background: PagePresence = { interactive: false, shown: false, held: false };

function presentation(patch: Partial<PhoneTabPresentation> = {}): PhoneTabPresentation {
  return {
    surfaceId: "tab",
    nativeGeneration: 1,
    state: "live-visible",
    live: true,
    mount: true,
    title: "Example",
    url: "https://example.com/",
    loading: false,
    navigationFailed: false,
    canGoBack: false,
    canGoForward: false,
    documentId: "document",
    geometryRevision: 1,
    dialog: null,
    offlineStanding: "online",
    offlineStandingUntil: null,
    ...patch,
  };
}

function fixture(
  options: { held?: PhonePresentationAdmission | null; holdCapture?: boolean } = {},
) {
  let shown = presentation();
  const listeners = new Set<() => void>();
  const intents = { count: 0 };
  /** The tab's row as the Host lists it; `undefined` is a row this phone does not hold. */
  const rows = {
    tab: { kind: "page", profile: { profileId: "profile" }, url: "https://example.com/path" } as
      Record<string, unknown> | undefined,
  };
  /** Whether the pictured page is still the live one, as this phone's own browser says. */
  const previewCurrent = { value: true };
  let captured: (() => void) | null = null;
  const captureLocalPreview = vi.fn(
    (_surfaceId: string) =>
      new Promise((resolve) => {
        captured = () =>
          resolve({
            uri: "file:///preview.jpg",
            width: 390,
            height: 844,
            bytes: new Uint8Array([1, 2, 3]),
            deploymentId: "deployment",
            generation: 1,
            documentId: "document",
          });
        if (!options.holdCapture) captured();
      }),
  );
  const isPreviewCurrent = vi.fn(() => previewCurrent.value);
  const manager = {
    markLocalPresentation: () => {
      intents.count++;
      return () => {
        intents.count--;
      };
    },
    localPresentation: () => (options.held === undefined ? admission : options.held),
    getTabPresentation: () => shown,
    subscribeTab: (_surfaceId: string, listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    captureLocalPreview,
    isPreviewCurrent,
  } as unknown as PhoneBrowserManager;
  const viewers = { open: 0, retained: [] as unknown[] };
  const activateTab = vi.fn(async () => ({ kind: "page", sessionId: "session", surfaceId: "tab" }));
  const uploadTabPreview = vi.fn(async () => ({ previewId: "preview" }));
  const hostClient = {
    connection: controlledClientSession().connection,
    activateTab,
    retainBrowserViewer: (sessionId: string, surfaceId: string, options: unknown) => {
      viewers.retained.push({ sessionId, surfaceId, options });
      viewers.open++;
      return () => {
        viewers.open--;
      };
    },
    getSnapshot: () => ({
      tabs: new Map(rows.tab === undefined ? [] : [["tab", rows.tab]]),
    }),
    uploadTabPreview,
  } as unknown as HostClient;
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (presence: PagePresence) =>
    act(() =>
      root.render(
        <LocalPhoneTab
          presence={presence}
          deploymentId="deployment"
          hostClient={hostClient}
          manager={manager}
          admission={admission}
          status={(message) => <div>{message}</div>}
        />,
      ),
    );
  const present = (patch: Partial<PhoneTabPresentation>) =>
    act(() => {
      shown = presentation(patch);
      for (const listener of listeners) listener();
    });
  return {
    activateTab,
    captureLocalPreview,
    /** Lets a held capture finish encoding. */
    finishCapture: () => captured?.(),
    isPreviewCurrent,
    previewCurrent,
    rows,
    container,
    intents,
    present,
    render,
    root,
    uploadTabPreview,
    viewers,
  };
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  feed.value = { admitted: true };
  previews.remembered.length = 0;
  previews.bound.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});

test("the page never opens its own tab: the screen's viewer is the one Open, so nothing races it", () => {
  const f = fixture();
  try {
    f.render(front);
    expect(f.container.textContent).toBe("Presented session");
    expect(f.activateTab).not.toHaveBeenCalled();
    expect(f.intents.count).toBe(1);
    expect(f.viewers.retained).toEqual([
      { sessionId: "session", surfaceId: "tab", options: { asleep: true } },
    ]);
    // A sheet over it, and back: still no ask of the Host, the same single viewer.
    f.render(underSheet);
    f.render(front);
    expect(f.activateTab).not.toHaveBeenCalled();
    expect(f.viewers.open).toBe(1);
  } finally {
    act(() => f.root.unmount());
  }
  expect(f.viewers.open).toBe(0);
  expect(f.intents.count).toBe(0);
});

test("once drawn, the page stays through a brief loss of the Host's admission and leaves only with the app", () => {
  const f = fixture();
  try {
    feed.value = { admitted: false };
    f.render(front);
    expect(f.container.textContent).toBe("Opening…");
    feed.value = { admitted: true };
    f.render(front);
    expect(f.container.textContent).toBe("Presented session");
    // The Host's socket reconnects: the admission drops for a moment, and the page stays.
    feed.value = { admitted: false };
    f.render(front);
    expect(f.container.textContent).toBe("Presented session");
    f.present({ offlineStanding: "offline-covered", offlineStandingUntil: 60_000 });
    expect(f.container.textContent).toBe("Presented session");
    // The app leaving takes it; coming back waits for the Host's admission again.
    f.render(background);
    expect(f.container.textContent).toBe("Opening…");
    expect(f.viewers.open).toBe(0);
    f.present({});
    f.render(front);
    expect(f.container.textContent).toBe("Opening…");
    expect(f.activateTab).not.toHaveBeenCalled();
  } finally {
    act(() => f.root.unmount());
  }
});

test("offline and covered by this phone, the page is drawn without waiting on the Host", () => {
  const f = fixture();
  try {
    feed.value = { admitted: false };
    f.present({ offlineStanding: "offline-covered", offlineStandingUntil: 60_000 });
    f.render(front);
    expect(f.container.textContent).toBe("Presented session");
    expect(f.activateTab).not.toHaveBeenCalled();
  } finally {
    act(() => f.root.unmount());
  }
});

test("a tab this phone no longer holds says so as a fact about the tab", () => {
  const f = fixture({ held: null });
  try {
    f.render(front);
    expect(f.container.textContent).toBe("This tab could not open.");
    expect(f.activateTab).not.toHaveBeenCalled();
  } finally {
    act(() => f.root.unmount());
  }
});

test("leaving the page writes its preview through: painted here at once, then sent to the Host (#810)", async () => {
  const f = fixture();
  try {
    f.render(front);
    expect(f.captureLocalPreview).not.toHaveBeenCalled();
    await act(async () => f.render(underSheet));
    expect(f.captureLocalPreview).toHaveBeenCalledWith("tab");
    await vi.waitFor(() => expect(f.uploadTabPreview).toHaveBeenCalled());
    expect(previews.remembered).toEqual([
      {
        tabId: "tab",
        shot: {
          uri: "file:///preview.jpg",
          width: 390,
          height: 844,
          origin: "https://example.com",
        },
      },
    ]);
    expect(f.uploadTabPreview).toHaveBeenCalledWith("tab", new Uint8Array([1, 2, 3]), "image/jpeg");
    await vi.waitFor(() =>
      expect(previews.bound).toEqual([{ tabId: "tab", preview: { previewId: "preview" } }]),
    );
  } finally {
    act(() => f.root.unmount());
  }
});

test("a tab whose row this phone does not hold is never pictured", async () => {
  const f = fixture();
  try {
    f.rows.tab = undefined;
    f.render(front);
    await act(async () => f.render(underSheet));
    expect(f.captureLocalPreview).not.toHaveBeenCalled();
    expect(previews.remembered).toEqual([]);
    expect(f.uploadTabPreview).not.toHaveBeenCalled();
  } finally {
    act(() => f.root.unmount());
  }
});

test("a Guest tab is never pictured, kept or sent", async () => {
  const f = fixture();
  try {
    f.rows.tab = { kind: "page", profile: null, url: "https://example.com/path" };
    f.render(front);
    await act(async () => f.render(underSheet));
    expect(f.captureLocalPreview).not.toHaveBeenCalled();
    expect(previews.remembered).toEqual([]);
    expect(f.uploadTabPreview).not.toHaveBeenCalled();
  } finally {
    act(() => f.root.unmount());
  }
});

test.each([
  ["closed", (f: ReturnType<typeof fixture>) => (f.rows.tab = undefined)],
  [
    "turned Guest",
    (f: ReturnType<typeof fixture>) =>
      (f.rows.tab = { kind: "page", profile: null, url: "https://example.com/path" }),
  ],
  [
    "moved to another profile",
    (f: ReturnType<typeof fixture>) =>
      (f.rows.tab = { kind: "page", profile: { profileId: "other" }, url: "https://x.example/" }),
  ],
  ["revoked or replaced", (f: ReturnType<typeof fixture>) => (f.previewCurrent.value = false)],
])("a tab %s while its picture encodes keeps and sends nothing", async (_case, change) => {
  const f = fixture({ holdCapture: true });
  try {
    f.render(front);
    await act(async () => f.render(underSheet));
    expect(f.captureLocalPreview).toHaveBeenCalledWith("tab");
    change(f);
    await act(async () => f.finishCapture());
    expect(previews.remembered).toEqual([]);
    expect(f.uploadTabPreview).not.toHaveBeenCalled();
    expect(previews.bound).toEqual([]);
  } finally {
    act(() => f.root.unmount());
  }
});

test("the upload carries the Host tab row's generation, captured before the picture (#13)", async () => {
  const f = fixture();
  try {
    f.rows.tab = { ...f.rows.tab, generation: 4 };
    f.render(front);
    await act(async () => f.render(underSheet));
    await vi.waitFor(() => expect(f.uploadTabPreview).toHaveBeenCalled());
    expect(f.uploadTabPreview).toHaveBeenCalledWith(
      "tab",
      new Uint8Array([1, 2, 3]),
      "image/jpeg",
      { generation: 4 },
    );
  } finally {
    act(() => f.root.unmount());
  }
});

test("a tab reopened at a new generation while its picture encodes keeps and sends nothing (#13)", async () => {
  const f = fixture({ holdCapture: true });
  try {
    f.rows.tab = { ...f.rows.tab, generation: 4 };
    f.render(front);
    await act(async () => f.render(underSheet));
    expect(f.captureLocalPreview).toHaveBeenCalledWith("tab");
    f.rows.tab = { ...f.rows.tab, generation: 5 };
    await act(async () => f.finishCapture());
    expect(previews.remembered).toEqual([]);
    expect(f.uploadTabPreview).not.toHaveBeenCalled();
  } finally {
    act(() => f.root.unmount());
  }
});

test("a tab revoked while its picture uploads keeps the local picture but binds no Host ref", async () => {
  const f = fixture();
  const upload = Promise.withResolvers<{ previewId: string }>();
  f.uploadTabPreview.mockImplementation(() => upload.promise);
  try {
    f.render(front);
    await act(async () => f.render(underSheet));
    await vi.waitFor(() => expect(f.uploadTabPreview).toHaveBeenCalled());
    expect(previews.remembered).toHaveLength(1);
    expect(f.isPreviewCurrent).toHaveBeenCalledWith({
      deploymentId: "deployment",
      surfaceId: "tab",
      generation: 1,
      documentId: "document",
    });
    f.previewCurrent.value = false;
    await act(async () => upload.resolve({ previewId: "preview" }));
    expect(previews.bound).toEqual([]);
  } finally {
    act(() => f.root.unmount());
  }
});

test("an already-ready tab host presents a replacement session it adopts without a second ready (#12)", async () => {
  const { PhoneBrowserTabHost } =
    await vi.importActual<typeof import("./tab-host.js")>("./tab-host.js");
  const presentTab = vi.fn(async () => undefined);
  const hideTab = vi.fn(async () => undefined);
  const manager = {
    presentTab,
    hideTab,
    getTabPresentation: () => null,
    subscribeTab: () => () => undefined,
    goBack: async () => undefined,
  } as unknown as PhoneBrowserManager;
  const onError = vi.fn();
  const root = createRoot(document.createElement("div"));
  const render = (next: PhonePresentationAdmission) =>
    act(() =>
      root.render(<PhoneBrowserTabHost manager={manager} admission={next} onError={onError} />),
    );
  try {
    nativeHost.ready = null;
    render(admission);
    // Nothing is presented before the native host is ready, even as the admission changes.
    render({ ...admission, sessionId: "early" });
    expect(presentTab).not.toHaveBeenCalled();
    render(admission);
    await act(async () => nativeHost.ready?.());
    expect(presentTab).toHaveBeenCalledTimes(1);
    expect(presentTab).toHaveBeenLastCalledWith(admission, "native-host");
    const readyAgain = vi.fn();
    nativeHost.ready = readyAgain;
    const replacement = { ...admission, sessionId: "replacement" };
    await act(async () => render(replacement));
    expect(readyAgain).not.toHaveBeenCalled();
    expect(presentTab).toHaveBeenCalledTimes(2);
    expect(presentTab).toHaveBeenLastCalledWith(replacement, "native-host");
    // The same admission again presents nothing more.
    await act(async () => render({ ...replacement }));
    expect(presentTab).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});
