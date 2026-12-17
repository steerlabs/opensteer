// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { HostClient } from "@opensteer/client/host";
import { controlledClientSession } from "@opensteer/client/test-support";
import { BrowserSurfaceIdSchema } from "@opensteer/core";
import type {
  PhoneBrowserManager,
  PhonePresentationAdmission,
  PhoneTabPresentation,
} from "./manager.js";
import type { PagePresence } from "../ui/page-presence.js";
import { LocalPhoneTab } from "./local-tab.js";

const previews = vi.hoisted(() => ({
  remembered: [] as unknown[],
  bound: [] as unknown[],
  withheld: [] as string[],
}));

vi.mock("@opensteer/client/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@opensteer/client/host")>()),
  rememberLocalTabPreview: (_client: unknown, tabId: string, shot: unknown) =>
    previews.remembered.push({ tabId, shot }),
  bindLocalTabPreviewRef: (_client: unknown, tabId: string, preview: unknown) =>
    previews.bound.push({ tabId, preview }),
  withholdTabPreview: (_client: unknown, tabId: string) => previews.withheld.push(tabId),
}));
vi.mock("@opensteer/client/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@opensteer/client/react")>()),
  forgetTabStill: (_client: unknown, tabId: string) => previews.withheld.push(tabId),
}));
vi.mock("./tab-host.js", () => ({
  PhoneBrowserTabHost: ({ admission }: { admission: PhonePresentationAdmission }) => (
    <div>Presented {admission.sessionId}</div>
  ),
}));

// The real tab host, for its own re-presentation: its native view and screen chrome stand in here.
const nativeHost = vi.hoisted(() => ({ focused: true, ready: null as (() => void) | null }));
vi.mock("react-native", () => ({
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "native-host" }));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => nativeHost.focused,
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
    navigationError: null,
    pendingUrl: null,
    progress: null,
    residency: "live",
    security: "https",
    isGuest: false,
    profileId: "profile",
    history: null,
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
    deploymentId: "deployment",
    session: "authenticated",
    tab: { kind: "page", profile: { profileId: "profile" }, url: "https://example.com/" } as
      Record<string, unknown> | undefined,
  };
  /** Whether the pictured page is still the live one, as this phone's own browser says. */
  const previewCurrent = { value: true };
  let captured: (() => void) | null = null;
  const captureLocalPreview = vi.fn(
    (_surfaceId: string) =>
      new Promise((resolve) => {
        const { nativeGeneration, documentId } = shown;
        captured = () =>
          resolve({
            uri: "file:///preview.jpg",
            width: 390,
            height: 844,
            bytes: new Uint8Array([1, 2, 3]),
            deploymentId: "deployment",
            generation: nativeGeneration,
            documentId,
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
      deploymentId: rows.deploymentId,
      session: rows.session,
      tabs: new Map(rows.tab === undefined ? [] : [["tab", rows.tab]]),
    }),
    uploadTabPreview,
  } as unknown as HostClient;
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (presence: PagePresence, connected = true) =>
    act(() =>
      root.render(
        <LocalPhoneTab
          connected={connected}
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
    hostClient,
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
  nativeHost.focused = true;
  previews.remembered.length = 0;
  previews.bound.length = 0;
  previews.withheld.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("the native page retains metadata without asking the Host to activate it", () => {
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

test("the native view stays mounted from first paint through lost admission and background", () => {
  const f = fixture();
  try {
    const retain = vi.spyOn(f.hostClient, "retainBrowserViewer").mockImplementationOnce(() => {
      throw new Error("stale Host binding");
    });
    f.render(front);
    expect(retain).toHaveBeenCalledOnce();
    expect(f.container.textContent).toBe("Presented session");
    f.render(front, false);
    expect(f.viewers.open).toBe(0);
    f.render(front);
    expect(f.viewers.open).toBe(1);
    expect(f.container.textContent).toBe("Presented session");
    f.present({ offlineStanding: "offline-covered", offlineStandingUntil: 60_000 });
    expect(f.container.textContent).toBe("Presented session");
    const original = f.container.firstChild;
    f.render(background);
    expect(f.container.textContent).toBe("Presented session");
    expect(f.container.firstChild).toBe(original);
    expect(f.viewers.open).toBe(0);
    f.present({});
    f.render(front);
    expect(f.container.firstChild).toBe(original);
    expect(f.container.textContent).toBe("Presented session");
    expect(f.activateTab).not.toHaveBeenCalled();
  } finally {
    act(() => f.root.unmount());
  }
});

test("offline and covered by this phone, the page is drawn without waiting on the Host", () => {
  const f = fixture();
  try {
    f.present({ offlineStanding: "offline-covered", offlineStandingUntil: 60_000 });
    f.render(front, false);
    expect(f.viewers.retained).toEqual([]);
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
          url: "https://example.com/",
          documentKey: "1:document",
        },
      },
    ]);
    expect(f.uploadTabPreview).toHaveBeenCalledWith(
      "tab",
      new Uint8Array([1, 2, 3]),
      "image/jpeg",
      { url: "https://example.com/", documentId: "document" },
    );
    await vi.waitFor(() =>
      expect(previews.bound).toEqual([{ tabId: "tab", preview: { previewId: "preview" } }]),
    );
  } finally {
    act(() => f.root.unmount());
  }
});

test("a settled document gets one preview while mounted, independent of progress and geometry", async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    f.render(front);
    await act(() => vi.advanceTimersByTimeAsync(200));
    f.present({ loading: true, pendingUrl: "https://example.com/next" });
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(f.captureLocalPreview).not.toHaveBeenCalled();
    const next = { url: "https://example.com/next", documentId: "next" };
    f.rows.tab = { ...f.rows.tab, url: next.url };
    f.present(next);
    await act(() => vi.advanceTimersByTimeAsync(300));
    f.present({ ...next, geometryRevision: 3, progress: 1, title: "Ready" });
    expect(f.captureLocalPreview).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(f.captureLocalPreview).toHaveBeenCalledOnce();
    expect(f.uploadTabPreview).toHaveBeenCalledOnce();
    expect(previews.remembered).toHaveLength(1);
    // Returning to front within the 3000ms steady-state throttle does not recapture while mounted;
    // leaving always re-checks protection and captures the latest frame.
    await act(async () => f.render(underSheet));
    expect(f.captureLocalPreview).toHaveBeenCalledTimes(2);
    await act(async () => f.render(front));
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(f.captureLocalPreview).toHaveBeenCalledTimes(2);
    await act(async () => f.render(underSheet));
    expect(f.captureLocalPreview).toHaveBeenCalledTimes(3);
  } finally {
    act(() => f.root.unmount());
  }
});

test("leaving while a preview encodes does not start another capture", async () => {
  vi.useFakeTimers();
  const f = fixture({ holdCapture: true });
  try {
    f.render(front);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(f.captureLocalPreview).toHaveBeenCalledOnce();
    f.render(underSheet);
    expect(f.captureLocalPreview).toHaveBeenCalledOnce();
    await act(async () => f.finishCapture());
    expect(previews.remembered).toHaveLength(1);
  } finally {
    act(() => f.root.unmount());
  }
});

test("the settled page can be pictured once the Host catches up to its URL", async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    const next = { url: "https://example.com/next", documentId: "next" };
    f.present(next);
    f.render(front);
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(f.captureLocalPreview).not.toHaveBeenCalled();
    f.rows.tab = { ...f.rows.tab, url: next.url };
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(f.captureLocalPreview).toHaveBeenCalledOnce();
    expect(f.uploadTabPreview).toHaveBeenCalledOnce();
  } finally {
    act(() => f.root.unmount());
  }
});

test("a busy native snapshot slot is retried once while the page stays live", async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    f.captureLocalPreview.mockResolvedValueOnce(null);
    f.render(front);
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(f.captureLocalPreview).toHaveBeenCalledOnce();
    expect(previews.remembered).toHaveLength(0);
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(f.captureLocalPreview).toHaveBeenCalledTimes(2);
    expect(previews.remembered).toHaveLength(1);
    f.captureLocalPreview.mockResolvedValue(null);
    f.present({ documentId: "next" });
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(f.captureLocalPreview).toHaveBeenCalledTimes(4);
    expect(previews.remembered).toHaveLength(1);
  } finally {
    act(() => f.root.unmount());
  }
});

test("an older upload cannot bind its ref to a newer local capture", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const upload = Promise.withResolvers<{ previewId: string }>();
  f.uploadTabPreview.mockImplementationOnce(() => upload.promise);
  try {
    f.render(front);
    await act(() => vi.advanceTimersByTimeAsync(4000));
    expect(previews.remembered).toHaveLength(1);
    await act(async () => f.render(underSheet));
    expect(previews.remembered).toHaveLength(2);
    await act(async () => upload.resolve({ previewId: "older" }));
    expect(previews.bound).toEqual([{ tabId: "tab", preview: { previewId: "preview" } }]);
  } finally {
    act(() => f.root.unmount());
  }
});

test("a valid upload still binds if its document was parked after capture", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const upload = Promise.withResolvers<{ previewId: string }>();
  f.uploadTabPreview.mockImplementationOnce(() => upload.promise);
  try {
    f.render(front);
    await act(() => vi.advanceTimersByTimeAsync(400));
    f.present({ state: "retained", residency: "retained", mount: false, live: false });
    await act(async () => upload.resolve({ previewId: "parked" }));
    expect(f.captureLocalPreview).toHaveBeenCalledOnce();
    expect(previews.bound).toEqual([{ tabId: "tab", preview: { previewId: "parked" } }]);
  } finally {
    act(() => f.root.unmount());
  }
});

test.each([
  { isGuest: true },
  { profileId: null },
  { mount: false, live: false },
  { loading: true },
  { pendingUrl: "https://example.com/next" },
  { navigationFailed: true },
  { url: "about:blank" },
  { documentId: "" },
  {
    dialog: {
      id: "dialog",
      type: "alert" as const,
      surfaceId: BrowserSurfaceIdSchema.parse("tab"),
      message: "Modal",
    },
  },
])("skips a page that cannot be pictured %o", async (page) => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    f.present(page);
    f.render(front);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    f.render(underSheet);
    expect(f.captureLocalPreview).not.toHaveBeenCalled();
    expect(previews.remembered).toHaveLength(0);
    expect(f.uploadTabPreview).not.toHaveBeenCalled();
  } finally {
    act(() => f.root.unmount());
  }
});

test.each([
  { state: "unavailable", unavailableCode: "protected" },
  { state: "unavailable", unavailableCode: "locked" },
  { profile: { profileId: "other" } },
  { url: "https://example.com/other" },
  { url: "https://other.example/" },
  { loading: true },
])("skips a protected or mismatched Host row %o", async (row) => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    f.rows.tab = { ...f.rows.tab, ...row };
    f.render(front);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    f.render(underSheet);
    expect(f.captureLocalPreview).not.toHaveBeenCalled();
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
  ["signed out", (f: ReturnType<typeof fixture>) => (f.rows.session = "authentication-required")],
  ["switched deployments", (f: ReturnType<typeof fixture>) => (f.rows.deploymentId = "other")],
  [
    "protected",
    (f: ReturnType<typeof fixture>) =>
      (f.rows.tab = { ...f.rows.tab, state: "unavailable", unavailableCode: "protected" }),
  ],
  [
    "navigated in the Host",
    (f: ReturnType<typeof fixture>) =>
      (f.rows.tab = { ...f.rows.tab, url: "https://example.com/next" }),
  ],
  [
    "navigated in the WebView",
    (f: ReturnType<typeof fixture>) => f.present({ url: "https://example.com/next" }),
  ],
  ["loading a new document", (f: ReturnType<typeof fixture>) => f.present({ loading: true })],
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
      { generation: 4, url: "https://example.com/", documentId: "document" },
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

test("serializes per-tab uploads so an older slow upload can never overtake a newer exit upload", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const firstUpload = Promise.withResolvers<{ previewId: string }>();
  const secondUpload = Promise.withResolvers<{ previewId: string }>();
  let uploadCalls = 0;
  f.uploadTabPreview.mockImplementation(() =>
    ++uploadCalls === 1 ? firstUpload.promise : secondUpload.promise,
  );
  f.captureLocalPreview
    .mockResolvedValueOnce({
      uri: "file:///shot-1.jpg",
      bytes: new Uint8Array([1]),
      width: 390,
      height: 844,
      deploymentId: "deployment",
      generation: 1,
      documentId: "document",
    })
    .mockResolvedValueOnce({
      uri: "file:///shot-2.jpg",
      bytes: new Uint8Array([2]),
      width: 390,
      height: 844,
      deploymentId: "deployment",
      generation: 1,
      documentId: "document",
    });
  try {
    f.render(front);
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(f.uploadTabPreview).toHaveBeenCalledTimes(1);
    expect(previews.remembered).toHaveLength(1);

    // 600ms later user leaves the tab while upload #1 is still in flight.
    await act(async () => vi.advanceTimersByTimeAsync(600));
    await act(async () => f.render(underSheet));
    await act(async () => Promise.resolve());
    // Local cache updates immediately with shot-2, while upload #2 waits for upload #1 to settle.
    expect(previews.remembered).toHaveLength(2);
    expect(f.uploadTabPreview).toHaveBeenCalledTimes(1);

    // Resolving upload #1 must NOT bind its stale ref and unlocks upload #2 in strict order.
    await act(async () => firstUpload.resolve({ previewId: "stale-1" }));
    expect(previews.bound).toEqual([]);
    await act(async () => Promise.resolve());
    expect(f.uploadTabPreview).toHaveBeenCalledTimes(2);
    expect(f.uploadTabPreview).toHaveBeenLastCalledWith("tab", new Uint8Array([2]), "image/jpeg", {
      url: "https://example.com/",
      documentId: "document",
    });
    await act(async () => secondUpload.resolve({ previewId: "fresh-2" }));
    expect(previews.bound).toEqual([{ tabId: "tab", preview: { previewId: "fresh-2" } }]);
  } finally {
    act(() => f.root.unmount());
  }
});

test("an already-ready tab host presents a replacement session it adopts without a second ready (#12)", async () => {
  const { PhoneBrowserTabHost } =
    await vi.importActual<typeof import("./tab-host.js")>("./tab-host.js");
  const presentTab = vi.fn(async () => undefined);
  const hideTab = vi.fn(async () => undefined);
  let page = presentation();
  const manager = {
    presentTab,
    hideTab,
    getTabPresentation: () => page,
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
    for (const mount of [true, false]) {
      nativeHost.focused = false;
      await act(async () => render(replacement));
      page = presentation({ mount });
      nativeHost.focused = true;
      await act(async () => render(replacement));
      // A retained page needs no extra mount unless a popup took its visible slot.
      expect(presentTab).toHaveBeenCalledTimes(mount ? 2 : 3);
      expect(hideTab).not.toHaveBeenCalled();
    }
    expect(onError).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

test("protected capture immediately withholds prior preview without retrying", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.captureLocalPreview.mockResolvedValue({
    protected: true,
    deploymentId: "deployment",
    generation: 1,
    documentId: "document",
  });
  try {
    f.render(front);
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(f.captureLocalPreview).toHaveBeenCalledTimes(1);
    expect(previews.withheld).toEqual(["tab"]);
    expect(previews.remembered).toHaveLength(0);
    expect(f.uploadTabPreview).not.toHaveBeenCalled();
    // No busy-slot 800ms retry after an explicit protected refusal.
    await act(() => vi.advanceTimersByTimeAsync(1_200));
    expect(f.captureLocalPreview).toHaveBeenCalledTimes(1);
  } finally {
    act(() => f.root.unmount());
  }
});

test("exit skips redundant upload when settled bytes are identical and Host still holds the ref", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.uploadTabPreview.mockImplementation(async () => {
    const preview = { ref: "ref-same", width: 390, height: 844 };
    f.rows.tab = { ...f.rows.tab!, preview };
    return preview as unknown as { previewId: string };
  });
  try {
    f.render(front);
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(f.uploadTabPreview).toHaveBeenCalledTimes(1);
    // Leave immediately (20ms later!) with identical JPEG bytes -> capture checks protection, upload deduplicated.
    await act(() => vi.advanceTimersByTimeAsync(20));
    await act(async () => f.render(underSheet));
    expect(f.captureLocalPreview).toHaveBeenCalledTimes(2);
    expect(f.uploadTabPreview).toHaveBeenCalledTimes(1);
  } finally {
    act(() => f.root.unmount());
  }
});

test("rapid exit (<500ms after settled capture) still checks protection and immediately withholds", async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    f.render(front);
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(f.captureLocalPreview).toHaveBeenCalledTimes(1);
    expect(previews.withheld).toEqual([]);
    // 25ms later, page reveals a sensitive field and user rapidly exits.
    f.captureLocalPreview.mockResolvedValueOnce({
      protected: true,
      deploymentId: "deployment",
      generation: 1,
      documentId: "document",
    });
    await act(() => vi.advanceTimersByTimeAsync(25));
    await act(async () => f.render(underSheet));
    expect(f.captureLocalPreview).toHaveBeenCalledTimes(2);
    expect(previews.withheld).toEqual(["tab"]);
  } finally {
    act(() => f.root.unmount());
  }
});
