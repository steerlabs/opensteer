// @vitest-environment happy-dom
import { productIconPaths } from "@opensteer/shared/productIcons";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { addressWords } from "../ui/address-words.js";
import { NativeSettingsPage } from "./native-settings-page.android.js";

vi.mock(
  "@expo/ui/jetpack-compose",
  async () => (await import("../../test-support/jetpack-compose-mock.js")).compose,
);
vi.mock(
  "@expo/ui/jetpack-compose/modifiers",
  async () => (await import("../../test-support/jetpack-compose-mock.js")).composeModifiers,
);
vi.mock("expo-symbols", () => ({ SymbolView: () => null }));
vi.mock("react-native-svg", () => ({
  default: ({ children }: { children: ReactNode }) => <svg>{children}</svg>,
  Path: "path",
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 24 }) }));
vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
  scheduleOnUI: (fn: () => void) => fn(),
}));
vi.mock("../ui/integration-icon.js", () => ({ RowMarkIcon: () => null }));
vi.mock("../theme.js", () => ({ color: new Proxy({}, { get: () => "#000000" }) }));
vi.mock("react-native", () => ({
  StyleSheet: { create: <T,>(styles: T) => styles },
  useWindowDimensions: () => ({ fontScale: 1, height: 640, scale: 2, width: 320 }),
}));
const stacked = vi.hoisted(() => ({ value: false }));
vi.mock("../ui/stacked-layout.js", () => ({ useStackedLayout: () => stacked.value }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("draws the shared Connected agents path on Android without a Material symbol", () => {
  const row = {
    key: "agents",
    kind: "button",
    label: "Connected agents",
    opens: true,
    symbol: "agents",
    onPress: vi.fn(),
  } as const;
  const html = renderToStaticMarkup(
    <NativeSettingsPage sections={[{ key: "settings", title: "", rows: [row] }]} />,
  );
  expect(html).toContain(productIconPaths.agents);
});

it("keeps the form action outside the scrolling Android settings rows", async () => {
  const save = vi.fn();
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    await act(async () =>
      root.render(
        <NativeSettingsPage
          sections={[
            {
              key: "setup",
              title: "Set up",
              rows: [
                { key: "sign-in", kind: "primary", label: "Sign in", onPress: vi.fn() },
                { key: "key", kind: "input", label: "API key", value: "", onChange: vi.fn() },
                { key: "save", kind: "primary", label: "Save", onPress: save, pinned: true },
              ],
            },
          ]}
        />,
      ),
    );

    const scroll = element.querySelector("[data-scroll-list]")!;
    expect(scroll.querySelector("textarea")).not.toBeNull();
    expect(scroll.textContent).toContain("Sign in");
    const saveButton = [...element.querySelectorAll("button")].find(
      (button) => button.textContent === "Save",
    )!;
    expect(scroll.contains(saveButton)).toBe(false);
    await act(async () => saveButton.click());
    expect(save).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});

it("offers the full label for each Android choice and dispatches the selected value", async () => {
  const change = vi.fn();
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    await act(async () =>
      root.render(
        <NativeSettingsPage
          sections={[
            {
              key: "access",
              title: "Agent access",
              rows: [
                {
                  key: "choice",
                  kind: "chips",
                  label: "Agents may use",
                  value: "all",
                  choices: [
                    { value: "all", label: "All tools" },
                    { value: "read-only", label: "Read-only" },
                    { value: "off", label: "Off" },
                  ],
                  onChange: change,
                },
              ],
            },
          ]}
        />,
      ),
    );
    const buttons = [...element.querySelectorAll("button")];
    // The chosen chip's check is a Material Symbol, not a character in its label.
    expect(buttons.map((button) => button.textContent)).toEqual(["All tools", "Read-only", "Off"]);
    await act(async () => buttons[1]!.click());
    expect(change).toHaveBeenCalledExactlyOnceWith("read-only");
  } finally {
    act(() => root.unmount());
  }
});

// A Material 3 ListItem is one node to TalkBack whether or not it can be pressed: Compose merges
// what is inside it, and a merged node with a description is spoken as that description alone.
// So every row that holds an address says itself whole, and none of its lines has a description
// of its own (an address line's would be all that is heard). A button of the row's own, its "…"
// menu, keeps its own name and its own stop. Unverified until TalkBack reads it on a device.
it("has TalkBack hear every row with an address whole, its own button apart", async () => {
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    await act(async () =>
      root.render(
        <NativeSettingsPage
          sections={[
            {
              key: "account",
              title: "Account",
              rows: [
                {
                  addressIn: "detail",
                  detail: "person@fixture.invalid",
                  key: "signed-in",
                  kind: "button",
                  label: "Signed in as",
                  onPress: vi.fn(),
                },
                {
                  addressIn: "label",
                  detail: "Opensteer account",
                  key: "email",
                  kind: "text",
                  label: "person@fixture.invalid",
                },
                {
                  addressIn: "detail",
                  detail: "https://studio.tailnet.ts.net",
                  key: "remote",
                  kind: "status",
                  label: "Reachable",
                  steps: [{ label: "Tunnel", state: "done" }],
                  tone: "good",
                },
                {
                  addressIn: "label",
                  key: "origin",
                  kind: "status",
                  label: "https://home.tailnet.ts.net",
                  tone: "neutral",
                },
                {
                  actions: [{ label: "Remove", onPress: vi.fn() }],
                  addressIn: "detail",
                  detail: "mac.tailnet.ts.net",
                  key: "computer",
                  kind: "button",
                  label: "Studio Mac",
                  onPress: vi.fn(),
                },
              ],
            },
          ]}
        />,
      ),
    );
    const drawn = (text: string | null) => (text ?? "").replace(/[\u2060\u200B]/gu, "");
    /** The row node TalkBack focuses: the outermost element whose words begin as given. */
    const row = (start: string) =>
      [...element.querySelectorAll("button, div")].find(
        (node) =>
          drawn(node.textContent).startsWith(start) &&
          !drawn(node.parentElement?.textContent ?? "").startsWith(start),
      )!;
    const heard = (node: Element) => [
      node.getAttribute("aria-label"),
      ...[...node.querySelectorAll("[aria-label]")].map((inner) =>
        inner.getAttribute("aria-label"),
      ),
    ];
    expect(heard(row("Signed in as"))).toEqual(["Signed in as, person@fixture.invalid"]);
    expect(heard(row("person@fixture.invalid"))).toEqual([
      "person@fixture.invalid, Opensteer account",
    ]);
    expect(heard(row("Reachable"))).toEqual([
      "Reachable, https://studio.tailnet.ts.net, Tunnel, done",
    ]);
    expect(heard(row("https://home.tailnet.ts.net"))).toEqual(["https://home.tailnet.ts.net"]);
    expect(heard(row("Studio Mac"))).toEqual([
      "Studio Mac, mac.tailnet.ts.net",
      "More actions for Studio Mac",
    ]);
  } finally {
    act(() => root.unmount());
  }
});

// Build 9's walk: the GitHub plugin's consent sentence drew its hosts as words. A row whose label
// holds addresses among its words draws each as one, and TalkBack hears the sentence plainly.
it("draws the addresses among a row's words as addresses, heard as the sentence", async () => {
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    await act(async () =>
      root.render(
        <NativeSettingsPage
          sections={[
            {
              key: "consent",
              title: "What linking agrees to",
              rows: [
                {
                  key: "sites",
                  kind: "text",
                  label:
                    "Your GitHub credential can only be sent to api.github.com and uploads.github.com.",
                  labelParts: [
                    "Your GitHub credential can only be sent to ",
                    { address: "api.github.com" },
                    " and ",
                    { address: "uploads.github.com" },
                    ".",
                  ],
                },
              ],
            },
          ]}
        />,
      ),
    );
    const line = [...element.querySelectorAll("span")].find((span) =>
      (span.textContent ?? "").startsWith("Your GitHub credential"),
    )!;
    expect(line.textContent).toBe(
      `Your GitHub credential can only be sent to ${addressWords("api.github.com")} and ${addressWords("uploads.github.com")}.`,
    );
    expect(line.closest("[aria-label]")?.getAttribute("aria-label")).toBe(
      "Your GitHub credential can only be sent to api.github.com and uploads.github.com.",
    );
    expect(line.getAttribute("aria-label")).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

// As on iOS: at the largest sizes the account's initial stands above its address, so the address
// has the row's width; otherwise it leads the row.
it("puts the account's initial above its address at the largest sizes", async () => {
  const draw = async (large: boolean) => {
    stacked.value = large;
    const element = document.createElement("div");
    const root = createRoot(element);
    await act(async () =>
      root.render(
        <NativeSettingsPage
          sections={[
            {
              key: "account",
              title: "Account",
              rows: [
                {
                  addressIn: "label",
                  detail: "Opensteer account",
                  initial: "F",
                  key: "email",
                  kind: "text",
                  label: "first.last+travel@studio-mac-mini.fixture.invalid",
                },
              ],
            },
          ]}
        />,
      ),
    );
    const spans = [...element.querySelectorAll("span")].map((span) =>
      (span.textContent ?? "").replace(/[\u2060\u200B]/gu, ""),
    );
    act(() => root.unmount());
    const mark = spans.indexOf("F");
    const address = spans.indexOf("first.last+travel@studio-mac-mini.fixture.invalid");
    expect(mark).toBeGreaterThanOrEqual(0);
    expect(address).toBeGreaterThanOrEqual(0);
    return mark < address ? "above" : "leading";
  };
  // The row's leading slot is drawn after its lines; a mark above them comes first.
  expect(await draw(false)).toBe("leading");
  expect(await draw(true)).toBe("above");
  stacked.value = false;
});

it("opens a sheet to type in at its whole height, clear of the keyboard", async () => {
  const sheet = { title: "Which service?", onClose: vi.fn() };
  const list = {
    key: "list",
    title: "Your plugins",
    rows: [{ key: "a", kind: "button" as const, label: "Spotify", onPress: vi.fn() }],
  };
  const search = {
    key: "search",
    title: "",
    rows: [{ key: "q", kind: "input" as const, label: "Search", value: "", onChange: vi.fn() }],
  };
  const element = document.createElement("div");
  const root = createRoot(element);
  const height = () => element.querySelector("[data-sheet]")?.getAttribute("data-sheet");
  await act(async () => root.render(<NativeSettingsPage sections={[list]} sheet={sheet} />));
  expect(height()).toBe("part-way");
  await act(async () =>
    root.render(<NativeSettingsPage sections={[search, list]} sheet={sheet} />),
  );
  expect(height()).toBe("whole");
  act(() => root.unmount());
});

it("puts a footer's sentence above its link, and lets a sheet's title take the row", async () => {
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    await act(async () =>
      root.render(
        <NativeSettingsPage
          sheet={{ title: "Apps and phone screens", onClose: vi.fn() }}
          sections={[
            {
              key: "read",
              title: "Messaging",
              rows: [],
              footer: {
                text: "Couldn’t read your messaging accounts.",
                link: { label: "Try again", onPress: vi.fn() },
              },
            },
          ]}
        />,
      ),
    );
    const sentence = [...element.querySelectorAll("span")].find(
      (span) => span.textContent === "Couldn’t read your messaging accounts.",
    )!;
    const retry = [...element.querySelectorAll("button")].find(
      (button) => button.textContent === "Try again",
    )!;
    // At the largest text size a Row pushes the link off screen; a Column keeps both.
    expect(sentence.parentElement?.getAttribute("data-layout")).toBe("Column");
    expect(retry.parentElement).toBe(sentence.parentElement);
    const title = [...element.querySelectorAll("span")].find(
      (span) => span.textContent === "Apps and phone screens",
    )!;
    expect(title.getAttribute("data-weight")).toBe("true");
  } finally {
    act(() => root.unmount());
  }
});

it("announces a collapsed source's current choice to TalkBack and opens it", async () => {
  const element = document.createElement("div");
  const root = createRoot(element);
  const press = vi.fn();
  try {
    await act(async () =>
      root.render(
        <NativeSettingsPage
          sections={[
            {
              key: "source",
              title: "Devices",
              rows: [
                {
                  key: "studio",
                  kind: "button",
                  label: "Studio Mac",
                  detail: "Ask first",
                  expanded: false,
                  onPress: press,
                },
              ],
            },
          ]}
        />,
      ),
    );
    const button = element.querySelector<HTMLElement>(
      '[aria-label="Studio Mac, Ask first, collapsed"]',
    )!;
    await act(async () => button.click());
    expect(press).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});

it("opens a thing from its Android row and changes its choice from a menu of its own", async () => {
  const element = document.createElement("div");
  const root = createRoot(element);
  const open = vi.fn();
  const change = vi.fn();
  try {
    await act(async () =>
      root.render(
        <NativeSettingsPage
          sections={[
            {
              key: "plugins",
              title: "Installed by you",
              rows: [
                {
                  key: "recipes",
                  kind: "chips",
                  label: "Recipe Box",
                  value: "allow",
                  choices: [
                    { value: "allow", label: "Allow" },
                    { value: "ask", label: "Ask first" },
                    { value: "refuse", label: "Don’t allow" },
                  ],
                  onChange: change,
                  thing: {
                    mark: { definitionId: "recipes", name: "Recipe Box" },
                    detail: "Needs setup",
                    quiet: true,
                    onOpen: open,
                  },
                },
              ],
            },
          ]}
        />,
      ),
    );
    const menu = element.querySelector<HTMLElement>("[data-menu]")!;
    const trigger = element.querySelector<HTMLElement>('[aria-label="Recipe Box, Allow"]')!;
    expect(menu.contains(trigger)).toBe(true);
    expect(menu.dataset["expanded"]).toBe("false");
    await act(async () => trigger.click());
    expect(menu.dataset["expanded"]).toBe("true");
    const ask = [...menu.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("Ask first"),
    )!;
    await act(async () => ask.click());
    expect(change).toHaveBeenCalledExactlyOnceWith("ask");
    expect(menu.dataset["expanded"]).toBe("false");
    expect(open).not.toHaveBeenCalled();
    const name = [...element.querySelectorAll<HTMLElement>("*")].find(
      (node) => node.children.length === 0 && node.textContent === "Recipe Box",
    )!;
    await act(async () => name.click());
    expect(open).toHaveBeenCalledOnce();
    expect(change).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});
