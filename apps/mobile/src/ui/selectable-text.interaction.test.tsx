// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({
  isRTL: false,
  os: "ios" as "ios" | "android",
}));

vi.mock("react-native", () => {
  const flatten = (style: unknown): Record<string, unknown> => {
    if (!style) return {};
    if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
    return typeof style === "object" ? (style as Record<string, unknown>) : {};
  };
  return {
    I18nManager: {
      get isRTL() {
        return env.isRTL;
      },
    },
    Platform: {
      get OS() {
        return env.os;
      },
      Version: "27.0",
      select: (map: Record<string, unknown>) => map[env.os] ?? map["default"],
    },
    StyleSheet: { create: <T,>(styles: T) => styles, flatten, hairlineWidth: 1 },
    Pressable: (props: { readonly children?: ReactNode; readonly onPress?: () => void }) => (
      <button onClick={props.onPress} type="button">
        {props.children}
      </button>
    ),
    ScrollView: (props: { readonly children?: ReactNode }) => (
      <div data-scroll>{props.children}</div>
    ),
    Switch: () => null,
    Text: (props: {
      readonly children?: ReactNode;
      readonly selectable?: boolean;
      readonly selectionColor?: string;
      readonly style?: unknown;
    }) => (
      <span
        data-rn="Text"
        data-selectable={String(props.selectable ?? false)}
        data-selection-color={props.selectionColor}
      >
        {props.children}
      </span>
    ),
    TextInput: () => null,
    View: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
    ActivityIndicator: () => null,
    codegenNativeComponent: (name: string) =>
      function NativeStub(props: Record<string, unknown> & { readonly children?: ReactNode }) {
        return (
          <div
            data-native={name}
            data-font-weight={
              typeof props["fontWeight"] === "string" ? props["fontWeight"] : undefined
            }
            data-max-scale={
              typeof props["maxFontSizeMultiplier"] === "number"
                ? String(props["maxFontSizeMultiplier"])
                : undefined
            }
            data-number-of-lines={
              typeof props["numberOfLines"] === "number"
                ? String(props["numberOfLines"])
                : undefined
            }
            data-selectable={
              typeof props["selectable"] === "boolean" ? String(props["selectable"]) : undefined
            }
            data-selection-color={
              typeof props["selectionColor"] === "string" ? props["selectionColor"] : undefined
            }
            data-style={JSON.stringify(flatten(props["style"]))}
            data-text={typeof props["text"] === "string" ? props["text"] : undefined}
            data-text-align={
              typeof props["textAlign"] === "string" ? props["textAlign"] : undefined
            }
          >
            {props.children}
          </div>
        );
      },
  };
});

vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div> },
  Easing: { inOut: () => undefined, sin: () => undefined },
  cancelAnimation: () => undefined,
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => false,
  useSharedValue: (value: number) => ({ value }),
  withDelay: (_ms: number, v: unknown) => v,
  withRepeat: (v: unknown) => v,
  withSequence: (...v: unknown[]) => v[0],
  withTiming: (v: unknown) => v,
}));
vi.mock("./copy-mark.js", () => ({ useCopy: () => ({ copied: false, copy: vi.fn() }) }));
vi.mock("./foreground.js", () => ({ useAppForeground: () => true }));
vi.mock("./reduce-motion.js", () => ({ useReduceMotion: () => false }));
vi.mock("./address-text.js", () => ({ AddressSentence: () => null }));
// What the markdown module draws besides `CodeLines`, none of it read here.
vi.mock("react-native-enriched-markdown", () => ({ EnrichedMarkdownText: () => null }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("./platform-menu.js", () => ({ MenuView: () => null }));
vi.mock("../markdown/asset-image.js", () => ({ AssetImage: () => null }));

import { SelectableText } from "@opensteer/mobile-selectable-text";
import { CodeLines } from "../markdown/markdown.js";
import { AppText, CodeBlock } from "./primitives.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  env.os = "ios";
  env.isRTL = false;
});

function draw(node: ReactNode): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
  return container;
}

describe("SelectableText", () => {
  it("renders a native iOS UITextView Fabric host and styled runs when selectable", () => {
    const view = draw(
      <SelectableText
        maxFontSizeMultiplier={2}
        numberOfLines={3}
        selectionColor="#e6beb0"
        style={{ fontSize: 16, fontWeight: "600", textAlign: "start" }}
      >
        Hello <SelectableText style={{ fontWeight: "700" }}>world</SelectableText>
      </SelectableText>,
    );

    const host = view.querySelector<HTMLElement>('[data-native="OpensteerSelectableText"]');
    expect(host).not.toBeNull();
    expect(host?.dataset["selectable"]).toBe("true");
    expect(host?.dataset["selectionColor"]).toBe("#e6beb0");
    expect(host?.dataset["numberOfLines"]).toBe("3");
    expect(host?.dataset["maxScale"]).toBe("2");

    const runs = [
      ...view.querySelectorAll<HTMLElement>('[data-native="OpensteerSelectableTextRun"]'),
    ];
    expect(runs.map((run) => run.dataset["text"] ?? "").join("")).toBe("Hello world");
    expect(runs[0]?.dataset["fontWeight"]).toBe("semibold");
    expect(runs[0]?.dataset["textAlign"]).toBe("left");
    expect(runs.find((run) => run.dataset["text"] === "world")?.dataset["fontWeight"]).toBe("bold");
  });

  it("gives the native host its padding as layout, which is the only thing that insets the text", () => {
    const view = draw(<CodeLines text={"pnpm test\npnpm build"} />);
    const host = view.querySelector<HTMLElement>(
      '[data-scroll] [data-native="OpensteerSelectableText"]',
    );
    expect(host?.dataset["selectable"]).toBe("true");
    const style = JSON.parse(host?.dataset["style"] ?? "null") as Record<string, unknown>;
    expect(style).toMatchObject({ lineHeight: 18, paddingHorizontal: 12, paddingVertical: 10 });
    const runs = view.querySelectorAll<HTMLElement>('[data-native="OpensteerSelectableTextRun"]');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.dataset["text"]).toBe("pnpm test\npnpm build");
  });

  it("resolves RTL start/end alignment on iOS runs", () => {
    env.isRTL = true;
    const view = draw(<SelectableText style={{ textAlign: "start" }}>مرحبا</SelectableText>);
    const run = view.querySelector<HTMLElement>('[data-native="OpensteerSelectableTextRun"]');
    expect(run?.dataset["textAlign"]).toBe("right");
  });

  it("falls back to plain Text on iOS when selectable is false", () => {
    const view = draw(<SelectableText selectable={false}>Static</SelectableText>);
    expect(view.querySelector('[data-native="OpensteerSelectableText"]')).toBeNull();
    const text = view.querySelector<HTMLElement>('[data-rn="Text"]');
    expect(text?.dataset["selectable"]).toBe("false");
    expect(text?.textContent).toBe("Static");
  });

  it("delegates directly to native Android Text selectable on Android", () => {
    env.os = "android";
    const view = draw(<SelectableText selectionColor="#e6beb0">Android words</SelectableText>);
    expect(view.querySelector('[data-native="OpensteerSelectableText"]')).toBeNull();
    const text = view.querySelector<HTMLElement>('[data-rn="Text"]');
    expect(text?.dataset["selectable"]).toBe("true");
    expect(text?.dataset["selectionColor"]).toBe("#e6beb0");
    expect(text?.textContent).toBe("Android words");
  });

  it("wires AppText selectable and nested inline AppText runs into a single iOS UITextView host", () => {
    const view = draw(
      <AppText role="body" selectable>
        Prefix{" "}
        <AppText inline style={{ fontWeight: "700" }}>
          bold
        </AppText>{" "}
        suffix
      </AppText>,
    );
    expect(view.querySelectorAll('[data-native="OpensteerSelectableText"]')).toHaveLength(1);
    const runs = [
      ...view.querySelectorAll<HTMLElement>('[data-native="OpensteerSelectableTextRun"]'),
    ];
    expect(runs.map((run) => run.dataset["text"] ?? "").join("")).toBe("Prefix bold suffix");
    expect(runs.find((run) => run.dataset["text"] === "bold")?.dataset["fontWeight"]).toBe("bold");
  });

  it("keeps non-selectable AppText on standard Text and upgrades CodeBlock to SelectableText", () => {
    const plain = draw(<AppText role="body">Static label</AppText>);
    expect(plain.querySelector('[data-native="OpensteerSelectableText"]')).toBeNull();
    expect(plain.querySelector('[data-rn="Text"]')?.textContent).toBe("Static label");

    const code = draw(<CodeBlock label="shell" text="pnpm test" />);
    const host = code.querySelector<HTMLElement>('[data-native="OpensteerSelectableText"]');
    expect(host?.dataset["selectable"]).toBe("true");
    expect(
      code.querySelector<HTMLElement>('[data-native="OpensteerSelectableTextRun"]')?.dataset[
        "text"
      ],
    ).toBe("pnpm test");
  });
});
