// @vitest-environment happy-dom

import type { HostClient } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import type { PluginChange, PluginSummaryView } from "@opensteer/protocol";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * The Apps page on a phone: a launcher of the plugins that have a page, read
 * from the one plugin catalogue with `hasPage`, over the mock Host.
 *
 * What can go wrong:
 * - the list is read before anyone opens the page, or on a plugins change
 *   while it is out of view, costing a round trip on cellular;
 * - it asks for every plugin, not only those with a page;
 * - a plugin a connected agent published with no chat says "Chat deleted";
 * - Open opens nothing, or opens an app tab rather than the plugin's;
 * - a card has its own settings or removal instead of leading to the plugin
 *   in Settings → Plugins.
 */

const harness = vi.hoisted(() => ({
  client: null as HostClient | null,
  dispatch: [] as { type: string; payload?: unknown }[],
  focused: true,
}));
vi.mock(
  "react-native",
  async () => (await import("../../test-support/tab-screen-mocks.js")).reactNative,
);
vi.mock("../theme.js", async () => (await import("../../test-support/tab-screen-mocks.js")).theme);
vi.mock(
  "../ui/primitives.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).primitives,
);
vi.mock(
  "../thread/composer-menu.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).composerMenu,
);
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/integration-icon.js", () => ({ PluginIcon: () => null }));
vi.mock("../ui/foreground.js", () => ({ useAppForeground: () => true }));
vi.mock("./confirm.js", () => ({
  confirmDestructive: (input: { readonly onConfirm: () => void }) => input.onConfirm(),
}));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock(
  "../ui/placeholder.js",
  async () => (await import("../../test-support/action-line-mocks.js")).placeholder,
);
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { readonly children?: ReactNode }) => <main>{children}</main>,
  useListContentInsets: () => ({}),
  useReadingColumn: () => ({}),
}));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => harness.client,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    push: (name: string, params?: object) => ({ payload: { name, params }, type: "PUSH" }),
  },
  useIsFocused: () => harness.focused,
  useNavigation: () => ({
    dispatch: (action: { type: string; payload?: unknown }) => harness.dispatch.push(action),
  }),
}));

const { AppsScreen } = await import("./apps.js");

const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
const roots: Root[] = [];
const hosts: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const host of hosts.splice(0)) host.dispose();
  harness.dispatch = [];
  harness.focused = true;
  document.body.replaceChildren();
});

function plugin(fields: Partial<PluginSummaryView> & Pick<PluginSummaryView, "id" | "name">) {
  return {
    slug: fields.id,
    icon: null,
    iconRef: null,
    author: "agent",
    access: "all",
    activeVersion: "v1",
    status: "ready",
    accounts: { required: 0, linked: 0 },
    version: 1,
    hasPage: true,
    taskId: null,
    server: null,
    updatedAt: new Date().toISOString(),
    ...fields,
  } as PluginSummaryView;
}

async function mount() {
  const host = new MockHostClient({ automations: "absent", latencyMs: 0 });
  hosts.push(host);
  await host.load();
  const thread = host.getSnapshot().threads[0]!;
  const apps = [
    plugin({ id: "ferry", name: "Ferry tracker", taskId: thread.id as never }),
    plugin({
      id: "budget",
      name: "Trip budget",
      server: { computerId: null, state: "stopped" },
    }),
  ];
  const list = vi.fn(async (_filter: object) => ({
    ok: true as const,
    data: { engine: { status: "ready" as const }, plugins: apps, cursor: null, local: [] },
  }));
  Object.defineProperty(host, "rpc", {
    value: { ...host.rpc, "plugins.installed.list": list },
  });
  const listeners = new Set<(change: { type: "host.plugins-changed" } & PluginChange) => void>();
  vi.spyOn(host, "subscribePluginsChanged").mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  const changed = () => {
    for (const listener of listeners)
      listener({ type: "host.plugins-changed", pluginIds: ["ferry"] });
  };
  harness.client = host;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const render = () =>
    act(async () => root.render(<AppsScreen route={{ params: { deploymentId } } as never} />));
  await render();
  await waitFor(() => container.textContent?.includes("Ferry tracker") === true, "the list loaded");
  return { changed, container, host, list, render, thread };
}

/** Everything one app's card says. */
function rowText(container: HTMLElement, name: string): string {
  return button(container, `Open ${name}`).closest("main > div > div")?.textContent ?? "";
}
function button(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) =>
      candidate.getAttribute("aria-label") === label || candidate.textContent === label,
  );
  if (!found) throw new Error(`No button ${label}`);
  return found;
}
async function press(target: HTMLElement): Promise<void> {
  await act(async () => target.click());
}
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  await vi.waitFor(
    () => {
      if (!condition()) throw new Error(`Never happened: ${what}`);
    },
    { timeout: 2_000 },
  );
}
describe("the Apps page", () => {
  it("asks only for plugins with a page, when opened and on a change only while in view", async () => {
    const { changed, list, render } = await mount();
    expect(list.mock.calls).toEqual([[{ hasPage: true }]]);
    await act(async () => changed());
    await waitFor(() => list.mock.calls.length === 2, "a reread on change");
    harness.focused = false;
    await render();
    await act(async () => changed());
    expect(list.mock.calls).toHaveLength(2);
    harness.focused = true;
    await render();
    await waitFor(() => list.mock.calls.length === 3, "a read on returning");
    expect(list.mock.calls.every(([filter]) => JSON.stringify(filter) === '{"hasPage":true}')).toBe(
      true,
    );
  });

  it("links a plugin to the chat that published it, and says nothing for one published without", async () => {
    const { container, thread } = await mount();
    expect(rowText(container, "Trip budget")).not.toContain("Chat deleted");
    expect(rowText(container, "Trip budget")).not.toContain("chat");
    await press(button(container, `From “${thread.title.trim()}”`));
    expect(harness.dispatch).toEqual([
      { payload: { name: "Thread", params: { deploymentId, threadId: thread.id } }, type: "PUSH" },
    ]);
  });

  it("opens a plugin's page as its plugin tab, then shows that tab", async () => {
    const { container, host } = await mount();
    const open = vi
      .spyOn(host, "openTab")
      .mockResolvedValue({ tabId: "tab_ferry" } as Awaited<ReturnType<HostClient["openTab"]>>);
    await press(button(container, "Open Ferry tracker"));
    await waitFor(() => harness.dispatch.length === 1, "the tab was shown");
    expect(open.mock.calls).toEqual([[{ kind: "plugin", pluginId: "ferry" }]]);
    expect(harness.dispatch).toEqual([
      {
        payload: { name: "WorkspaceBrowser", params: { deploymentId, tabId: "tab_ferry" } },
        type: "PUSH",
      },
    ]);
  });

  it("leads each card to its plugin in Settings, with no settings or removal of its own", async () => {
    const { container } = await mount();
    await press(button(container, "Trip budget settings"));
    expect(harness.dispatch).toEqual([
      {
        payload: { name: "PluginDetail", params: { deploymentId, pluginId: "budget" } },
        type: "PUSH",
      },
    ]);
    expect(container.querySelector('[aria-label="Trip budget actions"]')).toBeNull();
    expect(container.textContent).not.toMatch(/Delete|Rename|Roll back/u);
  });

  it("starts a stopped server, and says when it couldn't confirm", async () => {
    const { container, host } = await mount();
    expect(rowText(container, "Trip budget")).toContain("Stopped");
    expect(() => button(container, "Start Ferry tracker")).toThrow();
    const dispatch = vi.spyOn(host, "dispatch").mockRejectedValueOnce(new Error("Port in use"));
    await press(button(container, "Start Trip budget"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "plugins.server.start", pluginId: "budget" }),
    );
    await waitFor(
      () =>
        rowText(container, "Trip budget").includes("Couldn't confirm “Trip budget” was started."),
      "the failure was shown",
    );
    expect(container.textContent).not.toContain("Port in use");
  });
});
