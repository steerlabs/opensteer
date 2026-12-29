// @vitest-environment happy-dom
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import type { DesktopAccountAuthState } from "@opensteer/protocol/desktop";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeploymentRow } from "../client/deployment-rows.js";
import type { NativeSettingsPageProps, NativeSettingsRow } from "./native-settings-page.types.js";

/*
 * Account screen (opened from the drawer footer) and Settings hub (opened from Account -> Settings
 * or from root Settings gear).
 */

const state = vi.hoisted(() => ({
  account: {
    available: true,
    detail: null,
    identity: {
      email: "tim@example.com",
      issuer: "https://accounts.example.com",
      subject: "acct_1",
    },
    status: "signed-in",
  } as DesktopAccountAuthState["account"],
  alertCalls: [] as unknown[][],
  host: null as HostClient | null,
  navigated: [] as { readonly name: string; readonly params?: unknown }[],
  notificationSignOut: vi.fn(async () => undefined),
  page: null as NativeSettingsPageProps | null,
  pushed: [] as { readonly name: string; readonly params?: unknown }[],
  removal: null as { deploymentId: string; name: string; screen?: boolean } | null,
  rows: [] as DeploymentRow[],
  signOutAccount: vi.fn(
    async (options?: { readonly withdraw?: () => Promise<void> }) => await options?.withdraw?.(),
  ),
  signOutDeployment: vi.fn(async () => undefined),
  support: 0,
  title: null as string | null,
}));

vi.mock("react-native", () => ({
  Alert: {
    alert: (...args: unknown[]) => state.alertCalls.push(args),
  },
  Image: () => null,
  Platform: { OS: "ios", select: (choices: { ios?: unknown }) => choices.ios },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  Text: () => null,
  View: () => null,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    push: (name: string, params?: unknown) => ({ type: "PUSH", payload: { name, params } }),
  },
  useNavigation: () => ({
    dispatch: (action: { payload: { name: string; params?: unknown } }) =>
      state.pushed.push(action.payload),
    navigate: (name: string, params?: unknown) => state.navigated.push({ name, params }),
    setOptions: (options: { title?: string }) => {
      if (options.title !== undefined) state.title = options.title;
    },
  }),
}));
vi.mock("./native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    state.page = props;
    return null;
  },
}));
vi.mock("./deployment-gate.js", () => ({
  useAttachedHost: () => state.host,
  DeploymentGate: () => <p>Gate</p>,
}));
vi.mock("../ui/mobile-client-context.js", () => {
  const snapshot = () => ({
    account: { account: state.account },
    rows: state.rows,
  });
  return {
    useMobileClient: () => ({
      accountSignOutRemoves: () => state.removal,
      countUnsent: () => ({ messages: 0, drafts: 0 }),
      getSnapshot: () => ({ rows: state.rows }),
      refreshDirectory: vi.fn(async () => undefined),
      signInAccount: vi.fn(async () => undefined),
      signOut: state.signOutDeployment,
      signOutAccount: state.signOutAccount,
    }),
    useMobileSelector: (select: (value: unknown) => unknown) => select(snapshot()),
    useMobileState: snapshot,
    useHostValue: <T,>(
      host: HostClient | null,
      select: (snapshot: HostSnapshot) => T,
      fallback: T,
    ) => (host === null ? fallback : select(host.getSnapshot())),
  };
});
vi.mock("../ui/notifications-context.js", () => ({
  useOptionalMobileNotifications: () => ({
    registration: { signOut: state.notificationSignOut },
  }),
}));
vi.mock("../report-mail.js", () => ({ contactSupport: () => (state.support += 1) }));
for (const [path, name] of [
  ["./settings-general-controller.js", "GeneralSettingsController"],
  ["./settings-account-controller.js", "AccountSettingsController"],
  ["./settings-devices-controller.js", "DevicesSettingsController"],
  ["./settings-ai-controller.js", "AiSettingsController"],
  ["./settings-sign-ins-controller.js", "SignInsSettingsController"],
  ["./settings-external-agents-controller.js", "ExternalAgentsSettingsController"],
] as const)
  vi.doMock(path, () => ({ [name]: () => null }));

const { DeploymentScreen } = await import("./deployment.js");
const { SettingsScreen } = await import("./settings-home.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
let host: MockHostClient | null = null;

const primaryRow: DeploymentRow = {
  accountManaged: true,
  deploymentId: "dep_1",
  kindLabel: "Computer",
  name: "Tim's MacBook Pro",
  origin: "https://mac.example.com",
  signIn: null,
  status: "connected",
  verification: null,
} as unknown as DeploymentRow;

const secondRow: DeploymentRow = {
  ...primaryRow,
  deploymentId: "dep_2",
  name: "Cloud Computer",
} as unknown as DeploymentRow;

beforeEach(() => {
  state.account = {
    available: true,
    detail: null,
    identity: {
      email: "tim@example.com",
      issuer: "https://accounts.example.com",
      subject: "acct_1",
    },
    status: "signed-in",
  };
  state.rows = [primaryRow];
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.dispose();
  host = null;
  state.host = null;
  state.page = null;
  state.pushed = [];
  state.title = null;
  state.support = 0;
  state.navigated = [];
  state.alertCalls = [];
  state.removal = null;
  state.notificationSignOut.mockClear();
  state.signOutAccount.mockClear();
  state.signOutDeployment.mockClear();
});

async function openAccount(options: { readonly attachHost?: boolean } = {}) {
  if (options.attachHost !== false) {
    host = new MockHostClient({ latencyMs: 0 });
    await host.load();
    const base = host.getSnapshot();
    vi.spyOn(host, "getSnapshot").mockReturnValue({
      ...base,
      ownerProfile: { accountBacked: true, name: "Tim Jang", version: "1" },
      user: {
        disabledAt: null,
        displayName: "Timothy",
        email: "tim@example.com",
        emailVerified: true,
        id: "usr_00000000-0000-4000-8000-000000000001" as never,
        image: null,
      },
    });
    state.host = host;
  } else {
    state.host = null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () =>
    root!.render(<DeploymentScreen route={{ params: { deploymentId: "dep_1" } } as never} />),
  );
}

const sections = () => state.page!.sections;
const rowsOf = (key: string): readonly NativeSettingsRow[] =>
  sections().find((section) => section.key === key)?.rows ?? [];
function press(label: string): void {
  const row = sections()
    .flatMap((section) => section.rows)
    .find((candidate) => candidate.label === label);
  if (row?.kind !== "button") throw new Error(`No row ${label}`);
  act(() => row.onPress());
}

describe("Account screen", () => {
  it("shows person identity, Devices, Settings, and Sign out", async () => {
    await openAccount();
    expect(state.title).toBe("Account");
    expect(sections().map(({ key }) => key)).toEqual(["person", "navigation", "sign-out"]);
    expect(rowsOf("person")[0]).toMatchObject({
      detail: "tim@example.com",
      initial: "TJ",
      kind: "text",
      label: "Tim Jang",
    });
    expect(rowsOf("navigation").map(({ label }) => label)).toEqual(["Devices", "Settings"]);
    expect(rowsOf("sign-out").map(({ label }) => label)).toEqual(["Sign out"]);
    expect(sections().find((section) => section.key === "person")?.footer).toBeUndefined();

    state.account = {
      ...state.account,
      identity: { ...state.account.identity!, signInProvider: "apple" },
    };
    await act(async () =>
      root!.render(<DeploymentScreen route={{ params: { deploymentId: "dep_1" } } as never} />),
    );
    expect(sections().find((section) => section.key === "person")?.footer).toEqual({
      text: "Signed in with Apple",
    });

    press("Devices");
    expect(state.pushed).toEqual([{ name: "SettingsDevices", params: { deploymentId: "dep_1" } }]);
    state.pushed = [];
    press("Settings");
    expect(state.pushed).toEqual([{ name: "Settings", params: { deploymentId: "dep_1" } }]);
  });

  it("offers no list of other Opensteers, even while this phone still holds another entry", async () => {
    state.rows = [primaryRow, secondRow];
    await openAccount();
    expect(rowsOf("navigation").map(({ label }) => label)).toEqual(["Devices", "Settings"]);
  });

  it("signs out at once when that takes nothing from this phone, even with its computer unreachable", async () => {
    await openAccount({ attachHost: false });
    expect(state.page).not.toBeNull();
    expect(rowsOf("person")[0]).toMatchObject({
      detail: "tim@example.com",
      initial: "T",
      label: "tim",
    });

    await act(async () => press("Sign out"));
    expect(state.alertCalls).toEqual([]);
    // One account sign-out; it withdraws notifications while the account credential holds.
    expect(state.signOutAccount).toHaveBeenCalledOnce();
    expect(state.notificationSignOut).toHaveBeenCalledOnce();
  });

  it("asks first when this phone leaves the account's Opensteer, and deletes in red", async () => {
    state.removal = { deploymentId: "dep_1", name: "Tim's MacBook Pro", screen: false };
    await openAccount({ attachHost: false });
    press("Sign out");
    expect(state.alertCalls).toHaveLength(1);
    const [title, message, buttons] = state.alertCalls[0] as [
      string,
      string,
      { onPress?: () => void; style?: string; text: string }[],
    ];
    expect(title).toBe("Sign out of Opensteer on this iPhone?");
    expect(message).toBe(
      "When Tim's MacBook Pro receives the sign-out request, this iPhone is removed. Browser profiles kept on this iPhone for it are deleted. You may need to restart the app to finish deleting them. Your agents keep running on Tim's MacBook Pro.",
    );
    expect(buttons.map((button) => [button.text, button.style])).toEqual([
      ["Cancel", "cancel"],
      ["Sign out", "destructive"],
    ]);
    expect(state.signOutAccount).not.toHaveBeenCalled();
    await act(async () => buttons.find((button) => button.text === "Sign out")!.onPress?.());
    expect(state.notificationSignOut).toHaveBeenCalledOnce();
    expect(state.signOutAccount).toHaveBeenCalledOnce();
  });

  it("never says the agents keep running on a computer this phone can't reach", async () => {
    state.rows = [{ ...primaryRow, status: "offline" } as DeploymentRow];
    state.removal = { deploymentId: "dep_1", name: "Tim's MacBook Pro" };
    await openAccount({ attachHost: false });
    press("Sign out");
    const [, message] = state.alertCalls[0] as [string, string];
    expect(message).toBe(
      "When Tim's MacBook Pro receives the sign-out request, this iPhone stays listed only if screen control is set up. Browser profiles kept on this iPhone for it are deleted. You may need to restart the app to finish deleting them. Your agents stay on Tim's MacBook Pro.",
    );
  });

  it("without an account, signs this phone out of that one Opensteer in the shared words", async () => {
    state.account = { available: true, detail: null, identity: null, status: "signed-out" };
    await openAccount({ attachHost: false });
    press("Sign out");
    const [title, message, buttons] = state.alertCalls[0] as [
      string,
      string,
      { onPress?: () => void; style?: string; text: string }[],
    ];
    expect(title).toBe("Sign out of Tim's MacBook Pro on this iPhone?");
    expect(message).toBe(
      "This iPhone forgets its sign-in for Tim's MacBook Pro. Your agents keep running on Tim's MacBook Pro.",
    );
    expect(buttons.map((button) => [button.text, button.style ?? "default"])).toEqual([
      ["Cancel", "cancel"],
      ["Sign out", "default"],
    ]);
    await act(async () => buttons.find((button) => button.text === "Sign out")!.onPress?.());
    expect(state.signOutDeployment).toHaveBeenCalledWith("dep_1");
    expect(state.signOutAccount).not.toHaveBeenCalled();
  });
});

describe("Settings screen", () => {
  it("reaches every remaining setting, Automations, Apps, and support when Opensteer is open", async () => {
    root = createRoot(document.createElement("div"));
    await act(async () =>
      root!.render(<SettingsScreen route={{ params: { deploymentId: "dep_1" } } as never} />),
    );
    const destinations: Record<string, unknown> = {
      Automations: { name: "Schedules", params: { deploymentId: "dep_1" } },
      Apps: { name: "Apps", params: { deploymentId: "dep_1" } },
      AI: { name: "SettingsAI", params: { deploymentId: "dep_1" } },
      Plugins: { name: "SettingsPlugins", params: { deploymentId: "dep_1" } },
      "Sign-ins": { name: "SettingsSignIns", params: { deploymentId: "dep_1" } },
      "Connected agents": { name: "SettingsExternalAgents", params: { deploymentId: "dep_1" } },
      Messaging: { name: "SettingsMessaging", params: { deploymentId: "dep_1" } },
      "Set up Opensteer": { name: "SettingsSetup", params: { deploymentId: "dep_1" } },
      General: { name: "SettingsGeneral", params: { deploymentId: "dep_1" } },
      "Account settings": { name: "SettingsAccount", params: { deploymentId: "dep_1" } },
      "AI sharing": { name: "SettingsAiSharing", params: undefined },
    };
    const { screenPresentations } = await import("../navigation-presentations.js");
    expect(
      rowsOf("agents")
        .slice(0, 3)
        .map((row) => row.label),
    ).toEqual(["Devices", "Plugins", "Connected agents"]);
    expect(rowsOf("agents").find((row) => row.label === "Connected agents")).toMatchObject({
      symbol: "agents",
    });
    for (const [label, destination] of Object.entries(destinations)) {
      state.pushed = [];
      press(label);
      expect(state.pushed, label).toEqual([destination]);
      expect(Object.keys(screenPresentations)).not.toContain(state.pushed[0]!.name);
    }
    press("Contact support");
    expect(state.support).toBe(1);
  });

  it("lists only what works without Opensteer open when reached from root", async () => {
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(<SettingsScreen />));
    expect(sections().flatMap((section) => section.rows.map(({ label }) => label))).toEqual([
      "AI sharing",
      "Contact support",
    ]);
    press("AI sharing");
    expect(state.navigated).toEqual([{ name: "SettingsAiSharing", params: undefined }]);
    press("Contact support");
    expect(state.support).toBe(1);
  });
});
