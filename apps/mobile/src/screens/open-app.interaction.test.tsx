// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  approvedAppItemKey,
  BrowserPreferences,
  HostClientRequestError,
  pluginItemKey,
  siteItemKey,
  startPagePinLimit,
  startPagePinLimitReason,
  type HostSnapshot,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { computerReasonWords } from "@opensteer/client/integrations";
import { WindowIdSchema, type Tab } from "@opensteer/core";
import type { PluginSummaryView } from "@opensteer/protocol";
import { createBrowsingChoiceStorage } from "../client/browsing-choice-storage.js";
import { typeInto } from "../../test-support/tab-screen-mocks.js";
import { OpenAppScreen } from "./open-app.js";

const state = vi.hoisted(() => ({
  host: null as MockHostClient | null,
  focused: true,
  goBack: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    isFocused: () => state.focused,
    goBack: state.goBack,
    dispatch: state.dispatch,
  }),
  StackActions: {
    push: (name: string, params: object) => ({ type: "PUSH", payload: { name, params } }),
  },
}));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileState: () => ({
    selection: {
      deploymentId: "deployment",
      hostClient: state.host,
    },
  }),
}));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/sheet-bar.js", () => import("../../test-support/sheet-bar-mock.js"));
vi.mock("../computers/app-mark.js", () => ({ AppMark: () => null, MacAppIcon: () => null }));
vi.mock("../computers/here-device.js", () => ({ useHereDeviceId: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));
vi.mock("../ui/address-text.js", () => ({
  AddressText: (props: { value: string }) => <span>{props.value}</span>,
}));
vi.mock(
  "react-native-keyboard-controller",
  async () => (await import("../../test-support/tab-screen-mocks.js")).keyboardController,
);
vi.mock(
  "../ui/keyboard.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).keyboard,
);
vi.mock("react-native-reanimated", async () => {
  const base = (await import("../../test-support/tab-screen-mocks.js")).reanimated;
  return {
    ...base,
    useAnimatedStyle: () => ({}),
    useSharedValue: (value: unknown) => ({ value }),
    withSpring: (value: unknown) => value,
  };
});
vi.mock(
  "../ui/motion.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).motion,
);
vi.mock(
  "../ui/glass.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).glass,
);
vi.mock(
  "../thread/shelf/place-mark.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).placeMark,
);
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock(
  "../ui/placeholder.js",
  async () => (await import("../../test-support/action-line-mocks.js")).placeholder,
);
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../thread/composer-menu.js", () => ({
  NativeMenu: (props: {
    accessibilityLabel: string;
    children: ReactNode;
    options: readonly { id: string; label: string; onPress: () => void }[];
  }) => (
    <div aria-label={props.accessibilityLabel} data-native-menu>
      {props.children}
      {props.options.map((option) => (
        <button key={option.id} onClick={option.onPress}>
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
// The platform's own long-press menu: its actions as buttons beside the tile they belong to.
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: (props: {
    actions: readonly { id: string; title: string }[];
    children: ReactNode;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <div data-tile-menu>
      {props.children}
      {props.actions.map((action) => (
        <button
          data-menu-action={action.id}
          key={action.id}
          onClick={() => props.onPressAction({ nativeEvent: { event: action.id } })}
        >
          {action.title}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("react-native", () => ({
  Platform: {
    OS: "ios",
    select: (choices: Record<string, unknown>) => choices["ios"] ?? choices["default"],
  },
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  useWindowDimensions: () => ({ fontScale: 1, height: 852, scale: 3, width: 393 }),
  View: ({
    children,
    accessibilityLabel,
    accessibilityRole,
    testID,
  }: {
    children: ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    testID?: string;
  }) => (
    <div aria-label={accessibilityLabel} data-role={accessibilityRole} data-testid={testID}>
      {children}
    </div>
  ),
  ActivityIndicator: () => <i />,
  Pressable: ({
    children,
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
    disabled,
    onPress,
    testID,
  }: {
    children: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    accessibilityLabel: string;
    accessibilityRole?: string;
    accessibilityState?: { selected?: boolean };
    disabled: boolean;
    onPress: () => void;
    testID?: string;
  }) => (
    <button
      aria-label={accessibilityLabel}
      aria-selected={accessibilityState?.selected}
      data-role={accessibilityRole}
      data-testid={testID}
      disabled={disabled}
      onClick={onPress}
    >
      {typeof children === "function" ? children({ pressed: false }) : children}
    </button>
  ),
  ScrollView: ({
    children,
    accessibilityRole,
    testID,
  }: {
    children: ReactNode;
    accessibilityRole?: string;
    testID?: string;
  }) => (
    <div data-role={accessibilityRole} data-testid={testID}>
      {children}
    </div>
  ),
  Image: () => <i data-favicon="" />,
  TextInput: (props: {
    accessibilityLabel: string;
    onChangeText: (text: string) => void;
    onSubmitEditing: () => void;
    value: string;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      onChange={(event) => props.onChangeText(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") props.onSubmitEditing();
      }}
      value={props.value}
    />
  ),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const chosenWindow = WindowIdSchema.parse("win_00000000-0000-4000-8000-000000000042");
const otherWindow = WindowIdSchema.parse("win_00000000-0000-4000-8000-000000000001");
/** A window as the Mac lists it: the handle that opens exactly it, and its title. */
const windowInfo = (windowId: typeof chosenWindow, title: string) => ({
  windowId,
  title,
  minimized: false,
  onScreen: true,
});
const field = "Search websites, apps and devices";
let root: Root | null = null;
let container: HTMLDivElement;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container?.remove();
  state.host?.dispose();
  vi.clearAllMocks();
  state.focused = true;
});
async function setup(options: { readonly guest?: boolean; readonly host?: MockHostClient } = {}) {
  const host = options.host ?? new MockHostClient({ latencyMs: 0 });
  state.host = host;
  await host.load();
  // No window tabs: whether an app already has one is each case's to say.
  const windowTabs = [...host.getSnapshot().tabs.rows.values()].filter(
    (tab) => tab.kind === "window",
  );
  await host.closeTabs(windowTabs.map((tab) => tab.tabId));
  const base = host.getSnapshot();
  const snapshot = { ...base, deploymentId: "deployment" };
  vi.spyOn(host, "getSnapshot").mockImplementation(() => snapshot);
  const approved = await host.listApprovedComputerApps();
  const app = approved.find((a) => a.target.kind === "app" && a.name === "Notes")!;
  const list = vi.spyOn(host, "listApprovedComputerApps").mockResolvedValue(approved);
  const windows = vi.spyOn(host, "listComputerAppWindows").mockResolvedValue([]);
  const openTab = host.openTab.bind(host);
  const open = vi.spyOn(host, "openTab");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = () =>
    act(async () =>
      root!.render(
        <OpenAppScreen
          route={{
            params: {
              deploymentId: "deployment",
              ...(options.guest === true ? { guest: true } : {}),
            },
          }}
        />,
      ),
    );
  return { host, snapshot, approved, app, list, windows, open, openTab, render };
}
/** The tab the last open resolved to. */
async function openedTab(open: { mock: { results: { value: unknown }[] } }): Promise<Tab> {
  return (await open.mock.results.at(-1)!.value) as Tab;
}
function button(label: string) {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.getAttribute("aria-label") === label || b.textContent === label,
  );
  expect(found, `Missing button ${label}: ${container.textContent}`).toBeDefined();
  return found!;
}
async function press(label: string) {
  await act(async () => button(label).click());
}
/** The tiles drawn, by their names as a screen reader hears them, in order. */
function tiles(): string[] {
  return [...container.querySelectorAll('[data-testid^="new-tab-tile:"]')].map((tile) =>
    tile.getAttribute("aria-label")!,
  );
}
function tile(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>('[data-testid^="new-tab-tile:"]')]
    .filter((each) => {
      const label = each.getAttribute("aria-label")!;
      return label === name || label.startsWith(`${name},`) || label.startsWith(`${name} on `);
    })
    .at(0);
  expect(found, `Missing tile ${name}: ${tiles().join(" | ")}`).toBeDefined();
  return found!;
}
/** Chooses `action` from a tile's long-press menu. */
async function fromMenu(name: string, action: string) {
  const menu = tile(name).closest("[data-tile-menu]")!;
  const choice = [...menu.querySelectorAll<HTMLButtonElement>("[data-menu-action]")].find(
    (each) => each.textContent === action,
  );
  expect(choice, `No ${action} for ${name}`).toBeDefined();
  await act(async () => choice!.click());
}
function shelves(): string[] {
  return [...container.querySelectorAll('[data-role="tab"]')].map((tab) =>
    tab.getAttribute("aria-label")!,
  );
}
function selectedShelf(): string | null {
  return (
    container
      .querySelector('[data-role="tab"][aria-selected="true"]')
      ?.getAttribute("aria-label") ?? null
  );
}
async function type(text: string) {
  await act(async () => typeInto(container, field, text));
}
async function submit() {
  await act(async () =>
    container
      .querySelector<HTMLInputElement>(`input[aria-label="${field}"]`)!
      .dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" })),
  );
}
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  await vi.waitFor(
    () => {
      if (!condition()) throw new Error(`Never happened: ${what}`);
    },
    { timeout: 2_000 },
  );
}
/** The person's own apps as the Host lists them: the mock's, or what `change` makes of them. */
function ownApps(
  host: MockHostClient,
  change: (plugins: readonly PluginSummaryView[]) => readonly PluginSummaryView[],
) {
  const read = host.rpc["plugins.installed.list"];
  Object.defineProperty(host.rpc, "plugins.installed.list", {
    value: async (filter: Parameters<typeof read>[0]) => {
      const result = await read(filter);
      return result.ok
        ? { ...result, data: { ...result.data, plugins: change(result.data.plugins ?? []) } }
        : result;
    },
  });
}
async function listed(host: MockHostClient): Promise<readonly PluginSummaryView[]> {
  const result = await host.rpc["plugins.installed.list"]({ hasPage: true });
  if (!result.ok) throw new Error(result.error.message);
  return result.data.plugins ?? [];
}
const appsLoaded = () => shelves().includes("Apps");

it("is titled New tab, and Close closes it, opening nothing", async () => {
  const w = await setup();
  await w.render();
  expect(container.querySelector("h1")?.textContent).toBe("New tab");
  await press("Close");
  expect(state.goBack).toHaveBeenCalledOnce();
  expect(state.dispatch).not.toHaveBeenCalled();
  expect(w.open).not.toHaveBeenCalled();
});

it("opens on Recent, with a tab for each shelf that has something, and what lives where on each tile", async () => {
  const w = await setup();
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  expect(shelves()).toEqual(["Recent", "Apps", "Computers", "Phones"]);
  expect(selectedShelf()).toBe("Recent");
  // Recent mixes kinds, so each tile says where it lives; the open ones say so.
  expect(tiles()).toEqual([
    "Ferry tracker, open",
    "Inventory sync, open",
    "Pixel 7, open, a task is here",
  ]);
  expect(tile("Pixel 7").textContent).toContain("Phone");
  expect(tile("Ferry tracker").textContent).toContain("Opensteer app");
  // Nothing pinned: no shelf and no placeholder for it.
  expect(container.querySelector('[data-testid="new-tab-pinned"]')).toBeNull();
  expect(container.textContent).not.toContain("Pinned");
});

it("shows each shelf's own tiles, and Apps ends with All apps, which opens the Apps screen", async () => {
  const w = await setup();
  const plugins = await listed(w.host);
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  await press("Apps");
  expect(selectedShelf()).toBe("Apps");
  expect(tiles()).toEqual(
    plugins.map(
      (plugin) =>
        `${plugin.name}${["Ferry tracker", "Inventory sync"].includes(plugin.name) ? ", open" : ""}`,
    ),
  );
  // A shelf of one kind says nothing more under each name.
  expect(tile("Trip budget").textContent).toBe("Trip budget");
  await press("Phones");
  expect(tiles()).toEqual(["Pixel 7, open, a task is here", "Work iPhone"]);
  await press("Apps");
  await press("All apps");
  expect(state.goBack.mock.invocationCallOrder[0]).toBeLessThan(
    state.dispatch.mock.invocationCallOrder[0]!,
  );
  expect(state.dispatch.mock.calls).toEqual([
    [{ type: "PUSH", payload: { name: "Apps", params: { deploymentId: "deployment" } } }],
  ]);
});

it("groups the Computers shelf under each computer's name, with Add app opening that computer", async () => {
  const w = await setup();
  await w.render();
  await press("Computers");
  const macMini = container.querySelector(`[data-testid="new-tab-computer:${w.app.machineId}"]`)!;
  expect(macMini.querySelector("h1, [data-role='header']")?.textContent).toBe("Mac mini");
  expect(
    [...macMini.querySelectorAll('[data-testid^="new-tab-tile:"]')].map((each) =>
      each.getAttribute("aria-label"),
    ),
  ).toEqual(["Calendar on Mac mini", "Notes on Mac mini"]);
  // A computer that can't show its apps is one line: its name and why, in the web's words.
  expect(container.textContent).toContain("Alex's MacBook Pro");
  expect(container.textContent).toContain("Needs permission");
  await act(async () =>
    macMini.querySelector<HTMLButtonElement>('[aria-label="Add an app on Mac mini"]')!.click(),
  );
  expect(state.goBack.mock.invocationCallOrder[0]).toBeLessThan(
    state.dispatch.mock.invocationCallOrder[0]!,
  );
  expect(state.dispatch.mock.calls).toEqual([
    [
      {
        type: "PUSH",
        payload: {
          name: "SettingsDeviceDetail",
          params: { deploymentId: "deployment", machineId: w.app.machineId },
        },
      },
    ],
  ]);
});

it("leaves out a shelf with nothing in it, and draws no tabs for a lone shelf", async () => {
  const w = await setup();
  ownApps(w.host, () => []);
  // No tabs open, nothing visited, and only the Mac mini's apps.
  await w.host.closeTabs([...w.host.getSnapshot().tabs.rows.keys()]);
  w.list.mockResolvedValue(w.approved.filter((app) => app.machineId === w.app.machineId));
  w.snapshot.machines = w.snapshot.machines.filter(
    (machine) => machine.id === w.app.machineId,
  ) as HostSnapshot["machines"];
  await w.render();
  await act(async () => {});
  expect(shelves()).toEqual([]);
  // The sheet opens on that computer's apps, with its name and Add app, nothing empty above it.
  expect(tiles()).toEqual(["Calendar on Mac mini", "Notes on Mac mini"]);
  expect(button("Add an app on Mac mini")).toBeDefined();
  expect(container.textContent).not.toContain("Recent");
  expect(container.textContent).not.toContain("Pinned");
});

it("says what to do when there is nothing at all to show", async () => {
  const w = await setup();
  ownApps(w.host, () => []);
  w.list.mockResolvedValue([]);
  w.snapshot.machines = [];
  await w.host.closeTabs([...w.host.getSnapshot().tabs.rows.keys()]);
  await w.render();
  await act(async () => {});
  expect(shelves()).toEqual([]);
  expect(tiles()).toEqual([]);
  expect(container.textContent).toContain("Type a website or a search below.");
});

it("opens a tile's tab, closing the sheet before showing that tab", async () => {
  const w = await setup();
  w.windows.mockResolvedValue([windowInfo(chosenWindow, "Shopping")]);
  await w.render();
  await press("Computers");
  await act(async () => tile("Notes").click());
  // The one window the Mac named, by its handle.
  expect(w.open).toHaveBeenCalledWith({
    computerId: w.app.machineId,
    kind: "window",
    windowId: chosenWindow,
  });
  const tab = await openedTab(w.open);
  expect(state.goBack.mock.invocationCallOrder[0]).toBeLessThan(
    state.dispatch.mock.invocationCallOrder[0]!,
  );
  expect(state.dispatch.mock.calls).toEqual([
    [
      {
        type: "PUSH",
        payload: {
          name: "WorkspaceBrowser",
          params: { deploymentId: "deployment", tabId: tab.tabId },
        },
      },
    ],
  ]);
});

it("opens through the app's bundle when its windows are unknown", async () => {
  const w = await setup();
  w.windows.mockRejectedValue(new Error("computer-view-unsupported"));
  await w.render();
  await press("Computers");
  await act(async () => tile("Notes").click());
  expect(w.open).toHaveBeenCalledWith({
    bundleId: "com.apple.Notes",
    computerId: w.app.machineId,
    kind: "window",
  });
});

it("offers a Mac app's several windows in its long-press menu and opens exactly the one picked", async () => {
  const w = await setup();
  w.list.mockResolvedValue([w.app]);
  w.windows.mockResolvedValue([
    windowInfo(otherWindow, "First"),
    windowInfo(chosenWindow, "Chosen"),
  ]);
  await w.render();
  await waitFor(() => tiles().length > 0, "the tiles drew");
  await press("Computers");
  await fromMenu("Notes", "Chosen");
  expect(w.open.mock.calls).toEqual([
    [{ computerId: w.app.machineId, kind: "window", windowId: chosenWindow }],
  ]);
});

it("pins and unpins from a tile's menu, keeps the pins, and leaves pinned things out of Recent", async () => {
  const w = await setup();
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  await press("Apps");
  await fromMenu("Trip budget", "Pin");
  const pinned = container.querySelector('[data-testid="new-tab-pinned"]')!;
  expect(pinned.textContent).toContain("Pinned");
  // Pinned mixes kinds, so it says where each lives.
  expect(pinned.textContent).toContain("Trip budgetOpensteer app");
  const trip = (await listed(w.host)).find((plugin) => plugin.name === "Trip budget")!;
  expect(w.host.browserPreferences.pinnedItems).toEqual([pluginItemKey(trip.id)]);
  // Pinning something recent takes it out of Recent.
  await press("Recent");
  await fromMenu("Pixel 7", "Pin");
  expect(
    [...pinned.querySelectorAll('[data-testid^="new-tab-tile:"]')].map((each) =>
      each.getAttribute("aria-label"),
    ),
  ).toEqual(["Trip budget", "Pixel 7, open, a task is here"]);
  expect(tiles().filter((label) => label.startsWith("Pixel 7"))).toHaveLength(1);
  // Unpinned from the pinned shelf itself, the last one leaves it.
  await act(async () => {
    const unpin = [...pinned.querySelectorAll<HTMLButtonElement>('[data-menu-action="pin"]')].find(
      (each) => each.textContent === "Unpin",
    )!;
    unpin.click();
  });
  await fromMenu("Pixel 7", "Unpin");
  expect(w.host.browserPreferences.pinnedItems).toEqual([]);
  expect(container.querySelector('[data-testid="new-tab-pinned"]')).toBeNull();
});

it("says why Pin does nothing once the pins are full, and Unpin still frees a place", async () => {
  const w = await setup();
  const trip = (await listed(w.host)).find((plugin) => plugin.name === "Trip budget")!;
  const sites = Array.from({ length: startPagePinLimit - 1 }, (_, at) =>
    siteItemKey(`https://site-${at}.example`),
  );
  const full = [...sites, pluginItemKey(trip.id)];
  w.host.browserPreferences.pinnedItems = full;
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  await press("Apps");
  await fromMenu("Inventory sync", "Pin");
  expect(w.host.browserPreferences.pinnedItems).toEqual(full);
  expect(container.querySelector('[data-role="action-line"]')?.textContent).toBe(
    startPagePinLimitReason,
  );
  await fromMenu("Trip budget", "Unpin");
  expect(w.host.browserPreferences.pinnedItems).toEqual(sites);
  const inventory = (await listed(w.host)).find((plugin) => plugin.name === "Inventory sync")!;
  await fromMenu("Inventory sync", "Pin");
  expect(w.host.browserPreferences.pinnedItems).toEqual([...sites, pluginItemKey(inventory.id)]);
  expect(container.querySelector('[data-role="action-line"]')).toBeNull();
});

it("forgets a pin whose app a ready computer no longer lends, keeping the rest", async () => {
  const w = await setup();
  const kept = approvedAppItemKey(w.app);
  const removed = `app:${w.app.machineId}:com.example.removed`;
  w.host.browserPreferences.pinnedItems = [kept, removed];
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  await waitFor(
    () => w.host.browserPreferences.pinnedItems.length === 1,
    "the gone pin was forgotten",
  );
  expect(w.host.browserPreferences.pinnedItems).toEqual([kept]);
});

it("keeps a pin it cannot judge: an app on a computer that is offline", async () => {
  const w = await setup();
  w.snapshot.machines = w.snapshot.machines.map((m) =>
    m.id === w.app.machineId ? { ...m, status: "offline" as const } : m,
  ) as HostSnapshot["machines"];
  const removed = `app:${w.app.machineId}:com.example.removed`;
  w.host.browserPreferences.pinnedItems = [removed];
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  await act(async () => {});
  expect(w.host.browserPreferences.pinnedItems).toEqual([removed]);
});

it("keeps cached apps visible on reopen without forgetting a new pin until a fresh read succeeds", async () => {
  const w = await setup();
  const basePlugins = await listed(w.host);
  const newPlugin: PluginSummaryView = {
    ...basePlugins[0]!,
    id: "plg_added_in_other_window",
    name: "Weather board",
  };
  const addedKey = pluginItemKey(newPlugin.id);
  const goneKey = pluginItemKey("plg_really_gone");

  const originalRpc = w.host.rpc["plugins.installed.list"];
  let pluginsReply: () => ReturnType<typeof originalRpc> = () => originalRpc({ hasPage: true });
  Object.defineProperty(w.host.rpc, "plugins.installed.list", {
    value: () => pluginsReply(),
  });

  // First opening warms the shared PluginsList cache.
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");

  // Close the sheet (unmount) while another window installs and pins Weather board.
  await act(async () => root!.unmount());
  root = createRoot(container);
  w.host.browserPreferences.pinnedItems = [addedKey];
  const pendingFresh = Promise.withResolvers<Awaited<ReturnType<typeof originalRpc>>>();
  pluginsReply = () => pendingFresh.promise;

  // Reopen the sheet: cached apps draw immediately, and the new pin stays while the fresh read runs.
  await w.render();
  await act(async () => {});
  expect(shelves()).toContain("Apps");
  expect(w.host.browserPreferences.pinnedItems).toEqual([addedKey]);

  // Once the fresh read brings Weather board, the kept pin draws in Pinned.
  const okResult = await originalRpc({ hasPage: true });
  expect(okResult.ok).toBe(true);
  if (!okResult.ok) return;
  await act(async () =>
    pendingFresh.resolve({
      ...okResult,
      data: { ...okResult.data, plugins: [...basePlugins, newPlugin] },
    }),
  );
  await waitFor(
    () =>
      container
        .querySelector('[data-testid="new-tab-pinned"]')
        ?.textContent?.includes("Weather board") === true,
    "Weather board drew in Pinned after the fresh read",
  );
  expect(w.host.browserPreferences.pinnedItems).toEqual([addedKey]);

  // Reopen with a failing read: cached apps stay visible and no pin is forgotten.
  await act(async () => root!.unmount());
  root = createRoot(container);
  w.host.browserPreferences.pinnedItems = [addedKey, goneKey];
  pluginsReply = () => Promise.reject(new Error("Host unavailable"));
  await w.render();
  await act(async () => {});
  expect(shelves()).toContain("Apps");
  expect(w.host.browserPreferences.pinnedItems).toEqual([addedKey, goneKey]);

  // Reopen with a fresh successful read lacking the removed app: now it is forgotten.
  await act(async () => root!.unmount());
  root = createRoot(container);
  pluginsReply = async () => ({
    ...okResult,
    data: { ...okResult.data, plugins: [...basePlugins, newPlugin] },
  });
  await w.render();
  await waitFor(
    () => w.host.browserPreferences.pinnedItems.length === 1,
    "the gone pin was forgotten after a fresh read",
  );
  expect(w.host.browserPreferences.pinnedItems).toEqual([addedKey]);
});

it("keeps a pin through the phone's own storage, so it is there after a restart", async () => {
  let bytes = "";
  const file = {
    get exists() {
      return bytes !== "";
    },
    get size() {
      return bytes.length;
    },
    textSync() {
      if (bytes === "") throw new Error("ENOENT: no such file or directory");
      return bytes;
    },
    create: () => undefined,
    writeSync(value: string) {
      bytes = value;
    },
  };
  const host = new MockHostClient({ latencyMs: 0 });
  const preferences = new BrowserPreferences(createBrowsingChoiceStorage(file));
  Object.defineProperty(host, "browserPreferences", { value: preferences });
  const w = await setup({ host });
  preferences.setScope({ deploymentId: "deployment", userId: "user" });
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  await press("Apps");
  await fromMenu("Trip budget", "Pin");
  const after = new BrowserPreferences(createBrowsingChoiceStorage(file));
  after.setScope({ deploymentId: "deployment", userId: "user" });
  expect(after.pinnedItems).toEqual(preferences.pinnedItems);
  expect(after.pinnedItems).toHaveLength(1);
});

it.each(["offline", "unavailable", "permission-required"])(
  "folds a %s Mac into one quiet line, and still finds its apps by name",
  async (readiness) => {
    const w = await setup();
    w.snapshot.machines = w.snapshot.machines.map((m) =>
      m.id !== w.app.machineId
        ? m
        : {
            ...m,
            ...(readiness === "offline"
              ? { status: "offline" as const }
              : { computerUse: { ...m.computerUse!, state: readiness } }),
          },
    ) as HostSnapshot["machines"];
    await w.render();
    await press("Computers");
    expect(tiles().filter((label) => /^(Notes|Calendar)/u.test(label))).toEqual([]);
    expect(container.textContent).toMatch(/Mac mini(Offline|Unavailable|Needs permission)/u);
    await type("notes");
    const row = [...container.querySelectorAll("button")].find((each) =>
      each.getAttribute("aria-label")?.startsWith("Notes,"),
    )!;
    expect(row.disabled).toBe(true);
    await act(async () => row.click());
    expect(w.open).not.toHaveBeenCalled();
  },
);

it.each(["computer-view-limit", "locked-screen"])(
  "shows human words for Host refusal %s",
  async (reason) => {
    const w = await setup();
    w.open.mockRejectedValue(
      new HostClientRequestError({
        code: "conflict",
        message: "technical error",
        reason,
        status: 409,
      }),
    );
    await w.render();
    await press("Computers");
    await act(async () => tile("Notes").click());
    expect(container.textContent).toContain(
      computerReasonWords(reason, {
        machine: w.snapshot.machines.find((m) => m.id === w.app.machineId)!.name,
        phone: false,
        target: "Notes",
      }),
    );
  },
);

it.each([
  [
    "browser-pool-refused",
    "Your Cloud Computer’s browser can’t start right now. Your tabs and sign-ins are kept.",
  ],
  [
    "browser-pool-start-refused",
    "Your Cloud Computer’s browser can’t start right now. Try again in a moment.",
  ],
  ["browser-pool-setting-up", "Setting up your browser… This can take a few minutes."],
  [
    "browser-pool-unreachable",
    "Your Cloud Computer’s browser couldn’t be reached. Try again in a moment.",
  ],
])(
  "shows the Cloud Computer pool reason (%s) when opening a site fails",
  async (reason, expectedText) => {
    const w = await setup();
    w.open.mockRejectedValue(
      new HostClientRequestError({
        code: "conflict",
        message: expectedText,
        reason,
        status: 409,
      }),
    );
    await w.render();
    await type("example.com");
    await submit();
    expect(container.textContent).toContain(expectedText);
    expect(container.textContent).not.toContain("The new tab can’t be shown right now.");
  },
);

it("opens what is typed as a site, or else as a search, with the chosen profile", async () => {
  const w = await setup();
  await w.render();
  await type("example.com");
  // What it would do comes first among the matches.
  expect(container.textContent).toContain("Go to site · Guest");
  await submit();
  expect(w.open.mock.calls.at(-1)).toEqual([
    { guest: true, kind: "page", url: "https://example.com/" },
  ]);
  await w.render();
  await type("cheap flights");
  await submit();
  expect(w.open.mock.calls.at(-1)).toEqual([
    {
      guest: true,
      kind: "page",
      url: "https://www.google.com/search?q=cheap%20flights",
    },
  ]);
});

it("finds an open tab to switch to, a Mac app and an Opensteer app, as typed", async () => {
  const w = await setup();
  const trip = (await listed(w.host)).find((plugin) => plugin.name === "Trip budget")!;
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  const coffee = [...w.snapshot.tabs.rows.values()].find(
    (tab) => tab.title === "Coffee shortlist",
  )!;
  await type("coffee");
  const row = [...container.querySelectorAll("button")].find((each) =>
    each.getAttribute("aria-label")?.startsWith("Coffee shortlist"),
  )!;
  expect(row.getAttribute("aria-label")).toContain("Switch to tab");
  await act(async () => row.click());
  expect(w.open).not.toHaveBeenCalled();
  expect(state.goBack).toHaveBeenCalledOnce();
  expect(state.dispatch.mock.calls).toEqual([
    [
      {
        type: "PUSH",
        payload: {
          name: "WorkspaceBrowser",
          params: { deploymentId: "deployment", tabId: coffee.tabId },
        },
      },
    ],
  ]);
  await type("keynote");
  const app = [...container.querySelectorAll("button")].find((each) =>
    each.getAttribute("aria-label")?.startsWith("Keynote"),
  )!;
  await act(async () => app.click());
  expect(w.open.mock.calls.at(-1)![0]).toMatchObject({ kind: "window" });
  await type("trip bud");
  const own = [...container.querySelectorAll("button")].find((each) =>
    each.getAttribute("aria-label")?.startsWith("Trip budget, Opensteer app"),
  );
  expect(own, container.textContent ?? "").toBeDefined();
  await act(async () => own!.click());
  expect(w.open.mock.calls.at(-1)).toEqual([{ kind: "plugin", pluginId: trip.id }]);
});

it("opens an Opensteer app's tile as its tab, closing the sheet first", async () => {
  const w = await setup();
  const trip = (await listed(w.host)).find((plugin) => plugin.name === "Trip budget")!;
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  await press("Apps");
  await act(async () => tile("Trip budget").click());
  await waitFor(() => state.dispatch.mock.calls.length === 1, "the tab was shown");
  expect(w.open.mock.calls).toEqual([[{ kind: "plugin", pluginId: trip.id }]]);
  expect(state.goBack.mock.invocationCallOrder[0]).toBeLessThan(
    state.dispatch.mock.invocationCallOrder[0]!,
  );
});

it("says at the foot when an open fails, and opens nothing else meanwhile", async () => {
  const w = await setup();
  w.open.mockRejectedValueOnce(new Error("Port in use"));
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  await press("Apps");
  await act(async () => tile("Trip budget").click());
  await waitFor(
    () => container.querySelector('[data-role="action-line"]') !== null,
    "the failure was shown",
  );
  expect(container.textContent).not.toContain("Port in use");
  expect(state.dispatch).not.toHaveBeenCalled();
});

it("remembers the profile chosen from Browse with, and opens sites with it", async () => {
  const w = await setup();
  const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
  await w.render();
  expect(container.querySelector('[aria-label="Browse with Guest"]')).not.toBeNull();
  await press("Work · Mac mini");
  expect(w.host.browserPreferences.lastBrowsingChoice).toEqual({
    kind: "profile",
    profileId: work.id,
  });
  expect(container.querySelector('[aria-label="Browse with Work"]')).not.toBeNull();
  await type("example.com");
  await submit();
  expect(w.open.mock.calls.at(-1)).toEqual([
    { kind: "page", profileId: work.id, url: "https://example.com/" },
  ]);
});

it("opens with Guest when asked to from holding +, whatever was last chosen", async () => {
  const w = await setup({ guest: true });
  const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
  w.host.browserPreferences.lastBrowsingChoice = { kind: "profile", profileId: work.id };
  await w.render();
  expect(container.querySelector('[aria-label="Browse with Guest"]')).not.toBeNull();
});

it("shows the chosen profile's recent sites among Recent, each opening its site", async () => {
  const w = await setup();
  const personal = w.snapshot.browserProfiles.find((profile) => profile.name === "Personal")!;
  w.host.browserPreferences.lastBrowsingChoice = { kind: "profile", profileId: personal.id };
  // What the Host's history holds for Personal: one site visited twice, and another.
  const now = new Date().toISOString();
  vi.spyOn(w.host.browserHistory, "entries").mockImplementation((profileId) =>
    profileId === personal.id
      ? ([
          { url: "https://www.example.org/a", lastVisitAt: now },
          { url: "https://www.example.org/b", lastVisitAt: now },
          { url: "https://news.example.com/", lastVisitAt: now },
        ] as unknown as ReturnType<typeof w.host.browserHistory.entries>)
      : [],
  );
  await w.render();
  expect(tiles().filter((label) => label.includes("example."))).toEqual([
    "example.org",
    "news.example.com",
  ]);
  await act(async () => tile("example.org").click());
  expect(w.open.mock.calls.at(-1)).toEqual([
    { kind: "page", profileId: personal.id, url: "https://www.example.org/" },
  ]);
});

it("retries the approved list", async () => {
  const w = await setup();
  w.list.mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValue([]);
  await w.render();
  await press("Try again");
  expect(w.list).toHaveBeenCalledTimes(2);
  await act(async () => {});
  expect(shelves()).not.toContain("Phones");
});

it.each(["unmount", "blur"])(
  "navigates nobody when the tab opens after the person left (%s)",
  async (leave) => {
    const w = await setup();
    let finish!: () => void;
    const opened = new Promise<void>((resolve) => (finish = resolve));
    w.open.mockImplementationOnce(async (target) => {
      await opened;
      return w.openTab(target);
    });
    await w.render();
    await press("Computers");
    await act(async () => tile("Notes").click());
    if (leave === "unmount") {
      await act(async () => root!.unmount());
      root = null;
    } else state.focused = false;
    await act(async () => finish());
    await openedTab(w.open);
    expect(state.goBack).not.toHaveBeenCalled();
    expect(state.dispatch).not.toHaveBeenCalled();
  },
);
