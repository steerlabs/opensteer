// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approvedAppItemKey,
  BrowserPreferences,
  everyProfile,
  HostClientRequestError,
  pluginItemKey,
  siteItemKey,
  startPagePinLimit,
  startPagePinLimitReason,
  type BrowserIdentityChoice,
  type HostSnapshot,
} from "@opensteer/client/host";
import { MockHostClient, mockIphoneRunnerId } from "@opensteer/client/mock";
import { computerReasonWords } from "@opensteer/client/integrations";
import {
  BrowserProfileIdSchema,
  createId,
  RunnerIdSchema,
  WindowIdSchema,
  type Tab,
} from "@opensteer/core";
import type { PluginSummaryView } from "@opensteer/protocol";
import { createBrowsingChoiceStorage } from "../client/browsing-choice-storage.js";
import { typeInto } from "../../test-support/tab-screen-mocks.js";
import { phoneWithNoHome } from "../../test-support/phone-with-no-home.js";
import { bindLocalTabs } from "../browser/local-tabs.js";
import { FakePhoneBrowserNative } from "../phone-browser/fake-native.test-support.js";
import { PhoneBrowserManager } from "../phone-browser/manager.js";
import { BrowserSearchScreen, type BrowserSearchRoute } from "./browser-search.js";

vi.mock("expo-haptics", () => ({
  NotificationFeedbackType: { Error: "error", Success: "success", Warning: "warning" },
  notificationAsync: vi.fn(async () => undefined),
  selectionAsync: vi.fn(async () => undefined),
}));

/** The stack search is presented over: Tabs, unless a test puts it over a page or the sheet. */
const overTabs = [
  { key: "tabs", name: "Home" },
  { key: "search", name: "BrowserSearch" },
] as const;
const state = vi.hoisted(() => ({
  host: null as MockHostClient | null,
  focused: true,
  android: false,
  blurListeners: new Set<() => void>(),
  appListeners: new Set<(state: string) => void>(),
  alert: vi.fn(),
  goBack: vi.fn(),
  dispatch: vi.fn(),
  routes: [] as readonly {
    readonly key: string;
    readonly name: string;
    readonly params?: object;
  }[],
}));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => state.focused,
  useNavigation: () => ({
    isFocused: () => state.focused,
    goBack: state.goBack,
    dispatch: state.dispatch,
    getState: () => ({ index: state.routes.length - 1, routes: state.routes }),
  }),
  CommonActions: {
    setParams: (params: object) => ({ type: "SET_PARAMS", payload: { params } }),
  },
  StackActions: {
    pop: (count: number) => ({ type: "POP", payload: { count } }),
    push: (name: string, params: object) => ({ type: "PUSH", payload: { name, params } }),
    replace: (name: string, params: object) => ({ type: "REPLACE", payload: { name, params } }),
  },
}));
vi.mock("./deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(() => state.host),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileState: () => ({
    selection: {
      deploymentId: "deployment",
      hostClient: state.host,
    },
  }),
}));
vi.mock("../ui/pane.js", () => ({
  useTopBand: () => ({ under: 0 }),
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/screen.js", () => ({
  useCenteredContentInsets: () => ({ paddingLeft: 12, paddingRight: 12 }),
}));
vi.mock("../ui/native-layout.js", () => ({
  deriveComposerBottomInset: () => 8,
  useDuoBottomBarInset: () => null,
}));
vi.mock("../ui/vertical-bar.js", () => ({ useVerticalBar: () => false }));
vi.mock("../computers/app-mark.js", () => ({ AppMark: () => null, MacAppIcon: () => null }));
vi.mock("../computers/here-device.js", () => ({ useHereDeviceId: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock(
  "expo-image",
  async () => (await import("../../test-support/tab-screen-mocks.js")).expoImage,
);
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
  Field: ({
    input,
    label,
  }: {
    label: string;
    input: { value: string; onChangeText: (text: string) => void };
  }) => (
    <input
      aria-label={label}
      value={input.value}
      onChange={(event) => input.onChangeText(event.target.value)}
    />
  ),
  SecondaryButton: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button onClick={onPress} disabled={disabled}>
      {label}
    </button>
  ),
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
type MenuOption = {
  readonly mark?: { readonly initial: string; readonly tint: string };
  readonly detail?: string;
  readonly disabled?: boolean;
  readonly id: string;
  readonly label: string;
  readonly onPress: () => void;
};
vi.mock("../thread/composer-menu.js", () => ({
  NativeMenu: (props: {
    accessibilityLabel: string;
    children: ReactNode;
    options: readonly (MenuOption | readonly MenuOption[])[];
  }) => (
    <div aria-label={props.accessibilityLabel} data-native-menu>
      {props.children}
      {(props.options.flat() as MenuOption[]).map((option) => (
        <button
          data-mark={option.mark && option.mark.initial + option.mark.tint}
          disabled={option.disabled}
          key={option.id}
          onClick={option.onPress}
          title={option.detail}
        >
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
vi.mock("react-native", async () => ({
  AppState: {
    currentState: "active",
    addEventListener: (event: string, callback: (state: string) => void) => {
      if (event === "blur") {
        const blur = () => callback("blur");
        state.blurListeners.add(blur);
        return { remove: () => state.blurListeners.delete(blur) };
      }
      if (event === "change") state.appListeners.add(callback);
      return { remove: () => state.appListeners.delete(callback) };
    },
  },
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Alert: { alert: state.alert },
  FlatList: (await import("../../test-support/tab-screen-mocks.js")).reactNative.FlatList,
  I18nManager: { isRTL: false },
  Platform: {
    get OS() {
      return state.android ? "android" : "ios";
    },
    select: (choices: Record<string, unknown>) => choices["ios"] ?? choices["default"],
  },
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  useWindowDimensions: () => ({ fontScale: 1, height: 852, scale: 3, width: 393 }),
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  View: ({
    children,
    onTouchStart,
    accessibilityLabel,
    accessibilityRole,
    testID,
  }: {
    children: ReactNode;
    onTouchStart?: () => void;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    testID?: string;
  }) => (
    <div
      onTouchStart={onTouchStart}
      aria-label={accessibilityLabel}
      data-role={accessibilityRole}
      data-testid={testID}
    >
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
    autoFocus?: boolean;
    accessibilityLabel: string;
    onChangeText: (text: string) => void;
    onSubmitEditing: (event: { nativeEvent: { text: string } }) => void;
    value: string;
  }) => (
    <input
      autoFocus={props.autoFocus}
      aria-label={props.accessibilityLabel}
      onChange={(event) => props.onChangeText(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        const text = event.currentTarget.value;
        // Native can deliver the last change and Return together, before React renders again.
        if (text !== props.value) props.onChangeText(text);
        props.onSubmitEditing({ nativeEvent: { text } });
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
const field = "Search or enter website";
let root: Root | null = null;
let container: HTMLDivElement;
beforeEach(() => {
  state.routes = overTabs;
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container?.remove();
  state.host?.dispose();
  vi.clearAllMocks();
  state.focused = true;
  state.android = false;
});
async function setup(
  options: {
    /** What the person chose before: Guest unless a case says otherwise, or null for never. */
    readonly choice?: BrowserIdentityChoice | null;
    readonly guest?: boolean;
    readonly host?: MockHostClient;
  } = {},
) {
  const host = options.host ?? new MockHostClient({ latencyMs: 0 });
  state.host = host;
  await host.load();
  if (options.choice !== null)
    host.browserPreferences.pickBrowser(options.choice ?? { kind: "guest" });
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
  const render = (from: Omit<BrowserSearchRoute, "deploymentId"> = {}) =>
    act(async () =>
      root!.render(
        <BrowserSearchScreen
          route={{
            params: {
              deploymentId: "deployment",
              ...(options.guest === true ? { guest: true } : {}),
              ...from,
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
/** New tab's Recent section. */
function section(name: "recent"): Element {
  const found = container.querySelector(`[data-testid="new-tab-section:${name}"]`);
  expect(found, `No ${name} section: ${sections().join(" | ")}`).not.toBeNull();
  return found!;
}
/** The places, in order, each as a screen reader hears its chip: its name, then its count or why. */
function places(): string[] {
  return [...container.querySelectorAll('[data-testid^="new-tab-place:"]')].map((chip) =>
    chip.getAttribute("aria-label")!,
  );
}
/** The chosen place's chip, as a screen reader hears it. */
function chosenPlace(): string | null | undefined {
  return container
    .querySelector('[data-testid^="new-tab-place:"][aria-selected="true"]')
    ?.getAttribute("aria-label");
}
/** What the chosen place holds. */
function panel(): Element {
  const found = container.querySelector('[data-testid="new-tab-place-panel"]');
  expect(found, `No place chosen: ${places().join(" | ")}`).not.toBeNull();
  return found!;
}
/** Chooses the place named `name` and gives what it holds. */
async function shown(name: string): Promise<Element> {
  const chip = [
    ...container.querySelectorAll<HTMLButtonElement>('[data-testid^="new-tab-place:"]'),
  ].find((each) => each.getAttribute("aria-label")!.startsWith(`${name}, `));
  expect(chip, `No place ${name}: ${places().join(" | ")}`).toBeDefined();
  await act(async () => chip!.click());
  return panel();
}
/** The tiles drawn, by their names as a screen reader hears them, in order. */
function tiles(within: ParentNode = container): string[] {
  return [...within.querySelectorAll('[data-testid^="new-tab-tile:"]')].map((tile) =>
    tile.getAttribute("aria-label")!,
  );
}
/** The first tile named `name`, in `within` or anywhere on the page. */
function tile(name: string, within: ParentNode = container): HTMLButtonElement {
  const found = [...within.querySelectorAll<HTMLButtonElement>('[data-testid^="new-tab-tile:"]')]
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
/** The sections' names, in the order they are drawn: Pinned first where there are pins. */
function sections(): string[] {
  return [...container.querySelectorAll('[data-testid="new-tab-heading"]')].map(
    (heading) => heading.textContent!,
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
/** What search found: each heading's rows, by title. */
function found(): Record<string, string[]> {
  return Object.fromEntries(
    [...container.querySelectorAll('[data-testid^="search-section:"]')].map((section) => [
      section.getAttribute("data-testid")!.slice("search-section:".length),
      [
        ...section.querySelectorAll('[data-testid="search-typed"], [data-testid^="search-row:"]'),
      ].map((row) => row.getAttribute("aria-label")!.split(", ")[0]!),
    ]),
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
const appsLoaded = () => places().some((place) => place.startsWith("Your apps, "));

it("opens ready to type, and closing it leaves everything as it was", async () => {
  const w = await setup();
  await w.render();
  expect(document.activeElement).toBe(container.querySelector(`input[aria-label="${field}"]`));
  await type("example.com");
  await press("Close search");
  expect(state.goBack).toHaveBeenCalledOnce();
  expect(state.dispatch).not.toHaveBeenCalled();
  expect(w.open).not.toHaveBeenCalled();
});

it("shows Recent, then every place with how many it holds, and what lives where on each tile", async () => {
  const w = await setup();
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  expect(sections()).toEqual(["Recent", "Apps and devices"]);
  // The person's own apps, each ready computer (the one at hand first), the phones, then each
  // computer that can't show its apps now, saying why.
  expect(places()).toEqual([
    "Your apps, 6 apps",
    "Mac mini, 2 apps",
    "Studio Mac, 1 app",
    "Phones, 2 phones",
    "Alex's MacBook Pro, Needs permission",
    "Studio iMac, Offline",
  ]);
  // Recent mixes kinds: a phone says it is one, the person's own apps live here and say nothing
  // more; the open ones say so.
  expect(tiles(section("recent"))).toEqual([
    "Ferry tracker, open",
    "Inventory sync, open",
    "Pixel 7, open, a task is here",
  ]);
  expect(tile("Pixel 7", section("recent")).textContent).toContain("Phone");
  expect(tile("Ferry tracker", section("recent")).textContent).toBe("Ferry tracker");
  // Nothing pinned: no section and no placeholder for it.
  expect(container.querySelector('[data-testid="new-tab-pinned"]')).toBeNull();
});

it("opens on the person's own apps, shows each place's own tiles when chosen, and All apps opens the Apps screen", async () => {
  const w = await setup();
  const plugins = await listed(w.host);
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  expect(chosenPlace()).toBe(`Your apps, ${plugins.length} apps`);
  expect(tiles(panel())).toEqual(
    plugins.map(
      (plugin) =>
        `${plugin.name}${["Ferry tracker", "Inventory sync"].includes(plugin.name) ? ", open" : ""}`,
    ),
  );
  // A place holds one kind: nothing more is said under each name.
  expect(tile("Trip budget", panel()).textContent).toBe("Trip budget");
  expect(tiles(await shown("Phones"))).toEqual(["Pixel 7, open, a task is here", "Work iPhone"]);
  expect(chosenPlace()).toBe("Phones, 2 phones");
  // Only the person's own apps lead on to All apps.
  expect(panel().querySelector('[aria-label="All apps"]')).toBeNull();
  await shown("Your apps");
  await press("All apps");
  // Search closes first, so Back returns to what is under it.
  expect(state.dispatch.mock.calls).toEqual([
    [{ type: "POP", payload: { count: 1 } }],
    [{ type: "PUSH", payload: { name: "Apps", params: { deploymentId: "deployment" } } }],
  ]);
});

it("shows a computer's apps and how many once chosen, Add app opening that computer, and opens on it next time", async () => {
  const w = await setup();
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  const macMini = await shown("Mac mini");
  // Its chip names it; the panel says how many, not the name again.
  expect(macMini.textContent).toMatch(/^2 apps/u);
  expect(tiles(macMini)).toEqual(["Calendar on Mac mini", "Notes on Mac mini"]);
  // Kept for the next new tab, on this phone, for this person.
  expect(w.host.browserPreferences.lastStartPagePlace).toBe(`computer:${w.app.machineId}`);
  await act(async () =>
    macMini.querySelector<HTMLButtonElement>('[aria-label="Add an app on Mac mini"]')!.click(),
  );
  expect(state.dispatch.mock.calls).toEqual([
    [{ type: "POP", payload: { count: 1 } }],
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
  // The next new tab opens on it.
  await act(async () => root!.unmount());
  root = createRoot(container);
  await w.render();
  await waitFor(appsLoaded, "the apps loaded again");
  expect(chosenPlace()).toBe("Mac mini, 2 apps");
});

it("says why a computer can't show its apps in one notice, which is itself the way to its settings when its owner can fix it", async () => {
  const w = await setup();
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  const alex = w.snapshot.machines.find((machine) => machine.name === "Alex's MacBook Pro")!;
  const asking = await shown("Alex's MacBook Pro");
  // One control, heard as its state and what to do; no Add app while it can't show its apps.
  const notice = button(
    "Needs permission. Allow Accessibility on Alex's MacBook Pro to see its apps.",
  );
  expect(asking.contains(notice)).toBe(true);
  expect(notice.getAttribute("data-testid")).toBe("new-tab-place-notice");
  expect(asking.querySelector('[data-testid="new-tab-place-action"]')).toBeNull();
  await act(async () => notice.click());
  expect(state.dispatch.mock.calls).toEqual([
    [{ type: "POP", payload: { count: 1 } }],
    [
      {
        type: "PUSH",
        payload: {
          name: "SettingsDeviceDetail",
          params: { deploymentId: "deployment", machineId: alex.id },
        },
      },
    ],
  ]);
  // Away, there is nothing for its owner to do here: it says what that means, and offers nothing.
  const away = await shown("Studio iMac");
  expect(away.textContent).toContain("OfflineYou can open its apps once it’s back online.");
  expect(away.querySelector('[data-testid="new-tab-place-action"]')).toBeNull();
  expect(away.querySelector("button[data-testid='new-tab-place-notice']")).toBeNull();
});

it("leaves out a place with nothing in it", async () => {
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
  expect(sections()).toEqual(["Apps and devices"]);
  expect(places()).toEqual(["Mac mini, 2 apps"]);
  // New tab opens on that computer's apps, with its name and Add app, nothing empty above it.
  expect(tiles()).toEqual(["Calendar on Mac mini", "Notes on Mac mini"]);
  expect(button("Add an app on Mac mini")).toBeDefined();
  expect(container.textContent).not.toContain("Recent");
  expect(container.querySelector('[data-testid="new-tab-pinned"]')).toBeNull();
});

it("says what to do when there is nothing at all to show", async () => {
  const w = await setup();
  ownApps(w.host, () => []);
  w.list.mockResolvedValue([]);
  w.snapshot.machines = [];
  await w.host.closeTabs([...w.host.getSnapshot().tabs.rows.keys()]);
  await w.render();
  await act(async () => {});
  expect(sections()).toEqual([]);
  expect(tiles()).toEqual([]);
  expect(container.textContent).toContain("Type a website or a search below.");
  // Whose browser it is to be can be chosen here too.
  expect(container.querySelector('[aria-label="Browse with Guest"]')).not.toBeNull();
});

it("opens a tile's tab in New tab's place", async () => {
  const w = await setup();
  w.windows.mockResolvedValue([windowInfo(chosenWindow, "Shopping")]);
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  await act(async () => tile("Notes", await shown("Mac mini")).click());
  // The one window the Mac named, by its handle.
  expect(w.open).toHaveBeenCalledWith({
    computerId: w.app.machineId,
    kind: "window",
    windowId: chosenWindow,
  });
  const tab = await openedTab(w.open);
  expect(state.goBack).not.toHaveBeenCalled();
  expect(state.dispatch.mock.calls).toEqual([
    [
      {
        type: "REPLACE",
        payload: {
          name: "WorkspaceBrowser",
          params: { arrival: "card", deploymentId: "deployment", tabId: tab.tabId },
        },
      },
    ],
  ]);
});

it("opens through the app's bundle when its windows are unknown", async () => {
  const w = await setup();
  w.windows.mockRejectedValue(new Error("computer-view-unsupported"));
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  await act(async () => tile("Notes", await shown("Mac mini")).click());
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
  await waitFor(appsLoaded, "the apps loaded");
  await shown("Mac mini");
  await fromMenu("Notes", "Chosen");
  expect(w.open.mock.calls).toEqual([
    [{ computerId: w.app.machineId, kind: "window", windowId: chosenWindow }],
  ]);
});

it("adds to Favorites and removes from a tile's menu, keeps them, and leaves them out of Recent", async () => {
  const w = await setup();
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  await fromMenu("Trip budget", "Add to Favorites");
  const pinned = container.querySelector('[data-testid="new-tab-pinned"]')!;
  expect(pinned.textContent).toContain("Favorites");
  // The person's own app lives here: it says nothing more under its name.
  expect(tile("Trip budget", pinned).textContent).toBe("Trip budget");
  const trip = (await listed(w.host)).find((plugin) => plugin.name === "Trip budget")!;
  expect(w.host.browserPreferences.pinnedItems).toEqual([pluginItemKey(trip.id)]);
  // Pinning something recent takes it out of Recent; a phone among the pins says it is one.
  await fromMenu("Pixel 7", "Add to Favorites");
  expect(
    [...pinned.querySelectorAll('[data-testid^="new-tab-tile:"]')].map((each) =>
      each.getAttribute("aria-label"),
    ),
  ).toEqual(["Trip budget", "Pixel 7, open, a task is here"]);
  expect(tile("Pixel 7", pinned).textContent).toContain("Phone");
  expect(tiles(section("recent")).filter((label) => label.startsWith("Pixel 7"))).toEqual([]);
  // Unpinned from Pinned itself, the last one leaves it.
  await act(async () => {
    const unpin = [
      ...pinned.querySelectorAll<HTMLButtonElement>('[data-menu-action="unpin"]'),
    ].find((each) => each.textContent === "Remove from Favorites")!;
    unpin.click();
  });
  await fromMenu("Pixel 7", "Remove from Favorites");
  expect(w.host.browserPreferences.pinnedItems).toEqual([]);
  expect(container.querySelector('[data-testid="new-tab-pinned"]')).toBeNull();
});

it("says why nothing is added once Favorites is full, and removing one still frees a place", async () => {
  const w = await setup();
  const trip = (await listed(w.host)).find((plugin) => plugin.name === "Trip budget")!;
  const sites = Array.from({ length: startPagePinLimit - 1 }, (_, at) =>
    siteItemKey(`https://site-${at}.example`),
  );
  const full = [...sites, pluginItemKey(trip.id)];
  w.host.browserPreferences.pinnedItems = full;
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  await fromMenu("Inventory sync", "Add to Favorites");
  expect(w.host.browserPreferences.pinnedItems).toEqual(full);
  expect(container.querySelector('[data-role="action-line"]')?.textContent).toBe(
    startPagePinLimitReason,
  );
  await fromMenu("Trip budget", "Remove from Favorites");
  expect(w.host.browserPreferences.pinnedItems).toEqual(sites);
  const inventory = (await listed(w.host)).find((plugin) => plugin.name === "Inventory sync")!;
  await fromMenu("Inventory sync", "Add to Favorites");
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

  // Leave New tab (unmount) while another window installs and pins Weather board.
  await act(async () => root!.unmount());
  root = createRoot(container);
  w.host.browserPreferences.pinnedItems = [addedKey];
  const pendingFresh = Promise.withResolvers<Awaited<ReturnType<typeof originalRpc>>>();
  pluginsReply = () => pendingFresh.promise;

  // Reopen New tab: cached apps draw immediately, and the new pin stays while the fresh read runs.
  await w.render();
  await act(async () => {});
  expect(appsLoaded()).toBe(true);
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
    "Weather board drew in Favorites after the fresh read",
  );
  expect(w.host.browserPreferences.pinnedItems).toEqual([addedKey]);

  // Reopen with a failing read: cached apps stay visible and no pin is forgotten.
  await act(async () => root!.unmount());
  root = createRoot(container);
  w.host.browserPreferences.pinnedItems = [addedKey, goneKey];
  pluginsReply = () => Promise.reject(new Error("Host unavailable"));
  await w.render();
  await act(async () => {});
  expect(appsLoaded()).toBe(true);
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
  await fromMenu("Trip budget", "Add to Favorites");
  const after = new BrowserPreferences(createBrowsingChoiceStorage(file));
  after.setScope({ deploymentId: "deployment", userId: "user" });
  expect(after.pinnedItems).toEqual(preferences.pinnedItems);
  expect(after.pinnedItems).toHaveLength(1);
});

it.each(["Trip budget", "news.example, Work"])(
  "keeps %s when Add to Favorites is tapped as the saved list becomes readable",
  async (name) => {
    const host = new MockHostClient({ latencyMs: 0 });
    let locked = true;
    let bytes = "";
    const file = {
      exists: true,
      get size() {
        return bytes.length;
      },
      textSync() {
        if (locked) throw new Error("File protected");
        return bytes;
      },
      create: vi.fn(),
      writeSync(value: string) {
        bytes = value;
      },
    };
    const preferences = new BrowserPreferences(createBrowsingChoiceStorage(file));
    Object.defineProperty(host, "browserPreferences", { value: preferences });
    const w = await setup({ host, choice: null });
    const scope = { deploymentId: "deployment", userId: "user" };
    preferences.setScope(scope);
    const trip = (await listed(host)).find((plugin) => plugin.name === "Trip budget")!;
    const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
    visited(w, [["Work", "https://news.example/story"]]);
    const saved = [pluginItemKey(trip.id), siteItemKey("https://news.example", work.id)];
    bytes = JSON.stringify(
      Object.fromEntries(
        saved.map((item, i) => ["opensteer.pinned.v1:deployment:user:" + i, item]),
      ),
    );
    await w.render();
    await waitFor(appsLoaded, "the apps loaded");
    expect(preferences.pinnedItems).toEqual([]);
    const menu = tile(name).closest("[data-tile-menu]")!;
    const add = menu.querySelector<HTMLButtonElement>("[data-menu-action]")!;
    expect(add.textContent).toBe("Add to Favorites");

    locked = false;
    await act(async () => add.click());
    const reopened = new BrowserPreferences(createBrowsingChoiceStorage(file));
    reopened.setScope(scope);
    expect(reopened.pinnedItems).toEqual(saved);
    expect(preferences.pinnedItems).toEqual(saved);
    expect(tiles(container.querySelector('[data-testid="new-tab-pinned"]')!)).toContain(name);
  },
);

it("keeps Add and Remove distinct when a native Favorites menu spans a refresh", async () => {
  const w = await setup();
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  const pinAction = () =>
    tile("Trip budget")
      .closest("[data-tile-menu]")!
      .querySelector<HTMLButtonElement>("[data-menu-action]")!;
  const add = pinAction();
  expect(add.textContent).toBe("Add to Favorites");
  const addId = add.dataset.menuAction;
  const trip = (await listed(w.host)).find((plugin) => plugin.name === "Trip budget")!;
  await act(async () => {
    w.host.browserPreferences.pinnedItems = [pluginItemKey(trip.id)];
  });
  const remove = pinAction();
  expect(remove.textContent).toBe("Remove from Favorites");
  expect(remove.dataset.menuAction).not.toBe(addId);
});

it.each([
  ["offline", "OfflineYou can open its apps once it’s back online."],
  ["unavailable", "UnavailableOpensteer on Mac mini can’t open apps right now."],
  [
    "permission-required",
    "Needs permissionAllow what Opensteer asks for on Mac mini to see its apps.",
  ],
])(
  "moves a %s Mac after every place that can show its apps, says why once chosen, and still finds its apps by name",
  async (readiness, says) => {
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
    await waitFor(appsLoaded, "the apps loaded");
    const order = places();
    const mini = order.findIndex((place) => place.startsWith("Mac mini, "));
    expect(order[mini]).toMatch(/^Mac mini, (Offline|Unavailable|Needs permission)$/u);
    expect(mini).toBeGreaterThan(order.findIndex((place) => place.startsWith("Phones, ")));
    // Chosen, it says why, and its apps stay drawn, so the person sees what is there.
    const away = await shown("Mac mini");
    expect(away.querySelector('[data-testid="new-tab-place-notice"]')!.textContent).toBe(says);
    expect(tiles(away).map((label) => label.split(",")[0])).toEqual([
      "Calendar on Mac mini",
      "Notes on Mac mini",
    ]);
    expect(away.querySelector('[aria-label="Add an app on Mac mini"]')).toBeNull();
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
    await waitFor(appsLoaded, "the apps loaded");
    await act(async () => tile("Notes", await shown("Mac mini")).click());
    expect(container.textContent).toContain(
      computerReasonWords(reason, {
        machine: w.snapshot.machines.find((m) => m.id === w.app.machineId)!.name,
        phone: false,
        target: "Notes",
      }),
    );
  },
);

it.each([["browser-tab-open-failed", "Couldn’t open this page. Try again."]])(
  "shows the browser refusal (%s) when opening a site fails",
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

it("asks where to open Guest only when the Host needs a choice, preserving the address and opening once", async () => {
  const w = await setup({ guest: true });
  await w.render();
  await type("example.org");
  await submit();
  expect(state.dispatch).not.toHaveBeenCalled();
  expect(container.querySelector("input")?.value).toBe("example.org");
  expect(container.querySelector('[data-role="action-line"]')).toBeNull();
  expect(
    [...container.querySelectorAll('[aria-label^="Open as Guest on "]')].map((el) =>
      el.getAttribute("aria-label"),
    ),
  ).toEqual([
    "Open as Guest on Alex's iPhone",
    "Open as Guest on Mac mini",
    "Open as Guest on Studio Mac",
  ]);
  await submit();
  expect(w.open).toHaveBeenCalledOnce();
  const mac = button("Open as Guest on Mac mini");
  await act(async () => {
    mac.click();
    mac.click();
  });
  expect(w.open).toHaveBeenCalledTimes(2);
  expect(w.open).toHaveBeenLastCalledWith(
    {
      computerId: w.app.machineId,
      guest: true,
      kind: "page",
      url: "https://example.org/",
      viewport: { width: 393, height: 852 },
    },
    { typed: true },
  );
  const tab = await openedTab(w.open);
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "REPLACE",
    payload: {
      name: "WorkspaceBrowser",
      params: { arrival: "card", deploymentId: "deployment", tabId: tab.tabId },
    },
  });
  expect(w.host.browserPreferences.browserChoice).toEqual({ kind: "guest" });
});

it("renews the Guest computer choice when a correction arrives with Return", async () => {
  const w = await setup({ guest: true });
  const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
  const chosen = { kind: "profile", profileId: work.id } as const;
  w.host.browserPreferences.pickBrowser(chosen);
  await w.render();
  await type("example.org/item/1");
  await submit();
  const choices = () => container.querySelector('[data-testid="search-guest-computers"]');
  expect(choices()).not.toBeNull();

  container.querySelector<HTMLInputElement>(`input[aria-label="${field}"]`)!.value =
    "example.org/item/12";
  await submit();
  expect(w.open).toHaveBeenCalledTimes(2);
  const url = "https://example.org/item/12";
  expect(w.open).toHaveBeenLastCalledWith(
    { guest: true, kind: "page", url, viewport: { width: 393, height: 852 } },
    { typed: true },
  );
  expect(choices()).not.toBeNull();
  await submit();
  expect(w.open).toHaveBeenCalledTimes(2);
  expect(state.dispatch).not.toHaveBeenCalled();

  await press("Open as Guest on Mac mini");
  expect(w.open).toHaveBeenCalledTimes(3);
  expect(w.open.mock.calls[2]![0]).toMatchObject({ guest: true, computerId: w.app.machineId, url });
  expect(state.dispatch).toHaveBeenCalledOnce();
  expect(w.host.browserPreferences.browserChoice).toEqual(chosen);
});

it("lets go of a Guest computer choice on an edit or another profile", async () => {
  const w = await setup();
  const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
  await w.render();
  const choices = () => container.querySelector('[aria-label^="Open as Guest on "]');
  await type("example.org");
  await submit();
  expect(choices()).not.toBeNull();
  await type("example.net");
  expect(choices()).toBeNull();
  await type("example.org");
  expect(choices()).toBeNull();
  await submit();
  expect(choices()).not.toBeNull();
  await press("Work · Mac mini");
  expect(choices()).toBeNull();
  expect(state.dispatch).not.toHaveBeenCalled();
  await submit();
  expect(w.open).toHaveBeenLastCalledWith(
    expect.objectContaining({ profileId: work.id, url: "https://example.org/" }),
    { typed: true },
  );
  expect(state.dispatch).toHaveBeenCalledOnce();
});

it("opens what is typed as a site, or else as a search, with the chosen profile", async () => {
  const w = await setup();
  await w.render();
  await type("example.com");
  // What it would do comes first among the matches.
  expect(
    container.querySelector('[data-testid="search-typed"]')?.getAttribute("aria-label"),
  ).toContain("Go to site · Guest");
  await submit();
  expect(w.open.mock.calls.at(-1)).toEqual([
    {
      guest: true,
      kind: "page",
      url: "https://example.com/",
      viewport: { width: 393, height: 852 },
    },
    { typed: true },
  ]);
  await w.render();
  await type("cheap flights");
  await submit();
  expect(w.open.mock.calls.at(-1)).toEqual([
    {
      guest: true,
      kind: "page",
      url: "https://www.google.com/search?q=cheap%20flights",
      viewport: { width: 393, height: 852 },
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
  expect(state.goBack).not.toHaveBeenCalled();
  expect(state.dispatch.mock.calls).toEqual([
    [
      {
        type: "REPLACE",
        payload: {
          name: "WorkspaceBrowser",
          params: { arrival: "card", deploymentId: "deployment", tabId: coffee.tabId },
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

it("opens an Opensteer app's tile as its tab, in New tab's place", async () => {
  const w = await setup();
  const trip = (await listed(w.host)).find((plugin) => plugin.name === "Trip budget")!;
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  await act(async () => tile("Trip budget").click());
  await waitFor(() => state.dispatch.mock.calls.length === 1, "the tab was shown");
  expect(w.open.mock.calls).toEqual([[{ kind: "plugin", pluginId: trip.id }]]);
  expect(state.dispatch.mock.calls[0]![0]).toMatchObject({
    type: "REPLACE",
    payload: { name: "WorkspaceBrowser", params: { arrival: "card" } },
  });
  expect(state.goBack).not.toHaveBeenCalled();
});

it("over the Tabs sheet, puts what is chosen in the page under it and closes both", async () => {
  state.routes = [
    { key: "page", name: "WorkspaceBrowser" },
    { key: "sheet", name: "BrowserTabs" },
    { key: "search", name: "BrowserSearch" },
  ];
  const w = await setup();
  await w.render({ tabs: true });
  await waitFor(appsLoaded, "the apps loaded");
  await act(async () => tile("Trip budget").click());
  await waitFor(() => state.dispatch.mock.calls.length === 1, "search went");
  const tab = await openedTab(w.open);
  // The stack puts it in the page's place, and closes the sheet with search (`oneBrowser`).
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "REPLACE",
    payload: {
      name: "WorkspaceBrowser",
      params: {
        arrival: "card",
        deploymentId: "deployment",
        selectedFromTabs: true,
        tabId: tab.tabId,
      },
    },
  });
});

describe("a page's own address", () => {
  async function onAddress(profile: "Work" | null, options: Parameters<typeof setup>[0] = {}) {
    const w = await setup(options);
    const url = "https://example.org/start";
    const work = w.snapshot.browserProfiles.find(({ name }) => name === "Work")!.id;
    const tab = await w.openTab(
      profile === null
        ? { guest: true, kind: "page", computerId: w.app.machineId as never, url }
        : { kind: "page", profileId: BrowserProfileIdSchema.parse(work), url },
    );
    w.open.mockClear();
    state.routes = [
      { key: "page", name: "WorkspaceBrowser", params: { tabId: tab.tabId } },
      { key: "search", name: "BrowserSearch" },
    ];
    await w.render({ address: { tabId: tab.tabId, url } });
    return { ...w, tab, url, work };
  }
  const address = () => container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
  const enter = () =>
    act(async () =>
      address().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" })),
    );
  const handed = (goTo: object) => ({
    type: "SET_PARAMS",
    payload: { params: { goTo } },
    source: "page",
  });

  it("goes there in that tab, whatever profile new tabs use", async () => {
    const { open, url } = await onAddress("Work");
    expect(address().value).toBe(url);
    // The tab's own profile is not the person's to change here.
    expect(container.querySelector('[aria-label^="Browse with"]')).toBeNull();
    await act(async () => typeInto(container, "Address", "coffee near me"));
    await enter();
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(
      handed({ typed: false, url: "https://www.google.com/search?q=coffee%20near%20me" }),
    );
    expect(state.goBack).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
  });

  it.each([null, "example.org/item/1"])(
    "uses the last edit when it arrives with Return (previous edit %s)",
    async (previous) => {
      const { open } = await onAddress("Work");
      if (previous !== null) await act(async () => typeInto(container, "Address", previous));
      address().value = "example.org/item/12";
      await enter();
      expect(address().value).toBe("example.org/item/12");
      expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(
        handed({ typed: true, url: "https://example.org/item/12" }),
      );
      expect(state.goBack).toHaveBeenCalledOnce();
      expect(open).not.toHaveBeenCalled();
    },
  );

  it("stays put when the last deletion arrives with Return", async () => {
    const { open } = await onAddress("Work");
    await act(async () => typeInto(container, "Address", "a"));
    address().value = "";
    await enter();
    expect(address().value).toBe("");
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(state.goBack).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("only closes once the page under it shows another tab", async () => {
    const { snapshot } = await onAddress("Work");
    const other = [...snapshot.tabs.rows.values()].find(({ title }) => title === "Friday dinner")!;
    const [page, search] = state.routes;
    state.routes = [{ ...page!, params: { tabId: other.tabId } }, search!];
    await act(async () => typeInto(container, "Address", "example.net"));
    await enter();
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(state.goBack).toHaveBeenCalledOnce();
  });

  it("goes there again on Return with the address left as it was, and offers no apps to launch", async () => {
    const { url } = await onAddress("Work");
    expect(sections()).not.toContain("Apps and devices");
    await enter();
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(handed({ typed: false, url }));
    expect(state.goBack).toHaveBeenCalledOnce();
  });

  it("opens a Favorite in that tab though its own profile's computer is offline", async () => {
    const { host, snapshot } = await onAddress(null);
    const travel = snapshot.browserProfiles.find(({ name }) => name === "Travel")!;
    await act(async () => {
      host.browserPreferences.pinnedItems = [siteItemKey("https://news.example", travel.id)];
    });
    expect(tile("news.example").disabled).toBe(false);
    await act(async () => tile("news.example").click());
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(
      handed({ typed: false, url: "https://news.example/" }),
    );
  });

  it("finds only that profile's history, and none for a Guest page", async () => {
    const pages = (work: string, personal: string) =>
      [work, personal].map((profileId) => ({
        lastVisitAt: new Date().toISOString(),
        profileId: BrowserProfileIdSchema.parse(profileId),
        title: "Shared page",
        typedCount: 1,
        url: "https://shared.example/",
        visitCount: 1,
      }));
    for (const profile of ["Work", null] as const) {
      const host = new MockHostClient({ latencyMs: 0 });
      const [personal, work] = ["Personal", "Work"].map(
        (name) => host.getSnapshot().browserProfiles.find((each) => each.name === name)!.id,
      );
      vi.spyOn(host.browserHistory, "entries").mockReturnValue(pages(work!, personal!));
      await onAddress(profile, { host });
      await act(async () => typeInto(container, "Address", "shared"));
      const found = container.querySelectorAll('[data-testid="search-row:recent"]');
      expect(found).toHaveLength(profile === null ? 0 : 1);
      await act(async () => root!.unmount());
      root = null;
      container.remove();
    }
  });

  it("switches to an open tab in the page's place, and never offers the tab itself", async () => {
    const { snapshot, tab } = await onAddress("Work");
    await act(async () => typeInto(container, "Address", "example.org"));
    expect(container.querySelector('[data-testid="search-row:tab"]')).toBeNull();
    await act(async () => typeInto(container, "Address", "coffee"));
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="search-row:tab"]')!.click(),
    );
    const coffee = [...snapshot.tabs.rows.values()].find(
      ({ title }) => title === "Coffee shortlist",
    )!;
    expect(coffee.tabId).not.toBe(tab.tabId);
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "REPLACE",
      payload: {
        name: "WorkspaceBrowser",
        params: { arrival: "card", deploymentId: "deployment", tabId: coffee.tabId },
      },
    });
  });

  it("says why it can't go there without a connection, keeping what was typed", async () => {
    const { host } = await onAddress("Work");
    vi.spyOn(host.connection, "getSnapshot").mockReturnValue({
      ...host.connection.getSnapshot(),
      network: "offline",
      phase: "recovering",
    } as never);
    await act(async () => typeInto(container, "Address", "example.net"));
    await enter();
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(address().value).toBe("example.net");
    expect(container.querySelector('[data-role="action-line"]')?.textContent).toContain(
      "Not opened.",
    );
  });
});

it("opens New tab from a page with the person's choice", async () => {
  state.routes = [
    { key: "page", name: "WorkspaceBrowser" },
    { key: "search", name: "BrowserSearch" },
  ];
  const w = await setup();
  const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
  w.host.browserPreferences.pickBrowser({ kind: "profile", profileId: work.id });
  await w.render();
  expect(document.activeElement).toBe(container.querySelector("input"));
  expect(w.open).not.toHaveBeenCalled();
  await type("example.org");
  await submit();
  expect(w.open).toHaveBeenCalledExactlyOnceWith(
    {
      kind: "page",
      profileId: work.id,
      url: "https://example.org/",
      viewport: { width: 393, height: 852 },
    },
    { typed: true },
  );
  const tab = await openedTab(w.open);
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "REPLACE",
    payload: {
      name: "WorkspaceBrowser",
      params: {
        deploymentId: "deployment",
        tabId: tab.tabId,
        arrival: "card",
      },
    },
  });
  expect(state.goBack).not.toHaveBeenCalled();
});

it("browses with the main computer's profile on a phone with no browser of its own, saving no choice", async () => {
  const w = await setup({ choice: null });
  await w.render();
  expect(container.querySelector('[aria-label="Browse with Work"]')).not.toBeNull();
  expect(container.textContent).not.toContain("Create a profile");
  await type("example.com");
  await submit();
  expect(w.open).toHaveBeenCalledOnce();
  expect(w.host.browserPreferences.browserChoice).toBeNull();
});

it("says at the foot when an open fails, and opens nothing else meanwhile", async () => {
  const w = await setup();
  w.open.mockRejectedValueOnce(new Error("Port in use"));
  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  await act(async () => tile("Trip budget").click());
  await waitFor(
    () => container.querySelector('[data-role="action-line"]') !== null,
    "the failure was shown",
  );
  expect(container.textContent).not.toContain("Port in use");
  expect(state.dispatch).not.toHaveBeenCalled();
});

it("creates a named profile in search and keeps what the person typed", async () => {
  const w = await setup();
  const id = createId("browserProfile");
  const dispatch = vi
    .spyOn(w.host, "dispatch")
    .mockResolvedValueOnce({ type: "browser.profile.create", profile: { id } } as never);
  await w.render();
  await type("maps");
  await press("New profile");
  await act(async () => typeInto(container, "Name", "Studio"));
  await press("Create");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "browser.profile.create",
      input: expect.objectContaining({ name: "Studio" }),
    }),
  );
  expect(w.host.browserPreferences.browserChoice).toEqual({ kind: "profile", profileId: id });
  expect(container.querySelector<HTMLInputElement>(`input[aria-label="${field}"]`)?.value).toBe(
    "maps",
  );
});

it("shows the same profile mark in Browse with and beside the chosen name", async () => {
  const w = await setup();
  w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!.colour = 3;
  await w.render();
  expect(container.querySelector('[data-mark="W#CC3355"]')?.textContent).toBe("Work · Mac mini");
  expect(container.querySelector('[data-mark="P#447eab"]')).not.toBeNull();
  await press("Work · Mac mini");
  expect(
    container.querySelector('[aria-label="Browse with Work"] [data-testid="search-browse-with"]')
      ?.textContent,
  ).toBe("WWork");
});

it("remembers the profile chosen from Browse with, and opens sites with it", async () => {
  const w = await setup();
  const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
  await w.render();
  expect(container.querySelector('[aria-label="Browse with Guest"]')).not.toBeNull();
  await press("Work · Mac mini");
  expect(w.host.browserPreferences.browserChoice).toEqual({
    kind: "profile",
    profileId: work.id,
  });
  expect(container.querySelector('[aria-label="Browse with Work"]')).not.toBeNull();
  await type("example.com");
  await submit();
  expect(w.open.mock.calls.at(-1)).toEqual([
    {
      kind: "page",
      profileId: work.id,
      url: "https://example.com/",
      viewport: { width: 393, height: 852 },
    },
    { typed: true },
  ]);
});

it("opens one tab as Guest from holding +, leaving the person's choice as it was", async () => {
  const w = await setup({ guest: true });
  const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
  const chosen = { kind: "profile", profileId: work.id } as const;
  w.host.browserPreferences.pickBrowser(chosen);
  await w.render();
  expect(container.querySelector('[aria-label="Browse with Guest"]')).not.toBeNull();
  await type("example.com");
  await submit();
  expect(w.open.mock.calls.at(-1)![0]).toMatchObject({ guest: true, url: "https://example.com/" });
  expect(w.host.browserPreferences.browserChoice).toEqual(chosen);
});

it("keeps a profile picked after holding +, since the person picked it", async () => {
  const w = await setup({ guest: true });
  const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
  await w.render();
  await press("Work · Mac mini");
  expect(container.querySelector('[aria-label="Browse with Work"]')).not.toBeNull();
  expect(w.host.browserPreferences.browserChoice).toEqual({ kind: "profile", profileId: work.id });
});

/** This phone with a browser of its own, as it is once enrolled, until the case ends. */
async function withLocalBrowser(
  w: Awaited<ReturnType<typeof setup>>,
  run: (
    runnerId: string,
    manager: PhoneBrowserManager,
    native: FakePhoneBrowserNative,
  ) => Promise<void>,
) {
  const runnerId = mockIphoneRunnerId;
  const native = new FakePhoneBrowserNative();
  const manager = new PhoneBrowserManager({
    deploymentId: "deployment",
    runnerId,
    uuid: () => crypto.randomUUID(),
    native,
  });
  await manager.initialize();
  const detach = bindLocalTabs(w.host, "deployment", manager);
  try {
    await run(runnerId, manager, native);
  } finally {
    await act(async () => detach());
    await manager.dispose();
  }
}

it("returns from the main computer's profile to this phone's Guest", async () => {
  const w = await setup({ choice: null });
  w.snapshot.browserProfiles = w.snapshot.browserProfiles.filter(
    (profile) => profile.name !== "Shopping",
  );
  await withLocalBrowser(w, async () => {
    await w.render();
    await press("Work · Mac mini");
    expect(container.querySelector('[aria-label="Browse with Work"]')).not.toBeNull();
    await press("Guest");
    expect(container.querySelector('[aria-label="Browse with Guest"]')).not.toBeNull();
    expect(w.host.browserPreferences.browserChoice).toEqual({ kind: "guest" });
    await type("example.com");
    await submit();
    // Opened by this phone itself, never by asking another computer.
    expect(w.open).not.toHaveBeenCalled();
    expect(state.dispatch).toHaveBeenCalledOnce();
  });
});

it("gives this phone a profile of its own in one tap, asking for the same one when the answer was lost", async () => {
  const w = await setup({ choice: null });
  // Personal is on another computer: having it never hides the offer.
  w.snapshot.browserProfiles = w.snapshot.browserProfiles.filter(({ name }) => name !== "Shopping");
  await withLocalBrowser(w, async (runnerId) => {
    const created = {
      homeRunnerId: RunnerIdSchema.parse(runnerId),
      id: createId("browserProfile"),
      name: "Alex's iPhone",
    };
    const dispatch = vi
      .spyOn(w.host, "dispatch")
      .mockRejectedValueOnce(new Error("The answer was lost"))
      .mockImplementationOnce(async () => {
        w.snapshot.browserProfiles = [...w.snapshot.browserProfiles, created];
        return { type: "browser.profile.create", profile: created } as never;
      });
    await w.render();
    expect(container.querySelector('[aria-label="Browse with Guest"]')).not.toBeNull();
    // Offered after the profiles.
    const offer = () =>
      container.querySelector<HTMLButtonElement>("[data-native-menu] button:last-child")!;
    expect(offer().textContent).toBe("Create a profile on this phone");
    await act(async () => offer().click());
    expect(container.querySelector('[data-role="action-line"]')).not.toBeNull();
    expect(w.host.browserPreferences.browserChoice).toBeNull();
    await act(async () => offer().click());
    const [first, second] = dispatch.mock.calls.map(([command]) => command);
    expect(first).toMatchObject({
      type: "browser.profile.create",
      input: { homeRunnerId: runnerId },
    });
    expect(second).toEqual(first);
    expect(w.host.browserPreferences.browserChoice).toEqual({
      kind: "profile",
      profileId: created.id,
    });
  });
});

it("keeps what the person picks while this phone's profile is still being made", async () => {
  const w = await setup({ choice: null });
  w.snapshot.browserProfiles = w.snapshot.browserProfiles.filter(({ name }) => name !== "Shopping");
  await withLocalBrowser(w, async (runnerId) => {
    const created = {
      homeRunnerId: RunnerIdSchema.parse(runnerId),
      id: createId("browserProfile"),
      name: "Alex's iPhone",
    };
    const gate = Promise.withResolvers<void>();
    vi.spyOn(w.host, "dispatch").mockImplementationOnce(async () => {
      await gate.promise;
      w.snapshot.browserProfiles = [...w.snapshot.browserProfiles, created];
      return { type: "browser.profile.create", profile: created } as never;
    });
    await w.render();
    await press("Create a profile on this phone");
    await press("Guest");
    await act(async () => gate.resolve());
    await type("example");
    expect(container.querySelector('[aria-label="Browse with Guest"]')).not.toBeNull();
    expect(w.host.browserPreferences.browserChoice).toEqual({ kind: "guest" });
  });
});

/** Sets what the Home's history holds: each address, in the profile named. */
function visited(
  w: Awaited<ReturnType<typeof setup>>,
  pages: readonly (readonly [string, string])[],
) {
  vi.spyOn(w.host.browserHistory, "entries").mockReturnValue(
    pages.map(([profile, url]) => ({
      lastVisitAt: new Date().toISOString(),
      profileId: BrowserProfileIdSchema.parse(
        w.snapshot.browserProfiles.find(({ name }) => name === profile)!.id,
      ),
      title: "",
      typedCount: 1,
      url,
      visitCount: 1,
    })),
  );
}

it("signs no site in once the person chose Guest", async () => {
  const w = await setup();
  const work = w.snapshot.browserProfiles.find(({ name }) => name === "Work")!;
  visited(w, [
    ["Work", "https://mail.example/inbox"],
    ["Work", "https://news.example/"],
  ]);
  w.host.browserPreferences.pinnedItems = [siteItemKey("https://news.example", work.id)];
  await w.render();
  expect(tiles().filter((label) => label.includes("example"))).toEqual(["news.example"]);
  await act(async () => tile("news.example").click());
  expect(w.open.mock.calls.at(-1)![0]).toMatchObject({
    guest: true,
    url: "https://news.example/",
  });
  await type("mail");
  expect(found()["History"]).toBeUndefined();
  // A profile chosen again brings its pages back.
  await press("Work · Mac mini");
  expect(found()["History"]).toEqual(["mail.example/inbox"]);
});

it("shows the sites of every profile among Recent, each naming and opening in its own profile", async () => {
  const w = await setup({ choice: null });
  const personal = w.snapshot.browserProfiles.find((profile) => profile.name === "Personal")!;
  const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
  // What the Host's history holds across the person's profiles: one site visited twice in
  // Personal, the same site once in Work, and another in Work.
  const now = new Date().toISOString();
  vi.spyOn(w.host.browserHistory, "entries").mockImplementation((scope) =>
    scope === everyProfile
      ? ([
          { profileId: personal.id, url: "https://www.example.org/a", lastVisitAt: now },
          { profileId: personal.id, url: "https://www.example.org/b", lastVisitAt: now },
          { profileId: work.id, url: "https://www.example.org/c", lastVisitAt: now },
          { profileId: work.id, url: "https://news.example.com/", lastVisitAt: now },
        ] as unknown as ReturnType<typeof w.host.browserHistory.entries>)
      : [],
  );
  await w.render();
  expect(tiles().filter((label) => label.includes("example."))).toEqual([
    "example.org, Personal",
    "example.org, Work",
    "news.example.com, Work",
  ]);
  await act(async () => tile("example.org, Work").click());
  expect(w.open.mock.calls.at(-1)).toEqual([
    {
      kind: "page",
      profileId: work.id,
      url: "https://www.example.org/",
      viewport: { width: 393, height: 852 },
    },
  ]);
  await act(async () => tile("example.org, Personal").click());
  expect(w.open.mock.calls.at(-1)).toEqual([
    {
      kind: "page",
      profileId: personal.id,
      url: "https://www.example.org/",
      viewport: { width: 393, height: 852 },
    },
  ]);
});

it("looks up each history match's favicon in the profile that visited it", async () => {
  const w = await setup();
  const shopping = w.snapshot.browserProfiles.find(({ name }) => name === "Shopping")!;
  w.host.browserPreferences.pickBrowser({ kind: "profile", profileId: shopping.id });
  const profileId = (name: string) =>
    BrowserProfileIdSchema.parse(
      w.snapshot.browserProfiles.find((profile) => profile.name === name)?.id,
    );
  const personal = profileId("Personal");
  const work = profileId("Work");
  const page = {
    url: "https://example.org/shared",
    title: "Shared page",
    lastVisitAt: new Date().toISOString(),
    typedCount: 1,
    visitCount: 1,
  };
  vi.spyOn(w.host.browserHistory, "entries").mockReturnValue([
    { ...page, profileId: personal },
    { ...page, profileId: work },
  ]);
  await w.render();
  const iconRef = vi.spyOn(w.host.browserHistory, "iconRef");
  await type("shared");
  expect(iconRef).toHaveBeenCalledWith(personal, page.url);
  expect(iconRef).toHaveBeenCalledWith(work, page.url);
  // Each says the profile it opens in, since neither is the one search browses with.
  const recentText = [...container.querySelectorAll('[data-testid="search-row:recent"]')].map(
    (row) => row.textContent ?? "",
  );
  expect(recentText).toEqual([
    expect.stringContaining("example.org · Personal"),
    expect.stringContaining("example.org · Work"),
  ]);
});

it("retries the approved list", async () => {
  const w = await setup();
  w.list.mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValue([]);
  await w.render();
  await press("Try again");
  expect(w.list).toHaveBeenCalledTimes(2);
  await act(async () => {});
  expect(places().some((place) => place.startsWith("Phones, "))).toBe(false);
});

it.each(["waiting", "failed"])(
  "shows Favorites, Recent and the profile to browse with while the apps are %s",
  async (approved) => {
    const w = await setup({ choice: null });
    visited(w, [
      ["Work", "https://mail.example/"],
      ["Work", "https://news.example/"],
    ]);
    const work = w.snapshot.browserProfiles.find(({ name }) => name === "Work")!;
    w.host.browserPreferences.pinnedItems = [siteItemKey("https://news.example", work.id)];
    if (approved === "failed") w.list.mockRejectedValue(new Error("Unavailable"));
    else w.list.mockReturnValue(new Promise(() => undefined));
    await w.render();
    expect(sections()).toEqual(["Favorites", "Recent", "Apps and devices"]);
    expect(tiles()).toEqual(expect.arrayContaining(["news.example, Work", "mail.example, Work"]));
    expect(container.querySelector('[aria-label="Browse with Work"]')).not.toBeNull();
    // Only the apps wait, or say why they didn't come.
    expect(container.querySelector('[aria-label="Not loaded yet"]') !== null).toBe(
      approved === "waiting",
    );
    expect(container.querySelector('[aria-label="Try again"]') !== null).toBe(
      approved === "failed",
    );
  },
);

it("waits for no apps while the Home is away", async () => {
  const w = await setup({ choice: null });
  visited(w, [["Work", "https://mail.example/"]]);
  w.list.mockReturnValue(new Promise(() => undefined));
  const { connection } = w.host;
  vi.spyOn(connection, "getSnapshot").mockReturnValue({
    ...connection.getSnapshot(),
    issue: { code: "connection", reason: "unreachable" },
    phase: "recovering",
    showInterruption: true,
  });
  await w.render();
  expect(sections()).toEqual(["Recent"]);
  expect(container.querySelector('[aria-label="Not loaded yet"]')).toBeNull();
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
    await waitFor(appsLoaded, "the apps loaded");
    await act(async () => tile("Notes", await shown("Mac mini")).click());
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

/** Lets a page being opened go, by changing the words or by closing search. */
async function letGo(how: string) {
  if (how === "edit") return type("example.org");
  await act(async () => root!.unmount());
  root = null;
}

it.each(["edit", "close"])("leaves a page the Home opened in Tabs after a %s", async (how) => {
  const w = await setup();
  const gate = Promise.withResolvers<void>();
  w.open.mockImplementationOnce(async (target, options) => {
    await gate.promise;
    return w.openTab(target, options);
  });
  await w.render();
  await press("Work · Mac mini");
  await type("example.com");
  await submit();
  await letGo(how);
  const close = vi.spyOn(w.host, "closeTabs");
  await act(async () => gate.resolve());
  const { tabId } = await openedTab(w.open);
  await act(async () => {});
  expect(close).not.toHaveBeenCalled();
  expect(w.snapshot.tabs.get(tabId)).toBeDefined();
  expect(state.dispatch).not.toHaveBeenCalled();
});

it.each(["edit", "close"])("leaves no page behind on this phone after a %s", async (how) => {
  const w = await setup();
  await withLocalBrowser(w, async (_runnerId, manager, native) => {
    const gate = Promise.withResolvers<void>();
    const create = native.createLocalTab.bind(native);
    const creating = vi.spyOn(native, "createLocalTab").mockImplementation(async (input) => {
      await gate.promise;
      return create(input);
    });
    await w.render();
    await type("example.com");
    await submit();
    const { tabId } = creating.mock.calls[0]![0];
    expect(w.snapshot.tabs.get(tabId)).toBeDefined();
    await letGo(how);
    // Gone from the list at once, before the phone's browser answers.
    expect(w.snapshot.tabs.get(tabId)).toBeUndefined();
    await act(async () => gate.resolve());
    expect(manager.getTabPresentation(tabId)).toBeNull();
    expect(w.snapshot.tabs.get(tabId)).toBeUndefined();
    expect(state.dispatch).not.toHaveBeenCalled();
  });
});

it("populates multi-window menus for favorite and Recent Mac apps while Your apps is selected", async () => {
  const w = await setup();
  const keynote = w.approved.find(
    (app): app is typeof app & { target: { kind: "app" } } =>
      app.target.kind === "app" && app.name === "Keynote",
  )!;
  const deckA = WindowIdSchema.parse("win_00000000-0000-4000-8000-0000000000a1");
  const deckB = WindowIdSchema.parse("win_00000000-0000-4000-8000-0000000000b2");
  // Pin Notes (on Mac mini) and open Keynote (on Studio Mac) so Keynote appears in Recent.
  w.host.browserPreferences.pinnedItems = [approvedAppItemKey(w.app)];
  await w.openTab({
    bundleId: keynote.target.app.bundleId,
    computerId: keynote.machineId as never,
    kind: "window",
  });
  w.open.mockClear();
  w.windows.mockImplementation(async (_machineId, app) => {
    if (app.bundleId === "com.apple.Notes")
      return [windowInfo(otherWindow, "First"), windowInfo(chosenWindow, "Chosen")];
    if (app.bundleId === keynote.target.app.bundleId)
      return [windowInfo(deckA, "Deck A"), windowInfo(deckB, "Deck B")];
    return [];
  });

  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  expect(chosenPlace()).toMatch(/^Your apps, /u);

  // Both Pinned (Notes on Mac mini) and Recent (Keynote on Studio Mac) get multi-window menus
  // without switching away from Your apps, while unpinned non-recent Mac apps are not queried.
  await waitFor(
    () =>
      tile("Notes", container.querySelector('[data-testid="new-tab-pinned"]')!)
        .closest("[data-tile-menu]")!
        .textContent?.includes("Chosen") === true,
    "pinned Notes windows loaded",
  );
  await waitFor(
    () =>
      tile("Keynote", section("recent"))
        .closest("[data-tile-menu]")!
        .textContent?.includes("Deck B") === true,
    "recent Keynote windows loaded",
  );
  expect(w.windows.mock.calls.map(([, app]) => app.bundleId).sort()).toEqual(
    ["com.apple.Notes", keynote.target.app.bundleId].sort(),
  );

  // Picking a specific window from a Pinned or Recent Mac app opens exactly that window.
  await fromMenu("Keynote", "Deck B");
  expect(w.open.mock.calls).toEqual([
    [{ computerId: keynote.machineId, kind: "window", windowId: deckB }],
  ]);
});

it("guards lazy Mac app window fetches with pending state, double-tap protection, caching, and focus checks", async () => {
  const w = await setup();
  const pendingWindows = Promise.withResolvers<readonly ReturnType<typeof windowInfo>[]>();
  w.windows.mockImplementation(() => pendingWindows.promise);

  await w.render();
  await waitFor(appsLoaded, "the apps loaded");
  const macMini = await shown("Mac mini");

  // Tap Notes while its windows are still unknown (listComputerAppWindows is in flight).
  const notesTile = tile("Notes", macMini);
  await act(async () => notesTile.click());
  // Pending spinner appears immediately and sibling tiles disable to prevent concurrent opens.
  expect(notesTile.querySelector("i")).not.toBeNull();
  expect(tile("Calendar", macMini).disabled).toBe(true);

  // Double-tapping Notes (and tapping another tile) while pending must not fire a second open.
  await act(async () => {
    notesTile.click();
    tile("Calendar", macMini).click();
  });

  await act(async () => pendingWindows.resolve([windowInfo(chosenWindow, "Shopping")]));
  await waitFor(() => w.open.mock.calls.length === 1, "the window opened once");
  expect(w.open.mock.calls).toEqual([
    [{ computerId: w.app.machineId, kind: "window", windowId: chosenWindow }],
  ]);
});

it("does not prematurely retain a browser viewer when opening a page tab", async () => {
  const w = await setup();
  vi.spyOn(w.host, "tabViewer").mockReturnValue({
    kind: "page",
    sessionId: "sess_1",
    surfaceId: "surf_1",
  } as never);
  const retainBrowserViewer = vi.spyOn(w.host, "retainBrowserViewer");
  await w.render();
  await press("Work · Mac mini");
  await type("example.com");
  await submit();
  await waitFor(() => state.dispatch.mock.calls.length === 1, "the tab was shown");
  const tab = await openedTab(w.open);
  expect(w.host.tabViewer(tab.tabId)?.kind).toBe("page");
  expect(retainBrowserViewer).not.toHaveBeenCalled();
});

it("opens krillion.com as Guest offline once this phone has made its page, keeping its DNS failure in the tab", async () => {
  const w = await setup({ guest: true });
  w.snapshot.connection = "connecting";
  w.snapshot.network = "offline";
  w.snapshot.browserAvailable = false;
  const native = new FakePhoneBrowserNative();
  const manager = new PhoneBrowserManager({
    deploymentId: "deployment",
    runnerId: "rnr_00000000-0000-4000-8000-00000000000a",
    uuid: () => crypto.randomUUID(),
    native,
  });
  await manager.initialize();
  const gate = Promise.withResolvers<void>();
  const create = native.createLocalTab.bind(native);
  const url = "https://krillion.com/";
  const navigationError = { kind: "dns", code: "-1003", failedUrl: url } as const;
  const creating = vi.spyOn(native, "createLocalTab").mockImplementation(async (input) => {
    await gate.promise;
    const metadata = await create(input);
    return { ...metadata, navigationError, navigationFailed: true };
  });
  const sync = vi.spyOn(w.host, "syncLocalTabs");
  const detach = bindLocalTabs(w.host, "deployment", manager);
  try {
    await w.render();
    await type("krillion.com");
    await submit();
    expect(creating).toHaveBeenCalledOnce();
    const tabId = creating.mock.calls[0]![0].tabId;
    expect(tabId).toMatch(/^bsf_/);
    expect(creating.mock.calls[0]![0]).toMatchObject({
      url,
      viewport: { width: 393, height: 852 },
    });
    expect(w.snapshot.tabs.get(tabId)).toMatchObject({ profile: null, url, loading: true });
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(manager.getTabPresentation(tabId)).toBeNull();
    await act(async () => gate.resolve());
    expect(state.dispatch.mock.calls).toEqual([
      [
        {
          type: "REPLACE",
          payload: {
            name: "WorkspaceBrowser",
            params: {
              arrival: "card",
              deploymentId: "deployment",
              tabId,
            },
          },
        },
      ],
    ]);
    expect(w.snapshot.tabs.get(tabId)).toMatchObject({ navigationError, loading: false, url });
    expect(w.open).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(state.goBack).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("The new tab can’t be shown right now.");
  } finally {
    await act(async () => detach());
    await manager.dispose();
  }
});

it("finds a kept tab and opens a new one in this phone's profile, with no Home since launch", async () => {
  const f = await phoneWithNoHome("Ferry times", "Mac page");
  state.host = f.host as MockHostClient;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(<BrowserSearchScreen route={{ params: { deploymentId: f.deploymentId } }} />),
  );
  await type("ferry");
  const row = [...container.querySelectorAll("button")].find((each) =>
    each.getAttribute("aria-label")?.startsWith("Ferry times"),
  )!;
  expect(row.getAttribute("aria-label")).toContain("Switch to tab");
  await act(async () => row.click());
  expect(state.dispatch.mock.calls.at(-1)![0]).toMatchObject({
    payload: { name: "WorkspaceBrowser", params: { tabId: f.rows[0]!.tabId } },
  });
  await type("krillion.com");
  await submit();
  await vi.waitFor(() => expect(state.dispatch).toHaveBeenCalledTimes(2));
  const { tabId } = state.dispatch.mock.calls.at(-1)![0].payload.params;
  expect(f.manager.getTabPresentation(tabId)).toMatchObject({ profileId: f.profileId });
  expect(f.host.getSnapshot().tabs.get(tabId)).toMatchObject({
    url: "https://krillion.com/",
    profile: { profileId: f.profileId, name: "iPhone" },
  });
  expect(f.host.getSnapshot().tabs.strip.ordered).toEqual([
    ...f.rows.map((each) => each.tabId),
    tabId,
  ]);
  expect(f.openWebSocket).not.toHaveBeenCalled();
});

it("says in search when this phone can't make the page, keeping what was typed", async () => {
  const w = await setup({ guest: true });
  w.snapshot.connection = "connecting";
  w.snapshot.browserAvailable = false;
  const native = new FakePhoneBrowserNative();
  const manager = new PhoneBrowserManager({
    deploymentId: "deployment",
    runnerId: "rnr_00000000-0000-4000-8000-00000000000a",
    uuid: () => crypto.randomUUID(),
    native,
  });
  await manager.initialize();
  const detach = bindLocalTabs(w.host, "deployment", manager);
  try {
    vi.spyOn(native, "createLocalTab").mockRejectedValueOnce(new Error("allocation failed"));
    await w.render();
    await type("example.com");
    await submit();
    expect(container.querySelector('[data-role="action-line"]')?.textContent).toContain(
      "Couldn’t open this page. Try again.",
    );
    expect(container.querySelector("input")?.value).toBe("example.com");
    expect(state.alert).not.toHaveBeenCalled();
    expect(state.dispatch).not.toHaveBeenCalled();
    // Return tries again, and the words that failed go with the page they were about.
    await submit();
    expect(state.dispatch).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-role="action-line"]')).toBeNull();
  } finally {
    await act(async () => detach());
    await manager.dispose();
  }
});

it("clears what was typed without dropping the keyboard or the chosen profile", async () => {
  const w = await setup();
  const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
  w.host.browserPreferences.pickBrowser({ kind: "profile", profileId: work.id });
  await w.render();
  const input = container.querySelector("input")!;
  await type("example.org");
  await press("Clear search");
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("");
  expect(container.querySelector('[data-testid^="search-section:"]')).toBeNull();
  expect(container.querySelector('[aria-label="Browse with Work"]')).not.toBeNull();
  await submit();
  expect(w.open).not.toHaveBeenCalled();
});

it("switches to an open tab whose computer is offline, which says so on its own screen", async () => {
  const w = await setup();
  const coffee = [...w.snapshot.tabs.rows.values()].find(
    ({ title }) => title === "Coffee shortlist",
  )!;
  w.host.patchLocalTab(coffee.tabId, { state: "unavailable" });
  await w.render();
  await type("coffee");
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="search-row:tab"]')!.click(),
  );
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "REPLACE",
    payload: {
      name: "WorkspaceBrowser",
      params: { arrival: "card", deploymentId: "deployment", tabId: coffee.tabId },
    },
  });
});

it("names an untitled page by its address, then its site", async () => {
  const w = await setup();
  const url = "https://example.org/";
  const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
  await w.openTab({ kind: "page", profileId: BrowserProfileIdSchema.parse(work.id), url });
  await w.render();
  await type(url);
  const row = container.querySelector('[data-testid="search-row:tab"]')!;
  expect(row.getAttribute("aria-label")).toBe(`${url}, example.org, Switch to tab`);
});

it("opens the address typed on Return, with a tab already there offered under it", async () => {
  const w = await setup();
  const url = "https://example.org/";
  const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
  await w.openTab({ kind: "page", profileId: BrowserProfileIdSchema.parse(work.id), url });
  w.open.mockClear();
  w.host.browserPreferences.pickBrowser({ kind: "profile", profileId: work.id });
  await w.render();
  await type("example.org");
  expect(found()).toEqual({ Website: ["example.org"], "Open Tabs": [url] });
  await submit();
  expect(w.open).toHaveBeenCalledOnce();
});

/** Lets a case take the Mac mini, where Work lives, offline once search is drawn. */
function macMini(w: Awaited<ReturnType<typeof setup>>) {
  const listeners = new Set<() => void>();
  const subscribe = w.host.subscribe.bind(w.host);
  vi.spyOn(w.host, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    const off = subscribe(listener);
    return () => {
      listeners.delete(listener);
      off();
    };
  });
  return {
    goesOffline: () => {
      const offline = {
        ...w.snapshot,
        browserPlacements: w.snapshot.browserPlacements.map((placement) =>
          placement.label === "Mac mini" ? { ...placement, available: false } : placement,
        ),
        machines: w.snapshot.machines.map((machine) =>
          machine.name === "Mac mini" ? { ...machine, status: "offline" as const } : machine,
        ),
      };
      vi.spyOn(w.host, "getSnapshot").mockImplementation(() => offline);
      return act(async () => {
        for (const listener of listeners) listener();
      });
    },
  };
}

it.each(["began typing with", "picked"])(
  "keeps the profile a person %s, and says why when its computer went offline",
  async (how) => {
    const w = await setup(how === "picked" ? {} : { choice: null });
    const mac = macMini(w);
    await w.render();
    if (how === "picked") await press("Work · Mac mini");
    else await type("example.com");
    await mac.goesOffline();
    expect(container.querySelector('[aria-label="Browse with Work"]')).not.toBeNull();
    if (how === "picked") await type("example.com");
    await submit();
    expect(w.open).not.toHaveBeenCalled();
    expect(container.querySelector('[data-role="action-line"]')?.textContent).toContain(
      "Work is on Mac mini, which is offline.",
    );
  },
);

it("browses with what is online when the chosen profile's computer is offline, keeping the choice", async () => {
  const w = await setup();
  const travel = w.snapshot.browserProfiles.find((profile) => profile.name === "Travel")!;
  w.host.browserPreferences.pickBrowser({ kind: "profile", profileId: travel.id });
  await w.render();
  expect(container.querySelector('[aria-label="Browse with Work"]')).not.toBeNull();
  // Its item says where it lives and why it can't be chosen.
  const item = [...container.querySelectorAll<HTMLButtonElement>("[data-native-menu] button")].find(
    ({ textContent }) => textContent!.startsWith("Travel"),
  )!;
  expect(item.disabled).toBe(true);
  expect(item.title).toMatch(/^Travel is on .+, which is offline\.$/u);
  await type("example.com");
  await submit();
  expect(w.open).toHaveBeenCalledOnce();
  expect(w.host.browserPreferences.browserChoice).toEqual({
    kind: "profile",
    profileId: travel.id,
  });
});

it("opens the correction when its last edit and Return arrive while a page is opening", async () => {
  const w = await setup();
  await w.render();
  await press("Work · Mac mini");
  const first = Promise.withResolvers<Tab>();
  w.open.mockReturnValueOnce(first.promise);
  await type("example.org/first");
  await submit();
  expect(w.open).toHaveBeenCalledOnce();

  container.querySelector<HTMLInputElement>(`input[aria-label="${field}"]`)!.value =
    "example.org/last";
  await submit();
  expect(w.open).toHaveBeenCalledTimes(2);
  const last = await openedTab(w.open);
  expect(last.url).toBe("https://example.org/last");

  await act(async () => first.resolve(await w.openTab(w.open.mock.calls[0]![0])));
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "REPLACE",
    payload: {
      name: "WorkspaceBrowser",
      params: { arrival: "card", deploymentId: "deployment", tabId: last.tabId },
    },
  });
});

it.each(["edit", "profile"])(
  "keeps the latest destination after a mid-request %s",
  async (change) => {
    const w = await setup();
    const first = Promise.withResolvers<Tab>();
    const created = [...w.host.getSnapshot().tabs.rows.values()][0]!;
    w.open.mockReturnValueOnce(first.promise);
    await w.render();
    await type("example.com");
    await submit();
    await submit();
    expect(w.open).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-testid="search-typed"] i')).not.toBeNull();
    expect(container.querySelector('button[data-testid="search-typed"]:disabled')).not.toBeNull();
    if (change === "edit") await type("example.org");
    else await press("Work · Mac mini");
    expect(container.querySelector('[data-testid="search-typed"] i')).toBeNull();
    const second = Promise.withResolvers<Tab>();
    w.open.mockReturnValueOnce(second.promise);
    await submit();
    expect(w.open).toHaveBeenCalledTimes(2);
    await act(async () => {
      if (change === "edit") first.resolve(created);
      else first.reject(new Error("Previous browser offline"));
    });
    expect(container.querySelector('[data-role="action-line"]')).toBeNull();
    expect(container.querySelector('[data-testid="search-typed"] i')).not.toBeNull();
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(container.querySelector("input")?.value).toBe(
      change === "edit" ? "example.org" : "example.com",
    );
    await act(async () => second.resolve(created));
    expect(state.dispatch).toHaveBeenCalledOnce();
  },
);

it("preconnects native media only on webpage submit, never speculatively on keystrokes", async () => {
  const { registerMobileMediaHost } = await import("../browser/media-host-registry.js");
  const preconnectMediaLink = vi.fn();
  const g = globalThis as {
    expo?: { modules?: { PhoneDisplay?: { preconnectMediaLink?: typeof preconnectMediaLink } } };
  };
  const prevExpo = g.expo;
  g.expo = { modules: { PhoneDisplay: { preconnectMediaLink } } };
  try {
    const w = await setup();
    registerMobileMediaHost(w.host, {
      origin: "https://media-open.example",
      authorization: {
        cached: () => "Bearer tok-submit",
        current: async () => "Bearer tok-submit",
      },
    });
    await w.render();
    await press("Work · Mac mini");

    // Typing keystrokes must never trigger speculative preconnect.
    await type("e");
    await type("example.com");
    expect(preconnectMediaLink).not.toHaveBeenCalled();

    // Submitting a foreground remote webpage preconnects concurrently with openTab.
    await submit();
    await waitFor(() => state.dispatch.mock.calls.length === 1, "the tab was shown");
    expect(preconnectMediaLink).toHaveBeenCalledTimes(1);
    expect(preconnectMediaLink).toHaveBeenCalledWith(
      "wss://media-open.example/v1/media",
      "Bearer tok-submit",
      expect.any(String),
    );
  } finally {
    if (prevExpo === undefined) delete g.expo;
    else g.expo = prevExpo;
  }
});

describe("Google's suggestions", () => {
  const suggest = (host: MockHostClient, rows: (query: string) => readonly string[]) => {
    const asked = vi.fn(async ({ query }: { query: string }) => ({
      data: [...rows(query)],
      ok: true as const,
    }));
    Object.defineProperty(host.rpc, "browser.searchSuggestions.get", { value: asked });
    return asked;
  };
  const bank = ["hotels", "home depot", "homewood suites", "how to boil an egg", "hulu"];

  it("stand under what was typed, then a few pages from history, then open tabs", async () => {
    const w = await setup({ choice: null });
    visited(
      w,
      ["hotels.example", "house.example", "horse.example", "hood.example"].map((site) => [
        "Personal",
        `https://${site}/`,
      ]),
    );
    suggest(w.host, (query) => bank.filter((row) => row.startsWith(query)));
    await w.render();
    await type("ho");
    await waitFor(() => found()["Google Suggestions"]!.length > 1, "suggestions came");
    expect(found()).toEqual({
      "Google Suggestions": ["ho", ...bank.filter((row) => row.startsWith("ho"))],
      History: ["hotels.example", "house.example", "horse.example"],
    });
    // The arrow puts a suggestion in the field and goes nowhere.
    await press("Put home depot in the search field");
    expect(container.querySelector("input")!.value).toBe("home depot");
    expect(w.open).not.toHaveBeenCalled();
    await submit();
    expect(w.open.mock.calls.at(-1)![0]).toMatchObject({
      url: "https://www.google.com/search?q=home%20depot",
    });
  });

  it("are never asked for one word with a slash, a whole address or part of one", async () => {
    const w = await setup();
    const asked = suggest(w.host, () => bank);
    await w.render();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (const text of ["intranet/pay", "intranet/payroll", "intranet/payroll ", "payroll"]) {
        await type(text);
        await act(async () => vi.advanceTimersByTimeAsync(500));
      }
    } finally {
      vi.useRealTimers();
    }
    expect(asked.mock.calls).toEqual([[{ query: "payroll" }]]);
  });

  it("come after open tabs in a search from Tabs", async () => {
    const w = await setup();
    suggest(w.host, () => ["coffee near me"]);
    await w.render({ tabs: true });
    await type("coffee");
    await waitFor(() => "Google Suggestions" in found(), "suggestions came");
    expect(Object.keys(found()).slice(0, 3)).toEqual([
      "Google Search",
      "Open Tabs",
      "Google Suggestions",
    ]);
    expect(found()["Open Tabs"]).toEqual(["Coffee shortlist"]);
  });

  it("are not asked for once the person turns them off, and search works without them", async () => {
    const w = await setup();
    const asked = suggest(w.host, () => bank);
    w.host.browserPreferences.showSearchSuggestions = false;
    await w.render();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await type("coffee");
      await act(async () => vi.advanceTimersByTimeAsync(500));
    } finally {
      vi.useRealTimers();
    }
    expect(asked).not.toHaveBeenCalled();
    expect(found()).toEqual({ "Google Search": ["coffee"], "Open Tabs": ["Coffee shortlist"] });
  });
});

it.each([
  "ready",
  "edit",
  "cancel",
  "leave",
  "background",
  "inactive",
  "Android blur",
  "unreadable places",
  "reconnecting",
  "touch",
  "no browser",
  "resubmit",
])(
  "holds a submitted website while the computer starts on the phone, then handles %s",
  async (change) => {
    state.routes = overTabs;
    state.android = change === "Android blur";
    const w = await setup({ choice: null });
    const placement = w.snapshot.browserPlacements.find((entry) => entry.available)!;
    const device = w.snapshot.machines.find((entry) => entry.selfRunnerId === placement.runnerId)!;
    const read = vi.spyOn(w.host, "getSnapshot");
    const starting = {
      ...w.snapshot,
      browserAvailable: false,
      ownBrowserStarting: true as const,
      browserProfiles: [],
      browserPlacements: [],
      machines: [],
    };
    read.mockReturnValue(starting);
    await w.render();
    expect(container.textContent).toContain("Your computer is starting");
    await type("example.org/first");
    await submit();
    await submit();
    expect(container.querySelector("input")?.value).toBe("example.org/first");
    expect(container.textContent).toContain("This page will open");
    expect(w.open).not.toHaveBeenCalled();
    if (change === "edit") await type("example.net");
    if (change === "cancel") await press("Cancel");
    if (change === "leave") state.focused = false;
    if (change === "Android blur") {
      await act(async () => {
        for (const listener of state.blurListeners) listener();
      });
    }
    if (change === "unreadable places" || change === "reconnecting") {
      read.mockReturnValue(
        change === "reconnecting"
          ? { ...w.snapshot, connection: "connecting" }
          : {
              ...starting,
              ownBrowserStarting: undefined,
              unreadableResources: ["browser-placement"],
            },
      );
      await act(async () => w.host.setBrowserProfileHomes([]));
      expect(container.textContent).toContain("This page didn’t open.");
      expect(container.querySelector("input")?.value).toBe("example.org/first");
      expect(container.textContent).not.toContain("No computer can browse");
      expect(container.textContent).not.toContain("This page will open");
    }
    if (change === "touch") {
      await act(async () => {
        container.querySelector("input")!.dispatchEvent(new Event("touchstart", { bubbles: true }));
      });
    }
    if (change === "background" || change === "inactive") {
      // The search route stays focused. A quick return can batch both transitions.
      await act(async () => {
        for (const listener of state.appListeners) listener(change);
        for (const listener of state.appListeners) listener("active");
      });
    }
    if (change === "no browser" || change === "resubmit") {
      read.mockReturnValue({ ...starting, ownBrowserStarting: undefined });
      await act(async () => w.host.setBrowserProfileHomes([]));
      expect(container.textContent).toContain("No computer can browse right now.");
      if (change === "resubmit") {
        read.mockReturnValue(starting);
        await act(async () => w.host.setBrowserProfileHomes([]));
        await submit();
        expect(container.textContent).toContain("This page will open");
        expect(container.textContent).not.toContain("No computer can browse right now.");
        await press("Cancel");
      }
    }
    read.mockReturnValue({
      ...w.snapshot,
      machines: [{ ...device, allowedModules: ["browser"] }],
      browserPlacements: [placement],
    });
    await act(async () => w.host.setBrowserProfileHomes([]));
    await act(async () => w.host.setBrowserProfileHomes([]));
    if (change === "ready") {
      expect(w.open).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          kind: "page",
          guest: true,
          computerId: device.id,
          url: "https://example.org/first",
        }),
        { typed: true },
      );
    } else expect(w.open).not.toHaveBeenCalled();
  },
);

it("releases a phone search when the browser inventory stays incomplete", async () => {
  const w = await setup({ choice: null });
  const read = vi.mocked(w.host.getSnapshot);
  const starting = {
    ...w.snapshot,
    ownBrowserStarting: true as const,
    browserAvailable: false,
    browserPlacements: [],
    browserProfiles: [],
    machines: [],
  };
  read.mockReturnValue(starting);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await w.render();
    await type("example.org/first");
    await submit();
    expect(container.textContent).toContain("This page will open");
    read.mockReturnValue({ ...starting, ownBrowserStarting: undefined, browserAvailable: true });
    await act(async () => w.host.setBrowserProfileHomes([]));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(container.textContent).toContain("This is taking longer than usual.");
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(container.textContent).not.toContain("No computer can browse right now.");
    expect(container.textContent).toContain("This page didn’t open.");
    expect(container.textContent).toContain("try again");
    expect(container.querySelector("input")?.value).toBe("example.org/first");
    read.mockReturnValue(w.snapshot);
    await act(async () => w.host.setBrowserProfileHomes([]));
    expect(w.open).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["own", "offline"])(
  "matches the saved %s profile after the phone reads availability first",
  async (kind) => {
    const w = await setup({ choice: null });
    const profile = w.snapshot.browserProfiles.find((p) => p.name === "Work")!;
    const device = w.snapshot.machines.find((m) => m.selfRunnerId === profile.homeRunnerId)!;
    const placement = w.snapshot.browserPlacements.find(
      (p) => p.runnerId === profile.homeRunnerId,
    )!;
    w.host.browserPreferences.pickBrowser({ kind: "profile", profileId: profile.id });
    const read = vi.mocked(w.host.getSnapshot);
    const early = {
      ...w.snapshot,
      loadedResources: w.snapshot.loadedResources.filter(
        (key) => key !== "browser-profile" && key !== "machine",
      ),
      browserAvailable: false,
      ownBrowserStarting: kind === "own" ? (true as const) : undefined,
      browserProfiles: [],
      browserPlacements: [],
      machines: [],
    };
    read.mockReturnValue(early);
    await w.render();
    await type("example.org/first");
    await submit();
    expect(container.textContent).toContain("This page will open");
    expect(w.open).not.toHaveBeenCalled();
    read.mockReturnValue({
      ...w.snapshot,
      browserAvailable: false,
      ownBrowserStarting: true,
      browserProfiles: [profile],
      browserPlacements: [],
      machines: [
        {
          ...device,
          status: "offline",
          allowedModules: kind === "own" ? ["browser"] : ["browser", "agents"],
        },
      ],
    });
    await act(async () => w.host.setBrowserProfileHomes([]));
    if (kind === "offline") {
      expect(container.textContent).not.toContain("This page will open");
      expect(container.textContent).not.toContain("No computer can browse");
    } else expect(container.textContent).toContain("This page will open");
    read.mockReturnValue({
      ...w.snapshot,
      browserProfiles: [profile],
      browserPlacements: [placement],
      machines: [{ ...device, allowedModules: ["browser"] }],
    });
    await act(async () => w.host.setBrowserProfileHomes([]));
    if (kind === "own") {
      expect(w.open).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          kind: "page",
          url: "https://example.org/first",
          profileId: profile.id,
        }),
        { typed: true },
      );
    } else expect(w.open).not.toHaveBeenCalled();
  },
);

it("reports a disconnected Home when submitting and keeps the address on reconnect", async () => {
  const w = await setup({ choice: null });
  const read = vi.mocked(w.host.getSnapshot);
  read.mockReturnValue({
    ...w.snapshot,
    connection: "connecting",
    browserAvailable: false,
    browserPlacements: [],
    machines: [],
  });
  const connection = vi.spyOn(w.host.connection, "getSnapshot").mockReturnValue({
    ...w.host.connection.getSnapshot(),
    network: "offline",
    phase: "recovering",
  } as never);
  await w.render();
  expect(container.textContent).not.toContain("Couldn’t check for a browser.");
  expect(container.textContent).toContain("Connecting to Opensteer");
  await type("example.org/first");
  await submit();
  expect(container.querySelector('[data-role="action-line"]')?.textContent).toContain(
    "Not opened.",
  );
  connection.mockRestore();
  read.mockReturnValue(w.snapshot);
  await act(async () => w.host.setBrowserProfileHomes([]));
  expect(container.querySelector("input")?.value).toBe("example.org/first");
  expect(w.open).not.toHaveBeenCalled();
});

it("clears the offline profile explanation on submitting again while its own browser starts", async () => {
  const w = await setup({ choice: null });
  const profile = w.snapshot.browserProfiles.find((p) => p.name === "Work")!;
  const device = w.snapshot.machines.find((m) => m.selfRunnerId === profile.homeRunnerId)!;
  w.host.browserPreferences.pickBrowser({ kind: "profile", profileId: profile.id });
  const read = vi.mocked(w.host.getSnapshot);
  const offline = {
    ...w.snapshot,
    browserAvailable: false,
    ownBrowserStarting: true as const,
    browserProfiles: [profile],
    browserPlacements: [],
    machines: [
      {
        ...device,
        status: "offline" as const,
        allowedModules: ["browser", "agents"] as typeof device.allowedModules,
      },
    ],
  };
  read.mockReturnValue(offline);
  await w.render();
  await type("example.org/first");
  await submit();
  expect(container.querySelector('[data-role="action-line"]')?.textContent).toContain(
    "Work is on Mac mini, which is offline.",
  );
  read.mockReturnValue({
    ...offline,
    machines: [{ ...device, status: "offline", allowedModules: ["browser"] }],
  });
  await act(async () => w.host.setBrowserProfileHomes([]));
  await submit();
  expect(container.textContent).toContain("This page will open");
  expect(container.textContent).not.toContain("which is offline.");
  await press("Cancel");
  read.mockReturnValue(w.snapshot);
  await act(async () => w.host.setBrowserProfileHomes([]));
  expect(w.open).not.toHaveBeenCalled();
});
