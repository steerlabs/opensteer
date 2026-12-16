// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TabIdSchema, createId } from "@opensteer/core";
import { tabFixture, tabStoreFixture } from "@opensteer/client/test-support";
import type { PluginEntry, TranscriptFixtureSnapshot } from "@opensteer/client/host";
import { useAppView, usePlugin } from "@opensteer/client/react";
import { MockHostClient } from "@opensteer/client/mock";
import { AppCard } from "./app-card.js";
import { TranscriptHostClientContext } from "../attachments/message-attachments.js";
import { ToastProvider } from "../toast.js";
import type { WorkspaceNavigation } from "../workspace/navigation.js";
import { WorkspaceProvider } from "../workspace/workspace-context.js";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", undefined);
  vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue({
    postMessage: vi.fn(),
  } as unknown as Window);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const pluginId = "app_11111111-1111-4111-8111-111111111111";
const appUrl = `https://host.test/v1/plugin-pages/${pluginId}/dark/${"a".repeat(43)}/`;
const entry: PluginEntry = {
  pluginId,
  createdAt: new Date().toISOString(),
  id: "plugin:event",
  kind: "plugin",
  runId: createId("run"),
  title: "Budget",
  version: 1,
};
const metadata = { title: "Budget" };
async function mount(
  client: MockHostClient,
  count = 1,
  frame: (card: ReactNode) => ReactNode = (card) => card,
) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      frame(
        <TranscriptHostClientContext value={client}>
          {Array.from({ length: count }, (_, index) => (
            <AppCard key={index} entry={entry} />
          ))}
        </TranscriptHostClientContext>,
      ),
    ),
  );
  return container;
}
const tab = tabFixture({
  tabId: TabIdSchema.parse("tab_11111111-1111-4111-8111-111111111111"),
  kind: "plugin",
  pluginId,
  title: "Budget",
});
const destination = { kind: "tab", tabId: tab.tabId } as const;
/** A workspace around the card and a Host whose open tabs the test moves. */
function inWorkspace(client: MockHostClient) {
  let snapshot = client.getSnapshot();
  const listeners = new Set<() => void>();
  vi.spyOn(client, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  vi.spyOn(client, "getSnapshot").mockImplementation(() => snapshot);
  vi.spyOn(client, "viewPluginPage").mockResolvedValue({ title: metadata.title, url: appUrl });
  const showPlace = vi.fn();
  const nav = { showPlace, beginPlaceOperation: () => showPlace } as unknown as WorkspaceNavigation;
  return {
    frame: (card: ReactNode) => (
      <ToastProvider>
        <MemoryRouter>
          <WorkspaceProvider attention={0} nav={nav} openDrawer={() => undefined}>
            {card}
          </WorkspaceProvider>
        </MemoryRouter>
      </ToastProvider>
    ),
    setOpen: async (open: boolean) => {
      snapshot = { ...snapshot, tabs: tabStoreFixture(open ? [tab] : []) };
      await act(async () => {
        for (const listener of listeners) listener();
      });
    },
    showPlace,
  };
}
it("uses an opaque sandbox, caps tall inline content, ignores foreign messages, and stays readable without height reports", async () => {
  const client = new MockHostClient();
  vi.spyOn(client, "viewPluginPage").mockResolvedValue({
    title: metadata.title,
    url: "https://host.test/app?version=1",
  });
  const container = await mount(client);
  const frame = container.querySelector("iframe")!;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-popups");
  expect(frame.hasAttribute("loading")).toBe(false);
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(frame.style.height).toBe("280px");
  await act(() => frame.dispatchEvent(new Event("load")));
  expect(container.querySelector("iframe")).toBe(frame);
  await act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        origin: "null",
        data: { type: "opensteer-app:ready" },
      }),
    ),
  );
  await act(() => frame.dispatchEvent(new Event("load")));
  expect(container.textContent).not.toContain("Loading app");
  await act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        origin: "null",
        data: { type: "opensteer-app:size", height: 30_000 },
      }),
    ),
  );
  expect(frame.style.height).toBe("640px");
  await act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window,
        origin: "null",
        data: { type: "opensteer-app:size", height: 160 },
      }),
    ),
  );
  expect(frame.style.height).toBe("640px");
});
it("reloads already-rendered cards on republish", async () => {
  const client = new MockHostClient();
  let snapshot = client.getSnapshot();
  let latest = 1;
  const listeners = new Set<() => void>();
  vi.spyOn(client, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  vi.spyOn(client, "getSnapshot").mockImplementation(() => snapshot);
  const read = vi.spyOn(client, "viewPluginPage").mockImplementation(async () => ({
    title: `Budget ${latest}`,
    url: appUrl,
  }));
  const container = await mount(client, 2);
  expect(read).toHaveBeenCalledTimes(2);
  const original = container.querySelector("iframe");
  latest = 2;
  snapshot = { ...snapshot, pluginViewVersions: { [pluginId]: 2 } };
  await act(async () => {
    for (const listener of listeners) listener();
  });
  expect([...container.querySelectorAll("iframe")].map((frame) => frame.src)).toEqual([
    appUrl,
    appUrl,
  ]);
  expect(container.querySelector(".app-card__header")?.textContent).toContain("Budget 2");
  expect(container.querySelector("iframe")).not.toBe(original);
});
it("opens as a tab at once, runs no second copy there, and comes back live when the tab closes", async () => {
  const client = new MockHostClient();
  const { frame, setOpen, showPlace } = inWorkspace(client);
  const opened = Promise.withResolvers<typeof tab>();
  const open = vi.spyOn(client, "openTab").mockReturnValue(opened.promise);
  const container = await mount(client, 1, frame);
  expect(container.querySelector("iframe")).not.toBeNull();
  await act(async () =>
    container.querySelector<HTMLButtonElement>(".app-card__header button")!.click(),
  );
  expect(open).toHaveBeenCalledExactlyOnceWith({ kind: "plugin", pluginId });
  await setOpen(true);
  await act(async () => opened.resolve(tab));
  expect(showPlace).toHaveBeenCalledExactlyOnceWith(destination);
  expect(container.querySelector("iframe")).toBeNull();
  expect(container.querySelector(".app-card__title")?.textContent).toBe("Budget");
  showPlace.mockClear();
  await act(async () => container.querySelector<HTMLButtonElement>(".app-card__go")!.click());
  expect(showPlace).toHaveBeenCalledExactlyOnceWith(destination);
  await setOpen(false);
  expect(container.querySelector("iframe")?.src).toBe(appUrl);
});

it("coalesces concurrent in-flight usePlugin reads, reads fresh on later remounts, and retries after failures", async () => {
  const client = new MockHostClient();
  let snapshot = {
    ...client.getSnapshot(),
    pluginsRevision: 0,
    pluginsResyncRevision: 0,
    pluginRecordVersions: {} as Record<string, number>,
  };
  const listeners = new Set<() => void>();
  vi.spyOn(client, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  vi.spyOn(client, "getSnapshot").mockImplementation(() => snapshot);
  const rpc = client.rpc;
  const detail = await rpc["plugins.get"]({ pluginId: "plg_linear" });
  if (!detail.ok) throw new Error("Missing mock plugin");
  const firstRead = Promise.withResolvers<typeof detail>();
  const makePlugin = (name: string) => ({
    ...detail,
    data: { ...detail.data, plugin: { ...detail.data.plugin, id: pluginId, name } },
  });
  const getPlugin = vi.fn(rpc["plugins.get"]).mockReturnValueOnce(firstRead.promise);
  Object.defineProperty(client, "rpc", {
    value: new Proxy(rpc, {
      get: (target, name) => (name === "plugins.get" ? getPlugin : Reflect.get(target, name)),
    }),
  });

  function Reader({ label }: { readonly label: string }) {
    const { plugin } = usePlugin(client, pluginId);
    return <span data-reader={label}>{plugin?.plugin.name ?? "pending"}</span>;
  }

  const container = document.createElement("div");
  root = createRoot(container);
  // Two siblings mounting together share a single in-flight plugins.get RPC.
  await act(async () =>
    root!.render(
      <>
        <Reader key="a" label="a" />
        <Reader key="b" label="b" />
      </>,
    ),
  );
  expect(getPlugin).toHaveBeenCalledTimes(1);
  await act(async () => firstRead.resolve(makePlugin("First")));
  expect(container.textContent).toBe("FirstFirst");

  // Once settled, a late-mounting reader issues a fresh read instead of inheriting stale data.
  getPlugin.mockResolvedValueOnce(makePlugin("Fresh"));
  await act(async () =>
    root!.render(
      <>
        <Reader key="a" label="a" />
        <Reader key="b" label="b" />
        <Reader key="c" label="c" />
      </>,
    ),
  );
  expect(getPlugin).toHaveBeenCalledTimes(2);
  expect(container.querySelector('[data-reader="c"]')?.textContent).toBe("Fresh");

  // Unrelated app record changes do not refetch this pluginId.
  await act(async () => {
    snapshot = {
      ...snapshot,
      pluginsRevision: 1,
      pluginRecordVersions: { "app_99999999-9999-4999-8999-999999999999": 1 },
    };
    for (const listener of listeners) listener();
  });
  expect(getPlugin).toHaveBeenCalledTimes(2);

  // A failed read is never cached; the next revision or mount retries cleanly.
  getPlugin
    .mockRejectedValueOnce(new Error("transient"))
    .mockResolvedValueOnce(makePlugin("Recovered"));
  await act(async () => {
    snapshot = {
      ...snapshot,
      pluginsRevision: 2,
      pluginRecordVersions: { ...snapshot.pluginRecordVersions, [pluginId]: 1 },
    };
    for (const listener of listeners) listener();
  });
  expect(getPlugin).toHaveBeenCalledTimes(3);
  await act(async () =>
    root!.render(
      <>
        <Reader key="a" label="a" />
        <Reader key="d" label="d" />
      </>,
    ),
  );
  expect(getPlugin).toHaveBeenCalledTimes(4);
  expect(container.querySelector('[data-reader="d"]')?.textContent).toBe("Recovered");
});
it("says why an open failed and leaves the running card usable", async () => {
  const client = new MockHostClient();
  await client.load();
  const { frame } = inWorkspace(client);
  const open = vi
    .spyOn(client, "openTab")
    .mockRejectedValue(new Error("This Host does not know app tabs."));
  const container = await mount(client, 1, frame);
  const running = container.querySelector("iframe");
  const button = container.querySelector<HTMLButtonElement>(".app-card__header button")!;
  await act(async () => button.click());
  // A lost or unexplained answer is said honestly, never as the exception's text.
  expect(document.querySelector(".toast")?.textContent).toContain(
    "Couldn't confirm this app opened.",
  );
  expect(container.querySelector("iframe")).toBe(running);
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(open).toHaveBeenCalledTimes(2);
});
it("stays inline where there is no stage to open it in", async () => {
  const client = new MockHostClient();
  vi.spyOn(client, "viewPluginPage").mockResolvedValue({ title: metadata.title, url: appUrl });
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...client.getSnapshot(),
    tabs: tabStoreFixture([tab]),
  });
  const container = await mount(client);
  expect(container.querySelector("iframe")).not.toBeNull();
  expect(container.querySelector("button")).toBeNull();
});
it("offers retry when a view read fails", async () => {
  const client = new MockHostClient();
  vi.spyOn(client, "viewPluginPage")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ title: metadata.title, url: "https://host.test/app" });
  const container = await mount(client);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not load");
  await act(async () =>
    (container.querySelector('[role="alert"] button') as HTMLButtonElement).click(),
  );
  expect(container.querySelector("iframe")).not.toBeNull();
});

it("passes a theme change to the existing frame without reloading the interactive app", async () => {
  const client = new MockHostClient();
  const read = vi
    .spyOn(client, "viewPluginPage")
    .mockResolvedValue({ title: metadata.title, url: "https://host.test/app" });
  const previous = document.documentElement.style.colorScheme;
  try {
    document.documentElement.style.colorScheme = "dark";
    const container = await mount(client);
    const frame = container.querySelector("iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    await act(() =>
      window.dispatchEvent(
        new MessageEvent("message", {
          source: frame.contentWindow,
          origin: "null",
          data: { type: "opensteer-app:ready" },
        }),
      ),
    );
    await act(async () => {
      document.documentElement.style.colorScheme = "light";
    });
    expect(post).toHaveBeenCalledWith({ type: "opensteer-app:theme", theme: "light" }, "*");
    expect(container.querySelector("iframe")).toBe(frame);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      pluginId,
      "dark",
      expect.any(AbortSignal),
      undefined,
    );
  } finally {
    await act(async () => {
      document.documentElement.style.colorScheme = previous;
    });
  }
});

it("retries a document that loaded without its bootstrap, ignoring forged ready messages", async () => {
  const client = new MockHostClient();
  const read = vi
    .spyOn(client, "viewPluginPage")
    .mockResolvedValueOnce({ title: metadata.title, url: "https://host.test/app?expired" })
    .mockResolvedValue({ title: metadata.title, url: "https://host.test/app?fresh" });
  const container = await mount(client);
  const expired = container.querySelector("iframe")!;
  await act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window,
        origin: "null",
        data: { type: "opensteer-app:ready" },
      }),
    ),
  );
  await act(() => expired.dispatchEvent(new Event("load")));
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  await act(async () =>
    (container.querySelector('[role="alert"] button') as HTMLButtonElement).click(),
  );
  const fresh = container.querySelector("iframe")!;
  expect(fresh.src).toBe("https://host.test/app?fresh");
  await act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source: fresh.contentWindow,
        origin: "null",
        data: { type: "opensteer-app:ready" },
      }),
    ),
  );
  await act(() => fresh.dispatchEvent(new Event("load")));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});

it("keeps a live app view during a link blip and invalidates it for a publication", async () => {
  const client = new MockHostClient();
  let snapshot = client.getSnapshot();
  const listeners = new Set<() => void>();
  vi.spyOn(client, "getSnapshot").mockImplementation(() => snapshot);
  vi.spyOn(client, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  const read = vi
    .spyOn(client, "viewPluginPage")
    .mockResolvedValue({ title: metadata.title, url: appUrl });
  function Probe() {
    const { view } = useAppView(client, pluginId, "dark");
    return <span>{view?.url ?? "loading"}</span>;
  }
  const container = document.createElement("div");
  root = createRoot(container);
  await act(async () => root!.render(<Probe />));
  expect(container.textContent).toBe(appUrl);
  const gate = Promise.withResolvers<{ title: string; url: string }>();
  read.mockImplementation(() => gate.promise);
  try {
    await act(async () => {
      snapshot = { ...snapshot, connection: "connecting" };
      for (const listener of listeners) listener();
    });
    expect(container.textContent).toBe(appUrl);
    await act(async () => {
      snapshot = { ...snapshot, connection: "connected" };
      for (const listener of listeners) listener();
    });
    expect(container.textContent).toBe(appUrl);
    await act(async () => {
      snapshot = { ...snapshot, pluginViewVersions: { [pluginId]: 2 } };
      for (const listener of listeners) listener();
    });
    expect(container.textContent).toBe("loading");
  } finally {
    await act(async () => gate.resolve({ title: metadata.title, url: appUrl }));
  }
});

it("waits while a networked Home's app name gets its certificate, and offers a retry or its own page when the frame cannot load", async () => {
  const { appOriginFrameSandbox, appOriginKey } = await import("@opensteer/shared/appFrame");
  const origin = `https://${appOriginKey(pluginId)}.cc-1234.home-trial.example.test`;
  const client = new MockHostClient();
  const read = vi
    .spyOn(client, "viewPluginPage")
    .mockResolvedValueOnce({ title: metadata.title, url: `${origin}/?opensteer-ticket=first` })
    .mockResolvedValue({ title: metadata.title, url: `${origin}/?opensteer-ticket=fresh` });
  const container = await mount(client);
  const first = container.querySelector("iframe")!;
  expect(first.getAttribute("sandbox")).toBe(appOriginFrameSandbox);
  // The first open of a name waits on its certificate: the view keeps loading meanwhile.
  expect(container.textContent).toContain("Loading app");
  expect(container.querySelector('[role="alert"]')).toBeNull();
  // A handshake that fails has no page of the app's, and a browser that keeps no cookie for an app
  // in another site's frame gets the Home's refusal: either never says it is ready, and the view
  // offers to try again, or to open the app as a page of its own with a fresh ticket.
  await act(() => first.dispatchEvent(new Event("load")));
  const alert = container.querySelector('[role="alert"]')!;
  expect(alert).not.toBeNull();
  const [again, outside] = [...alert.querySelectorAll("button")];
  expect(outside?.textContent).toBe("Open in a new window");
  const opened = { opener: window as unknown, location: { replace: vi.fn() }, close: vi.fn() };
  const open = vi.fn(() => opened);
  vi.stubGlobal("open", open);
  await act(async () => outside!.click());
  // Opened within the press, with no way back to this page, then sent to a fresh entry.
  expect(open).toHaveBeenCalledExactlyOnceWith("", "_blank");
  expect(opened.opener).toBeNull();
  await vi.waitFor(() =>
    expect(opened.location.replace).toHaveBeenCalledExactlyOnceWith(
      `${origin}/?opensteer-ticket=fresh`,
    ),
  );
  vi.unstubAllGlobals();
  await act(async () => again!.click());
  const fresh = container.querySelector("iframe")!;
  expect(fresh.src).toBe(`${origin}/?opensteer-ticket=fresh`);
  await act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source: fresh.contentWindow,
        origin,
        data: { type: "opensteer-app:ready" },
      }),
    ),
  );
  await act(() => fresh.dispatchEvent(new Event("load")));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.textContent).not.toContain("Loading app");
  expect(read).toHaveBeenCalledTimes(3);
});

it("keeps real-origin frames isolated and authenticates their messages under the desktop parent", async () => {
  const { appOriginFrameSandbox, appOriginKey } = await import("@opensteer/shared/appFrame");
  const url = `https://${appOriginKey(pluginId)}-${"1".repeat(32)}.example.test/?opensteer-ticket=test`;
  vi.stubGlobal("location", { protocol: "app:" });
  const client = new MockHostClient();
  vi.spyOn(client, "viewPluginPage").mockResolvedValue({ title: metadata.title, url });
  const container = await mount(client);
  const frame = container.querySelector("iframe")!;
  expect(frame.src).toBe(url);
  expect(frame.getAttribute("sandbox")).toBe(appOriginFrameSandbox);
  const send = async (origin: string, source: Window | null = frame.contentWindow) => {
    await act(() =>
      window.dispatchEvent(
        new MessageEvent("message", { source, origin, data: { type: "opensteer-app:ready" } }),
      ),
    );
  };
  await send("null");
  await send("https://evil.test");
  await send(new URL(url).origin, window);
  expect(container.textContent).toContain("Loading app");
  await send(new URL(url).origin);
  await act(() => frame.dispatchEvent(new Event("load")));
  expect(container.textContent).not.toContain("Loading app");
  expect(frame.contentWindow!.postMessage).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "opensteer-app:theme" }),
    new URL(url).origin,
  );
});

it("retains a running origin across reconnect tickets and refreshes it on every identity or publication change", async () => {
  const { appOriginKey } = await import("@opensteer/shared/appFrame");
  let origin = `http://${appOriginKey(pluginId)}.localhost:4310`;
  const client = new MockHostClient();
  let snapshot: TranscriptFixtureSnapshot = { ...client.getSnapshot(), connection: "connected" };
  const listeners = new Set<() => void>();
  vi.spyOn(client, "getSnapshot").mockImplementation(() => snapshot);
  vi.spyOn(client, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  let ticket = 0;
  const read = vi.spyOn(client, "viewPluginPage").mockImplementation(async () => ({
    title: metadata.title,
    url: `${origin}/?opensteer-ticket=${++ticket}`,
  }));
  let state: ReturnType<typeof useAppView>;
  let id = pluginId;
  function Probe() {
    state = useAppView(client, id, "dark");
    return <span>{state.view?.url}</span>;
  }
  const container = document.createElement("div");
  root = createRoot(container);
  await act(async () => root!.render(<Probe />));
  const initial = container.textContent;
  for (const connection of ["connecting", "connected"] as const) {
    await act(async () => {
      snapshot = { ...snapshot, connection };
      for (const listener of listeners) listener();
    });
    expect(container.textContent).toBe(initial);
  }
  expect(read).toHaveBeenCalledTimes(3);
  for (const change of [
    // Recovery can replace the session silently, and the running app's cookie dies with the old one.
    () => {
      snapshot = { ...snapshot, sessionId: createId("authSession") };
    },
    () => {
      snapshot = { ...snapshot, pluginViewVersions: { [pluginId]: 2 } };
    },
    () => {
      snapshot = { ...snapshot, user: { ...snapshot.user!, id: createId("user") } };
    },
    () => {
      snapshot = { ...snapshot, deploymentId: "dep_22222222-2222-4222-8222-222222222222" };
    },
    () => {
      state.retry();
    },
    () => {
      id = "app_22222222-2222-4222-8222-222222222222";
      root!.render(<Probe />);
    },
  ]) {
    const previous = container.textContent;
    await act(async () => {
      change();
      for (const listener of listeners) listener();
    });
    expect(container.textContent).not.toBe(previous);
  }
  for (const nextOrigin of [
    `http://${appOriginKey(pluginId)}.localhost:4311`,
    "https://host.test/v1/plugin-pages/legacy/dark/token/",
  ]) {
    const previous = container.textContent;
    origin = nextOrigin;
    await act(async () => {
      snapshot = { ...snapshot, connection: "connecting" };
      for (const listener of listeners) listener();
    });
    expect(container.textContent).not.toBe(previous);
    const next = container.textContent;
    await act(async () => {
      snapshot = { ...snapshot, connection: "connected" };
      for (const listener of listeners) listener();
    });
    if (origin.startsWith("https://host.test")) expect(container.textContent).not.toBe(next);
    else expect(container.textContent).toBe(next);
  }
});

it("keeps the legacy document opaque when desktop rewrites its capability URL", async () => {
  vi.stubGlobal("location", { protocol: "app:" });
  const client = new MockHostClient();
  vi.spyOn(client, "viewPluginPage").mockResolvedValue({ title: metadata.title, url: appUrl });
  const container = await mount(client);
  const frame = container.querySelector("iframe")!;
  expect(frame.getAttribute("src")).toBe(`opensteer-app://view${new URL(appUrl).pathname}`);
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-popups");
});

it("renders nothing and skips viewPluginPage when the plugin has no page", async () => {
  const client = new MockHostClient();
  const rpc = client.rpc;
  const detail = await rpc["plugins.get"]({ pluginId: "plg_linear" });
  if (!detail.ok) throw new Error("Missing mock plugin");
  const getPlugin = vi.fn(async () => ({
    ...detail,
    data: { ...detail.data, plugin: { ...detail.data.plugin, id: pluginId, hasPage: false } },
  }));
  Object.defineProperty(client, "rpc", {
    value: new Proxy(rpc, {
      get: (target, name) => (name === "plugins.get" ? getPlugin : Reflect.get(target, name)),
    }),
  });
  const view = vi
    .spyOn(client, "viewPluginPage")
    .mockRejectedValue(
      Object.assign(new Error("Plugin page is unavailable"), { reason: "plugin-no-page" }),
    );
  const container = await mount(client);
  expect(container.querySelector("section.app-card")).toBeNull();
  expect(container.textContent).toBe("");
  expect(view.mock.calls.length).toBeLessThanOrEqual(1);
});

it("renders nothing when viewPluginPage refuses with plugin-no-page before plugin metadata loads", async () => {
  const client = new MockHostClient();
  const rpc = client.rpc;
  const never = new Promise<never>(() => undefined);
  Object.defineProperty(client, "rpc", {
    value: new Proxy(rpc, {
      get: (target, name) => (name === "plugins.get" ? () => never : Reflect.get(target, name)),
    }),
  });
  vi.spyOn(client, "viewPluginPage").mockRejectedValue(
    Object.assign(new Error("Plugin page is unavailable"), { reason: "plugin-no-page" }),
  );
  const container = await mount(client);
  expect(container.querySelector("section.app-card")).toBeNull();
  expect(container.textContent).toBe("");
});

it("shows a clean turned-off status with Settings link and no Open button when the plugin is off", async () => {
  const client = new MockHostClient();
  const { frame } = inWorkspace(client);
  const rpc = client.rpc;
  const detail = await rpc["plugins.get"]({ pluginId: "plg_linear" });
  if (!detail.ok) throw new Error("Missing mock plugin");
  const getPlugin = vi.fn(async () => ({
    ...detail,
    data: {
      ...detail.data,
      plugin: {
        ...detail.data.plugin,
        id: pluginId,
        name: "Budget",
        hasPage: true,
        access: "off" as const,
      },
    },
  }));
  Object.defineProperty(client, "rpc", {
    value: new Proxy(rpc, {
      get: (target, name) => (name === "plugins.get" ? getPlugin : Reflect.get(target, name)),
    }),
  });
  const view = vi
    .spyOn(client, "viewPluginPage")
    .mockRejectedValue(
      Object.assign(new Error("Plugin page is unavailable"), { reason: "plugin-off" }),
    );
  const container = await mount(client, 1, frame);
  expect(container.querySelector("section.app-card")).not.toBeNull();
  expect(container.textContent).toContain("Budget");
  expect(container.textContent).toContain(
    "Set this plugin to Allow in Settings → Plugins to open its page.",
  );
  expect(container.textContent).not.toContain("Could not load this app");
  expect(container.querySelector("button")).toBeNull();
  expect(container.querySelector<HTMLAnchorElement>("a")?.getAttribute("href")).toBe(
    `/settings/plugins/installed/${pluginId}`,
  );
  expect(view.mock.calls.length).toBeLessThanOrEqual(1);
});

it("shows the turned-off status when viewPluginPage refuses with plugin-off before plugin metadata loads", async () => {
  const client = new MockHostClient();
  const { frame } = inWorkspace(client);
  const rpc = client.rpc;
  const never = new Promise<never>(() => undefined);
  Object.defineProperty(client, "rpc", {
    value: new Proxy(rpc, {
      get: (target, name) => (name === "plugins.get" ? () => never : Reflect.get(target, name)),
    }),
  });
  vi.spyOn(client, "viewPluginPage").mockRejectedValue(
    Object.assign(new Error("Plugin page is unavailable"), { reason: "plugin-off" }),
  );
  const container = await mount(client, 1, frame);
  expect(container.textContent).toContain(
    "Set this plugin to Allow in Settings → Plugins to open its page.",
  );
  expect(container.textContent).not.toContain("Could not load this app");
  expect(container.querySelector("button")).toBeNull();
});
