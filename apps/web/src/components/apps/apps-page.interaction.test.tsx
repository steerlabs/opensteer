// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import { ThreadIdSchema } from "@opensteer/core";
import type { PluginSummaryView } from "@opensteer/protocol";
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

async function mount(path: string, readFailure?: Error) {
  const host = new MockHostClient({ latencyMs: 0 });
  client = host;
  harness.client = host;
  await host.load();
  await host.rpc["plugins.accounts.list"]({});
  const catalogue = await host.rpc["plugins.installed.list"]({});
  if (!catalogue.ok || !catalogue.data.plugins?.length) throw new Error("Missing mock plugins");
  const { engine } = catalogue.data;
  const sample = catalogue.data.plugins[0]!;
  const task = host.getSnapshot().threads[0]!;
  const plugins: PluginSummaryView[] = [
    {
      ...sample,
      id: "trip-budget",
      name: "Trip budget",
      hasPage: true,
      taskId: ThreadIdSchema.parse(task.id),
      server: null,
    },
    {
      ...sample,
      id: "ferry-tracker",
      name: "Ferry tracker",
      hasPage: true,
      taskId: null,
      server: { computerId: null, state: "running" },
    },
    { ...sample, id: "tools", name: "Calendar tools", hasPage: false, taskId: null, server: null },
  ];
  const list = vi.fn<HostClient["rpc"]["plugins.installed.list"]>(async ({ hasPage, query }) => ({
    ok: true,
    data: {
      ...catalogue.data,
      engine,
      plugins: plugins.filter(
        (plugin) =>
          (hasPage === undefined || plugin.hasPage === hasPage) &&
          (query === undefined || plugin.name.toLowerCase().includes(query.toLowerCase())),
      ),
    },
  }));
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
  expect(node.textContent).not.toContain("Calendar tools");
  const tiles = [...node.querySelectorAll<HTMLElement>(".app-tile")];
  expect(tiles.map((tile) => tile.querySelector(".app-tile__name")?.textContent)).toEqual([
    "Trip budget",
    "Ferry tracker",
  ]);
  expect(tiles[0]?.querySelector(".app-tile__origin")?.textContent).toContain(task.title);
  expect(tiles[0]?.querySelector(".app-status")).toBeNull();
  expect(tiles[1]?.querySelector(".app-tile__origin")).toBeNull();
  expect(tiles[1]?.querySelector(".app-status")?.textContent).toBe("Running");
  expect(tiles[1]?.textContent).not.toContain("Chat deleted");
  expect(
    tiles[1]?.querySelector('a[aria-label="Settings for Ferry tracker"]')?.getAttribute("href"),
  ).toBe("/settings/plugins/installed/ferry-tracker");
  expect(tiles[1]?.querySelectorAll("button")).toHaveLength(1);
  for (const cover of node.querySelectorAll<HTMLElement>(".app-tile__cover"))
    expect(cover.style.getPropertyValue("--app-cover-from")).toMatch(/^#[0-9a-f]{6}$/u);
});

it("opens the chosen plugin as a workspace tab", async () => {
  const { host, node } = await mount("/apps");
  const tab = [...host.getSnapshot().tabs.rows.values()][0]!;
  const open = vi.spyOn(host, "openTab").mockResolvedValue(tab);
  const cover = await vi.waitFor(() => {
    const button = node.querySelector<HTMLButtonElement>('button[aria-label="Open Ferry tracker"]');
    expect(button).not.toBeNull();
    return button!;
  });
  await act(async () => cover.click());
  expect(open).toHaveBeenCalledWith({ kind: "plugin", pluginId: "ferry-tracker" });
  expect(harness.show).toHaveBeenCalledWith({ kind: "tab", tabId: tab.tabId });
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

it("lists page and tool plugins in Settings with accessible links", async () => {
  const { list, node } = await mount("/settings/plugins");
  await vi.waitFor(() => expect(node.textContent).toContain("Calendar tools"));
  expect(list).toHaveBeenCalledWith({});
  for (const id of ["ferry-tracker", "trip-budget", "tools"]) {
    const link = node.querySelector(`a[href="/settings/plugins/installed/${id}"]`);
    expect(link).not.toBeNull();
    expect(link?.getAttribute("role")).toBeNull();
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
      "calendar",
    );
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await vi.waitFor(() => expect(list).toHaveBeenLastCalledWith({ query: "calendar" }));
  await vi.waitFor(() => expect(node.querySelector('a[href$="/installed/tools"]')).not.toBeNull());
  expect(node.querySelector('a[href$="/installed/ferry-tracker"]')).toBeNull();
});
