// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const hold = vi.hoisted(() => ({
  trigger: null as ((id: string) => void) | null,
}));

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  I18nManager: { isRTL: false },
  Platform: { OS: "ios", Version: "27.0", select: () => undefined },
  Share: { share: vi.fn(async () => ({ action: "sharedAction" })) },
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    flatten: (style: unknown) =>
      Array.isArray(style) ? Object.assign({}, ...style) : (style ?? {}),
    hairlineWidth: 1,
  },
  Text: (props: { readonly children?: ReactNode }) => <span>{props.children}</span>,
  View: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
  codegenNativeComponent: (name: string) =>
    function NativeStub(props: Record<string, unknown> & { readonly children?: ReactNode }) {
      return (
        <div
          data-native={name}
          data-selectable={
            typeof props["selectable"] === "boolean" ? String(props["selectable"]) : undefined
          }
          data-text={typeof props["text"] === "string" ? props["text"] : undefined}
        >
          {props.children}
        </div>
      );
    },
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn(async () => undefined) }));
vi.mock("../report-mail.js", () => ({ contactSupport: vi.fn() }));
vi.mock("../ui/sheet.js", () => ({
  Sheet: (props: {
    readonly children: ReactNode;
    readonly open: boolean;
    readonly title: string;
  }) => (props.open ? <div data-sheet-title={props.title}>{props.children}</div> : null),
}));
vi.mock("./hold-menu.js", () => ({
  HoldMenu: (props: { readonly children: ReactNode; readonly onAction: (id: string) => void }) => {
    hold.trigger = props.onAction;
    return <div data-hold-menu>{props.children}</div>;
  },
}));
vi.mock("./message-menu.js", () => ({ MessageMenu: () => null }));

import { MessageHold } from "./message-hold.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  hold.trigger = null;
});

describe("MessageHold Select text sheet", () => {
  it("opens native iOS word- and character-selectable text when Select is chosen", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    act(() =>
      root.render(
        <MessageHold previewRadius={20} text="Copy just one word from this bubble.">
          <div>Bubble body</div>
        </MessageHold>,
      ),
    );

    expect(container.querySelector("[data-sheet-title]")).toBeNull();

    act(() => hold.trigger?.("select"));

    const sheet = container.querySelector<HTMLElement>('[data-sheet-title="Select text"]');
    expect(sheet).not.toBeNull();
    const nativeText = sheet?.querySelector<HTMLElement>('[data-native="OpensteerSelectableText"]');
    expect(nativeText).not.toBeNull();
    expect(nativeText?.dataset["selectable"]).toBe("true");
    const run = sheet?.querySelector<HTMLElement>('[data-native="OpensteerSelectableTextRun"]');
    expect(run?.dataset["text"]).toBe("Copy just one word from this bubble.");
  });
});
