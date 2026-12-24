// @vitest-environment happy-dom
import type { PluginConnectView } from "@opensteer/client/plugins";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  layoutPanes,
  layoutTextSizes,
  type LayoutPhone,
} from "../../test-support/layout-phones.js";
import {
  inside,
  layout,
  layoutWindow,
  overlaps,
  reachable,
  readingColumn,
  textElement,
  textFaults,
} from "../../test-support/yoga-frames.js";

/*
 * The connect window on a phone, laid out by React Native's own layout engine on every size of
 * phone and beside a tablet's sidebar, at the default and the largest text size. Drawn as native
 * settings rows it once put the site a credential goes to one letter to a line down Android's
 * right edge. What can go wrong: words or an address broken inside though they would fit; the
 * main button moving from one screen to the next, off the screen, or over what is read; anything
 * out of the list's reach.
 */

const geometry = vi.hoisted(() => ({
  frame: { height: 0, width: 0 },
  header: 0,
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
}));
vi.mock("react-native", async () => ({
  ...(await import("../../test-support/yoga-frames.js")).layoutReactNative,
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReanimated,
);
vi.mock("react-native-keyboard-controller", async () => ({
  // The keyboard is down.
  KeyboardAvoidingView: (await import("../../test-support/yoga-frames.js")).layoutReactNative.View,
  KeyboardController: {},
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ ...geometry.frame, x: 0, y: 0 }),
  useSafeAreaInsets: () => geometry.insets,
}));
vi.mock("../ui/pane.js", () => ({ useContentInsets: () => geometry.insets }));
vi.mock("@react-navigation/elements", () => ({ useHeaderHeight: () => geometry.header }));
vi.mock("@react-navigation/native", () => ({
  useFocusEffect: () => undefined,
  useNavigation: () => ({}),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({
  NotificationFeedbackType: {},
  notificationAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
// Marks are their size: what they draw inside is not what this reads.
const sized = vi.hoisted(() => async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return (props: { readonly size?: number }) => (
    <View style={{ height: props.size ?? 17, width: props.size ?? 17 }} />
  );
});
vi.mock("../ui/symbol.js", async () => ({ Symbol: await sized() }));
vi.mock("../ui/integration-icon.js", async () => ({ RowMarkIcon: await sized() }));
vi.mock("../ui/platform-menu.js", () => ({
  MenuView: (props: { readonly children?: ReactNode }) => props.children,
}));
vi.mock("../ui/mobile-client-context.js", () => ({ useMobileClient: () => ({}) }));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => null,
}));
vi.mock("./use-plugin-read.js", () => ({ usePluginRead: () => ({}) }));

const { ConnectWindow, typingOffset } = await import("./plugin-connect.js");
const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
});

const press = () => undefined;
const blank: PluginConnectView = {
  screen: "connect",
  title: "Connect Google BigQuery",
  step: null,
  text: null,
  facts: [],
  accounts: null,
  ways: null,
  copy: null,
  permissions: [],
  fields: [],
  error: null,
  primary: { label: "Sign in", press },
  loading: false,
  note: null,
  back: null,
  links: [],
};
const field = {
  choices: null,
  change: press,
  description: null,
  numeric: false,
  optional: false,
  secret: false,
  value: "",
};
/** Each kind of screen, with the most it says. */
const screens: Readonly<Record<string, PluginConnectView>> = {
  connect: {
    ...blank,
    facts: [
      {
        key: "author",
        text: "Made by an agent, not reviewed",
        tone: "warn",
        note: null,
        sites: [],
      },
      {
        key: "trust",
        text: "Can use your account right away",
        tone: "plain",
        note: null,
        sites: [],
      },
      {
        key: "credential",
        text: "Can't see your sign-in",
        tone: "plain",
        note: "It only goes to",
        sites: ["bigquery.googleapis.com", "uploads.github.com"],
      },
      {
        key: "ai",
        text: "What agents read from this account goes to the AI account running the task",
        tone: "plain",
        note: "Make sure model training is off there.",
        sites: [],
      },
    ],
    links: [
      { label: "Use an API key", press },
      { label: "Use my own Google app", press },
    ],
  },
  "saved accounts": {
    ...blank,
    accounts: {
      label: "Account",
      value: "1",
      pick: press,
      choices: [
        { value: "1", label: "Side projects", detail: "Not used by any plugin" },
        { value: "another", label: "Another account", detail: null },
      ],
    },
    error: "The account couldn't be connected. Check your connection and try again.",
    primary: { label: "Use Side projects", press },
  },
  "create an app": {
    ...blank,
    screen: "create-app",
    title: "Create an app at Spotify",
    step: 1,
    text: "When Spotify asks for a Redirect URI, paste this:",
    copy: {
      label: "Redirect URI",
      value: "https://accounts.opensteer.com/v1/oauth-broker/callback/plugin",
    },
    permissions: ["user-read-email"],
    primary: { label: "Open Spotify", press },
    back: press,
    links: [{ label: "I've created it", press }],
  },
  codes: {
    ...blank,
    screen: "app-codes",
    title: "Paste two codes from Spotify",
    step: 2,
    text: "They're on your app's page.",
    fields: [
      { ...field, key: "id", label: "Client ID" },
      { ...field, key: "secret", label: "Client secret", secret: true },
    ],
    back: press,
  },
  waiting: {
    ...blank,
    screen: "waiting",
    title: "Finish in your browser",
    text: "We'll know when you're done.",
    primary: { label: "Waiting…", busy: true, press },
    links: [{ label: "Cancel", press }],
  },
  connected: {
    ...blank,
    screen: "done",
    title: "Connected",
    text: "Your agents can use Google BigQuery now.",
    primary: { label: "Done", press },
  },
};

async function draw(
  phone: LayoutPhone,
  fontScale: number,
  view: PluginConnectView,
  /** How much of the screen the keyboard stands over, less the rest the foot leaves under it. */
  covered = 0,
) {
  // The bar stands over the screen, so its safe area starts below it.
  geometry.insets = { ...phone.insets, top: 0 };
  geometry.header = phone.header;
  const window = {
    height: phone.window.height - phone.header - covered,
    width: phone.window.width,
  };
  geometry.frame = window;
  Object.assign(layoutWindow, phone.window, { fontScale });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <View style={window}>
        <ConnectWindow mark={{ definitionId: "x", name: "X" }} view={view} />
      </View>,
    ),
  );
  const frames = await layout(container, window);
  expect(frames.settled, "the layout never comes to rest").toBe(true);
  const button = container.querySelector(`[aria-label="${view.primary!.label}"]`)!;
  return { button: frames.frame(button), container, frames, window };
}

const phones: readonly LayoutPhone[] = [
  ...layoutPanes,
  {
    name: "a phone on its side",
    window: { height: 411, width: 914 },
    header: 72,
    insets: { bottom: 24, left: 50, right: 0, top: 0 },
  },
];

for (const phone of phones)
  describe(`the connect window on ${phone.name}`, () => {
    const upright = phone.window.height >= 480;
    for (const fontScale of layoutTextSizes)
      for (const [name, view] of Object.entries(screens))
        it(`draws "${name}" whole and in reach at text size ${fontScale}`, async () => {
          const { button, container, frames, window } = await draw(phone, fontScale, view);
          expect(textFaults(frames, { column: readingColumn(phone) - 32 })).toEqual([]);
          const screen = { ...window, x: 0, y: 0 };
          // Upright it is always there; on its side it comes after what it agrees to.
          if (upright)
            expect(inside(button, screen), "the main button runs off the screen").toBe(true);
          const said = [
            view.title,
            view.text,
            ...view.facts.flatMap(({ sites, text }) => [text, ...sites]),
            ...view.fields.map(({ label }) => label),
            view.copy?.value,
          ].filter((words): words is string => Boolean(words));
          for (const words of said)
            expect(
              reachable(frames, textElement(container, words), window),
              `"${words}" is out of reach`,
            ).toBe(true);
          for (const label of [view.primary!, ...view.links].map(({ label }) => label)) {
            const [words, frame] = [
              textElement(container, label),
              frames.frame(textElement(container, label)),
            ];
            expect(
              upright ? inside(frame, screen) : reachable(frames, words, window),
              `"${label}" runs off the screen`,
            ).toBe(true);
          }
        });

    // On its side it follows the words, which differ.
    if (upright)
      it("keeps the main button in one place", async () => {
        const places = [];
        for (const name of ["connect", "waiting", "connected"])
          places.push((await draw(phone, 1, { ...screens[name]!, note: null })).button);
        // The first may need a second line of ways; the rest stand exactly where the last does.
        expect(places[1]).toEqual(places[2]);
        const oneWay = await draw(phone, 1, {
          ...screens["connect"]!,
          links: [{ label: "A", press }],
        });
        expect(oneWay.button).toEqual(places[2]);
      });

    if (upright)
      it("keeps the field typed in, and the next, over the button while the keyboard is up", async () => {
        const keyboard = phone.window.height < 700 ? 260 : 336;
        const { container, frames } = await draw(
          phone,
          1,
          screens["codes"]!,
          keyboard - phone.insets.bottom,
        );
        const [id, secret] = [...container.querySelectorAll('[data-rn="TextInput"]')].map((input) =>
          frames.frame(input),
        );
        const content = container.querySelector('[data-rn="ScrollContent"]')!;
        const [box, room] = [frames.frame(content), frames.frame(content.parentElement!)];
        const label = frames.frame(textElement(container, "Client ID"));
        const seen = (top: number, end: number) => {
          const y = typingOffset(top - box.y, end - box.y, room.height);
          return { above: box.y + y, below: box.y + y + room.height };
        };
        const [first, last] = [
          seen(label.y, secret!.y + secret!.height),
          seen(frames.frame(textElement(container, "Client secret")).y, secret!.y + secret!.height),
        ];
        // Typing the ID: all of it, and the secret under it where the phone has room for both.
        expect(label.y).toBeGreaterThanOrEqual(first.above);
        expect(id!.y + id!.height).toBeLessThanOrEqual(first.below);
        if (secret!.y + secret!.height - label.y <= room.height)
          expect(secret!.y + secret!.height).toBeLessThanOrEqual(first.below);
        expect(secret!.y + secret!.height).toBeLessThanOrEqual(last.below);
      });

    it("draws a site on one line where it fits", async () => {
      const { container, frames } = await draw(phone, 1, screens["connect"]!);
      const site = frames.frame(textElement(container, "bigquery.googleapis.com"));
      const next = frames.frame(textElement(container, "uploads.github.com"));
      expect(site.height).toBeLessThan(24);
      expect(overlaps(site, next)).toBe(false);
    });
  });
