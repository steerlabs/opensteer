// @vitest-environment happy-dom
import type { AccountDeploymentDirectoryUnavailable } from "@opensteer/client/connections";
import { DeploymentIdSchema } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { Welcome } from "./welcome.js";
import type { WelcomeScreenMode } from "./welcome-model.js";
import { addressWords } from "../ui/address-words.js";

const share = vi.hoisted(() => vi.fn().mockResolvedValue({ action: "sharedAction" }));
const refreshCallbacks = vi.hoisted(() => ({ onRefresh: null as (() => void) | null }));

vi.mock("react-native", () => ({
  Platform: { select: (input: { default?: unknown }) => input.default },
  Share: { share },
  StyleSheet: { create: <T,>(value: T) => value },
  ActivityIndicator: () => <span data-spinner>Loading</span>,
  RefreshControl: (props: { onRefresh?: () => void }) => {
    refreshCallbacks.onRefresh = props.onRefresh ?? null;
    return <span data-refresh-control />;
  },
  ScrollView: ({
    children,
    refreshControl,
  }: {
    children?: ReactNode;
    refreshControl?: ReactNode;
  }) => (
    <div>
      {refreshControl}
      {children}
    </div>
  ),
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@react-navigation/elements", () => ({ useHeaderHeight: () => 0 }));
vi.mock("../ui/agent-orb.js", () => ({
  AgentOrb: () => <span data-opensteer-mark />,
}));
vi.mock("../ui/primitives.js", () => ({
  DisplayTitle: ({ children }: { children?: ReactNode }) => <h1>{children}</h1>,
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  PrimaryButton: ({
    busy,
    disabled,
    label,
    onPress,
  }: {
    busy?: boolean;
    disabled?: boolean;
    label: string;
    onPress: () => void;
  }) => (
    <button disabled={disabled === true || busy === true} onClick={onPress}>
      {label}
    </button>
  ),
  SecondaryButton: ({
    disabled,
    label,
    onPress,
  }: {
    disabled?: boolean;
    label: string;
    onPress: () => void;
  }) => (
    <button disabled={disabled === true} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
  useReadingColumn: () => ({}),
}));

const signedOut = {
  available: true,
  detail: null,
  identity: null,
  origin: "https://accounts.example.com",
  status: "signed-out" as const,
};

describe("Welcome and root states", () => {
  const container = document.createElement("div");
  const signIn = vi.fn();
  const cloudComputer = vi.fn();
  const signOut = vi.fn();
  const switchSignIn = vi.fn();
  const refresh = vi.fn();

  const render = (props: {
    readonly account?:
      | typeof signedOut
      | (Omit<typeof signedOut, "available" | "detail"> & {
          readonly available: false;
          readonly detail: string;
        })
      | {
          readonly available: true;
          readonly detail: null;
          readonly identity: {
            readonly email?: string;
            readonly issuer: string;
            readonly signInProvider?: "apple" | "google";
            readonly subject: string;
          };
          readonly status: "signed-in";
        };
    readonly failure?: string | null;
    readonly mode: WelcomeScreenMode;
    /** Whether the phone offers a Cloud Computer, which `deployments.tsx` decides. */
    readonly offersCloudComputer?: boolean;
    readonly portalOrigin: string | null;
    readonly signInHint?: "apple" | "google" | null;
    readonly signedInAs?: string | null;
    readonly signingIn?: boolean;
    readonly unavailable?: readonly AccountDeploymentDirectoryUnavailable[];
  }) => (
    <Welcome
      account={props.account ?? signedOut}
      failure={props.failure ?? null}
      mode={props.mode}
      onAccount={signIn}
      {...(props.offersCloudComputer === false ? {} : { onCloudComputer: cloudComputer })}
      onRefresh={refresh}
      onSignOut={signOut}
      onSwitchSignIn={switchSignIn}
      portalOrigin={props.portalOrigin}
      signInHint={props.signInHint ?? null}
      signedInAs={props.signedInAs ?? null}
      signingIn={props.signingIn ?? false}
      {...(props.unavailable ? { unavailable: props.unavailable } : {})}
    />
  );

  const buttons = () => [...container.querySelectorAll("button")];
  const button = (text: string) => buttons().find((item) => item.textContent?.startsWith(text));
  const click = async (text: string) => {
    expect(button(text), `Missing ${text}`).toBeDefined();
    await act(async () => button(text)!.click());
  };

  it("shows Opensteer mark, Welcome to Opensteer, and only one Sign in button when signed out", async () => {
    const root = createRoot(container);
    signIn.mockClear();
    try {
      await act(async () =>
        root.render(render({ mode: "signed-out", portalOrigin: "https://portal.example.com" })),
      );
      expect(container.querySelector("[data-opensteer-mark]")).not.toBeNull();
      expect(container.textContent).toContain("Welcome to Opensteer");
      expect(buttons().map((item) => item.textContent)).toEqual(["Sign in"]);
      expect(container.textContent).not.toMatch(/scan|pair|address|other ways|home|server/iu);
      await click("Sign in");
      expect(signIn).toHaveBeenCalledOnce();

      // Sign-in cancelled returns here with one line saying why.
      await act(async () =>
        root.render(
          render({
            failure: "Sign-in was cancelled.",
            mode: "signed-out",
            portalOrigin: "https://portal.example.com",
          }),
        ),
      );
      expect(container.textContent).toContain("Sign-in was cancelled.");

      // While authorizing, the button is disabled so a second sign-in cannot start.
      await act(async () =>
        root.render(render({ mode: "signed-out", portalOrigin: null, signingIn: true })),
      );
      expect(button("Finish signing in in your browser")?.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows a short Opening… state while loading or opening the sole Opensteer", async () => {
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(render({ mode: "opening", portalOrigin: "https://portal.example.com" })),
      );
      expect(container.querySelector("[data-opensteer-mark]")).not.toBeNull();
      expect(container.querySelector("[data-spinner]")).not.toBeNull();
      expect(container.textContent).toContain("Opening…");
      expect(buttons()).toEqual([]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("says why opening failed, with one Try again in place of the spinner", async () => {
    const root = createRoot(container);
    refresh.mockClear();
    try {
      await act(async () =>
        root.render(
          render({
            failure: "Couldn't open Tim's MacBook Pro.",
            mode: "opening",
            portalOrigin: "https://portal.example.com",
          }),
        ),
      );
      expect(container.querySelector("[data-spinner]")).toBeNull();
      expect(container.textContent).toContain("Couldn't open Tim's MacBook Pro.");
      expect(buttons().map((item) => item.textContent)).toEqual(["Try again"]);
      await click("Try again");
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows the empty state with Mac share, Get a Cloud Computer, pull-to-refresh, and Sign out", async () => {
    const root = createRoot(container);
    share.mockClear();
    cloudComputer.mockClear();
    signOut.mockClear();
    refresh.mockClear();
    try {
      await act(async () =>
        root.render(
          render({
            mode: "empty",
            portalOrigin: "https://portal.example.com",
            signedInAs: "alex@example.com",
          }),
        ),
      );
      expect(container.textContent).toContain("Opensteer isn't set up yet.");
      expect(container.textContent).toContain("It needs a Mac or a Cloud Computer.");
      expect(container.textContent).toContain(addressWords("alex@example.com"));
      expect(container.textContent).not.toMatch(/home|pair|address|server|buy|price|\$/iu);
      expect(buttons().map((item) => item.textContent)).toEqual([
        "Get Opensteer for Mac",
        "Get a Cloud Computer",
        "Sign out",
      ]);

      await click("Get Opensteer for Mac");
      expect(share).toHaveBeenCalledWith({
        message: "https://portal.example.com/mac",
        url: "https://portal.example.com/mac",
      });
      await click("Get a Cloud Computer");
      expect(cloudComputer).toHaveBeenCalledOnce();
      await click("Sign out");
      expect(signOut).toHaveBeenCalledOnce();

      expect(refreshCallbacks.onRefresh).not.toBeNull();
      await act(async () => refreshCallbacks.onRefresh!());
      expect(refresh).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("names only a Mac on the empty state while the phone offers no Cloud Computer", async () => {
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          render({
            mode: "empty",
            offersCloudComputer: false,
            portalOrigin: "https://portal.example.com",
            signedInAs: "alex@example.com",
          }),
        ),
      );
      expect(container.textContent).toContain("Opensteer isn't set up yet.");
      expect(container.textContent).toContain("It needs a Mac.");
      expect(container.textContent).not.toContain("Cloud Computer");
      expect(buttons().map((item) => item.textContent)).toEqual([
        "Get Opensteer for Mac",
        "Sign out",
      ]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("names the sign-in provider on the empty state and explains a mismatching Mac hint", async () => {
    const root = createRoot(container);
    signOut.mockClear();
    switchSignIn.mockClear();
    const googleAccount = {
      available: true as const,
      detail: null,
      identity: {
        email: "alex@example.com",
        issuer: "https://accounts.example.com",
        signInProvider: "google" as const,
        subject: "acct_1",
      },
      status: "signed-in" as const,
    };
    try {
      // Known provider without a hint: top line + quiet "Use a different sign-in" + existing two actions.
      await act(async () =>
        root.render(
          render({
            account: googleAccount,
            mode: "empty",
            portalOrigin: "https://portal.example.com",
            signedInAs: "alex@example.com",
          }),
        ),
      );
      expect(container.textContent).toContain("Signed in with Google.");
      expect(container.textContent).not.toContain("On your Mac");
      expect(buttons().map((item) => item.textContent)).toEqual([
        "Get Opensteer for Mac",
        "Get a Cloud Computer",
        "Use a different sign-in",
      ]);
      await click("Use a different sign-in");
      expect(signOut).toHaveBeenCalledOnce();

      // Remembered Mac hint differs from the provider signed in with: explain it and offer direct switch.
      await act(async () =>
        root.render(
          render({
            account: googleAccount,
            mode: "empty",
            portalOrigin: "https://portal.example.com",
            signInHint: "apple",
            signedInAs: "alex@example.com",
          }),
        ),
      );
      expect(container.textContent).toContain("Signed in with Google.");
      expect(container.textContent).toContain("On your Mac you used Apple.");
      expect(buttons().map((item) => item.textContent)).toEqual([
        "Sign in with Apple instead",
        "Get Opensteer for Mac",
        "Get a Cloud Computer",
        "Sign out",
      ]);
      await click("Sign in with Apple instead");
      expect(switchSignIn).toHaveBeenCalledExactlyOnceWith("apple");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("names an unreachable main computer without offering to add or create anything", async () => {
    const root = createRoot(container);
    refresh.mockClear();
    try {
      await act(async () =>
        root.render(
          render({
            mode: "unreachable",
            portalOrigin: "https://portal.example.com",
            signedInAs: "alex@example.com",
            unavailable: [
              {
                deploymentId: DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000001"),
                name: "Tim's MacBook Pro",
                reason: "host-unavailable",
              },
            ],
          }),
        ),
      );
      expect(container.textContent).toContain("Tim's MacBook Pro is asleep");
      expect(container.textContent).toContain("Opensteer continues when it wakes.");
      expect(buttons().map((item) => item.textContent)).toEqual(["Try again", "Sign out"]);
      expect(container.textContent).not.toMatch(/Get Opensteer|Cloud Computer|Add|Create/iu);
      await click("Try again");
      expect(refresh).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
