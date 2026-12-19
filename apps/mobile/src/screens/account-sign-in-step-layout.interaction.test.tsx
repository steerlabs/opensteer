// @vitest-environment happy-dom
import type { AccountSignInFlow, AccountSignInState } from "@opensteer/client/host";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  layoutPhones,
  layoutTextSizes,
  type LayoutPhone,
} from "../../test-support/layout-phones.js";
import {
  inside,
  layout,
  layoutWindow,
  overlaps,
  reachable,
  textElement,
} from "../../test-support/yoga-frames.js";

/*
 * Signing in from the model picker, a step of that route sheet rather than a sheet over it,
 * laid out by React Native's own layout engine on the narrowest phone and beside iPhone Duo's
 * vertical bar, at the default and the largest text size, at both of the sheet's heights and
 * with the keyboard taking the bottom of the screen while a key is typed. What can go wrong: the
 * step's field or its Save falls past where the list can scroll; the bar loses Back or Close, or
 * shrinks one below its touch target; the vertical bar covers what is read.
 */

const geometry = vi.hoisted(() => ({
  frame: { height: 0, width: 0 },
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
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ ...geometry.frame, x: 0, y: 0 }),
  useSafeAreaInsets: () => geometry.insets,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
vi.mock("@react-navigation/native", () => ({
  useFocusEffect: (effect: () => (() => void) | undefined) => useEffect(effect, [effect]),
}));
vi.mock("../ui/pane.js", () => ({ useContentInsets: () => geometry.insets }));
vi.mock("../ui/glass.js", () => ({ GlassSurface: () => null, useLiquidGlass: () => false }));
vi.mock("react-native-svg", () => ({ default: () => null, Path: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/choice-menu.js", () => ({ ChoiceMenu: () => null }));

const { AccountSignInStep } = await import("./account-sign-in-sheet.js");
const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
});

function heldFlow(state: AccountSignInState): AccountSignInFlow {
  return {
    cancel: async () => undefined,
    chooseMethod: () => undefined,
    getState: () => state,
    keepDuplicate: () => undefined,
    openHomeBrowser: async () => null,
    removeDuplicate: async () => undefined,
    retry: () => undefined,
    startLoopbackRelay: async () => false,
    submit: async () => undefined,
    subscribe: () => () => undefined,
  };
}

const ways = [
  {
    detail: "Sign in with your Claude Pro, Max, Team, or Enterprise account.",
    kind: "browser-code",
    label: "Claude account",
    methodId: "subscription",
  },
  { kind: "browser-code", label: "Anthropic Console", methodId: "console" },
  { kind: "browser-code", label: "Enterprise SSO", methodId: "sso" },
  {
    inputLabel: "Anthropic API key",
    kind: "secret-input",
    label: "Anthropic API key",
    methodId: "key",
  },
] as const;

const pendingView = { codeReplaced: false, kind: "pending", userCode: "" } as const;
const states = {
  browser: {
    error: null,
    harnessInstanceId: "account",
    homeBrowser: null,
    isLocalLoopback: false,
    kind: "signing-in",
    loopbackRelay: null,
    methodId: "subscription",
    methods: ways,
    session: {
      userCode: "",
      view: {
        ...pendingView,
        inputKind: "code",
        inputPrompt: "Paste code here if prompted",
        verificationUrl: "https://claude.example.test/oauth",
      },
    },
  },
  key: {
    error: null,
    harnessInstanceId: "account",
    homeBrowser: null,
    isLocalLoopback: false,
    kind: "signing-in",
    loopbackRelay: null,
    methodId: "key",
    methods: [
      { inputLabel: "OpenAI API key", kind: "secret-input", label: "API key", methodId: "key" },
      { kind: "device-code", label: "ChatGPT", methodId: "device" },
    ],
    session: { userCode: "", view: { ...pendingView, inputKind: "secret" } },
  },
  code: {
    error: null,
    harnessInstanceId: "account",
    homeBrowser: null,
    isLocalLoopback: false,
    kind: "signing-in",
    loopbackRelay: null,
    methodId: "device",
    methods: [{ kind: "device-code", label: "ChatGPT", methodId: "device" }],
    session: {
      userCode: "WXYZ-9876",
      view: {
        ...pendingView,
        inputKind: "code",
        userCode: "WXYZ-9876",
        verificationUrl: "https://auth.example.test/device",
      },
    },
  },
} as const satisfies Record<string, AccountSignInState>;

/** The keyboard on a phone, over the bottom of the screen while a key is typed. */
const keyboard = 291;

async function draw(
  phone: LayoutPhone,
  fontScale: number,
  state: AccountSignInState,
  height: number,
) {
  // A sheet's safe area: its sides are the window's, its top is its own.
  geometry.insets = { ...phone.insets, top: 0 };
  geometry.frame = phone.window;
  Object.assign(layoutWindow, phone.window, { fontScale });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <View style={{ height, width: phone.window.width }}>
        <AccountSignInStep
          choosing={null}
          flow={heldFlow(state)}
          onClose={() => undefined}
          onCloseSheet={() => undefined}
          onDone={() => undefined}
          title="Sign in to Codex on Studio Mac"
          whereLabel="Studio Mac"
        />
      </View>,
    ),
  );
  const frames = await layout(container, { height, width: phone.window.width });
  expect(frames.settled, "the layout never comes to rest").toBe(true);
  return { container, frames, window: { height, width: phone.window.width } };
}

const cases = [
  { name: "a key, with the keyboard up", state: states.key, words: "OpenAI API key", act: "Save" },
  {
    name: "a code to enter",
    state: states.code,
    words: "Enter this code on the page that opens.",
    act: "Copy code and open browser",
  },
  {
    name: "a page to sign in on",
    state: states.browser,
    words: "Sign in on the page that opens.",
    act: "Open sign-in",
  },
  {
    name: "the link to that page",
    state: states.browser,
    words: "Sign in with your Claude Pro, Max, Team, or Enterprise account.",
    act: "Copy sign-in link",
  },
] as const;

describe("the sign-in step of the model picker", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      for (const detent of [0.6, 0.95])
        for (const sample of cases)
          it(`keeps ${sample.name} and its action in reach on ${phone.name} at text size ${fontScale}, ${detent * 100}% tall`, async () => {
            const tall = Math.round(phone.window.height * detent);
            // The keyboard takes the screen's bottom, so the sheet keeps what lies above it.
            const height =
              sample.state === states.key
                ? Math.max(tall - Math.max(0, keyboard - (phone.window.height - tall)), 120)
                : tall;
            const { container, frames, window } = await draw(
              phone,
              fontScale,
              sample.state,
              height,
            );
            const side = {
              height: window.height,
              width: phone.window.width - phone.insets.left - phone.insets.right,
              x: phone.insets.left,
              y: 0,
            };
            // The sheet's one bar: Back to the picker and one Close, each a full touch target.
            const closes = container.querySelectorAll('[aria-label="Close"]');
            expect(closes).toHaveLength(1);
            const backs = container.querySelectorAll('[aria-label="Back"]');
            expect(backs).toHaveLength(1);
            for (const control of [closes[0]!, backs[0]!]) {
              const frame = frames.frame(control);
              expect(Math.min(frame.width, frame.height)).toBeGreaterThanOrEqual(44);
              expect(inside(frame, side), "a bar control is past the sheet's side").toBe(true);
            }
            // What the step asks, whole, and its action, each where the list can bring it.
            const words = textElement(container, sample.words);
            expect(frames.cut(words), `"${sample.words}" is cut`).toBe(false);
            expect(reachable(frames, words, window), `"${sample.words}" can't be reached`).toBe(
              true,
            );
            if (phone.insets.right > 0)
              expect(
                overlaps(frames.frame(words), {
                  height: window.height,
                  width: phone.insets.right,
                  x: phone.window.width - phone.insets.right,
                  y: 0,
                }),
                "the vertical bar covers what the step asks",
              ).toBe(false);
            const action = [...container.querySelectorAll("[data-pressable]")].find(
              (control) => control.textContent === sample.act,
            );
            if (!action) throw new Error(`No ${sample.act}: ${container.textContent}`);
            expect(frames.frame(action).height).toBeGreaterThanOrEqual(43.5);
            expect(reachable(frames, action, window), `${sample.act} can't be reached`).toBe(true);
            // Each way to sign in, the code to copy and the key's Show are full targets too.
            for (const control of container.querySelectorAll("[data-pressable]"))
              expect(
                frames.frame(control).height,
                `${control.textContent} is too small to tap`,
              ).toBeGreaterThanOrEqual(43.5);
            const reach = frames.frame(action);
            expect(
              reach.x >= side.x - 0.5 && reach.x + reach.width <= side.x + side.width + 0.5,
              `${sample.act} is past the side`,
            ).toBe(true);
          });
});
