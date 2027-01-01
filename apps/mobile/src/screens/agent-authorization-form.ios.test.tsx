// @vitest-environment happy-dom
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AgentAuthorizationFormProps } from "./agent-authorization-form.types.js";

vi.mock("@expo/ui/swift-ui", () => {
  const view =
    (name: string) =>
    ({
      children,
      footer,
      label,
      modifiers,
      onPress,
      title,
    }: {
      children?: ReactNode;
      footer?: ReactNode;
      label?: string;
      modifiers?: readonly { name: string; args: unknown[] }[];
      onPress?: () => void;
      title?: string;
    }) => (
      <div
        data-disabled={modifiers?.some(({ name, args }) => name === "disabled" && args[0] === true)}
        data-modifiers={JSON.stringify(modifiers)}
        data-native={name}
        data-title={title}
      >
        {onPress ? <button onClick={onPress}>{label}</button> : label}
        {children}
        {footer}
      </div>
    );
  return {
    ...Object.fromEntries(
      [
        "Button",
        "HStack",
        "Image",
        "ProgressView",
        "RNHostView",
        "Section",
        "Spacer",
        "Text",
        "VStack",
      ].map((name) => [name, view(name)]),
    ),
    TextField: ({
      modifiers,
      placeholder,
      onTextChange,
    }: {
      modifiers: readonly { name: string; args: unknown[] }[];
      placeholder: string;
      onTextChange: (text: string) => void;
    }) => (
      <input
        data-modifiers={JSON.stringify(modifiers)}
        onChange={(event) => onTextChange(event.currentTarget.value)}
        placeholder={placeholder}
      />
    ),
    useNativeState: <T,>(initial: T) => {
      const [value, set] = useState(initial);
      return { value, set };
    },
  };
});
const modifiers = vi.hoisted(() => [
  "accessibilityHidden",
  "accessibilityHint",
  "accessibilityLabel",
  "autocorrectionDisabled",
  "contentShape",
  "disabled",
  "dynamicTypeSize",
  "font",
  "foregroundStyle",
  "keyboardType",
  "lineLimit",
  "monospacedDigit",
  "opacity",
  "textContentType",
  "tint",
]);
vi.mock("@expo/ui/swift-ui/modifiers", () => ({
  ...Object.fromEntries(modifiers.map((name) => [name, (...args: unknown[]) => ({ name, args })])),
  shapes: new Proxy({}, { get: () => () => ({}) }),
}));
vi.mock("../theme.js", () => ({
  color: new Proxy({}, { get: () => "#000000" }),
  displayDynamicTypeLimit: "xxLarge",
}));
const text = vi.hoisted(() => ({ stacked: false }));
vi.mock("../ui/stacked-layout.js", () => ({ useStackedLayout: () => text.stacked }));
vi.mock("./external-agent-mark.js", () => ({ ExternalAgentMark: () => null }));
vi.mock("./native-settings-page.ios.js", () => ({
  NativeSettingsSections: () => <div data-access />,
}));
vi.mock("./settings-page-layout.js", () => ({
  SettingsPageLayout: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("./settings-form-primitives.ios.js", () => ({
  ErrorText: ({ detail }: { detail: string | null }) =>
    detail === null ? null : <p role="alert">{detail}</p>,
  Footer: ({ text }: { text: string }) => <small>{text}</small>,
  Lines: ({ title, detail }: { title: string; detail: string | null }) => (
    <p>
      {title} {detail}
    </p>
  ),
}));

const { AgentAuthorizationForm } = await import("./agent-authorization-form.ios.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function ready(
  code: string,
  error: string | null = null,
): Extract<AgentAuthorizationFormProps, { kind: "ready" }> {
  return {
    kind: "ready",
    title: "Claude",
    mark: { providerId: "anthropic", initial: "C" },
    destination: null,
    who: { heading: "Verified", origins: [], verified: true, warning: null },
    sameAgent: null,
    code: {
      value: code,
      prompt: "Enter the code shown where you started connecting Claude.",
      error,
      onChange: vi.fn(),
    },
    sections: [],
    label: "Claude",
    onLabel: vi.fn(),
    finePrint: "Fine print.",
    busy: null,
    allowAgain: false,
    error: null,
    notice: null,
    onAllow: vi.fn(),
    onDeny: vi.fn(),
  };
}

it("asks for the code on the number pad, offered from Messages, and allows only six digits", async () => {
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    const props = ready("48291");
    await act(async () => root.render(<AgentAuthorizationForm {...props} />));
    const field = element.querySelector<HTMLInputElement>('input[placeholder="6-digit code"]')!;
    expect(
      field.compareDocumentPosition(element.querySelector("[data-access]")!) &
        Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
    const applied = JSON.parse(field.dataset.modifiers!) as { name: string; args: unknown[] }[];
    expect(applied).toEqual(
      expect.arrayContaining([
        { name: "accessibilityHint", args: [expect.stringContaining("Only enter a code")] },
        { name: "keyboardType", args: ["numeric"] },
        { name: "textContentType", args: ["oneTimeCode"] },
      ]),
    );
    expect(element.textContent).toContain(
      "Enter the code shown where you started connecting Claude.",
    );
    expect(element.textContent).not.toContain("Only enter a code");
    expect(element.textContent).toContain("Only allow this if you started it yourself.");
    const allow = () =>
      [...element.querySelectorAll('[data-native="Button"]')].find((button) =>
        button.textContent?.includes("Allow"),
      )!;
    expect(allow().getAttribute("data-disabled")).toBe("true");
    await act(async () =>
      root.render(<AgentAuthorizationForm {...ready("482913")} selectionInvalid />),
    );
    expect(allow().getAttribute("data-disabled")).toBe("true");
    await act(async () => root.render(<AgentAuthorizationForm {...ready("482913")} />));
    expect(allow().getAttribute("data-disabled")).toBe("false");
    await act(async () =>
      root.render(<AgentAuthorizationForm {...ready("482913", "That code doesn’t match.")} />),
    );
    expect(element.querySelector('[role="alert"]')?.textContent).toBe("That code doesn’t match.");
  } finally {
    act(() => root.unmount());
  }
});

it("says plainly where the sign-in finishes once answered", async () => {
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    await act(async () =>
      root.render(
        <AgentAuthorizationForm
          approved
          kind="done"
          title="Done. Claude finishes connecting where it started."
        />,
      ),
    );
    expect(element.textContent).toBe("Done. Claude finishes connecting where it started.");
  } finally {
    act(() => root.unmount());
  }
});

it("shows who asks whole, and Allow as large as Deny, at a large text size", async () => {
  const element = document.createElement("div");
  const root = createRoot(element);
  const applied = (words: string) => {
    const found = [...element.querySelectorAll<HTMLElement>('[data-native="Text"]')].find(
      ({ textContent }) => textContent === words,
    )!;
    return JSON.parse(found.dataset.modifiers!) as { name: string; args: unknown[] }[];
  };
  try {
    await act(async () => root.render(<AgentAuthorizationForm {...ready("482913")} />));
    expect(applied("Verified")).toContainEqual({ name: "lineLimit", args: [1] });
    text.stacked = true;
    await act(async () => root.render(<AgentAuthorizationForm {...ready("482913")} />));
    expect(applied("Verified")).toContainEqual({ name: "lineLimit", args: [4] });
    // Without a text style a font keeps one size, whatever the reader chose.
    expect(applied("Allow")).toContainEqual({
      name: "font",
      args: [{ textStyle: "body", weight: "semibold" }],
    });
  } finally {
    text.stacked = false;
    act(() => root.unmount());
  }
});

it("keeps room beside Allow while the reminder is hidden from view and VoiceOver", async () => {
  const element = document.createElement("div");
  const root = createRoot(element);
  const props = ready("482913");
  try {
    await act(async () => root.render(<AgentAuthorizationForm {...props} />));
    const reminder = [...element.querySelectorAll<HTMLElement>('[data-native="Text"]')].find(
      (text) => text.textContent === "Check the details, then press Allow again.",
    );
    expect(reminder).toBeDefined();
    const applied = () => JSON.parse(reminder!.dataset.modifiers!);
    expect(applied()).toContainEqual({ name: "opacity", args: [0] });
    expect(applied()).toContainEqual({ name: "accessibilityHidden", args: [true] });
    await act(async () => root.render(<AgentAuthorizationForm {...props} allowAgain />));
    expect(element.contains(reminder!)).toBe(true);
    expect(applied()).toContainEqual({ name: "opacity", args: [1] });
    expect(applied()).toContainEqual({ name: "accessibilityHidden", args: [false] });
  } finally {
    act(() => root.unmount());
  }
});
