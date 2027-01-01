// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type Location } from "react-router";
import { MockHostClient } from "@opensteer/client/mock";
import { useWorkspaceNavigation, type WorkspaceNavigation } from "./navigation.js";
import { openWorkspaceWebLink } from "./open-page.js";
import { afterEach, expect, it, vi } from "vitest";
import { TabIdSchema } from "@opensteer/core";
import {
  placeAddress,
  placeSelection,
  rememberPlace,
  rememberedPlace,
  SettingsLayerContext,
  startPageLink,
  startPageOpening,
  useSettingsAddresses,
  workspaceSide,
} from "./navigation.js";

const destination = {
  kind: "tab",
  tabId: TabIdSchema.parse("tab_11111111-1111-4111-8111-111111111111"),
} as const;
const scope = { deploymentId: "deployment", userId: "user" };

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: Root[] = [];
afterEach(() => {
  for (const root of mounted.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
});

it("names a tab in the address and opens New tab for an unreadable one", () => {
  expect(placeSelection(new URLSearchParams(placeAddress(destination)))).toEqual({
    kind: "place",
    destination,
  });
  expect(placeSelection(new URLSearchParams({ panel: "browser", tab: "x".repeat(600) }))).toEqual({
    kind: "launcher",
  });
});

it("remembers a tab and refuses a forged memory of one", () => {
  rememberPlace(scope, destination);
  expect(rememberedPlace(scope)).toEqual(destination);
  const [key] = Object.keys(localStorage);
  localStorage.setItem(key!, JSON.stringify({ kind: "tab", tabId: "" }));
  expect(rememberedPlace(scope)).toBeNull();
});

it("classifies only workspace addresses", () => {
  for (const path of ["/", "/tasks/t", "/automations", "/automations/a/edit", "/voice"])
    expect(workspaceSide(path)).toBe("tasks");
  for (const path of [
    "/settings",
    "/settings/teams/acme/profile",
    "/setup",
    "/get-started",
    "/join",
    "/teams",
    "/live",
    "/teams/%",
  ])
    expect(workspaceSide(path)).toBeNull();
});

// History state survives reloads and can be written by other pages of the origin.
it.each([
  null,
  {},
  { startAddress: 123 },
  { startAddress: "x".repeat(8193) },
  { startAddress: "search words" },
  { startAddress: "file:///tmp/a" },
  { startAddress: "https://user:password@example.test" },
])("opens no start page link from untrusted history state %j", (value) => {
  expect(startPageLink(value)).toBeNull();
});
it.each(["https://storage.example/docs/mounts", "http://localhost:3000", "example.com"])(
  "keeps a start page link's address as spelled: %s",
  (value) => {
    expect(startPageLink({ startAddress: value })).toEqual({ address: value, open: false });
    expect(startPageLink({ startAddress: value, startOpen: true })?.open).toBe(true);
  },
);

it.each(["success", "failure"])(
  "shows a pending address immediately and ignores a late %s after Back",
  async (outcome) => {
    const { nav, navigate, host } = await workspace();
    const tab = [...host.getSnapshot().tabs.rows.values()][0]!;
    let resolve!: (value: typeof tab) => void;
    let reject!: (error: Error) => void;
    const open = vi.spyOn(host, "openTab").mockImplementationOnce(
      () =>
        new Promise((yes, no) => {
          resolve = yes;
          reject = no;
        }),
    );
    act(() => openWorkspaceWebLink(host, nav.current!, "https://example.com/", null, null));
    expect(nav.current!.pendingPlace).toBe("https://example.com/");
    expect(startPageLink(nav.current!.address().state)?.open).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
    await act(async () => navigate.current!(-1));
    expect(nav.current!.pendingPlace).toBeNull();
    const before = nav.current!.address().search;
    await act(async () => (outcome === "success" ? resolve(tab) : reject(new Error("failed"))));
    expect(nav.current!.address().search).toBe(before);
    expect(nav.current!.pendingPlace).toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
  },
);

it("replaces the pending selection on success and keeps an unknown failure on the start page without another request", async () => {
  const { nav, host } = await workspace();
  const tab = [...host.getSnapshot().tabs.rows.values()][0]!;
  const open = vi.spyOn(host, "openTab").mockResolvedValueOnce(tab);
  const retain = vi.spyOn(host, "retainBrowserViewer");
  await act(async () =>
    openWorkspaceWebLink(host, nav.current!, "https://example.com/", null, null),
  );
  expect(retain).not.toHaveBeenCalled();
  expect(placeSelection(new URLSearchParams(nav.current!.address().search))).toEqual({
    kind: "place",
    destination: { kind: "tab", tabId: tab.tabId },
  });
  open.mockRejectedValueOnce(new Error("unknown outcome"));
  await act(async () =>
    openWorkspaceWebLink(host, nav.current!, "https://example.org/", null, null),
  );
  expect(nav.current!.pendingPlace).toBeNull();
  expect(placeSelection(new URLSearchParams(nav.current!.address().search))).toEqual({
    kind: "launcher",
  });
  expect(startPageLink(nav.current!.address().state)).toMatchObject({
    address: "https://example.org/",
    open: false,
  });
  expect(open).toHaveBeenCalledTimes(2);
});

it("keeps a link still waiting to open on its own entry so Back cannot open it twice", async () => {
  const { nav } = await workspace();
  await act(async () => nav.current!.showLauncher({ address: "https://waiting.example/" }));
  await act(async () => nav.current!.openConversation("/tasks/second"));
  expect(startPageOpening(nav.current!.address().state)).toBe("");
});

it("carries New tab and its origin between tasks without repeating a link or question", async () => {
  const { nav } = await workspace();
  await act(async () => nav.current!.showPlace(destination));
  await act(async () =>
    nav.current!.showLauncher({ address: "https://reports.example/", open: false }),
  );
  const startId = startPageOpening(nav.current!.address().state);
  const opening = { startId, startFrom: placeAddress(destination) };
  await act(async () => nav.current!.openConversation("/tasks/second", { focusRequest: "ask" }));
  expect(nav.current!.address().state).toEqual({ ...opening, focusRequest: "ask" });
  await act(async () => nav.current!.openConversation("/tasks/third"));
  expect(nav.current!.address().state).toEqual(opening);
});

it("only the newest opening may select its result", async () => {
  const { nav } = await workspace();
  let older!: ReturnType<WorkspaceNavigation["beginPlaceOperation"]>;
  let newest!: ReturnType<WorkspaceNavigation["beginPlaceOperation"]>;
  act(() => {
    older = nav.current!.beginPlaceOperation({ address: "https://older.example/" });
  });
  act(() => {
    newest = nav.current!.beginPlaceOperation({ address: "https://newest.example/" });
  });
  act(() => older(destination));
  expect(nav.current!.pendingPlace).toBe("https://newest.example/");
  act(() => newest(destination));
  expect(nav.current!.pendingPlace).toBeNull();
  expect(placeSelection(new URLSearchParams(nav.current!.address().search))).toEqual({
    kind: "place",
    destination,
  });
});

async function workspace() {
  const nav: { current: WorkspaceNavigation | null } = { current: null };
  const navigate: { current: ReturnType<typeof useNavigate> | null } = { current: null };
  const host = new MockHostClient({ latencyMs: 0 });
  const Probe = () => {
    nav.current = useWorkspaceNavigation(scope);
    navigate.current = useNavigate();
    return null;
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted.push(root);
  await act(async () =>
    root.render(
      createElement(MemoryRouter, { initialEntries: ["/tasks/test"] }, createElement(Probe)),
    ),
  );
  return { nav, navigate, host };
}

it("writes into an entry in place, so Settings opened over it stays open", async () => {
  const nav: { current: WorkspaceNavigation | null } = { current: null };
  const beneath: { current: Location | null } = { current: null };
  const shown: { current: Location | null } = { current: null };
  const address: { current: Location | null } = { current: null };
  const navigate: { current: ReturnType<typeof useNavigate> | null } = { current: null };
  const Workspace = () => {
    nav.current = useWorkspaceNavigation(scope);
    beneath.current = useLocation();
    return null;
  };
  // As the app's root draws them: the workspace at its background, Settings over it.
  const Layers = () => {
    const { background, layer, settings } = useSettingsAddresses();
    shown.current = settings;
    address.current = useLocation();
    navigate.current = useNavigate();
    return createElement(
      SettingsLayerContext,
      { value: layer },
      createElement(
        Routes,
        { location: background },
        createElement(Route, { path: "*", element: createElement(Workspace) }),
      ),
    );
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted.push(root);
  await act(async () =>
    root.render(createElement(MemoryRouter, { initialEntries: ["/"] }, createElement(Layers))),
  );
  await act(async () => navigate.current!("/settings/general"));
  expect(address.current!.pathname).toBe("/settings/general");

  // A start page's link finishing after Settings opened marks itself consumed.
  await act(async () => nav.current!.mergeEntryState({ startOpen: false }));
  expect(address.current!.pathname).toBe("/settings/general");
  expect(beneath.current).toMatchObject({ pathname: "/", state: { startOpen: false } });

  // No entry was added: Back closes Settings onto the start of the window.
  await act(async () => navigate.current!(-1));
  expect(address.current!.pathname).toBe("/");
  expect(beneath.current!.state).toBeNull();

  // A browser going to another tab moves the workspace beneath Settings; the person's choice closes it.
  const tab = (tabId: string) => ({ kind: "tab", tabId: TabIdSchema.parse(tabId) }) as const;
  await act(async () => navigate.current!("/settings/general"));
  const settings = shown.current;
  await act(async () => nav.current!.showPlace(tab("tab_1"), { follows: true, unasked: true }));
  expect(address.current!.pathname).toBe("/settings/general");
  expect(shown.current).toBe(settings);
  expect(nav.current!.cameUnasked("tab_1")).toBe(true);
  expect(new URLSearchParams(beneath.current!.search).get("tab")).toBe("tab_1");
  await act(async () => nav.current!.showPlace(tab("tab_2"), { byPerson: true }));
  expect(address.current!.pathname).toBe("/");
  expect(new URLSearchParams(beneath.current!.search).get("tab")).toBe("tab_2");
});

it("updates conversationHref on place changes while staying stable across task/query changes, and keeps placeSearch in sync with non-place params", async () => {
  const { nav, navigate } = await workspace();
  const tabA = {
    kind: "tab",
    tabId: TabIdSchema.parse("tab_11111111-1111-4111-8111-111111111111"),
  } as const;
  const tabB = {
    kind: "tab",
    tabId: TabIdSchema.parse("tab_22222222-2222-4222-8222-222222222222"),
  } as const;

  const initialHref = nav.current!.conversationHref;
  const initialPlaceSearch = nav.current!.placeSearch;
  expect(initialHref("/tasks/other")).toEqual({ hash: "", pathname: "/tasks/other", search: "" });
  expect(initialPlaceSearch(tabA)).toBe(`?panel=browser&tab=${tabA.tabId}`);

  // Switching conversations or message/draft query params without changing the place keeps conversationHref stable.
  await act(async () => navigate.current!("/tasks/second?messageId=msg-1&draft=draft-1"));
  expect(nav.current!.conversationHref).toBe(initialHref);
  expect(nav.current!.placeSearch).not.toBe(initialPlaceSearch);
  expect(nav.current!.placeSearch(tabA)).toBe(
    `?messageId=msg-1&draft=draft-1&panel=browser&tab=${tabA.tabId}`,
  );

  // Opening a tab updates conversationHref while keeping placeSearch stable (non-place params unchanged).
  const searchWithAnchor = nav.current!.placeSearch;
  await act(async () => nav.current!.showPlace(tabA));
  const hrefTabA = nav.current!.conversationHref;
  expect(hrefTabA).not.toBe(initialHref);
  expect(hrefTabA("/tasks/other")).toEqual({
    hash: "",
    pathname: "/tasks/other",
    search: `?panel=browser&tab=${tabA.tabId}`,
  });
  expect(nav.current!.placeSearch).toBe(searchWithAnchor);

  // Switching to another tab updates conversationHref again.
  await act(async () => nav.current!.showPlace(tabB));
  const hrefTabB = nav.current!.conversationHref;
  expect(hrefTabB).not.toBe(hrefTabA);
  expect(hrefTabB("/tasks/other")).toEqual({
    hash: "",
    pathname: "/tasks/other",
    search: `?panel=browser&tab=${tabB.tabId}`,
  });

  // Toggling back to Talk clears the place from conversationHref.
  await act(async () => nav.current!.hideComputer());
  expect(nav.current!.conversationHref).not.toBe(hrefTabB);
  expect(nav.current!.conversationHref("/tasks/other")).toEqual({
    hash: "",
    pathname: "/tasks/other",
    search: "",
  });
});
