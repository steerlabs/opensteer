// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  inside,
  layout,
  layoutWindow,
  overlaps,
  textElement,
  textFaults,
} from "../../test-support/yoga-frames.js";

vi.mock("react-native", async () => ({
  ...(await import("../../test-support/yoga-frames.js")).layoutReactNative,
  RefreshControl: () => null,
  Share: { share: async () => ({ action: "sharedAction" }) },
}));
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReanimated,
);
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: async () => undefined,
}));
vi.mock("@react-navigation/elements", () => ({ useHeaderHeight: () => 0 }));
// Marks are their size: what they draw inside is not what this reads.
vi.mock("../ui/symbol.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    Symbol: (props: { size?: number }) => (
      <View style={{ height: props.size ?? 17, width: props.size ?? 17 }} />
    ),
  };
});
vi.mock("../ui/agent-orb.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    AgentOrb: (props: { size: number }) => (
      <View style={{ height: props.size, width: props.size }} />
    ),
  };
});
// A provider's mark is its size: its paths are not what this reads.
vi.mock("../ui/sign-in-provider-mark.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return { SignInProviderMark: () => <View style={{ height: 18, width: 18 }} /> };
});
vi.mock("../ui/screen.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    Screen: (props: { children?: ReactNode }) => <View style={{ flex: 1 }}>{props.children}</View>,
    useReadingColumn: () => ({ paddingHorizontal: 16 }),
  };
});

const { Welcome } = await import("./welcome.js");
const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
});

const sizes = [
  { name: "the smallest phone", width: 320, height: 568 },
  { name: "beside iPhone Duo's vertical bar", width: 382, height: 678 },
] as const;
const textSizes = [1, 1.35, 3.1] as const;

describe("the signed-in empty state, on a phone", () => {
  for (const size of sizes)
    for (const fontScale of textSizes)
      it(`stays whole on ${size.name} at text size ${fontScale}`, async () => {
        layoutWindow.fontScale = fontScale;
        const container = document.createElement("div");
        document.body.append(container);
        const root = createRoot(container);
        roots.push(root);
        await act(async () =>
          root.render(
            <View style={{ height: size.height, width: size.width }}>
              <Welcome
                account={
                  {
                    available: true,
                    detail: null,
                    identity: {
                      email: "alex@example.com",
                      issuer: "https://accounts.example.com",
                      subject: "acct_1",
                    },
                    status: "signed-in",
                  } as never
                }
                failure={null}
                mode="empty"
                onAccount={() => undefined}
                onCloudComputer={() => undefined}
                onRefresh={() => undefined}
                onSignOut={() => undefined}
                portalOrigin="https://app.opensteer.com"
                signedInAs="alex@example.com"
                signingIn={false}
              />
            </View>,
          ),
        );
        const frames = await layout(container, size);
        expect(
          textFaults(frames, { column: size.width - 32 - 24 }),
          "a text a person reads is broken or cut",
        ).toEqual([]);
        const words = [
          "Opensteer isn't set up yet.",
          "It needs a computer or a Cloud Computer.",
          "Opensteer opens here automatically as soon as it's ready.",
        ];
        const said = words.map((text) => textElement(container, text));
        for (const [index, element] of said.entries())
          expect(frames.cut(element), `"${words[index]}" is cut`).toBe(false);
        const controls = [...container.querySelectorAll("[data-pressable]")];
        expect(controls.map((control) => control.textContent)).toEqual([
          "Get Opensteer for your computer",
          "Get a Cloud Computer",
          "Sign out",
        ]);
        const page = { height: Number.POSITIVE_INFINITY, width: size.width, x: 0, y: 0 };
        for (const control of controls) {
          const frame = frames.frame(control);
          expect(inside(frame, page), `${control.textContent} runs off the screen`).toBe(true);
          expect(
            frame.height,
            `${control.textContent} is smaller than a touch`,
          ).toBeGreaterThanOrEqual(43.5);
          for (const element of said)
            if (!control.contains(element))
              expect(
                overlaps(frame, frames.frame(element)),
                `${control.textContent} covers "${element.textContent}"`,
              ).toBe(false);
        }
      });
});

describe("the signed-out Welcome screen", () => {
  for (const size of sizes)
    for (const fontScale of textSizes)
      it(`keeps Welcome to Opensteer and both providers whole on ${size.name} at text size ${fontScale}`, async () => {
        layoutWindow.fontScale = fontScale;
        const container = document.createElement("div");
        document.body.append(container);
        const root = createRoot(container);
        roots.push(root);
        await act(async () =>
          root.render(
            <View style={{ height: size.height, width: size.width }}>
              <Welcome
                account={
                  {
                    available: true,
                    detail: null,
                    identity: null,
                    status: "signed-out",
                  } as never
                }
                failure="Sign-in was cancelled."
                mode="signed-out"
                onAccount={() => undefined}
                portalOrigin="https://app.opensteer.com"
                signingIn={false}
              />
            </View>,
          ),
        );
        const frames = await layout(container, size);
        expect(
          textFaults(frames, { column: size.width - 32 - 24 }),
          "a text a person reads is broken or cut",
        ).toEqual([]);
        const words = [
          "Welcome to Opensteer",
          "Sign in to reach your agents from anywhere.",
          "Already use Opensteer? Sign in with the same account.",
        ];
        const said = words.map((text) => textElement(container, text));
        for (const [index, element] of said.entries())
          expect(frames.cut(element), `"${words[index]}" is cut`).toBe(false);
        const controls = [...container.querySelectorAll("[data-pressable]")];
        expect(controls.map((control) => control.textContent)).toEqual([
          "Continue with Apple",
          "Continue with Google",
          "Use your company sign-in",
          "Other ways to sign in",
        ]);
        const page = { height: Number.POSITIVE_INFINITY, width: size.width, x: 0, y: 0 };
        for (const control of controls) {
          const frame = frames.frame(control);
          expect(inside(frame, page), `${control.textContent} runs off the screen`).toBe(true);
          expect(
            frame.height,
            `${control.textContent} is smaller than a touch`,
          ).toBeGreaterThanOrEqual(43.5);
          for (const element of said)
            expect(
              overlaps(frame, frames.frame(element)),
              `${control.textContent} covers "${element.textContent}"`,
            ).toBe(false);
        }
        // The two providers are the same size: neither is the screen's choice.
        const [apple, google] = controls.map((control) => frames.frame(control));
        expect(apple!.width).toBe(google!.width);
        expect(overlaps(apple!, google!)).toBe(false);
      });
});

describe("the Welcome while the browser is open", () => {
  for (const size of sizes)
    for (const fontScale of textSizes)
      it(`keeps Continue in your browser and Cancel whole on ${size.name} at text size ${fontScale}`, async () => {
        layoutWindow.fontScale = fontScale;
        const container = document.createElement("div");
        document.body.append(container);
        const root = createRoot(container);
        roots.push(root);
        await act(async () =>
          root.render(
            <View style={{ height: size.height, width: size.width }}>
              <Welcome
                account={
                  {
                    available: true,
                    detail: null,
                    identity: null,
                    status: "authorizing",
                  } as never
                }
                failure={null}
                mode="signed-out"
                onAccount={() => undefined}
                onCancelSignIn={() => undefined}
                portalOrigin="https://app.opensteer.com"
                signInBrowser="open"
                signingIn
                signingInWith="google"
              />
            </View>,
          ),
        );
        const frames = await layout(container, size);
        expect(
          textFaults(frames, { column: size.width - 32 - 24 }),
          "a text a person reads is broken or cut",
        ).toEqual([]);
        const words = ["Continue in your browser", "Sign in with Google there."];
        const said = words.map((text) => textElement(container, text));
        for (const [index, element] of said.entries())
          expect(frames.cut(element), `"${words[index]}" is cut`).toBe(false);
        const controls = [...container.querySelectorAll("[data-pressable]")];
        expect(controls.map((control) => control.textContent)).toEqual(["Cancel"]);
        const frame = frames.frame(controls[0]!);
        expect(frame.height).toBeGreaterThanOrEqual(43.5);
        for (const element of said) expect(overlaps(frame, frames.frame(element))).toBe(false);
      });
});

describe("the asleep Welcome", () => {
  for (const size of sizes)
    for (const fontScale of textSizes)
      it(`keeps Try again and Can't wake it? whole on ${size.name} at text size ${fontScale}`, async () => {
        layoutWindow.fontScale = fontScale;
        const container = document.createElement("div");
        document.body.append(container);
        const root = createRoot(container);
        roots.push(root);
        await act(async () =>
          root.render(
            <View style={{ height: size.height, width: size.width }}>
              <Welcome
                account={
                  {
                    available: true,
                    detail: null,
                    identity: {
                      email: "alex@example.com",
                      issuer: "https://accounts.example.com",
                      subject: "acct_1",
                    },
                    status: "signed-in",
                  } as never
                }
                failure={null}
                mode="unreachable"
                onAccount={() => undefined}
                onCantWake={() => undefined}
                onRefresh={() => undefined}
                onSignOut={() => undefined}
                portalOrigin="https://app.opensteer.com"
                signedInAs="alex@example.com"
                signingIn={false}
                unavailable={[
                  {
                    deploymentId: "dep_00000000-0000-4000-8000-000000000001",
                    kind: "computer",
                    computer: "Alex's Mac mini",
                    name: "Its first computer",
                    reason: "host-unavailable",
                  } as never,
                ]}
              />
            </View>,
          ),
        );
        const frames = await layout(container, size);
        expect(
          textFaults(frames, { column: size.width - 32 - 24 }),
          "a text a person reads is broken or cut",
        ).toEqual([]);
        const title = textElement(container, "Alex's Mac mini is asleep");
        expect(frames.cut(title), "the title is cut").toBe(false);
        const controls = [...container.querySelectorAll("[data-pressable]")];
        expect(controls.map((control) => control.textContent)).toEqual([
          "Try again",
          "Can't wake it?",
          "Sign out",
        ]);
        const page = { height: Number.POSITIVE_INFINITY, width: size.width, x: 0, y: 0 };
        for (const control of controls) {
          const frame = frames.frame(control);
          expect(inside(frame, page), `${control.textContent} runs off the screen`).toBe(true);
          expect(
            frame.height,
            `${control.textContent} is smaller than a touch`,
          ).toBeGreaterThanOrEqual(43.5);
          expect(overlaps(frame, frames.frame(title))).toBe(false);
        }
      });
});
