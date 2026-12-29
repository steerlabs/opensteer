// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const textRenders = vi.hoisted(() => new Map<string, number>());

vi.mock("react-native", () => {
  const flatten = (value: unknown): Record<string, unknown> => {
    if (!value) return {};
    if (Array.isArray(value)) return Object.assign({}, ...value.map(flatten));
    return typeof value === "object" ? (value as Record<string, unknown>) : {};
  };
  const style = (value: unknown): string => JSON.stringify(value ?? null);
  return {
    Alert: { alert: vi.fn() },
    Image: { resolveAssetSource: (asset: unknown) => ({ uri: `asset://${String(asset)}` }) },
    Linking: { openURL: vi.fn(async () => undefined) },
    Platform: {
      OS: "ios",
      Version: "27.0",
      select: (map: Record<string, unknown>) => map["ios"] ?? map["default"],
    },
    Pressable: (props: { children?: ReactNode }) => <span>{props.children}</span>,
    ScrollView: (props: { children?: ReactNode; horizontal?: boolean; style?: unknown }) => (
      <div
        data-horizontal={props.horizontal === true ? "true" : undefined}
        data-scroll="true"
        data-style={style(props.style)}
      >
        {props.children}
      </div>
    ),
    StyleSheet: { create: <T,>(styles: T) => styles, flatten, hairlineWidth: 1 },
    Text: (props: { children?: ReactNode; selectable?: boolean; style?: unknown }) => {
      if (typeof props.children === "string") {
        textRenders.set(props.children, (textRenders.get(props.children) ?? 0) + 1);
      }
      return (
        <span
          data-code-text="true"
          data-selectable={props.selectable === true || undefined}
          data-style={style(props.style)}
        >
          {props.children}
        </span>
      );
    },
    View: (props: { children?: ReactNode; style?: unknown }) => (
      <div data-style={style(props.style)}>{props.children}</div>
    ),
    useWindowDimensions: () => ({ fontScale: 1, height: 800, scale: 3, width: 400 }),
  };
});
vi.mock("react-native-enriched-markdown", async () => {
  const { MockEnrichedMarkdownText } = await import("../../test-support/enriched-markdown-mock.js");
  return { EnrichedMarkdownText: MockEnrichedMarkdownText };
});
vi.mock("@expo/ui/community/menu", () => ({ MenuView: () => null }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: Record<string, unknown>) => ({ name, params }) },
  useNavigation: () => ({
    dispatch: vi.fn(),
    getState: () => undefined,
    goBack: vi.fn(),
    navigate: vi.fn(),
  }),
}));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn(async () => undefined) }));
vi.mock("../ui/mobile-client-context.js", () => ({ useMobileClient: () => null }));
vi.mock("../ui/copy-mark.js", () => ({ CopyMark: () => null }));
vi.mock("../ui/primitives.js", () => ({
  monoFontFamily: "Menlo",
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("react-native-webview", () => ({ WebView: () => null }));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));

import { CodeLines, Markdown } from "./markdown.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  textRenders.clear();
});

function mount(node: ReactNode): { readonly container: HTMLElement; readonly root: Root } {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
  return { container, root };
}

function numberedLines(count: number): string {
  return Array.from({ length: count }, (_, index) => `const line${index + 1} = ${index + 1};`).join(
    "\n",
  );
}

describe("CodeLines", () => {
  it("does not cap the height of a horizontal code scroller", () => {
    const code = numberedLines(30);
    const { container } = mount(<CodeLines selectable={false} text={code} />);
    const scroll = container.querySelector<HTMLElement>("[data-scroll]")!;
    expect(scroll.dataset["horizontal"]).toBe("true");
    const scrollStyle = JSON.parse(scroll.dataset["style"] ?? "null") as {
      height?: number;
      maxHeight?: number;
    } | null;
    expect(scrollStyle?.maxHeight).toBeUndefined();
    expect(scrollStyle?.height).toBeUndefined();
    expect(scroll.querySelectorAll("[data-code-text]")).toHaveLength(1);
    expect(scroll.textContent).toBe(code);
  });

  it("splits a thousand-line block into bounded chunks stacked inside one sideways scroller", () => {
    const code = numberedLines(1_000);
    const { container } = mount(<CodeLines selectable={false} text={code} />);
    const scroll = container.querySelector<HTMLElement>("[data-scroll]")!;
    expect(scroll.dataset["horizontal"]).toBe("true");
    expect(JSON.parse(scroll.dataset["style"] ?? "null")).toBeNull();
    expect(scroll.children).toHaveLength(1);

    const chunkBox = scroll.firstElementChild as HTMLElement;
    expect(JSON.parse(chunkBox.dataset["style"] ?? "null")).toMatchObject({
      paddingHorizontal: 12,
      paddingVertical: 10,
    });
    const nodes = [...chunkBox.querySelectorAll<HTMLElement>("[data-code-text]")];
    expect(nodes).toHaveLength(25);
    for (const node of nodes) {
      expect((node.textContent ?? "").split("\n").length).toBeLessThanOrEqual(40);
    }
    expect(nodes.map((node) => node.textContent ?? "").join("\n")).toBe(code);
  });

  it("keeps a trailing blank line on the last chunk instead of mounting an empty text node", () => {
    const code = `${numberedLines(80)}\n`;
    const { container } = mount(<CodeLines selectable={false} text={code} />);
    const nodes = [...container.querySelectorAll<HTMLElement>("[data-code-text]")];
    expect(nodes).toHaveLength(2);
    expect(nodes.map((node) => node.textContent ?? "").join("\n")).toBe(code);
  });

  it("re-renders only the trailing chunk while a long code block streams new lines", () => {
    const firstChunk = numberedLines(40);
    const { root } = mount(<CodeLines selectable={false} text={numberedLines(80)} />);
    expect(textRenders.get(firstChunk)).toBe(1);

    act(() => root.render(<CodeLines selectable={false} text={numberedLines(81)} />));
    act(() => root.render(<CodeLines selectable={false} text={numberedLines(82)} />));
    expect(textRenders.get(firstChunk)).toBe(1);
  });

  it("keeps excerpt code blocks without a copy button while removing the 320pt height clip", () => {
    const code = numberedLines(30);
    const { container } = mount(<Markdown excerpt text={`\`\`\`ts\n${code}\n\`\`\``} />);
    expect(container.querySelector("button")).toBeNull();
    const scroll = container.querySelector<HTMLElement>("[data-scroll]")!;
    const scrollStyle = JSON.parse(scroll.dataset["style"] ?? "null") as {
      maxHeight?: number;
    } | null;
    expect(scrollStyle?.maxHeight).toBeUndefined();
    expect(scroll.textContent).toContain("const line30 = 30;");
  });
});
