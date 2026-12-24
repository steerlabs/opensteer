// @vitest-environment happy-dom

import type { HostClient } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { homeOff } from "./home-off.test-support.js";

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
vi.mock("expo-image", () => ({
  Image: ({ source, onError }: { source: { uri: string }; onError: () => void }) => (
    <img alt="" src={source.uri} onError={onError} />
  ),
}));
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));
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
  DeploymentGate: () => <p>Gate</p>,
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

const ferry = "app_10000000-0000-4000-8000-000000000002";
const inventory = "app_10000000-0000-4000-8000-000000000003";

async function mount() {
  const host = new MockHostClient({ automations: "absent", latencyMs: 0 });
  hosts.push(host);
  await host.load();
  // The mock's own list, filter and all; counted to see when and what the screen asks.
  const read = host.rpc["plugins.installed.list"];
  const list = vi.fn((filter: Parameters<typeof read>[0]) => read(filter));
  Object.defineProperty(host.rpc, "plugins.installed.list", { value: list });
  /** A change to one plugin's record, as the Host announces it. */
  const changed = (name: string) =>
    host.dispatch({
      type: "plugins.rename",
      pluginId: ferry,
      name,
      idempotencyKey: `rename-${name}`,
    } as never);
  harness.client = host;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const render = () =>
    act(async () => root.render(<AppsScreen route={{ params: { deploymentId } } as never} />));
  await render();
  await waitFor(() => container.textContent?.includes("Ferry tracker") === true, "the list loaded");
  return { changed, container, host, list, render };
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
  it("says why while its Home is off, not that the apps couldn't load, and loads once it is back", async () => {
    const host = new MockHostClient({ automations: "absent", latencyMs: 0 });
    hosts.push(host);
    await host.load();
    const { back } = homeOff(host, "plugins.installed.list");
    harness.client = host;
    const container = document.createElement("div");
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(<AppsScreen route={{ params: { deploymentId } } as never} />),
    );
    expect(container.textContent).toBe("Gate");
    await act(back);
    await waitFor(
      () => container.textContent?.includes("Ferry tracker") === true,
      "the list loaded by itself",
    );
  });

  it("shows the Host's logo and falls back to initials if it fails to decode", async () => {
    const { container } = await mount();
    const reading = button(container, "Open Reading list");
    await waitFor(() => reading.querySelector("img") !== null, "the logo appeared");
    const image = reading.querySelector("img")!;
    expect(image.src).toMatch(/^data:image\/webp;base64,/u);
    await act(async () => image.dispatchEvent(new Event("error")));
    expect(reading.querySelector("img")).toBeNull();
    expect(reading.textContent).toContain("RL");
  });

  it("asks only for plugins with a page, when opened and on a change only while in view", async () => {
    const { changed, container, list, render } = await mount();
    const reads = () => list.mock.calls.length;
    const first = reads();
    expect(list.mock.calls.every(([filter]) => JSON.stringify(filter) === '{"hasPage":true}')).toBe(
      true,
    );
    // Plugins without a page are managed in Settings → Plugins, never launched from here.
    expect(container.textContent).not.toContain("GitHub");
    await act(async () => void (await changed("Ferry times")));
    await waitFor(() => container.textContent?.includes("Ferry times") === true, "a reread");
    const seen = reads();
    expect(seen).toBeGreaterThan(first);
    harness.focused = false;
    await render();
    await act(async () => void (await changed("Ferry hours")));
    expect(reads()).toBe(seen);
    harness.focused = true;
    await render();
    await waitFor(
      () => container.textContent?.includes("Ferry hours") === true,
      "a read on return",
    );
  });

  it("links a plugin to the chat that published it, and says nothing for one published without", async () => {
    const { container, host } = await mount();
    expect(rowText(container, "Reading list")).not.toContain("Chat deleted");
    expect(rowText(container, "Reading list")).not.toContain("chat");
    const link = [...container.querySelectorAll("button")].find((each) =>
      each.textContent?.startsWith("From “"),
    )!;
    await press(link);
    expect(harness.dispatch).toEqual([
      {
        payload: {
          name: "Thread",
          params: { deploymentId, threadId: expect.stringMatching(/./u) },
        },
        type: "PUSH",
      },
    ]);
    expect(host.getSnapshot().threads.length).toBeGreaterThan(0);
  });

  it("opens a plugin's page as its plugin tab, then shows that tab", async () => {
    const { container, host } = await mount();
    const open = vi.spyOn(host, "openTab");
    await press(button(container, "Open Ferry tracker"));
    await waitFor(() => harness.dispatch.length === 1, "the tab was shown");
    expect(open.mock.calls).toEqual([[{ kind: "plugin", pluginId: ferry }]]);
    const tab = await open.mock.results[0]!.value;
    expect(host.getSnapshot().tabs.get(tab.tabId)).toMatchObject({
      kind: "plugin",
      pluginId: ferry,
    });
    expect(harness.dispatch).toEqual([
      {
        payload: { name: "WorkspaceBrowser", params: { deploymentId, tabId: tab.tabId } },
        type: "PUSH",
      },
    ]);
  });

  it("shows a stopped server and links to its plugin in Settings", async () => {
    const { container } = await mount();
    expect(rowText(container, "Inventory sync")).toContain("Stopped");
    expect(container.querySelector('[aria-label="Start Inventory sync"]')).toBeNull();
    await press(button(container, "Inventory sync settings"));
    expect(harness.dispatch).toEqual([
      {
        payload: { name: "PluginDetail", params: { deploymentId, pluginId: inventory } },
        type: "PUSH",
      },
    ]);
    expect(container.querySelector('[aria-label="Inventory sync actions"]')).toBeNull();
    expect(container.textContent).not.toMatch(/\bStart\b|Delete|Rename|Roll back/u);
  });

  it("says when it couldn't confirm an open", async () => {
    const { container, host } = await mount();
    const open = vi.spyOn(host, "openTab").mockRejectedValueOnce(new Error("Port in use"));
    await press(button(container, "Open Inventory sync"));
    expect(open).toHaveBeenCalledExactlyOnceWith({ kind: "plugin", pluginId: inventory });
    await waitFor(
      () =>
        rowText(container, "Inventory sync").includes(
          "Couldn't confirm “Inventory sync” was opened.",
        ),
      "the failure was shown",
    );
    expect(container.textContent).not.toContain("Port in use");
  });
});
