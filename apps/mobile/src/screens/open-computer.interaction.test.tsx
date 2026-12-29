// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * "Use a different account" on the Open your computer sheet, mounted through the overlay the app
 * puts it in: the account's one sign-out, asked only when it takes something from this phone. The
 * client keeps the link through the switch; the sheet only shows it, with its own progress and
 * failure line, and never opens a link itself.
 */

type Pending = { deploymentId: string; status: string } | null;
type Button = { onPress?: () => void; style?: string; text: string };

const state = vi.hoisted(() => ({
  alert: vi.fn(),
  covered: false,
  os: "ios",
}));

vi.mock("../navigation-ref.js", () => ({ useStackCovered: () => state.covered }));
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: { alert: state.alert },
  Modal: ({ children }: { readonly children?: ReactNode }) => <div data-sheet>{children}</div>,
  Platform: {
    get OS() {
      return state.os;
    },
  },
  ScrollView: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: <T,>(styles: T) => styles },
}));
vi.mock("../ui/primitives.js", () => {
  const Button = (props: {
    readonly disabled?: boolean;
    readonly label: string;
    readonly onPress: () => void;
  }) => (
    <button disabled={props.disabled === true} onClick={props.onPress} type="button">
      {props.label}
    </button>
  );
  return {
    AppText: ({ children }: { readonly children?: ReactNode }) => <p>{children}</p>,
    DisplayTitle: ({ children }: { readonly children?: ReactNode }) => <h1>{children}</h1>,
    PrimaryButton: Button,
    SecondaryButton: Button,
  };
});
vi.mock("../ui/action-line.js", () => ({
  ActionLine: ({ line }: { readonly line: { readonly text: string } }) => (
    <p data-line>{line.text}</p>
  ),
}));
vi.mock("./cloud-computer-ids.js", () => ({ useCloudComputerIds: () => new Set<string>() }));

const { MobileClientProvider } = await import("../ui/mobile-client-context.js");
const { MobileNotificationsProvider } = await import("../ui/notifications-context.js");
const { OpenComputerOverlay } = await import("./open-computer-overlay.js");
const { OpenComputer } = await import("./open-computer.js");

/**
 * The client as this sheet meets it: an account sign-out that goes on opening keeps the link, a
 * link that arrives meanwhile waits, and whatever link is current lands at Sign in once the
 * account has signed out. Any other sign-out ends the link before anything awaits. An account
 * sign-in, from any screen, is under way in its state until it ends.
 */
function phone() {
  const listeners = new Set<() => void>();
  const calls: string[] = [];
  let signedIn = true;
  let switching = false;
  let snapshot = {
    account: { account: { available: true, detail: null } },
    accountSignIn: null as { provider: string | null } | null,
    pendingComputer: { deploymentId: "dep_studio", status: "not-listed" } as Pending,
    rows: [],
    signInHint: "google" as string | null,
  };
  const publish = (next: Partial<typeof snapshot>) => {
    snapshot = { ...snapshot, ...next };
    for (const listener of listeners) listener();
  };
  const control = {
    calls,
    removal: null as { deploymentId: string; name: string; screen?: boolean } | null,
    notifications: vi.fn(async () => void calls.push("notifications")),
    signIn: null as null | (() => Promise<void>),
    signOut: null as null | (() => Promise<void>),
  };
  const client = {
    accountSignOutRemoves: () => control.removal,
    countUnsent: () => ({ messages: 0, drafts: 0 }),
    cancelOpenComputer: vi.fn(() => publish({ pendingComputer: null, signInHint: null })),
    getSnapshot: () => snapshot,
    openComputer: vi.fn((deploymentId: string, hint?: string) =>
      publish({
        pendingComputer: {
          deploymentId,
          status: switching ? "finding" : signedIn ? "not-listed" : "needs-sign-in",
        },
        signInHint: hint ?? null,
      }),
    ),
    retryOpenComputer: vi.fn(async () => undefined),
    signInAccount: vi.fn(async (options?: { provider?: string; providerHint?: string }) => {
      publish({ accountSignIn: { provider: options?.provider ?? null } });
      try {
        await control.signIn?.();
      } finally {
        publish({ accountSignIn: null });
      }
    }),
    signOutAccount: vi.fn(
      async (
        options: {
          readonly continueOpening?: boolean;
          readonly withdraw?: () => Promise<void>;
        } = {},
      ) => {
        if (options.continueOpening !== true) publish({ pendingComputer: null, signInHint: null });
        switching = true;
        try {
          await options.withdraw?.();
          calls.push("account");
          await control.signOut?.();
          signedIn = false;
        } finally {
          switching = false;
        }
        const pending = snapshot.pendingComputer;
        if (pending !== null) {
          publish({
            pendingComputer: { deploymentId: pending.deploymentId, status: "needs-sign-in" },
          });
        }
      },
    ),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return { client, control };
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => state.alert.mockReset());
afterEach(() => {
  state.covered = false;
  state.os = "ios";
  if (root) act(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
});

async function render(world: ReturnType<typeof phone>): Promise<void> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const notifications = { registration: { signOut: world.control.notifications } };
  await act(async () =>
    root!.render(
      <MobileClientProvider client={world.client as never}>
        <MobileNotificationsProvider notifications={notifications as never}>
          <OpenComputerOverlay load={() => OpenComputer} />
        </MobileNotificationsProvider>
      </MobileClientProvider>,
    ),
  );
}

const button = (label: string) =>
  [...container!.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
const sheet = () => container!.querySelector("[data-sheet]");
const line = () => container!.querySelector("[data-line]")?.textContent ?? null;

describe("Use a different account", () => {
  it("keeps the sheet, the link, and says why when the cleanup before signing out fails", async () => {
    const world = phone();
    world.control.notifications.mockRejectedValueOnce(new Error("offline"));
    await render(world);
    await act(async () => button("Use a different account")!.click());
    expect(state.alert).not.toHaveBeenCalled();
    expect(world.client.signOutAccount).toHaveBeenCalledWith({
      continueOpening: true,
      withdraw: expect.any(Function),
    });
    expect(world.control.calls).toEqual([]);
    // Still signed in, and the client never ended the link it was opening: the same sheet, and why.
    expect(sheet()).not.toBeNull();
    expect(line()).toBe("Couldn't sign out. Try again.");
    expect(world.client.getSnapshot().pendingComputer).toEqual({
      deploymentId: "dep_studio",
      status: "not-listed",
    });
    expect(world.client.getSnapshot().signInHint).toBe("google");
    expect(button("Use a different account")!.disabled).toBe(false);
    expect(button("Cancel")!.disabled).toBe(false);
  });

  it("stays up while the account signs out, then lands on Sign in with the link's hint", async () => {
    const world = phone();
    let finish = (): void => undefined;
    world.control.signOut = () => new Promise<void>((resolve) => (finish = resolve));
    await render(world);
    await act(async () => button("Use a different account")!.click());
    // The client keeps the link while the account signs out; the sheet shows it, busy.
    expect(world.client.getSnapshot().pendingComputer?.deploymentId).toBe("dep_studio");
    expect(sheet()).not.toBeNull();
    expect(button("Use a different account")!.disabled).toBe(true);
    expect(button("Try again")!.disabled).toBe(true);
    expect(button("Cancel")!.disabled).toBe(false);

    await act(async () => finish());
    expect(world.control.calls).toEqual(["notifications", "account"]);
    expect(world.client.openComputer).not.toHaveBeenCalled();
    expect(sheet()).not.toBeNull();
    expect(button("Sign in")).toBeDefined();
    expect(container!.textContent).toContain("Continue with Google, like on your Mac");
    expect(line()).toBeNull();
  });

  it("shows the link that arrived during the switch, never the one it started from", async () => {
    const world = phone();
    let finish = (): void => undefined;
    world.control.signOut = () => new Promise<void>((resolve) => (finish = resolve));
    await render(world);
    await act(async () => button("Use a different account")!.click());
    await act(async () => world.client.openComputer("dep_office", "apple"));
    expect(container!.textContent).toContain("Finding your computer…");

    await act(async () => finish());
    expect(world.client.openComputer).toHaveBeenCalledOnce();
    expect(world.client.getSnapshot().pendingComputer).toEqual({
      deploymentId: "dep_office",
      status: "needs-sign-in",
    });
    expect(button("Sign in")).toBeDefined();
    expect(container!.textContent).toContain("Continue with Apple, like on your Mac");
  });

  it("keeps the sheet with why when the account sign-out itself fails", async () => {
    const world = phone();
    world.control.signOut = async () => {
      throw new Error("offline");
    };
    await render(world);
    await act(async () => button("Use a different account")!.click());
    expect(sheet()).not.toBeNull();
    expect(line()).toBe("Couldn't sign out. Try again.");
    // The link stays as it was under the account still here, ready to try again.
    expect(world.client.getSnapshot().pendingComputer?.status).toBe("not-listed");
    expect(world.client.openComputer).not.toHaveBeenCalled();
    expect(button("Use a different account")!.disabled).toBe(false);
  });

  it("asks first, in red, when this phone leaves the account's Opensteer", async () => {
    const world = phone();
    world.control.removal = { deploymentId: "dep_home", name: "Studio Mac", screen: false };
    await render(world);
    await act(async () => button("Use a different account")!.click());
    const [title, detail, buttons] = state.alert.mock.calls[0] as [string, string, Button[]];
    expect(title).toBe("Sign out of Opensteer on this iPhone?");
    expect(detail).toBe(
      "When Studio Mac receives the sign-out request, this iPhone is removed. Browser profiles kept on this iPhone for it are deleted. You may need to restart the app to finish deleting them. Your agents stay on Studio Mac.",
    );
    expect(buttons.map((choice) => [choice.text, choice.style])).toEqual([
      ["Cancel", "cancel"],
      ["Sign out", "destructive"],
    ]);
    // Nothing happens until the person answers.
    expect(world.control.calls).toEqual([]);
    expect(world.client.signOutAccount).not.toHaveBeenCalled();
    await act(async () => buttons[1]!.onPress?.());
    expect(world.control.calls).toEqual(["notifications", "account"]);
  });

  it("closes for good when the person cancels the sheet while signing out", async () => {
    const world = phone();
    let finish = (): void => undefined;
    world.control.signOut = () => new Promise<void>((resolve) => (finish = resolve));
    await render(world);
    await act(async () => button("Use a different account")!.click());
    await act(async () => button("Cancel")!.click());
    expect(world.client.cancelOpenComputer).toHaveBeenCalledOnce();
    expect(sheet()).toBeNull();
    await act(async () => finish());
    expect(world.client.openComputer).not.toHaveBeenCalled();
    expect(world.client.getSnapshot().pendingComputer).toBeNull();
    expect(sheet()).toBeNull();
  });
});

describe("Sign in", () => {
  /** At Sign in, as a link waits once the account has signed out. */
  async function atSignIn() {
    const world = phone();
    world.client.getSnapshot().pendingComputer = {
      deploymentId: "dep_studio",
      status: "needs-sign-in",
    };
    await render(world);
    return world;
  }

  it("shows the sign-in another screen started, and offers Sign in again when it ends without one", async () => {
    const world = await atSignIn();
    let refuse = (_error: unknown): void => undefined;
    world.control.signIn = () => new Promise<void>((_resolve, reject) => (refuse = reject));
    // Home's "Sign in with Google instead", already under way.
    let homeSignIn: Promise<void> | undefined;
    await act(async () => {
      homeSignIn = world.client.signInAccount({ provider: "google" });
    });
    expect(sheet()).not.toBeNull();
    expect(button("Sign in")).toBeUndefined();
    expect(button("Signing in…")!.disabled).toBe(true);
    expect(button("Cancel")!.disabled).toBe(false);

    await act(async () => {
      refuse(new Error("cancelled"));
      await homeSignIn!.catch(() => undefined);
    });
    // Not signed in: the same link, and its Sign in, without choosing again.
    expect(sheet()).not.toBeNull();
    expect(button("Sign in")!.disabled).toBe(false);
    expect(world.client.signInAccount).toHaveBeenCalledOnce();
  });

  it("starts one sign-in, however often Sign in is pressed", async () => {
    const world = await atSignIn();
    let finish = (): void => undefined;
    world.control.signIn = () => new Promise<void>((resolve) => (finish = resolve));
    await act(async () => button("Sign in")!.click());
    expect(world.client.signInAccount).toHaveBeenCalledExactlyOnceWith({ providerHint: "google" });
    expect(button("Signing in…")!.disabled).toBe(true);
    await act(async () => button("Signing in…")!.click());
    expect(world.client.signInAccount).toHaveBeenCalledOnce();
    await act(async () => finish());
    expect(button("Sign in")!.disabled).toBe(false);
  });
});

describe("a sign-out that fails before anything awaits", () => {
  it("keeps the sheet and says why", async () => {
    const world = phone();
    world.client.signOutAccount.mockImplementationOnce(() => {
      throw new Error("Couldn't save the leave.");
    });
    await render(world);
    await act(async () => button("Use a different account")!.click());
    expect(world.client.signOutAccount).toHaveBeenCalledOnce();
    expect(sheet()).not.toBeNull();
    expect(line()).toBe("Couldn't sign out. Try again.");
    expect(button("Use a different account")!.disabled).toBe(false);
  });
});

describe("the overlay", () => {
  it("keeps the link pending on iPhone until the native stack has dismissed its sheet", async () => {
    const world = phone();
    state.covered = true;
    await render(world);
    expect(sheet()).toBeNull();
    state.covered = false;
    await act(async () =>
      root!.render(
        <MobileClientProvider client={world.client as never}>
          <OpenComputerOverlay load={() => OpenComputer} />
        </MobileClientProvider>,
      ),
    );
    expect(sheet()).not.toBeNull();
  });

  it("shows the link over an open sheet on Android, whose modals have a window of their own", async () => {
    state.covered = true;
    state.os = "android";
    await render(phone());
    expect(sheet()).not.toBeNull();
  });

  it("draws nothing, and loads nothing, until a link needs the sheet", async () => {
    const world = phone();
    world.client.cancelOpenComputer();
    const load = vi.fn(() => OpenComputer);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <MobileClientProvider client={world.client as never}>
          <OpenComputerOverlay load={load} />
        </MobileClientProvider>,
      ),
    );
    expect(load).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");
    await act(async () => world.client.openComputer("dep_studio"));
    expect(load).toHaveBeenCalled();
    expect(sheet()).not.toBeNull();
  });
});
