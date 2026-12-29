// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AgentAuthorizationFormProps } from "./agent-authorization-form.types.js";

vi.mock("@expo/ui/jetpack-compose", async () => {
  const { compose } = await import("../../test-support/jetpack-compose-mock.js");
  return {
    ...compose,
    // As the shared mock, saying which keyboard the field asks for.
    OutlinedTextField: Object.assign(
      ({
        value,
        onValueChange,
        keyboardOptions,
        enabled,
        children,
      }: {
        children?: ReactNode;
        value?: { value: string };
        onValueChange?: (value: string) => void;
        keyboardOptions?: { keyboardType?: string };
        enabled?: boolean;
      }) => (
        <div data-field>
          {children}
          <textarea
            data-keyboard={keyboardOptions?.keyboardType ?? "text"}
            disabled={enabled === false}
            onChange={(event) => onValueChange?.(event.currentTarget.value)}
            value={value?.value}
          />
        </div>
      ),
      { Label: ({ children }: { children?: ReactNode }) => <label>{children}</label> },
    ),
  };
});
const alpha = vi.hoisted(() => vi.fn((value: number) => ({ kind: "alpha", value })));
vi.mock("@expo/ui/jetpack-compose/modifiers", async () => ({
  ...(await import("../../test-support/jetpack-compose-mock.js")).composeModifiers,
  alpha,
}));
vi.mock("../theme.js", () => ({ color: new Proxy({}, { get: () => "#000000" }) }));
vi.mock("./external-agent-mark.js", () => ({ ExternalAgentMark: () => null }));
vi.mock("./native-settings-page.android.js", () => ({
  NativeSettingsSections: () => <div data-access />,
}));
vi.mock("./settings-page-layout.android.js", () => ({
  SettingsPageLayout: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("expo-symbols", () => ({ SymbolView: () => null }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 24 }) }));
vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
  scheduleOnUI: (fn: () => void) => fn(),
}));
vi.mock("../ui/stacked-layout.js", () => ({ useStackedLayout: () => false }));
vi.mock("../ui/integration-icon.js", () => ({ RowMarkIcon: () => null }));
vi.mock("react-native", () => ({
  useWindowDimensions: () => ({ fontScale: 1, height: 640, scale: 2, width: 320 }),
}));

const { AgentAuthorizationForm } = await import("./agent-authorization-form.android.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function ready(code: string): Extract<AgentAuthorizationFormProps, { kind: "ready" }> {
  return {
    kind: "ready",
    title: "An agent wants in.",
    mark: null,
    destination: "Access goes to grok.com. Anyone who runs that service gets it.",
    who: {
      heading: "It calls itself: “Grok”",
      origins: [],
      verified: false,
      warning: "Opensteer couldn’t verify this name. Only allow this if you started it yourself.",
    },
    sameAgent: "2 sign-ins for “Grok” are waiting. Enter the code shown where you started.",
    code: {
      value: code,
      prompt: "Enter the code shown where you started connecting “Grok”.",
      error: null,
      onChange: vi.fn(),
    },
    sections: [],
    label: "Grok",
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

it("asks for the code on the digits keyboard, warns about two sign-ins, and allows only six digits", async () => {
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    const props = ready("48291");
    await act(async () => root.render(<AgentAuthorizationForm {...props} />));
    const field = [...element.querySelectorAll("textarea")].find(
      (candidate) =>
        candidate.closest("[data-field]")?.querySelector("label")?.textContent === "6-digit code",
    )!;
    expect(
      field.compareDocumentPosition(element.querySelector("[data-access]")!) &
        Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
    expect(field.dataset.keyboard).toBe("number");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field,
        "482 913",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Kept as its six digits at the field, before the caller sees it.
    expect(props.code.onChange).toHaveBeenCalledWith("482913");
    expect(element.textContent).not.toContain("Only enter a code");
    expect(element.textContent).toContain(
      "2 sign-ins for “Grok” are waiting. Enter the code shown where you started.",
    );
    expect(element.textContent).toContain(
      "Opensteer couldn’t verify this name. Only allow this if you started it yourself.",
    );
    const allow = () =>
      [...element.querySelectorAll("button")].find((button) => button.textContent === "Allow")!;
    expect(allow().disabled).toBe(true);
    await act(async () =>
      root.render(<AgentAuthorizationForm {...ready("482913")} selectionInvalid />),
    );
    expect(allow().disabled).toBe(true);
    await act(async () => root.render(<AgentAuthorizationForm {...ready("482913")} />));
    expect(allow().disabled).toBe(false);
  } finally {
    act(() => root.unmount());
  }
});

it("keeps room beside Allow while the reminder is transparent", async () => {
  const element = document.createElement("div");
  const root = createRoot(element);
  const props = ready("482913");
  try {
    await act(async () => root.render(<AgentAuthorizationForm {...props} />));
    const reminder = [...element.querySelectorAll("span")].find(
      (text) => text.textContent === "Check the details, then press Allow again.",
    );
    expect(reminder).toBeDefined();
    expect(alpha).toHaveBeenLastCalledWith(0);
    await act(async () => root.render(<AgentAuthorizationForm {...props} allowAgain />));
    expect(element.contains(reminder!)).toBe(true);
    expect(alpha).toHaveBeenLastCalledWith(1);
  } finally {
    act(() => root.unmount());
  }
});
