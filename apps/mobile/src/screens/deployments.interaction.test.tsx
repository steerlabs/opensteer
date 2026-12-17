// @vitest-environment happy-dom

import {
  ClientOperationError,
  type AccountDeploymentDirectoryUnavailable,
} from "@opensteer/client/connections";
import { DeploymentIdSchema } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeploymentRow } from "../client/deployment-rows.js";
import { accountBrowser } from "../platform/account-browser.js";
import type { WelcomeScreenMode } from "./welcome-model.js";

const appStateListeners = new Set<(state: string) => void>();

const state = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const navigate = vi.fn();
  const setOptions = vi.fn();
  const openDeployment = vi.fn(async (deploymentId: string) => {
    snapshot = {
      ...snapshot,
      selection: { ...snapshot.selection, deploymentId },
    };
    for (const listener of listeners) listener();
  });
  const refreshDirectory = vi.fn(async () => undefined);
  const signInAccount = vi.fn(async (_options?: unknown) => undefined);
  const signOutAccount = vi.fn(async () => undefined);
  const clearAccountSavedViews = vi.fn(async () => undefined);
  const resetToDeployment = vi.fn();

  let snapshot: {
    account: {
      account: {
        available: boolean;
        detail: string | null;
        identity: {
          email?: string;
          issuer: string;
          signInProvider?: "apple" | "google";
          subject: string;
        } | null;
        status: "signed-in" | "signed-out";
      };
    };
    directory: {
      detail: string | null;
      status: "idle" | "refreshing" | "ready" | "error";
      unavailable: readonly AccountDeploymentDirectoryUnavailable[];
    };
    rows: readonly DeploymentRow[];
    selection: {
      deploymentId: string | null;
      hostClient: null;
      session: null;
      status: "ready";
    };
    signInHint?: "apple" | "google" | null;
  } = {
    account: {
      account: { available: true, detail: null, identity: null, status: "signed-out" },
    },
    directory: { detail: null, status: "idle", unavailable: [] },
    rows: [],
    selection: { deploymentId: null, hostClient: null, session: null, status: "ready" },
    signInHint: null,
  };

  const client = {
    clearAccountSavedViews,
    cloudComputers: null,
    getSnapshot: () => snapshot,
    openDeployment,
    portalOrigin: "https://portal.example.com",
    signInRequired: true,
    readAttention: vi.fn(async () => null),
    refreshDirectory,
    remove: vi.fn(async () => undefined),
    signInAccount,
    signOut: vi.fn(async () => undefined),
    signOutAccount,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    client,
    getSnapshot: () => snapshot,
    navigate,
    openDeployment,
    refreshDirectory,
    resetToDeployment,
    setOptions,
    setSnapshot: (next: typeof snapshot) => {
      snapshot = next;
      for (const listener of listeners) listener();
    },
    signInAccount,
    signOutAccount,
  };
});

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    canGoBack: () => false,
    getState: () => ({ index: 0, routes: [{ name: "Deployments" }] }),
    isFocused: () => true,
    navigate: state.navigate,
    setOptions: state.setOptions,
  }),
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn(async () => undefined) },
  Alert: { alert: vi.fn() },
  AppState: {
    addEventListener: (_event: string, listener: (next: string) => void) => {
      appStateListeners.add(listener);
      return {
        remove: () => {
          appStateListeners.delete(listener);
        },
      };
    },
  },
  Platform: { OS: "ios", select: <T,>(spec: { ios?: T; default?: T }) => spec.ios ?? spec.default },
  Pressable: ({
    accessibilityLabel,
    children,
    onPress,
  }: {
    accessibilityLabel?: string;
    children?: ReactNode;
    onPress?: () => void;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress} type="button">
      {children}
    </button>
  ),
  RefreshControl: () => null,
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  useWindowDimensions: () => ({ fontScale: 1, height: 844, scale: 3, width: 390 }),
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@opensteer/client/react", () => ({
  useHostSelector: () => ({ homeName: null, needsYou: 0, unread: false }),
}));
vi.mock("../iphone-apps/context.js", () => ({
  useIphoneApps: () => null,
  useIphoneAppsState: () => ({ snapshot: { enrollment: null } }),
}));
vi.mock("../navigation-ref.js", () => ({
  resetToDeployment: (...args: unknown[]) => state.resetToDeployment(...args),
  resetToDeployments: vi.fn(),
}));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => state.client,
  useMobileState: () => state.getSnapshot(),
  useSelectedHostClient: () => null,
}));
vi.mock("../ui/notifications-context.js", () => ({
  useOptionalMobileNotifications: () => null,
}));
vi.mock("../ui/action-line.js", () => ({ ActionLine: () => null }));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Notice: ({ text }: { text: string }) => <div>{text}</div>,
  RowGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StatusDot: () => null,
}));
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useListContentInsets: () => ({}),
  useReadingColumn: () => ({}),
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("./deployment-menu.js", () => ({ DeploymentMenu: () => null }));
vi.mock("./cloud-computer-ids.js", () => ({ useCloudComputerIds: () => new Set() }));
vi.mock("../threads/task-row.js", () => ({ UnreadDot: () => null }));
vi.mock("./welcome.js", () => ({
  Welcome: (props: {
    readonly failure: string | null;
    readonly mode: WelcomeScreenMode;
    readonly onAccount: (provider?: "apple" | "google") => void;
    readonly onCancelSignIn?: () => void;
    readonly onCantWake?: () => void;
    readonly onCloudComputer?: () => void;
    readonly onRefresh?: () => void;
    readonly onSignOut?: () => void;
    readonly onSwitchSignIn?: (provider: "apple" | "google") => void;
    readonly signInBrowser?: "open" | "returned" | null;
    readonly signInHint?: "apple" | "google" | null;
    readonly signedInAs?: string | null;
    readonly signingIn: boolean;
    readonly signingInWith?: "apple" | "google" | null;
    readonly unavailable?: readonly AccountDeploymentDirectoryUnavailable[];
  }) => (
    <div
      data-browser={props.signInBrowser ?? undefined}
      data-mode={props.mode}
      data-signing-in={props.signingIn ? "true" : undefined}
      data-signing-in-with={props.signingInWith ?? undefined}
    >
      {props.signedInAs ? <span data-email>{props.signedInAs}</span> : null}
      {props.failure ? <span data-failure>{props.failure}</span> : null}
      {props.unavailable?.map((entry) => (
        <span data-unavailable={entry.deploymentId} key={entry.deploymentId}>
          {entry.name}
        </span>
      ))}
      <button onClick={() => props.onAccount()} type="button">
        Sign in
      </button>
      <button onClick={() => props.onAccount("google")} type="button">
        Continue with Google
      </button>
      {props.onCancelSignIn ? (
        <button onClick={props.onCancelSignIn} type="button">
          Cancel
        </button>
      ) : null}
      {props.onCantWake ? (
        <button onClick={props.onCantWake} type="button">
          Can't wake it?
        </button>
      ) : null}
      {props.onSwitchSignIn && props.signInHint ? (
        <button onClick={() => props.onSwitchSignIn!(props.signInHint!)} type="button">
          {`Sign in with ${props.signInHint} instead`}
        </button>
      ) : null}
      {props.onRefresh ? (
        <button onClick={props.onRefresh} type="button">
          Refresh
        </button>
      ) : null}
      {props.onSignOut ? (
        <button onClick={props.onSignOut} type="button">
          Sign out
        </button>
      ) : null}
    </div>
  ),
}));

import { DeploymentsScreen } from "./deployments.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const dep1 = DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000001");
const dep2 = DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000002");

function row(deploymentId: typeof dep1, name: string): DeploymentRow {
  return {
    accountManaged: true,
    deploymentId,
    kindLabel: "Computer",
    name,
    origin: "https://host.example.com",
    signIn: null,
    status: "signed-in",
    verification: null,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
  appStateListeners.clear();
  state.navigate.mockReset();
  state.setOptions.mockReset();
  state.openDeployment.mockReset();
  state.refreshDirectory.mockReset();
  state.signInAccount.mockReset();
  state.signOutAccount.mockReset();
  state.resetToDeployment.mockReset();
});

async function renderScreen() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<DeploymentsScreen />);
  });
  return {
    rerender: async () => {
      await act(async () => {
        root!.render(<DeploymentsScreen />);
      });
    },
  };
}

describe("DeploymentsScreen", () => {
  it("shows one-line cancellation and failure feedback on Welcome", async () => {
    state.setSnapshot({
      account: {
        account: { available: true, detail: null, identity: null, status: "signed-out" },
      },
      directory: { detail: null, status: "idle", unavailable: [] },
      rows: [],
      selection: { deploymentId: null, hostClient: null, session: null, status: "ready" },
    });
    state.signInAccount.mockRejectedValueOnce(
      new ClientOperationError("Sign-in was cancelled.", "blocked", {
        code: "cancelled",
        kind: "cancelled",
        provenance: "local",
        reason: "cancelled",
        retryable: false,
      }),
    );

    await renderScreen();
    expect(container!.querySelector("[data-mode]")?.getAttribute("data-mode")).toBe("signed-out");

    const signInButton = [...container!.querySelectorAll("button")].find(
      (b) => b.textContent === "Sign in",
    )!;
    await act(async () => {
      signInButton.click();
    });
    expect(container!.querySelector("[data-failure]")?.textContent).toBe("Sign-in was cancelled.");

    state.signInAccount.mockRejectedValueOnce(new Error("The account service did not answer."));
    await act(async () => {
      signInButton.click();
    });
    expect(container!.querySelector("[data-failure]")?.textContent).toBe(
      "Couldn't sign in to your Opensteer account.",
    );
  });

  it("re-checks on foreground when empty and opens as soon as Opensteer appears", async () => {
    state.setSnapshot({
      account: {
        account: {
          available: true,
          detail: null,
          identity: {
            email: "tim@example.com",
            issuer: "https://accounts.example.com",
            subject: "acct_1",
          },
          status: "signed-in",
        },
      },
      directory: { detail: null, status: "ready", unavailable: [] },
      rows: [],
      selection: { deploymentId: null, hostClient: null, session: null, status: "ready" },
    });

    const { rerender } = await renderScreen();
    expect(container!.querySelector("[data-mode]")?.getAttribute("data-mode")).toBe("empty");
    expect(container!.querySelector("[data-email]")?.textContent).toBe("tim@example.com");

    await act(async () => {
      for (const listener of appStateListeners) listener("active");
    });
    expect(state.refreshDirectory).toHaveBeenCalledTimes(1);

    // Opensteer now appears in the directory: transitions to "opening" and opens automatically.
    state.setSnapshot({
      ...state.getSnapshot(),
      rows: [row(dep1, "Tim's MacBook Pro")],
    });
    await rerender();

    expect(container!.querySelector("[data-mode]")?.getAttribute("data-mode")).toBe("opening");
    expect(state.openDeployment).toHaveBeenCalledWith(dep1);
    expect(state.resetToDeployment).toHaveBeenCalledWith(dep1);
  });

  it("welcomes a signed-out phone that still holds a saved entry, opening nothing", async () => {
    state.setSnapshot({
      account: {
        account: { available: true, detail: null, identity: null, status: "signed-out" },
      },
      directory: { detail: null, status: "idle", unavailable: [] },
      rows: [{ ...row(dep1, "Old Mac"), accountManaged: false }],
      selection: { deploymentId: null, hostClient: null, session: null, status: "ready" },
    });

    await renderScreen();

    expect(container!.querySelector("[data-mode]")?.getAttribute("data-mode")).toBe("signed-out");
    expect(state.openDeployment).not.toHaveBeenCalled();
  });

  it("shows why opening failed with one Try again that opens it again", async () => {
    state.setSnapshot({
      account: {
        account: {
          available: true,
          detail: null,
          identity: {
            email: "tim@example.com",
            issuer: "https://accounts.example.com",
            subject: "acct_1",
          },
          status: "signed-in",
        },
      },
      directory: { detail: null, status: "ready", unavailable: [] },
      rows: [row(dep1, "Tim's MacBook Pro")],
      selection: { deploymentId: null, hostClient: null, session: null, status: "ready" },
    });
    state.openDeployment.mockRejectedValueOnce(new Error("The selection could not be saved."));

    await renderScreen();

    expect(container!.querySelector("[data-mode]")?.getAttribute("data-mode")).toBe("opening");
    expect(container!.querySelector("[data-failure]")?.textContent).toBe(
      "Couldn't open Tim's MacBook Pro.",
    );
    expect(state.openDeployment).toHaveBeenCalledTimes(1);

    const tryAgain = [...container!.querySelectorAll("button")].find(
      (b) => b.textContent === "Refresh",
    )!;
    await act(async () => {
      tryAgain.click();
    });

    expect(state.openDeployment).toHaveBeenCalledTimes(2);
    expect(container!.querySelector("[data-failure]")).toBeNull();
    expect(state.resetToDeployment).toHaveBeenCalledWith(dep1);
  });

  it("renders the unreachable main computer state naming the computer", async () => {
    state.setSnapshot({
      account: {
        account: {
          available: true,
          detail: null,
          identity: {
            email: "tim@example.com",
            issuer: "https://accounts.example.com",
            subject: "acct_1",
          },
          status: "signed-in",
        },
      },
      directory: {
        detail: null,
        status: "ready",
        unavailable: [
          {
            deploymentId: dep1,
            name: "Tim's MacBook Pro",
            reason: "host-unavailable",
            kind: "computer",
          },
        ],
      },
      rows: [],
      selection: { deploymentId: null, hostClient: null, session: null, status: "ready" },
    });

    await renderScreen();
    expect(container!.querySelector("[data-mode]")?.getAttribute("data-mode")).toBe("unreachable");
    expect(container!.querySelector(`[data-unavailable="${dep1}"]`)?.textContent).toBe(
      "Tim's MacBook Pro",
    );
  });

  it("shows the plain chooser naming each computer when more than one entry exists", async () => {
    state.setSnapshot({
      account: {
        account: {
          available: true,
          detail: null,
          identity: {
            email: "tim@example.com",
            issuer: "https://accounts.example.com",
            subject: "acct_1",
          },
          status: "signed-in",
        },
      },
      directory: { detail: null, status: "ready", unavailable: [] },
      rows: [row(dep1, "Tim's MacBook Pro"), row(dep2, "Studio Mac")],
      selection: { deploymentId: null, hostClient: null, session: null, status: "ready" },
    });

    await renderScreen();
    expect(container!.querySelector("[data-mode]")).toBeNull();
    expect(container!.textContent).toContain("Tim's MacBook Pro");
    expect(container!.textContent).toContain("Studio Mac");
    expect(state.openDeployment).not.toHaveBeenCalled();
  });

  it("signs out and restarts sign-in with the hinted provider when switching from the empty state", async () => {
    state.signOutAccount.mockClear();
    state.signInAccount.mockClear();
    state.setSnapshot({
      account: {
        account: {
          available: true,
          detail: null,
          identity: {
            email: "tim@example.com",
            issuer: "https://accounts.example.com",
            signInProvider: "google",
            subject: "acct_1",
          },
          status: "signed-in",
        },
      },
      directory: { detail: null, status: "ready", unavailable: [] },
      rows: [],
      selection: { deploymentId: null, hostClient: null, session: null, status: "ready" },
      signInHint: "apple",
    });

    await renderScreen();
    const switchButton = [...container!.querySelectorAll("button")].find(
      (button) => button.textContent === "Sign in with apple instead",
    );
    expect(switchButton).toBeDefined();
    await act(async () => {
      switchButton!.click();
    });
    expect(state.signOutAccount).toHaveBeenCalledOnce();
    // The person chose that provider: the account's page goes straight on to it.
    expect(state.signInAccount).toHaveBeenCalledWith({ provider: "apple" });
  });

  it("signs in with the provider the person chose, and says so while the browser is open", async () => {
    state.setSnapshot({
      account: {
        account: { available: true, detail: null, identity: null, status: "signed-out" },
      },
      directory: { detail: null, status: "idle", unavailable: [] },
      rows: [],
      selection: { deploymentId: null, hostClient: null, session: null, status: "ready" },
    });
    let finish: () => void = () => {};
    state.signInAccount.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finish = () => resolve(undefined);
        }),
    );
    await renderScreen();
    const welcome = () => container!.querySelector("[data-mode]")!;
    expect(welcome().hasAttribute("data-signing-in")).toBe(false);
    await act(async () => buttonNamed("Continue with Google")!.click());
    expect(state.signInAccount).toHaveBeenCalledWith({ provider: "google" });
    expect(welcome().getAttribute("data-signing-in")).toBe("true");
    expect(welcome().getAttribute("data-signing-in-with")).toBe("google");

    // The browser is open over the app; Android can't close it from here.
    await act(async () => accountBrowser.opened(null));
    expect(welcome().getAttribute("data-browser")).toBe("open");
    expect(buttonNamed("Cancel")).toBeUndefined();
    await act(async () => accountBrowser.returned());
    expect(welcome().getAttribute("data-browser")).toBe("returned");
    await act(async () => {
      accountBrowser.closed();
      finish();
    });
    expect(welcome().hasAttribute("data-signing-in")).toBe(false);

    // Other ways to sign in: no provider, so the page shows every choice.
    await act(async () => buttonNamed("Sign in")!.click());
    expect(state.signInAccount).toHaveBeenLastCalledWith(undefined);
  });

  it("closes iOS's browser on Cancel, without calling the person's own choice a failure", async () => {
    state.setSnapshot({
      account: {
        account: { available: true, detail: null, identity: null, status: "signed-out" },
      },
      directory: { detail: null, status: "idle", unavailable: [] },
      rows: [],
      selection: { deploymentId: null, hostClient: null, session: null, status: "ready" },
    });
    let refuse: (error: unknown) => void = () => {};
    state.signInAccount.mockImplementationOnce(
      () =>
        new Promise<undefined>((_resolve, reject) => {
          refuse = reject;
        }),
    );
    const dismiss = vi.fn(() => {
      accountBrowser.closed();
      refuse(
        new ClientOperationError("Sign-in was cancelled.", "blocked", {
          code: "cancelled",
          kind: "cancelled",
          provenance: "local",
          reason: "cancelled",
          retryable: false,
        }),
      );
    });
    await renderScreen();
    await act(async () => buttonNamed("Continue with Google")!.click());
    await act(async () => accountBrowser.opened(dismiss));
    await act(async () => buttonNamed("Cancel")!.click());
    expect(dismiss).toHaveBeenCalledOnce();
    expect(container!.querySelector("[data-failure]")).toBeNull();
    expect(container!.querySelector("[data-mode]")!.hasAttribute("data-signing-in")).toBe(false);
  });

  it("asks before signing out beside an asleep computer, and opens Can't wake it?", async () => {
    state.setSnapshot({
      account: {
        account: {
          available: true,
          detail: null,
          identity: {
            email: "tim@example.com",
            issuer: "https://accounts.example.com",
            subject: "acct_1",
          },
          status: "signed-in",
        },
      },
      directory: {
        detail: null,
        status: "ready",
        unavailable: [
          {
            deploymentId: dep1,
            kind: "computer",
            name: "Tim's MacBook Pro",
            reason: "host-unavailable",
          },
        ],
      },
      rows: [],
      selection: { deploymentId: null, hostClient: null, session: null, status: "ready" },
    });
    await renderScreen();
    await act(async () => buttonNamed("Can't wake it?")!.click());
    expect(state.navigate).toHaveBeenCalledWith("AsleepTips", { name: "Tim's MacBook Pro" });

    const { Alert } = await import("react-native");
    vi.mocked(Alert.alert).mockClear();
    await act(async () => buttonNamed("Sign out")!.click());
    expect(state.signOutAccount).not.toHaveBeenCalled();
    const [title, detail, buttons] = vi.mocked(Alert.alert).mock.calls.at(-1)!;
    expect(title).toBe("Sign out of Opensteer on this iPhone?");
    expect(detail).toBe(
      "This iPhone is removed from your devices, unless screen control is set up on it. Your agents keep running on Tim's MacBook Pro.",
    );
    expect(buttons?.map((button) => button.text)).toEqual(["Cancel", "Sign out"]);
    await act(async () => buttons!.find((button) => button.text === "Sign out")!.onPress!());
    expect(state.signOutAccount).toHaveBeenCalledOnce();
  });
});

function buttonNamed(text: string): HTMLButtonElement | undefined {
  return [...container!.querySelectorAll("button")].find((button) => button.textContent === text);
}
