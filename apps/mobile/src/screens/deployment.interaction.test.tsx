// @vitest-environment happy-dom
import { MockHostClient } from "@opensteer/client/mock";
import { homeKind } from "@opensteer/client/computers";
import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import type { MachineSummary } from "@opensteer/protocol";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeploymentRow } from "../client/deployment-rows.js";
import type { NativeSettingsPageProps, NativeSettingsRow } from "./native-settings-page.types.js";

/*
 * A Home's own page, opened from the sidebar. What can go wrong: a section is missing or out of
 * order; its state reads differently from the sidebar and the list of Homes; a device that needs
 * the person is not amber; a row opens the wrong page, a page of another Home, or presents a
 * modal over the page instead of pushing one; the bar is not titled with the Home's name.
 */

const state = vi.hoisted(() => ({
  host: null as HostClient | null,
  page: null as NativeSettingsPageProps | null,
  pushed: [] as { readonly name: string; readonly params?: unknown }[],
  title: null as string | null,
  rows: [] as DeploymentRow[],
  cloud: new Set<string>(),
  support: 0,
  navigated: [] as { readonly name: string; readonly params?: unknown }[],
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (choices: { ios?: unknown }) => choices.ios },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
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
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileState: () => ({ rows: state.rows }),
  useHostValue: <T,>(host: HostClient, select: (snapshot: HostSnapshot) => T) =>
    select(host.getSnapshot()),
}));
vi.mock("./cloud-computer-ids.js", () => ({ useCloudComputerIds: () => state.cloud }));
vi.mock("../computers/home-kind.js", async (original) => ({
  ...(await original<typeof import("../computers/home-kind.js")>()),
  usePhoneHome: (input: { exposure: "loopback" | "networked" | undefined }) => ({
    kind: homeKind({
      exposure: input.exposure,
      homeKind: "mac",
      deploymentId: "dep_1",
      hostedHere: false,
      account: null,
    }),
    computer: null,
  }),
}));
vi.mock("../iphone-apps/context.js", () => ({
  useIphoneApps: () => ({}),
  useIphoneAppsState: () => ({ snapshot: { enrollment: null } }),
}));
vi.mock("../report-mail.js", () => ({ contactSupport: () => (state.support += 1) }));
// Settings' Home pages, which the Settings page with no Home open never draws.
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

const homeRow: DeploymentRow = {
  accountManaged: false,
  deploymentId: "dep_1",
  kindLabel: "Mac",
  name: "Studio",
  origin: "http://127.0.0.1",
  signIn: null,
  status: "connected",
  verification: null,
} as unknown as DeploymentRow;

beforeEach(() => {
  state.rows = [homeRow];
  state.cloud = new Set();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.dispose();
  host = null;
  Object.assign(state, {
    host: null,
    page: null,
    pushed: [],
    title: null,
    support: 0,
    navigated: [],
  });
});

async function open(machines?: (current: readonly MachineSummary[]) => MachineSummary[]) {
  host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  if (machines) {
    const snapshot = host.getSnapshot();
    const shown = { ...snapshot, machines: machines(snapshot.machines) };
    vi.spyOn(host, "getSnapshot").mockReturnValue(shown);
  }
  state.host = host;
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

describe("a Home's own page", () => {
  it("lists its state, devices, what agents use, what runs on its own, its settings and support, in order", async () => {
    await open();
    expect(state.title).toBe("Studio");
    expect(sections().map(({ key, title }) => [key, title])).toEqual([
      ["status", ""],
      ["devices", "Devices"],
      ["agents", "For your agents"],
      ["on-its-own", ""],
      ["settings", "Settings"],
      ["support", ""],
    ]);
    expect(rowsOf("agents").map(({ label }) => label)).toEqual([
      "AI",
      "Plugins",
      "Sign-ins",
      "Connected agents",
      "Messaging",
    ]);
    expect(rowsOf("on-its-own").map(({ label }) => label)).toEqual(["Automations", "Apps"]);
    expect(rowsOf("settings").map(({ label }) => label)).toEqual([
      "Set up Opensteer",
      "General",
      "Account",
      "AI sharing",
    ]);
    // Every row leads with a symbol where the row draws one.
    for (const row of sections().flatMap((section) => section.rows))
      if (row.kind === "button") expect(row.symbol, row.label).toBeDefined();
  });

  it("says its state in the sidebar's and the list's words, with its kind", async () => {
    await open();
    expect(rowsOf("status")[0]).toMatchObject({
      kind: "status",
      tone: "good",
      label: "Connected · Mac",
    });
    expect(rowsOf("status")[0]).not.toHaveProperty("detail");
    act(() => root!.unmount());
    state.rows = [{ ...homeRow, status: "reconnecting" } as DeploymentRow];
    state.cloud = new Set(["dep_1"]);
    root = createRoot(document.createElement("div"));
    await act(async () =>
      root!.render(<DeploymentScreen route={{ params: { deploymentId: "dep_1" } } as never} />),
    );
    expect(rowsOf("status")[0]).toMatchObject({
      tone: "attention",
      label: "Reconnecting · Cloud Computer",
    });
  });

  it("pushes each of this Home's pages with this Home, and nothing else", async () => {
    await open();
    const destinations: Record<string, unknown> = {
      "Your Opensteers": { name: "Deployments", params: undefined },
      "Add and manage devices": { name: "SettingsDevices", params: { deploymentId: "dep_1" } },
      AI: { name: "SettingsAI", params: { deploymentId: "dep_1" } },
      Plugins: { name: "SettingsPlugins", params: { deploymentId: "dep_1" } },
      "Sign-ins": { name: "SettingsSignIns", params: { deploymentId: "dep_1" } },
      "Connected agents": { name: "SettingsExternalAgents", params: { deploymentId: "dep_1" } },
      Messaging: { name: "SettingsMessaging", params: { deploymentId: "dep_1" } },
      Automations: { name: "Schedules", params: { deploymentId: "dep_1" } },
      Apps: { name: "Apps", params: { deploymentId: "dep_1" } },
      "Set up Opensteer": { name: "SettingsSetup", params: { deploymentId: "dep_1" } },
      General: { name: "SettingsGeneral", params: { deploymentId: "dep_1" } },
      Account: { name: "SettingsAccount", params: { deploymentId: "dep_1" } },
      "AI sharing": { name: "SettingsAiSharing", params: undefined },
    };
    const { screenPresentations } = await import("../navigation-presentations.js");
    for (const [label, destination] of Object.entries(destinations)) {
      state.pushed = [];
      press(label);
      expect(state.pushed, label).toEqual([destination]);
      expect(Object.keys(screenPresentations)).not.toContain(state.pushed[0]!.name);
    }
    press("Contact support");
    expect(state.support).toBe(1);
    expect(state.navigated).toEqual([]);
  });

  it("lists each device, amber when it needs the person, and opens its own page", async () => {
    await open((machines) => [
      ...machines,
      {
        ...machines[0]!,
        id: "mch_update",
        name: "Old laptop",
        status: "needs-update",
        isHome: false,
      } as MachineSummary,
    ]);
    const devices = rowsOf("devices").filter((row) => row.label !== "Add and manage devices");
    expect(devices.length).toBeGreaterThan(0);
    const behind = devices.find((row) => row.label === "Old laptop");
    expect(behind).toMatchObject({ kind: "button", tone: "attention", opens: true });
    expect(rowsOf("devices").at(-1)?.label).toBe("Add and manage devices");
    press("Old laptop");
    expect(state.pushed).toEqual([
      { name: "SettingsDeviceDetail", params: { deploymentId: "dep_1", machineId: "mch_update" } },
    ]);
  });

  it("shows the gate, not another Home's page, while this Home is not the open one", async () => {
    root = createRoot(document.createElement("div"));
    await act(async () =>
      root!.render(<DeploymentScreen route={{ params: { deploymentId: "dep_1" } } as never} />),
    );
    expect(state.page).toBeNull();
    // The bar already has the Home's name.
    expect(state.title).toBe("Studio");
  });
});

describe("Settings with no Home open", () => {
  it("lists only what works without a Home, and pushes AI sharing", async () => {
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
