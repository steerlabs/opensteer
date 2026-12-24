// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import { AppsPage } from "./apps-page.js";
import { PluginsArea } from "../plugins/plugins-area.js";

const harness = vi.hoisted(() => ({
  client: null as unknown as HostClient,
  show: vi.fn(),
}));
vi.mock("../app-shell.js", () => ({
  useShell: () => ({
    hostClient: harness.client,
    snapshot: useSyncExternalStore(harness.client.subscribe, harness.client.getSnapshot),
    openMobileNavigation: () => {},
  }),
}));
vi.mock("../workspace/workspace-context.js", async (original) => ({
  ...(await original<typeof import("../workspace/workspace-context.js")>()),
  useOptionalWorkspace: () => ({
    nav: {
      beginPlaceOperation: () => harness.show,
      conversationHref: (path: string) => path,
    },
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let client: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  harness.show.mockReset();
});

const ferryId = "app_10000000-0000-4000-8000-000000000002";
const inventoryId = "app_10000000-0000-4000-8000-000000000003";
const budgetId = "app_10000000-0000-4000-8000-000000000001";

async function mount(path: string, readFailure?: Error) {
  const host = new MockHostClient({ latencyMs: 0 });
  client = host;
  harness.client = host;
  await host.load();
  await host.rpc["plugins.accounts.list"]({});
  const list = vi.fn(host.rpc["plugins.installed.list"]);
  const task = host.getSnapshot().threads[0]!;
  if (readFailure) list.mockRejectedValueOnce(readFailure);
  Object.defineProperty(host, "rpc", {
    value: new Proxy(host.rpc, {
      get: (rpc, name) => (name === "plugins.installed.list" ? list : Reflect.get(rpc, name)),
    }),
  });
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/apps" element={<AppsPage />} />
          <Route path="/settings/plugins/*" element={<PluginsArea />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  return { host, node, list, task };
}

it("launches page plugins, links to plugin settings, and omits the origin when there is no task", async () => {
  const { node, list, task } = await mount("/apps");
  await vi.waitFor(() => expect(node.textContent).toContain("Ferry tracker"));
  expect(list).toHaveBeenCalledWith({ hasPage: true });
  expect(node.querySelector('a[href$="/installed/plg_github"]')).toBeNull();
  const tiles = [...node.querySelectorAll<HTMLElement>(".app-tile")];
  const name = (tile: HTMLElement) => tile.querySelector(".app-tile__name")?.textContent;
  expect(tiles.map(name).sort()).toEqual([
    "Ferry tracker",
    "Inventory sync",
    "Linear",
    "LinkedIn Room",
    "Reading list",
    "Trip budget",
  ]);
  const budget = tiles.find((tile) => name(tile) === "Trip budget")!;
  const reading = tiles.find((tile) => name(tile) === "Reading list")!;
  const ferry = tiles.find((tile) => name(tile) === "Ferry tracker")!;
  const inventory = tiles.find((tile) => name(tile) === "Inventory sync")!;
  expect(budget.querySelector(".app-tile__origin")?.textContent).toContain(task.title);
  expect(budget.querySelector(".app-status")).toBeNull();
  expect(reading.querySelector(".app-tile__origin")).toBeNull();
  expect(ferry.querySelector(".app-status")?.textContent).toBe("Running");
  expect(inventory.querySelector(".app-status")?.textContent).toBe("Stopped");
  expect(reading.textContent).not.toContain("Chat deleted");
  expect(
    ferry.querySelector('a[aria-label="Settings for Ferry tracker"]')?.getAttribute("href"),
  ).toBe(`/settings/plugins/installed/${ferryId}`);
  expect(ferry.querySelectorAll("button")).toHaveLength(1);
  expect(inventory.querySelectorAll("button")).toHaveLength(1);
  expect(
    inventory.querySelector('a[aria-label="Settings for Inventory sync"]')?.getAttribute("href"),
  ).toBe(`/settings/plugins/installed/${inventoryId}`);
  // Linear's mark is the app's own, so its cover has no image to read.
  await vi.waitFor(() =>
    expect(node.querySelectorAll(".app-cover img")).toHaveLength(tiles.length - 1),
  );
  const logo = reading.querySelector<HTMLImageElement>(".app-cover img")!;
  expect(logo.src).toMatch(/^data:image\/webp;base64,/u);
  await act(async () => logo.dispatchEvent(new Event("error")));
  expect(reading.querySelector(".app-cover")?.textContent).toBe("RL");
});

it("opens the existing tab and opens the plugin again after it closes", async () => {
  const { host, node } = await mount("/apps");
  const open = vi.spyOn(host, "openTab");
  const cover = await vi.waitFor(() => {
    const button = node.querySelector<HTMLButtonElement>('button[aria-label="Open Ferry tracker"]');
    expect(button).not.toBeNull();
    return button!;
  });
  await act(async () => cover.click());
  expect(open).toHaveBeenCalledWith({ kind: "plugin", pluginId: ferryId });
  const tab = [...host.getSnapshot().tabs.rows.values()].find(
    (row) => row.kind === "plugin" && row.pluginId === ferryId,
  );
  expect(tab).toBeDefined();
  expect(harness.show).toHaveBeenCalledExactlyOnceWith({ kind: "tab", tabId: tab!.tabId });
  await act(async () => {
    await host.closeTabs([tab!.tabId]);
  });
  expect(host.getSnapshot().tabs.rows.has(tab!.tabId)).toBe(false);
  await act(async () => cover.click());
  const reopened = [...host.getSnapshot().tabs.rows.values()].find(
    (row) => row.kind === "plugin" && row.pluginId === ferryId,
  );
  expect(reopened).toBeDefined();
  expect(harness.show).toHaveBeenLastCalledWith({ kind: "tab", tabId: reopened!.tabId });
  expect(open).toHaveBeenCalledTimes(2);
});

it("searches the unified catalogue with the page filter still applied", async () => {
  const { list, node } = await mount("/apps");
  const search = node.querySelector<HTMLInputElement>('input[aria-label="Search apps"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      search,
      "ferry",
    );
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await vi.waitFor(() => expect(list).toHaveBeenLastCalledWith({ hasPage: true, query: "ferry" }));
  await vi.waitFor(() =>
    expect([...node.querySelectorAll(".app-tile__name")].map((tile) => tile.textContent)).toEqual([
      "Ferry tracker",
    ]),
  );
});

it("groups page and tool plugins into semantic lists with linked items in Settings", async () => {
  const { list, node } = await mount("/settings/plugins");
  await vi.waitFor(() => expect(node.textContent).toContain("GitHub"));
  expect(list).toHaveBeenCalledWith({});
  for (const id of [ferryId, budgetId, "plg_github"]) {
    const link = node.querySelector(`a[href="/settings/plugins/installed/${id}"]`);
    expect(link).not.toBeNull();
    expect(link?.getAttribute("role")).toBeNull();
    expect(link?.closest("li")?.parentElement?.matches("ul[role=list]")).toBe(true);
  }
});

it("shows a read error without exposing the exception's text", async () => {
  const { node } = await mount("/apps", new Error("ECONNRESET /Users/person/secret"));
  await vi.waitFor(() => expect(node.querySelector('[role="alert"]')).not.toBeNull());
  expect(node.textContent).not.toContain("ECONNRESET");
  expect(node.querySelector('[role="alert"]')?.textContent).toContain("Something went wrong.");
});

it("searches Settings without filtering out plugins that have no page", async () => {
  const { list, node } = await mount("/settings/plugins");
  const search = node.querySelector<HTMLInputElement>('input[aria-label="Search plugins"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      search,
      "github",
    );
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await vi.waitFor(() => expect(list).toHaveBeenLastCalledWith({ query: "github" }));
  await vi.waitFor(() =>
    expect(node.querySelector('a[href$="/installed/plg_github"]')).not.toBeNull(),
  );
  expect(node.querySelector(`a[href$="/installed/${ferryId}"]`)).toBeNull();
});
