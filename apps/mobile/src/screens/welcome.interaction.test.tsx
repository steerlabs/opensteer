// @vitest-environment happy-dom
import {
  AccountDeploymentDirectoryService,
  type AccountDeploymentDirectoryUnavailable,
  type AccountOpensteer,
} from "@opensteer/client/connections";
import { mainComputerAwayWords } from "@opensteer/client/feedback";
import {
  signTestDiscoveryEnvelope,
  signTestPersonalAccessRoute,
  testHostAuthorityKeys,
  testHostDescriptor,
} from "@opensteer/client/test-support";
import { ControlPlaneAccountIdSchema } from "@opensteer/control-plane-protocol";
import { hostKeyFingerprint } from "@opensteer/deployment-authority";
import { createId, DeploymentIdSchema } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { Welcome } from "./welcome.js";
import { signInProviderOrder, type WelcomeScreenMode } from "./welcome-model.js";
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
  QuietButton: ({
    disabled,
    label,
    onPress,
  }: {
    disabled?: boolean;
    label: string;
    onPress: () => void;
  }) => (
    <button data-quiet disabled={disabled === true} onClick={onPress}>
      {label}
    </button>
  ),
  SecondaryButton: ({
    disabled,
    label,
    mark,
    onPress,
  }: {
    disabled?: boolean;
    label: string;
    mark?: ReactNode;
    onPress: () => void;
  }) => (
    <button disabled={disabled === true} onClick={onPress}>
      {mark}
      {label}
    </button>
  ),
}));
vi.mock("../ui/sign-in-provider-mark.js", () => ({
  SignInProviderMark: (props: { provider: string }) => <i data-mark={props.provider} />,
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
  const cancelSignIn = vi.fn();
  const cantWake = vi.fn();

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
    /** Whether the platform lets the app close the sign-in's browser (iOS). */
    readonly cancellable?: boolean;
    /** Whether the phone offers a Cloud Computer, which `deployments.tsx` decides. */
    readonly offersCloudComputer?: boolean;
    readonly portalOrigin: string | null;
    readonly signInBrowser?: "open" | "returned" | null;
    readonly signInHint?: "apple" | "google" | null;
    readonly signedInAs?: string | null;
    readonly signingIn?: boolean;
    readonly signingInWith?: "apple" | "google" | null;
    readonly unavailable?: readonly AccountDeploymentDirectoryUnavailable[];
    readonly cantOpen?: AccountOpensteer;
    readonly cloudComputer?: "setting-up" | "stopped";
    readonly cloudReason?: string;
  }) => (
    <Welcome
      account={props.account ?? signedOut}
      {...(props.cantOpen ? { cantOpen: props.cantOpen } : {})}
      {...(props.cloudComputer ? { cloudComputer: props.cloudComputer } : {})}
      {...(props.cloudReason ? { cloudReason: props.cloudReason } : {})}
      failure={props.failure ?? null}
      mode={props.mode}
      onAccount={signIn}
      {...(props.cancellable ? { onCancelSignIn: cancelSignIn } : {})}
      onCantWake={cantWake}
      {...(props.offersCloudComputer === false ? {} : { onCloudComputer: cloudComputer })}
      onRefresh={refresh}
      onSignOut={signOut}
      onSwitchSignIn={switchSignIn}
      portalOrigin={props.portalOrigin}
      signInBrowser={props.signInBrowser ?? null}
      signInHint={props.signInHint ?? null}
      signedInAs={props.signedInAs ?? null}
      signingIn={props.signingIn ?? false}
      signingInWith={props.signingInWith ?? null}
      {...(props.unavailable ? { unavailable: props.unavailable } : {})}
    />
  );

  const buttons = () => [...container.querySelectorAll("button")];
  const button = (text: string) => buttons().find((item) => item.textContent?.startsWith(text));
  const click = async (text: string) => {
    expect(button(text), `Missing ${text}`).toBeDefined();
    await act(async () => button(text)!.click());
  };

  it("takes an Apple sign-in through the website agreement and setup to the same computer", async () => {
    const root = createRoot(container);
    const portalOrigin = "https://portal.example.com";
    const issuer = "https://accounts.example.com";
    const subject = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
    const deploymentId = createId("deployment");
    const hostInstanceId = createId("hostInstance");
    const canonicalOrigin = "https://d-11111111-1111-4111-8111-111111111111.opensteer.test";
    const keys = testHostAuthorityKeys();
    const authorityEnvelope = signTestDiscoveryEnvelope(
      {
        canonicalOrigin,
        deploymentId,
        hostInstanceId,
        hostKey: { algorithm: "Ed25519" },
        deploymentShape: { kind: "personal" },
      },
      keys,
    );
    const address = "https://home.connect.opensteer.test";
    const route = signTestPersonalAccessRoute(
      {
        authority: authorityEnvelope.document,
        documentVersion: 2,
        purpose: "opensteer-personal-access-route",
        route: { generation: 1, kind: "connect", origin: address },
      },
      keys,
    );
    const entry = {
      access: "owner",
      accountLink: { generation: "a".repeat(43), issuer, subject },
      authorityEnvelope,
      authority: {
        canonicalOrigin,
        deploymentId,
        hostInstanceId,
        hostKeyFingerprint: hostKeyFingerprint(keys.spki),
      },
      connectRoute: route,
      connectResourceState: "ready",
      lastSeenAt: null,
      generation: 1,
      epoch: 1,
      lastBackupAt: null,
      leaseExpired: false,
      mainComputer: {
        kind: "cloud-computer",
        name: "Cloud Computer",
        lastSeenAt: "2026-12-01T12:00:00.000Z",
      },
      transfer: null,
      id: deploymentId,
      lifecycle: "active",
      name: "Home",
      reachability: "routed",
      updatedAt: "2026-12-01T12:00:00.000Z",
    };
    const computer = {
      egress: "assigned",
      given: true,
      personalLinux: true,
      id: `cc_${crypto.randomUUID()}`,
    };
    const reason =
      "Before you start, agree to a few points on the Opensteer website. After that it opens here too.";
    let listed = false;
    let ready = false;
    let view: unknown = { ...computer, deploymentId, status: "needs_attention", reason };
    const discovery = vi.fn((url: string) => {
      if (!ready) return new Response(null, { status: 503 });
      return Response.json(
        url.endsWith("/personal-access-route")
          ? route
          : testHostDescriptor(authorityEnvelope, ["connect-grant"]),
      );
    });
    const directory = new AccountDeploymentDirectoryService({
      accountOrigin: issuer,
      authorization: {
        accountAuthorizationLease: async () => ({
          authorization: "Bearer account",
          issuer,
          subject,
          signal: new AbortController().signal,
        }),
      },
      catalog: { reconcileAccountDeployments: vi.fn() },
      fetch: async (input) => {
        const url = String(input);
        const response = url.startsWith(`${issuer}/v1/account/deployments?`)
          ? Response.json({ deployments: listed ? [entry] : [], cloudComputers: [view] })
          : discovery(url);
        Object.defineProperty(response, "url", { value: url });
        return response;
      },
    });
    const refreshWelcome = async () => {
      const { destination, unavailable, syncedDeploymentIds } = await directory.sync();
      expect(syncedDeploymentIds).toEqual(listed ? [deploymentId] : []);
      await act(async () =>
        root.render(
          render({
            account: {
              available: true,
              detail: null,
              identity: { issuer, subject, signInProvider: "apple" },
              status: "signed-in",
            },
            mode: "unreachable",
            portalOrigin,
            unavailable,
            ...(destination.kind === "cloud-setup" ? { cloudComputer: "setting-up" as const } : {}),
            ...(destination.kind === "cloud-stopped"
              ? { cloudComputer: "stopped" as const, cloudReason: destination.cloudReason ?? "" }
              : {}),
            ...(destination.kind === "cant-open" ? { cantOpen: destination.opensteer } : {}),
          }),
        ),
      );
      return destination;
    };

    signIn.mockClear();
    cloudComputer.mockClear();
    try {
      await act(async () => root.render(render({ mode: "signed-out", portalOrigin })));
      await click("Continue with Apple");
      expect(signIn).toHaveBeenCalledExactlyOnceWith("apple");
      expect(await refreshWelcome()).toMatchObject({ kind: "cloud-stopped", cloudReason: reason });
      expect(container.textContent).toContain(reason);
      await click("See your Cloud Computer");
      expect(cloudComputer).toHaveBeenCalledOnce();
      expect(discovery).not.toHaveBeenCalled();

      view = { ...computer, status: "preparing" };
      expect(await refreshWelcome()).toEqual({ kind: "cloud-setup" });
      expect(container.querySelector("h1")?.textContent).toBe("Preparing your Cloud Computer");
      listed = true;
      view = { ...computer, deploymentId, status: "preparing" };
      expect.soft(await refreshWelcome()).toEqual({ kind: "cloud-setup" });
      expect.soft(container.querySelector("h1")?.textContent).toBe("Preparing your Cloud Computer");
      expect(discovery).toHaveBeenCalled();

      ready = true;
      view = { ...computer, deploymentId, status: "ready", address };
      await expect(directory.sync()).resolves.toMatchObject({
        destination: { kind: "open", opensteer: { deploymentId, kind: "cloud" } },
        syncedDeploymentIds: [deploymentId],
      });
      expect(signIn).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("welcomes a signed-out phone with Continue with Apple and Continue with Google", async () => {
    const root = createRoot(container);
    signIn.mockClear();
    try {
      await act(async () =>
        root.render(render({ mode: "signed-out", portalOrigin: "https://portal.example.com" })),
      );
      expect(container.querySelector("[data-opensteer-mark]")).not.toBeNull();
      expect(container.querySelector("h1")?.textContent).toBe("Welcome to Opensteer");
      expect(container.textContent).toContain("Sign in to reach your agents from anywhere.");
      expect(container.textContent).toContain(
        "Already use Opensteer? Sign in with the same account.",
      );
      expect(buttons().map((item) => item.textContent)).toEqual([
        "Continue with Apple",
        "Continue with Google",
        "Use your company sign-in",
        "Other ways to sign in",
      ]);
      // Each provider's own mark, and the other way in stays quiet.
      expect(
        [...container.querySelectorAll("[data-mark]")].map((mark) =>
          mark.getAttribute("data-mark"),
        ),
      ).toEqual(["apple", "google"]);
      expect(button("Other ways to sign in")?.hasAttribute("data-quiet")).toBe(true);
      expect(button("Use your company sign-in")?.hasAttribute("data-quiet")).toBe(true);
      expect(container.textContent).not.toMatch(
        /scan|pair|address|home|server|host|deployment|main computer/iu,
      );

      // Each button starts signing in with its provider; the quiet one with every choice.
      await click("Continue with Apple");
      expect(signIn).toHaveBeenLastCalledWith("apple");
      await click("Continue with Google");
      expect(signIn).toHaveBeenLastCalledWith("google");
      await click("Use your company sign-in");
      expect(signIn).toHaveBeenLastCalledWith("company");
      await click("Other ways to sign in");
      expect(signIn).toHaveBeenLastCalledWith();
      expect(signIn).toHaveBeenCalledTimes(4);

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
      expect(button("Continue with Apple")?.disabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("puts the provider a Mac's link named first, and Google first on Android otherwise", async () => {
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(render({ mode: "signed-out", portalOrigin: null, signInHint: "google" })),
      );
      expect(buttons().map((item) => item.textContent)).toEqual([
        "Continue with Google",
        "Continue with Apple",
        "Use your company sign-in",
        "Other ways to sign in",
      ]);
    } finally {
      await act(async () => root.unmount());
    }
    expect(signInProviderOrder(null, "ios")).toEqual(["apple", "google"]);
    expect(signInProviderOrder(null, "android")).toEqual(["google", "apple"]);
    expect(signInProviderOrder("apple", "android")).toEqual(["apple", "google"]);
  });

  it("can't start signing in from a build without the account service", async () => {
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          render({
            account: {
              ...signedOut,
              available: false,
              detail: "This build was made without the Opensteer account service.",
            },
            mode: "signed-out",
            portalOrigin: null,
          }),
        ),
      );
      expect(container.textContent).toContain(
        "This build was made without the Opensteer account service.",
      );
      expect(buttons().every((item) => item.disabled)).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("waits calmly while the browser is open, and says Signing in… once it's back", async () => {
    const root = createRoot(container);
    cancelSignIn.mockClear();
    try {
      // Android: the Custom Tab closes only itself, so there's nothing here to press.
      await act(async () =>
        root.render(
          render({
            mode: "signed-out",
            portalOrigin: null,
            signInBrowser: "open",
            signingIn: true,
            signingInWith: "google",
          }),
        ),
      );
      expect(container.querySelector("h1")?.textContent).toBe("Continue in your browser");
      expect(container.textContent).toContain("Sign in with Google there.");
      expect(container.querySelector("[data-spinner]")).not.toBeNull();
      expect(buttons()).toEqual([]);

      // iOS: the app can close its authentication session.
      await act(async () =>
        root.render(
          render({
            cancellable: true,
            mode: "signed-out",
            portalOrigin: null,
            signInBrowser: "open",
            signingIn: true,
          }),
        ),
      );
      expect(container.textContent).toContain("Sign in there.");
      expect(buttons().map((item) => item.textContent)).toEqual(["Cancel"]);
      await click("Cancel");
      expect(cancelSignIn).toHaveBeenCalledOnce();

      // Back from the browser: the app is finishing, with nothing to press.
      await act(async () =>
        root.render(
          render({
            cancellable: true,
            mode: "signed-out",
            portalOrigin: null,
            signInBrowser: "returned",
            signingIn: true,
            signingInWith: "apple",
          }),
        ),
      );
      expect(container.textContent).toContain("Signing in…");
      expect(container.textContent).not.toContain("Continue in your browser");
      expect(container.querySelector("[data-spinner]")).not.toBeNull();
      expect(buttons()).toEqual([]);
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

  it("shows the empty state with the download share, Get a Cloud Computer, pull-to-refresh, and Sign out", async () => {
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
      expect(container.textContent).toContain("It needs a computer or a Cloud Computer.");
      expect(container.textContent).toContain(addressWords("alex@example.com"));
      expect(container.textContent).not.toMatch(/home|pair|address|server|buy|price|\$/iu);
      expect(buttons().map((item) => item.textContent)).toEqual([
        "Get Opensteer for your computer",
        "Get a Cloud Computer",
        "Sign out",
      ]);

      await click("Get Opensteer for your computer");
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

  it("names only a computer on the empty state while the phone offers no Cloud Computer", async () => {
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
      expect(container.textContent).toContain("It needs a computer.");
      expect(container.textContent).not.toContain("Cloud Computer");
      expect(buttons().map((item) => item.textContent)).toEqual([
        "Get Opensteer for your computer",
        "Sign out",
      ]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("names the sign-in provider on the empty state and explains a mismatching computer hint", async () => {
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
      expect(container.textContent).not.toContain("On your computer");
      expect(buttons().map((item) => item.textContent)).toEqual([
        "Get Opensteer for your computer",
        "Get a Cloud Computer",
        "Use a different sign-in",
      ]);
      // A switch to another sign-in, which carries a computer link on; not a plain sign-out.
      await click("Use a different sign-in");
      expect(switchSignIn).toHaveBeenCalledExactlyOnceWith();
      expect(signOut).not.toHaveBeenCalled();
      switchSignIn.mockClear();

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
      expect(container.textContent).toContain("On your computer you used Apple.");
      expect(buttons().map((item) => item.textContent)).toEqual([
        "Sign in with Apple instead",
        "Get Opensteer for your computer",
        "Get a Cloud Computer",
        "Sign out",
      ]);
      await click("Sign in with Apple instead");
      expect(switchSignIn).toHaveBeenCalledExactlyOnceWith("apple");
      // Beside the switch, Sign out is only that.
      await click("Sign out");
      expect(signOut).toHaveBeenCalledOnce();
      expect(switchSignIn).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("names an asleep computer, re-checks on Try again, and offers Can't wake it?", async () => {
    const root = createRoot(container);
    refresh.mockClear();
    cantWake.mockClear();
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
                computer: "Tim's MacBook Pro",
                name: "Its first computer",
                reason: "host-unavailable",
                kind: "computer",
              },
            ],
          }),
        ),
      );
      // The shared words every app says it in.
      const away = mainComputerAwayWords("Tim's MacBook Pro");
      expect(container.querySelector("h1")?.textContent).toBe(away.title);
      expect(away.title).toBe("Tim's MacBook Pro is asleep");
      expect(container.textContent).toContain(away.detail);
      expect(buttons().map((item) => item.textContent)).toEqual([
        "Try again",
        "Can't wake it?",
        "Sign out",
      ]);
      expect(button("Can't wake it?")?.hasAttribute("data-quiet")).toBe(true);
      expect(container.textContent).not.toMatch(/Get Opensteer|Cloud Computer|Add|Create/iu);
      await click("Try again");
      expect(refresh).toHaveBeenCalledOnce();
      await click("Can't wake it?");
      expect(cantWake).toHaveBeenCalledOnce();

      // Signed out on that computer is not asleep: nothing to wake.
      await act(async () =>
        root.render(
          render({
            mode: "unreachable",
            portalOrigin: "https://portal.example.com",
            signedInAs: "alex@example.com",
            unavailable: [
              {
                deploymentId: DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000001"),
                computer: "Tim's MacBook Pro",
                name: "Its first computer",
                reason: "host-unavailable",
                kind: "computer",
                signedOut: true,
              },
            ],
          }),
        ),
      );
      expect(container.querySelector("h1")?.textContent).toBe(
        mainComputerAwayWords("Tim's MacBook Pro", true).title,
      );
      expect(button("Can't wake it?")).toBeUndefined();

      // A Cloud Computer that doesn't answer isn't responding: it never sleeps.
      await act(async () =>
        root.render(
          render({
            mode: "unreachable",
            portalOrigin: "https://portal.example.com",
            signedInAs: "alex@example.com",
            unavailable: [
              {
                deploymentId: DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000001"),
                kind: "cloud",
                computer: "Cloud Computer",
                name: "Its first computer",
                reason: "host-unavailable",
              },
            ],
          }),
        ),
      );
      expect(container.querySelector("h1")?.textContent).toBe(
        "Your Cloud Computer isn’t responding",
      );
      expect(button("Can't wake it?")).toBeUndefined();
      expect(container.textContent).not.toMatch(/asleep/iu);
      // What else helps, the website's and the desktop app's own, behind its label.
      expect(container.textContent).not.toContain("opensteer.com/help");
      await act(async () => button("Still not working?")!.click());
      expect(container.textContent).toContain("We haven’t checked your latest files yet.");
      expect(container.textContent).toContain(
        "If this keeps happening, contact support from opensteer.com/help.",
      );

      // The account's one Opensteer that nothing can reach says so, not "set up" and not asleep.
      await act(async () =>
        root.render(
          render({
            cantOpen: {
              cantOpen: "unreachable",
              deploymentId: DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000001"),
              kind: "computer",
              computer: "Studio",
              name: "Its first computer",
            },
            mode: "unreachable",
            portalOrigin: "https://portal.example.com",
            signedInAs: "alex@example.com",
          }),
        ),
      );
      expect(container.querySelector("h1")?.textContent).toBe("Studio can’t be reached");
      expect(container.textContent).toContain("Open Opensteer on it and sign in");
      expect(button("Can't wake it?")).toBeUndefined();
      expect(button("See your Cloud Computer")).toBeUndefined();
      expect(container.textContent).not.toMatch(/Get Opensteer|set up|asleep/iu);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("says a Cloud Computer is being set up, or is stopped, and offers its page, never first-time setup", async () => {
    cloudComputer.mockClear();
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          render({
            cloudComputer: "setting-up",
            mode: "unreachable",
            portalOrigin: "https://portal.example.com",
            signedInAs: "alex@example.com",
          }),
        ),
      );
      expect(container.querySelector("h1")?.textContent).toBe("Preparing your Cloud Computer");
      expect(container.textContent).not.toMatch(/Get Opensteer|isn’t responding|asleep/iu);
      await act(async () => button("See your Cloud Computer")!.click());
      expect(cloudComputer).toHaveBeenCalledOnce();

      // Stopped, with no Opensteer yet or with one listed on it: the same words and the same way on.
      for (const props of [
        { cloudComputer: "stopped" as const },
        {
          cantOpen: {
            cantOpen: "cloud-stopped" as const,
            deploymentId: DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000001"),
            kind: "cloud" as const,
            computer: "Cloud Computer",
            name: "Its first computer",
          },
        },
      ]) {
        await act(async () =>
          root.render(
            render({
              ...props,
              mode: "unreachable",
              portalOrigin: "https://portal.example.com",
              signedInAs: "alex@example.com",
            }),
          ),
        );
        expect(container.querySelector("h1")?.textContent).toBe("Your Cloud Computer is stopped");
        expect(button("See your Cloud Computer")).toBeDefined();
        expect(button("Still not working?")).toBeDefined();
        expect(button("Can't wake it?")).toBeUndefined();
      }
      // What its own page says of it, as the website says it.
      for (const props of [
        { cloudComputer: "stopped" as const, cloudReason: "You suspended this Cloud Computer." },
        {
          cantOpen: {
            cantOpen: "cloud-stopped" as const,
            cloudReason: "You suspended this Cloud Computer.",
            deploymentId: DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000001"),
            kind: "cloud" as const,
            computer: "Cloud Computer",
            name: "Its first computer",
          },
        },
      ]) {
        await act(async () =>
          root.render(
            render({
              ...props,
              mode: "unreachable",
              portalOrigin: "https://portal.example.com",
              signedInAs: "alex@example.com",
            }),
          ),
        );
        expect(container.textContent).toContain("You suspended this Cloud Computer.");
        expect(container.textContent).not.toContain("Its page in your account says why");
      }
    } finally {
      await act(async () => root.unmount());
    }
  });
});
