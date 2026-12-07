import { DeviceIdSchema } from "@opensteer/core";
// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { HostClientRequestError, type HostSnapshot } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { computerReasonWords } from "@opensteer/client/integrations";
import { WindowIdSchema, type Tab } from "@opensteer/core";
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
vi.mock("../ui/pane.js", () => ({ useContentInsets: () => ({ bottom: 0 }) }));
vi.mock("../computers/app-mark.js", () => ({ MacAppIcon: () => null }));
vi.mock("../computers/here-device.js", () => ({ useHereDeviceId: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock(
  "react-native-keyboard-controller",
  async () => (await import("../../test-support/tab-screen-mocks.js")).keyboardController,
);
vi.mock(
  "../ui/keyboard.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).keyboard,
);
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/tab-screen-mocks.js")).reanimated,
);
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
  StatusDot: () => null,
  Notice: ({
    title,
    detail,
    action,
  }: {
    title: string;
    detail: string;
    action?: { label: string; onPress: () => void };
  }) => (
    <div role="alert">
      {title}
      {detail}
      {action && <button onClick={action.onPress}>{action.label}</button>}
    </div>
  ),
}));
vi.mock("../thread/composer-menu.js", () => ({
  NativeMenu: (props: {
    accessibilityLabel: string;
    disabledReason?: string | null;
    children: ReactNode;
    options: readonly { id: string; label: string; onPress: () => void }[];
  }) => (
    <div aria-label={props.accessibilityLabel} data-native-menu>
      {props.children}
      {props.options.map((option) => (
        <button
          key={option.id}
          disabled={(props.disabledReason ?? null) !== null}
          onClick={option.onPress}
        >
          {option.label}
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
  View: ({
    children,
    accessibilityLabel,
    style,
  }: {
    children: ReactNode;
    accessibilityLabel?: string;
    style?: unknown;
  }) => (
    <div
      aria-label={accessibilityLabel}
      data-row={[style]
        .flat(Infinity)
        .some(
          (part) =>
            typeof part === "object" &&
            part !== null &&
            (part as { flexDirection?: string }).flexDirection === "row",
        )}
    >
      {children}
    </div>
  ),
  ActivityIndicator: () => <i />,
  Pressable: ({
    children,
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    children: ReactNode;
    accessibilityLabel: string;
    disabled: boolean;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  KeyboardAvoidingView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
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
async function setup(options: { readonly guest?: boolean } = {}) {
  const host = new MockHostClient({ latencyMs: 0 });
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
/** Every tile and menu by its label, in the order drawn. */
function labels(): string[] {
  return [...container.querySelectorAll("[aria-label]")].map((each) =>
    each.getAttribute("aria-label")!,
  );
}
/** The app and phone tiles, by name, in the order drawn. */
function tiles(names: readonly string[]): string[] {
  return labels().filter((label) => names.some((name) => label.startsWith(`${name},`)));
}
async function type(text: string) {
  await act(async () => typeInto(container, "Search, URL, or app", text));
}
async function submit() {
  await act(async () =>
    container
      .querySelector<HTMLInputElement>('input[aria-label="Search, URL, or app"]')!
      .dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" })),
  );
}
const everyApp = ["Calendar", "Notes", "Keynote", "Pixel 7", "Work iPhone"];
it("shows apps and phones as tiles, those already open first, with window counts", async () => {
  const w = await setup();
  w.windows.mockImplementation(async (_machine, app) =>
    app.displayName === "Notes"
      ? [windowInfo(chosenWindow, "Shopping")]
      : app.displayName === "Keynote"
        ? [windowInfo(otherWindow, "One"), windowInfo(chosenWindow, "Two")]
        : [],
  );
  await w.render();
  expect(container.textContent).toContain("Apps & devices");
  // The Agent Phone already has its tab.
  expect(tiles(everyApp)).toEqual([
    "Pixel 7, Screen",
    "Calendar, No windows open",
    "Notes, Shopping",
    "Keynote, 2 windows",
    "Work iPhone, Screen",
  ]);
  // Several windows: a count on the tile, and the Mac's own list on a tap.
  expect(
    container.querySelector('[aria-label="Keynote, 2 windows"][data-native-menu]'),
  ).not.toBeNull();
});
it("narrows the apps to one computer or the phones with its pills", async () => {
  const w = await setup();
  await w.render();
  await press("Studio Mac");
  expect(tiles(everyApp)).toEqual(["Keynote, No windows open"]);
  await press("Phones");
  expect(tiles(everyApp)).toEqual(["Pixel 7, Screen", "Work iPhone, Screen"]);
  await press("All");
  expect(tiles(everyApp)).toHaveLength(everyApp.length);
});
it("keeps to two rows until More shows the rest inline, and Show less folds them", async () => {
  const w = await setup();
  const many = Array.from({ length: 10 }, (_, index) => ({
    ...w.app,
    connectionId: `${w.app.connectionId}-${index}`,
    name: `App ${index + 1}`,
  }));
  w.list.mockResolvedValue(many);
  await w.render();
  const names = many.map((app) => app.name);
  // Four across on a phone: seven apps and the tile that says how many more.
  expect(tiles(names)).toHaveLength(7);
  await press("3 more");
  expect(tiles(names)).toHaveLength(10);
  await press("Show less");
  expect(tiles(names)).toHaveLength(7);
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
    expect(tiles(["Notes", "Calendar"])).toEqual([]);
    expect(container.textContent).toMatch(/Mac mini · (Offline|Unavailable|Needs permission)/);
    await type("notes");
    const row = [...container.querySelectorAll("button")].find((each) =>
      each.getAttribute("aria-label")?.startsWith("Notes,"),
    )!;
    expect(row.disabled).toBe(true);
    await act(async () => row.click());
    expect(w.open).not.toHaveBeenCalled();
  },
);
it("opens a window's tab, dismissing the page before showing that tab", async () => {
  const w = await setup();
  w.windows.mockResolvedValue([windowInfo(chosenWindow, "Shopping")]);
  await w.render();
  await press("Notes, Shopping");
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
it("offers several windows through NativeMenu and opens exactly the one picked", async () => {
  const w = await setup();
  w.list.mockResolvedValue([w.app]);
  w.windows.mockResolvedValue([
    windowInfo(otherWindow, "First"),
    windowInfo(chosenWindow, "Chosen"),
  ]);
  await w.render();
  await press("Chosen");
  expect(w.open.mock.calls).toEqual([
    [{ computerId: w.app.machineId, kind: "window", windowId: chosenWindow }],
  ]);
});
it("opens through the app's bundle when its windows are unknown", async () => {
  const w = await setup();
  w.windows.mockRejectedValue(new Error("computer-view-unsupported"));
  await w.render();
  await press("Notes");
  expect(w.open).toHaveBeenCalledWith({
    bundleId: "com.apple.Notes",
    computerId: w.app.machineId,
    kind: "window",
  });
});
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
    await press("Notes, No windows open");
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
it("opens what is typed as a site, or else as a search, as the chosen profile", async () => {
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
it("finds an open tab to switch to, and an app to open, as typed", async () => {
  const w = await setup();
  await w.render();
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
});
it("remembers the profile chosen from the chip, and opens sites as it", async () => {
  const w = await setup();
  const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
  await w.render();
  expect(container.querySelector('[aria-label="Browse as Guest"]')).not.toBeNull();
  await press("Work · Mac mini");
  expect(w.host.browserPreferences.lastBrowsingChoice).toEqual({
    kind: "profile",
    profileId: work.id,
  });
  expect(container.querySelector('[aria-label="Browse as Work"]')).not.toBeNull();
  await type("example.com");
  await submit();
  expect(w.open.mock.calls.at(-1)).toEqual([
    { kind: "page", profileId: work.id, url: "https://example.com/" },
  ]);
});
it("opens as Guest when asked to from holding +, whatever was last chosen", async () => {
  const w = await setup({ guest: true });
  const work = w.snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
  w.host.browserPreferences.lastBrowsingChoice = { kind: "profile", profileId: work.id };
  await w.render();
  expect(container.querySelector('[aria-label="Browse as Guest"]')).not.toBeNull();
});
it("shows the chosen profile's recent sites, each opening its site", async () => {
  const w = await setup();
  const personal = w.snapshot.browserProfiles.find((profile) => profile.name === "Personal")!;
  w.host.browserPreferences.lastBrowsingChoice = { kind: "profile", profileId: personal.id };
  // What the Host's history holds for Personal: one site visited twice, and another.
  vi.spyOn(w.host.browserHistory, "entries").mockImplementation((profileId) =>
    profileId === personal.id
      ? ([
          { url: "https://www.example.org/a" },
          { url: "https://www.example.org/b" },
          { url: "https://news.example.com/" },
        ] as unknown as ReturnType<typeof w.host.browserHistory.entries>)
      : [],
  );
  await w.render();
  expect(container.textContent).toContain("Recent sites");
  expect(labels().filter((label) => label.includes("example."))).toEqual([
    "example.org",
    "news.example.com",
  ]);
  const origin = "https://www.example.org";
  await press("example.org");
  expect(w.open.mock.calls.at(-1)).toEqual([{ kind: "page", profileId: personal.id, url: origin }]);
});
it("retries the approved list, and leaves out apps when there are none", async () => {
  const w = await setup();
  w.list.mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValue([]);
  await w.render();
  await press("Try again");
  expect(w.list).toHaveBeenCalledTimes(2);
  expect(container.textContent).not.toContain("Apps & devices");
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
    await press("Notes, No windows open");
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
it("marks an app that already has a window tab as open, first", async () => {
  const w = await setup();
  await w.openTab({
    bundleId: "com.apple.Notes",
    computerId: DeviceIdSchema.parse(w.app.machineId),
    kind: "window",
  });
  await w.render();
  expect(tiles(everyApp).slice(0, 2)).toEqual(["Notes, Open", "Pixel 7, Screen"]);
  expect(button("Calendar, No windows open")).toBeDefined();
});
it("is titled New tab, and Cancel closes it, opening nothing", async () => {
  const w = await setup();
  await w.render();
  expect(container.textContent).toContain("New tab");
  await press("Cancel");
  expect(state.goBack).toHaveBeenCalledOnce();
  expect(state.dispatch).not.toHaveBeenCalled();
  expect(w.open).not.toHaveBeenCalled();
});
