// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { clientDisplayName } from "@opensteer/client/feedback";
import { createId } from "@opensteer/core";
import { MockHostClient } from "@opensteer/client/mock";
import type { NativeSettingsPageProps, NativeSettingsRow } from "./native-settings-page.types.js";
const state = vi.hoisted(() => ({
  account: { identity: null, available: false } as object,
  openURL: vi.fn(async () => undefined),
  page: null as NativeSettingsPageProps | null,
  remote: null as import("@opensteer/protocol").PersonalRemoteAdministrationStatus | null,
  request: vi.fn(async () => undefined),
  calls: [] as string[],
  navigate: vi.fn(),
  remove: vi.fn(async () => undefined),
  host: null as MockHostClient | null,
  rows: [] as { deploymentId: string; name: string; status: string }[],
  removal: null as { deploymentId: string; name: string; screen?: boolean } | null,
  enrollment: null as { state: string; deploymentId: string; runnerId?: string } | null,
}));
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Linking: { openURL: state.openURL },
  Platform: { OS: "ios" },
}));
vi.mock("../iphone-apps/context.js", () => ({
  useIphoneApps: () => null,
  useIphoneAppsState: () => ({ snapshot: { enrollment: null } }),
  useOptionalIphoneApps: () => ({
    getState: () => ({ snapshot: { enrollment: state.enrollment } }),
  }),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: state.navigate, goBack: vi.fn() }),
}));
vi.mock("@opensteer/client/react", async (original) => ({
  ...(await original<typeof import("@opensteer/client/react")>()),
  usePersonalRemoteAccess: () => ({
    status: state.remote,
    error: null,
    working: false,
    request: state.request,
  }),
}));
vi.mock("../client/mobile-client.js", () => ({ operationDetail: () => "Failed" }));
const mobile = {
  accountSignOutRemoves: () => state.removal,
  countUnsent: () => ({ messages: 0, drafts: 0 }),
  getSnapshot: () => ({ rows: state.rows, selection: { hostClient: state.host } }),
  signOutAccount: vi.fn(async (options?: { readonly withdraw?: () => Promise<void> }) => {
    await options?.withdraw?.();
    state.calls.push("account");
  }),
  portalOrigin: "https://portal.test",
  removeHostSession: state.remove,
  signInAccount: vi.fn(async () => void state.calls.push("sign-in")),
  linkSelectedPersonalAccount: vi.fn(async () => void state.calls.push("link")),
};
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => mobile,
  useMobileState: () => ({
    account: { account: state.account },
    rows: state.rows,
    selection: { hostClient: state.host, deploymentId: "deployment" },
  }),
  useHostValue: <T,>(_host: unknown, _select: unknown, detached: T) => detached,
}));
vi.mock("../ui/notifications-context.js", () => ({
  useMobileNotifications: () => ({
    registration: { signOut: async () => void state.calls.push("notifications") },
  }),
}));
vi.mock("./native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    if (!props.sheet) state.page = props;
    return null;
  },
}));
const { AccountSettingsController } = await import("./settings-account-controller.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const signedIn = {
  available: true,
  detail: null,
  identity: { email: "person@example.test", issuer: "https://accounts.test", subject: "acct" },
  status: "signed-in",
};

afterEach(() => {
  state.host?.dispose();
  state.host = null;
  state.remote = null;
  state.account = { identity: null, available: false };
  state.rows = [];
  state.removal = null;
  state.enrollment = null;
  state.calls = [];
  state.request.mockClear();
  mobile.signInAccount.mockClear();
  mobile.linkSelectedPersonalAccount.mockClear();
});

const login = {
  id: createId("authSession"),
  createdAt: "2026-11-01T00:00:00Z",
  lastSeenAt: "2026-11-01T00:00:00Z",
  expiresAt: "2026-11-15T00:00:00Z",
  absoluteExpiresAt: "2026-12-01T00:00:00Z",
  deviceLabel: "Chrome on Mac",
  current: false,
  form: "computer" as const,
  deviceId: null,
};
const mac = {
  ...login,
  id: createId("authSession"),
  deviceId: createId("runner"),
  deviceLabel: "Studio Mac",
};
const main = {
  ...mac,
  id: createId("authSession"),
  deviceId: "rnr_11111111-1111-4111-8111-111111111111",
  deviceLabel: "Mac mini",
};
async function mount(element: React.ReactElement) {
  const host = new MockHostClient({
    latencyMs: 0,
    sessions: [
      mac,
      main,
      login,
      {
        ...login,
        id: createId("authSession"),
        current: true,
        deviceLabel: "This phone",
        form: "mobile",
      },
    ],
  });
  await host.load();
  state.host = host;
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(element));
  return root;
}

function row(section: string, key: string): NativeSettingsRow {
  const found = state
    .page!.sections.find((candidate) => candidate.key === section)
    ?.rows.find((candidate) => candidate.key === key);
  if (!found) throw new Error(`Missing ${section}/${key}`);
  return found;
}

function press(found: NativeSettingsRow): Promise<void> {
  if (!("onPress" in found)) throw new Error(`${found.key} is not pressable`);
  return act(async () => found.onPress());
}

it("keeps a device out of Account and still offers Sign out for a browser", async () => {
  const root = await mount(<AccountSettingsController />);
  try {
    const rows = state.page!.sections.find((section) => section.key === "sessions")!.rows;
    expect(rows.map((row) => row.key)).not.toContain(mac.id);
    expect(row("sessions", login.id)).toMatchObject({ actions: [{ label: "Sign out" }] });
    expect(row("sessions", main.id)).toMatchObject({ actions: [{ label: "Sign out" }] });
    await press(row("sessions", "devices"));
    expect(state.navigate).toHaveBeenCalledWith("SettingsDevices", { deploymentId: "deployment" });
    await act(async () => root.render(<AccountSettingsController sessionId={mac.id} />));
    expect(row("session", "devices")).toMatchObject({
      label: "Manage devices",
      detail: expect.stringContaining(mac.deviceLabel),
    });
    expect(
      state.page!.sections.flatMap((section) => section.rows.map((row) => row.key)),
    ).not.toContain("sign-out");
  } finally {
    act(() => root.unmount());
  }
});

it("does not send someone looking for a former browser login to Devices", async () => {
  const root = await mount(<AccountSettingsController sessionId={createId("authSession")} />);
  try {
    expect(row("session", "missing")).toMatchObject({ label: "This sign-in is no longer listed." });
  } finally {
    act(() => root.unmount());
  }
});

it("explains that signing out a main computer ends this login only", async () => {
  const root = await mount(<AccountSettingsController sessionId={main.id} />);
  try {
    await press(row("session", "sign-out"));
    const { Alert } = await import("react-native");
    expect(vi.mocked(Alert.alert).mock.calls.at(-1)?.[1]).toBe(
      "This ends only the selected sign-in. The computer stays in Devices.",
    );
  } finally {
    act(() => root.unmount());
  }
});

it("pushes session identity only, then confirms Sign out in its detail", async () => {
  const root = await mount(<AccountSettingsController />);
  try {
    const first = state.page!.sections.find((section) => section.key === "sessions")!.rows[0]!;
    await press(first);
    expect(state.navigate).toHaveBeenCalledWith("SettingsSessionDetail", {
      deploymentId: "deployment",
      sessionId: first.key,
    });
    await act(async () => root.render(<AccountSettingsController sessionId={first.key} />));
    // Signing out keeps that Opensteer listed here, with Sign in.
    const opensteer = state.host!.getSnapshot().identityConfig!.deployment.name;
    expect(state.page!.sections.find((section) => section.key === "session")?.footer).toEqual({
      text: `Signing out here signs this iPhone out of ${opensteer}. ${opensteer} stays in your list to sign in again.`,
    });
    await press(row("session", "sign-out"));
    expect(state.remove).not.toHaveBeenCalled();
    const { Alert } = await import("react-native");
    // This phone's own session: the words every place that signs it out of one Opensteer uses.
    // Not one of that Opensteer's devices here, it only forgets the sign-in: nothing is red.
    const name = state.host!.getSnapshot().identityConfig!.deployment.name;
    const [title, detail, buttons] = vi.mocked(Alert.alert).mock.calls.at(-1)!;
    expect(title).toBe(`Sign out of ${name} on this iPhone?`);
    expect(detail).toBe(
      `This iPhone forgets its sign-in for ${name}. Your agents stay on ${clientDisplayName(name)}.`,
    );
    expect(buttons?.map((button) => [button.text, button.style ?? "default"])).toEqual([
      ["Cancel", "cancel"],
      ["Sign out", "default"],
    ]);
    const confirm = buttons!.find((button) => button.text === "Sign out")!;
    await act(async () => confirm.onPress?.());
    expect(state.remove).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});

it("signs this phone's own session out of the Opensteer it is a device of, deleting its browser profiles", async () => {
  state.enrollment = { state: "enrolled", deploymentId: "deployment", runnerId: "rnr_not_listed" };
  state.rows = [{ deploymentId: "deployment", name: "Studio", status: "connected" }];
  const root = await mount(<AccountSettingsController />);
  try {
    const current = state.page!.sections.find((section) => section.key === "sessions")!.rows[0]!;
    if (!("actions" in current) || !current.actions) throw new Error("No session actions");
    await act(async () => current.actions![0]!.onPress());
    const { Alert } = await import("react-native");
    const name = state.host!.getSnapshot().identityConfig!.deployment.name;
    const [title, detail, buttons] = vi.mocked(Alert.alert).mock.calls.at(-1)!;
    expect(title).toBe(`Sign out of ${name} on this iPhone?`);
    // Its screen control there isn't known from this list: it says what is true either way.
    expect(detail).toBe(
      `When ${name} receives the sign-out request, this iPhone stays listed only if screen control is set up. Browser profiles kept on this iPhone for it are deleted. You may need to restart the app to finish deleting them. Your agents keep running on ${clientDisplayName(name)}.`,
    );
    expect(buttons?.map((button) => [button.text, button.style ?? "default"])).toEqual([
      ["Cancel", "cancel"],
      ["Sign out", "destructive"],
    ]);
  } finally {
    act(() => root.unmount());
  }
});

it("signs this phone out of the account at once when that takes nothing from it", async () => {
  state.account = signedIn;
  const root = await mount(<AccountSettingsController />);
  try {
    const signOut = row("account-actions", "account-sign-out");
    // Only deleting data is red.
    expect(signOut).not.toHaveProperty("destructive", true);
    expect(row("account-actions", "account-delete")).toHaveProperty("destructive", true);
    const { Alert } = await import("react-native");
    vi.mocked(Alert.alert).mockClear();
    await press(signOut);
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(state.calls).toEqual(["notifications", "account"]);
  } finally {
    act(() => root.unmount());
  }
});

it("asks first when this phone leaves the account's Opensteer, naming where its agents keep running", async () => {
  state.account = signedIn;
  state.rows = [{ deploymentId: "deployment", name: "Studio", status: "connected" }];
  state.removal = { deploymentId: "deployment", name: "Studio", screen: true };
  const root = await mount(<AccountSettingsController />);
  try {
    await press(row("account-actions", "account-sign-out"));
    const { Alert } = await import("react-native");
    const [title, detail, buttons] = vi.mocked(Alert.alert).mock.calls.at(-1)!;
    expect(title).toBe("Sign out of Opensteer on this iPhone?");
    expect(detail).toBe(
      "When Studio receives the sign-out request, this iPhone stays listed with screen control only. Browser profiles kept on this iPhone for it are deleted. You may need to restart the app to finish deleting them. Your agents keep running on Studio.",
    );
    expect(buttons?.map((button) => [button.text, button.style ?? "default"])).toEqual([
      ["Cancel", "cancel"],
      ["Sign out", "destructive"],
    ]);
    expect(state.calls).toEqual([]);
    await act(async () => buttons!.find((button) => button.text === "Sign out")!.onPress?.());
    expect(state.calls).toEqual(["notifications", "account"]);
  } finally {
    act(() => root.unmount());
  }
});

it("sends only a signed-in person to the portal to delete their Account", async () => {
  state.account = { available: true, detail: null, identity: null, status: "signed-out" };
  const root = await mount(<AccountSettingsController />);
  try {
    expect(state.page!.sections.some((section) => section.key === "account-actions")).toBe(false);
    state.account = signedIn;
    await act(async () => root.render(<AccountSettingsController key="signed-in" />));
    await press(row("account-actions", "account-delete"));
    expect(state.openURL).toHaveBeenCalledWith("https://portal.test/account/delete");
  } finally {
    act(() => root.unmount());
  }
});
