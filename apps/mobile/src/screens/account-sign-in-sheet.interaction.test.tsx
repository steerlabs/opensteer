// @vitest-environment happy-dom
import type { AccountSignInFlow, AccountSignInState } from "@opensteer/client/host";
import * as Clipboard from "expo-clipboard";
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Linking } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TabId } from "@opensteer/core";
import {
  AccountSignInAside,
  AccountSignInSheet,
  AccountSignInStep,
} from "./account-sign-in-sheet.js";

/** Android's back, as a step registers it: the last one added answers first. */
const hardwareBack = vi.hoisted(() => ({
  handlers: new Set<() => boolean>(),
  press(): boolean {
    return [...this.handlers].reverse().some((handler) => handler());
  },
}));

vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn(async () => undefined) }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (input: { default?: unknown }) => input.default },
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  BackHandler: {
    addEventListener: (_event: string, handler: () => boolean) => {
      hardwareBack.handlers.add(handler);
      return { remove: () => hardwareBack.handlers.delete(handler) };
    },
  },
  Linking: { openURL: vi.fn(async () => undefined) },
  Pressable: ({
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
    children,
    onPress,
  }: {
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
    children?: ReactNode;
    onPress?: () => void;
  }) => (
    <button
      aria-checked={accessibilityState?.checked}
      aria-label={accessibilityLabel}
      onClick={onPress}
      role={accessibilityRole}
    >
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div data-scroll="">{children}</div>,
  StyleSheet: { create: <T,>(value: T) => value, hairlineWidth: 1 },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-svg", () => ({ default: () => null, Path: () => null }));
vi.mock("@react-navigation/native", () => ({
  // Focused for as long as it is mounted: a route sheet has nothing over it.
  useFocusEffect: (effect: () => (() => void) | undefined) => useEffect(effect, [effect]),
}));
vi.mock("../ui/screen.js", () => ({
  useListContentInsets: () => ({}),
  useReadingColumn: () => ({}),
}));
vi.mock("../ui/sheet-bar.js", () => import("../../test-support/sheet-bar-mock.js"));
vi.mock("../ui/sheet-scroll.js", () => import("../../test-support/sheet-scroll-mock.js"));
vi.mock("../ui/primitives.js", () => {
  const button = ({
    disabled,
    label,
    onPress,
  }: {
    disabled?: boolean;
    label: string;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  );
  return {
    AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    Field: (props: {
      label: string;
      input: {
        editable?: boolean;
        onChangeText: (value: string) => void;
        secureTextEntry?: boolean;
        value: string;
      };
      trailing?: ReactNode;
    }) => (
      <>
        <input
          aria-label={props.label}
          disabled={props.input.editable === false}
          onChange={(event) => props.input.onChangeText(event.currentTarget.value)}
          type={props.input.secureTextEntry ? "password" : "text"}
          value={props.input.value}
        />
        {props.trailing}
      </>
    ),
    Notice: ({ detail, title }: { detail: unknown; title: string }) => (
      <p>
        {title}: {typeof detail === "string" ? detail : JSON.stringify(detail)}
      </p>
    ),
    PrimaryButton: button,
    RowGroup: () => null,
    SecondaryButton: button,
    SectionLabel: () => null,
    monoFontFamily: "monospace",
  };
});
vi.mock("../ui/choice-menu.js", () => ({ ChoiceMenu: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/sheet.js", () => ({
  Sheet: ({ children, footer }: { children?: ReactNode; footer?: ReactNode }) => (
    <section>
      {children}
      {footer}
    </section>
  ),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function fakeFlow(initial: AccountSignInState, tabId: TabId | null = null) {
  let state = initial;
  const listeners = new Set<() => void>();
  const flow: AccountSignInFlow = {
    cancel: vi.fn(async () => undefined),
    chooseMethod: vi.fn(),
    getState: () => state,
    openHomeBrowser: vi.fn(async () => tabId),
    keepDuplicate: vi.fn(),
    removeDuplicate: vi.fn(async () => undefined),
    retry: vi.fn(),
    startLoopbackRelay: vi.fn(async () => false),
    submit: vi.fn(async () => undefined),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const move = (next: AccountSignInState) =>
    act(async () => {
      state = next;
      for (const listener of listeners) listener();
    });
  return { flow, move };
}

const signingIn = (error: string | null = null): AccountSignInState => ({
  error,
  harnessInstanceId: "account",
  homeBrowser: null,
  isLocalLoopback: false,
  kind: "signing-in",
  loopbackRelay: null,
  methodId: "device",
  methods: [
    { connectionSlot: "primary", kind: "device-code", label: "Sign in", methodId: "device" },
  ],
  session: {
    userCode: "ABCD-1234",
    view: {
      codeReplaced: false,
      inputKind: "code",
      kind: "pending",
      userCode: "ABCD-1234",
      verificationUrl: "https://example.test/device",
    },
  },
});

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.clearAllMocks();
  hardwareBack.handlers.clear();
});

async function render(
  flow: AccountSignInFlow,
  onDone = vi.fn(),
  onShowTab: ((tabId: TabId) => void) | null = null,
) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root!.render(
      <AccountSignInSheet
        choosing={null}
        flow={flow}
        onClose={vi.fn()}
        onDone={onDone}
        onShowTab={onShowTab}
        title="Sign in to Codex"
        whereLabel="Studio Mac"
      />,
    ),
  );
  return onDone;
}

const press = async (label: string) => {
  const target = [...document.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(label),
  );
  expect(target, label).toBeDefined();
  await act(async () => target!.click());
};

describe("the account sign-in sheet", () => {
  it("copies the code before opening the page, then waits and finishes", async () => {
    const { flow, move } = fakeFlow(signingIn());
    const onDone = await render(flow);
    expect(document.body.textContent).toContain("Enter this code on the page that opens.");

    await press("Copy code and open browser");

    expect(Clipboard.setStringAsync).toHaveBeenCalledWith("ABCD-1234");
    expect(Linking.openURL).toHaveBeenCalledWith("https://example.test/device");
    expect(vi.mocked(Clipboard.setStringAsync).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(Linking.openURL).mock.invocationCallOrder[0]!,
    );
    expect(document.body.textContent).toContain("Waiting for you to finish in your browser…");
    expect(document.body.textContent).toContain("Open browser again");
    expect(document.body.textContent).not.toContain("Copy code and open browser");

    await move({ harnessInstanceId: "account", kind: "finishing" });
    expect(document.body.textContent).toContain("Signed in. Finishing up…");

    const done = {
      accountLabel: "person@example.test",
      harnessInstanceId: "account",
      kind: "done",
    } as const;
    await move(done);
    expect(onDone).toHaveBeenCalledExactlyOnceWith(done);
  });

  it("says a failed copy, keeps the code on screen, and still opens the page", async () => {
    vi.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error("No clipboard"));
    const { flow } = fakeFlow(signingIn());
    await render(flow);

    await press("Copy code and open browser");

    expect(document.body.textContent).toContain(
      "Couldn’t copy. Select the code and copy it yourself.",
    );
    expect(document.body.textContent).toContain("ABCD-1234");
    expect(Linking.openURL).toHaveBeenCalled();
  });

  it("copies from a tap anywhere on the code, which can be selected only once copying failed", async () => {
    await render(fakeFlow(signingIn()).flow);
    const code = document.querySelector<HTMLElement>('[aria-label="One-time code ABCD-1234"]')!;
    await act(async () => code.click());
    expect(Clipboard.setStringAsync).toHaveBeenCalledExactlyOnceWith("ABCD-1234");
    expect(code.getAttribute("aria-label")).toBe("Copied");
    expect(Linking.openURL).not.toHaveBeenCalled();
  });

  it("clears a failed copy once copying works", async () => {
    vi.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false);
    const { flow } = fakeFlow(signingIn());
    await render(flow);
    await press("Copy");
    expect(document.body.textContent).toContain("Couldn’t copy.");
    await press("Copy");
    expect(document.body.textContent).not.toContain("Couldn’t copy.");
    expect(document.body.textContent).toContain("Copied");
  });

  it("offers no Try again for a refusal that would be the same again", async () => {
    const { flow } = fakeFlow({ kind: "failed", message: "Not allowed by Acme.", stands: true });
    await render(flow);
    expect(document.body.textContent).toContain("Not allowed by Acme.");
    expect(document.body.textContent).not.toContain("Try again");
  });

  it("offers Try again when the wait for a code fails, rather than waiting forever", async () => {
    const { flow, move } = fakeFlow(signingIn());
    await render(flow);
    await press("Copy code and open browser");

    await move(signingIn("The connection was lost."));

    expect(document.body.textContent).toContain("The connection was lost.");
    expect(document.body.textContent).not.toContain("Waiting for you to finish");
    await press("Try again");
    expect(flow.retry).toHaveBeenCalledOnce();
  });
});

describe("a sign-in in the browser", () => {
  const page = "https://claude.example.test/oauth/authorize?code=true";
  const browser = (error: string | null = null): AccountSignInState => ({
    error,
    harnessInstanceId: "account",
    homeBrowser: null,
    isLocalLoopback: false,
    kind: "signing-in",
    loopbackRelay: null,
    methodId: "subscription",
    methods: [
      {
        detail: "Use your Claude plan.",
        kind: "browser-code",
        label: "Claude account",
        methodId: "subscription",
      },
      {
        detail: "Pay for what you use.",
        kind: "browser-code",
        label: "Anthropic Console",
        methodId: "console",
      },
      { kind: "browser-code", label: "Enterprise SSO", methodId: "sso" },
      {
        inputLabel: "Anthropic API key",
        kind: "secret-input",
        label: "API key",
        methodId: "key",
      },
    ],
    session: {
      userCode: "",
      view: {
        codeReplaced: false,
        inputKind: "code",
        inputPrompt: "Paste code here if prompted",
        kind: "pending",
        userCode: "",
        verificationUrl: page,
      },
    },
  });
  const field = () =>
    document.querySelector<HTMLInputElement>('[aria-label="Paste code here if prompted"]');

  it("shows every way to sign in at once, says what the chosen one is for, and changes to another", async () => {
    const { flow } = fakeFlow(browser());
    await render(flow);
    const ways = [...document.querySelectorAll('[role="radio"]')];
    expect(ways.map((way) => way.getAttribute("aria-checked"))).toEqual([
      "true",
      "false",
      "false",
      "false",
    ]);
    expect(document.body.textContent).toContain("Use your Claude plan.");
    expect(document.body.textContent).not.toContain("Pay for what you use.");
    await press("Claude account");
    expect(flow.chooseMethod).not.toHaveBeenCalled();
    await press("Anthropic Console");
    expect(flow.chooseMethod).toHaveBeenCalledExactlyOnceWith("console");
  });

  it("offers no choice where there is only one way", async () => {
    await render(fakeFlow(signingIn()).flow);
    expect(document.querySelector('[role="radio"]')).toBeNull();
  });

  it("opens the page, then asks for the code it gives", async () => {
    const { flow } = fakeFlow(browser());
    await render(flow);
    expect(field()).toBeNull();
    await press("Open sign-in");
    expect(Linking.openURL).toHaveBeenCalledExactlyOnceWith(page);
    expect(field()).not.toBeNull();
    expect(document.body.textContent).toContain("Open again");
  });

  it("copies the link in one tap for another browser, then asks for the code without opening one here", async () => {
    const { flow } = fakeFlow(browser());
    await render(flow);
    await press("Copy sign-in link");
    expect(Clipboard.setStringAsync).toHaveBeenCalledExactlyOnceWith(page);
    expect(document.body.textContent).toContain("Link copied");
    expect(Linking.openURL).not.toHaveBeenCalled();
    expect(field()).not.toBeNull();
    // Opening it here is still on offer.
    expect(document.body.textContent).toContain("Open sign-in");
  });

  it("puts the link itself on screen when it can't be copied", async () => {
    vi.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false);
    await render(fakeFlow(browser()).flow);
    await press("Copy sign-in link");
    expect(document.body.textContent).toContain("Select the link and copy it yourself.");
    expect(document.body.textContent?.replace(/[\u2060\u200B]/gu, "")).toContain(page);
    await press("Copy sign-in link");
    expect(document.body.textContent).not.toContain("Select the link and copy it yourself.");
  });

  it("still takes the code when this phone's browser didn't open", async () => {
    vi.mocked(Linking.openURL).mockRejectedValueOnce(new Error("No browser"));
    await render(fakeFlow(browser()).flow);
    await press("Open sign-in");
    expect(document.body.textContent).toContain("Your browser didn’t open");
    expect(field()).not.toBeNull();
  });
});

describe("a sign-in that returns to the Home's computer", () => {
  const authorizationUrl =
    "https://accounts.example.test/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A51121%2Fcallback";
  const tabId = "tab_0192f4a1-1111-4000-8000-000000000001" as TabId;
  const returning = (
    error: string | null = null,
    shown: TabId | null = null,
  ): AccountSignInState => ({
    error: null,
    harnessInstanceId: "account",
    homeBrowser: { error, opening: false, tabId: shown, url: authorizationUrl },
    isLocalLoopback: false,
    kind: "signing-in",
    loopbackRelay: null,
    methodId: "google",
    methods: [{ kind: "browser-code", label: "Google", methodId: "google" }],
    session: {
      userCode: "",
      view: {
        codeReplaced: false,
        inputKind: "code",
        inputPrompt: "Paste the complete address from the browser after it redirects",
        kind: "pending",
        returnsToComputer: true,
        userCode: "",
        verificationUrl: authorizationUrl,
      },
    },
  });

  it("opens in the Home's browser and shows that tab, never on the phone", async () => {
    const onShowTab = vi.fn();
    const { flow } = fakeFlow(returning(), tabId);
    await render(flow, vi.fn(), onShowTab);
    expect(document.body.textContent).toContain("This sign-in finishes on Studio Mac");
    // One way in from the phone: that computer's browser, through the viewer.
    expect(document.body.textContent).not.toContain("Open on this device");
    await press("Open in Studio Mac’s browser");
    expect(flow.openHomeBrowser).toHaveBeenCalledOnce();
    expect(onShowTab).toHaveBeenCalledWith(tabId);
    expect(Linking.openURL).not.toHaveBeenCalled();
  });

  it("says why the Home's browser refused, and can still open on the phone", async () => {
    const { flow } = fakeFlow(returning("The computer this AI engine runs on has no browser."));
    await render(flow, vi.fn(), vi.fn());
    expect(document.body.textContent).toContain("has no browser");
    await press("Open on this device");
    await press("Open sign-in");
    expect(Linking.openURL).toHaveBeenCalledWith(authorizationUrl);
  });

  it("keeps the sign-in going from the screen underneath, then finishes or hands back", async () => {
    const { flow, move } = fakeFlow(returning(null, tabId));
    const onDone = vi.fn();
    const onReturn = vi.fn();
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root!.render(
        <AccountSignInAside
          flow={flow}
          onCancel={vi.fn()}
          onDone={onDone}
          onReturn={onReturn}
          title="Sign in to Antigravity"
        />,
      ),
    );
    expect(document.body.textContent).toContain("finish signing in in the browser tab");
    const done = {
      accountLabel: "person@example.test",
      harnessInstanceId: "account",
      kind: "done",
    } as const;
    await move(done);
    expect(onDone).toHaveBeenCalledExactlyOnceWith(done);
    expect(onReturn).not.toHaveBeenCalled();
  });
});

/*
 * Signing in from a route sheet: nothing is presented over a sheet, so the sign-in is a step of
 * it. What can go wrong: a second sheet opens over it; the step has two ways out, or none back to
 * where it was; Android's back closes the whole sheet; the step loses a guard the sheet had.
 */
describe("the account sign-in as a step of a route sheet", () => {
  const secretInput: AccountSignInState = {
    error: null,
    harnessInstanceId: "account",
    homeBrowser: null,
    isLocalLoopback: false,
    kind: "signing-in",
    loopbackRelay: null,
    methodId: "key",
    methods: [
      {
        connectionSlot: "primary",
        inputLabel: "API key",
        kind: "secret-input",
        label: "API key",
        methodId: "key",
      },
    ],
    session: {
      userCode: "",
      view: {
        codeReplaced: false,
        inputKind: "secret",
        kind: "pending",
        userCode: "",
      },
    },
  } as AccountSignInState;

  async function step(flow: AccountSignInFlow) {
    const ways = { onClose: vi.fn(), onCloseSheet: vi.fn(), onDone: vi.fn() };
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root!.render(
        <AccountSignInStep
          choosing={null}
          flow={flow}
          onClose={ways.onClose}
          onCloseSheet={ways.onCloseSheet}
          onDone={ways.onDone}
          title="Sign in to Codex"
          whereLabel="Studio Mac"
        />,
      ),
    );
    return ways;
  }
  const bar = () => document.querySelector('[data-testid="sheet-bar"]')!;

  it("draws the sign-in under the sheet's one bar, never in a sheet of its own", async () => {
    const { flow } = fakeFlow(signingIn());
    await step(flow);
    expect(document.querySelector("section")).toBeNull();
    expect(document.querySelectorAll('[data-testid="sheet-bar"]')).toHaveLength(1);
    expect(bar().querySelector("h1")?.textContent).toBe("Sign in to Codex");
    expect(bar().querySelector('[aria-label="Back"]')).not.toBeNull();
    expect(document.querySelectorAll('[aria-label="Close"]')).toHaveLength(1);
    // The bar is the list's first child, and what the step asks and commits follow it there.
    const list = document.querySelector("[data-scroll]")!;
    expect(list.firstElementChild).toBe(bar());
    expect(list.textContent).toContain("Enter this code on the page that opens.");
    expect(list.textContent).toContain("Copy code and open browser");
  });

  it("leaves the sign-in with Back or Android's back, and closes the sheet with Close", async () => {
    const { flow } = fakeFlow(signingIn());
    const ways = await step(flow);
    await act(async () => bar().querySelector<HTMLElement>('[aria-label="Back"]')!.click());
    expect(ways.onClose).toHaveBeenCalledOnce();
    await act(async () => {
      expect(hardwareBack.press()).toBe(true);
    });
    expect(ways.onClose).toHaveBeenCalledTimes(2);
    expect(ways.onCloseSheet).not.toHaveBeenCalled();
    await act(async () => bar().querySelector<HTMLElement>('[aria-label="Close"]')!.click());
    expect(ways.onCloseSheet).toHaveBeenCalledOnce();
    expect(ways.onClose).toHaveBeenCalledTimes(2);
    await act(async () => root!.unmount());
    root = undefined;
    expect(hardwareBack.handlers.size).toBe(0);
  });

  it("keeps a key's Save held until there is a key, sends it once, and finishes", async () => {
    const { flow, move } = fakeFlow(secretInput);
    const ways = await step(flow);
    const save = () =>
      [...document.querySelectorAll("button")].find((each) => each.textContent === "Save")!;
    expect(save().disabled).toBe(true);
    const field = document.querySelector<HTMLInputElement>('[aria-label="API key"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "sk-test",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(save().disabled).toBe(false);
    await act(async () => save().click());
    expect(flow.submit).toHaveBeenCalledExactlyOnceWith("sk-test");
    const done = { accountLabel: "Codex key", harnessInstanceId: "account", kind: "done" } as const;
    await move(done);
    expect(ways.onDone).toHaveBeenCalledExactlyOnceWith(done);
  });

  it("hides a key until it is asked to show it, and says why one was refused", async () => {
    const { flow, move } = fakeFlow(secretInput);
    await step(flow);
    const field = () => document.querySelector<HTMLInputElement>('[aria-label="API key"]')!;
    expect(field().type).toBe("password");
    await press("Show");
    expect(field().type).toBe("text");
    await press("Hide");
    expect(field().type).toBe("password");
    await move({ ...secretInput, error: "That key was refused." } as AccountSignInState);
    expect(document.body.textContent).toContain("That key was refused.");
    expect(field()).not.toBeNull();
  });

  it("ends as the sheet does when the flow is cancelled", async () => {
    const { flow, move } = fakeFlow(signingIn());
    const ways = await step(flow);
    await move({ kind: "cancelled" });
    expect(ways.onClose).toHaveBeenCalledOnce();
    expect(ways.onCloseSheet).not.toHaveBeenCalled();
  });
});
