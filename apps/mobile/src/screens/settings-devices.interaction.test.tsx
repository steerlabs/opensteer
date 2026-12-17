// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HomeKindFact } from "@opensteer/client/computers";
import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import type { NativeSettingsPageProps, NativeSettingsRow } from "./native-settings-page.types.js";

const state = vi.hoisted(() => ({
  host: null as HostClient | null,
  page: null as NativeSettingsPageProps | null,
  home: null as HomeKindFact | null,
  navigated: [] as { route: string; params: unknown }[],
  settingUp: null as string | null,
  membership: { state: "none" } as { state: string; deploymentName?: string },
  enrollment: null as { state: string; deploymentId: string; runnerId: string } | null,
  /** What this phone's leave takes, as the controller decides it. */
  leaving: null as { deploymentId: string; screen?: boolean } | null,
  rows: [{ deploymentId: "dep_fixture", name: "Opensteer" }] as {
    deploymentId: string;
    name: string;
    status?: string;
  }[],
  sheets: [] as { title?: string; message?: string; options: string[] }[],
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Alert: { alert: () => undefined },
  ActionSheetIOS: {
    showActionSheetWithOptions: (options: {
      title?: string;
      message?: string;
      options: string[];
    }) => state.sheets.push(options),
  },
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    setOptions: () => undefined,
    navigate: (route: string, params: unknown) => state.navigated.push({ route, params }),
  }),
}));
vi.mock("../navigation-header.js", () => ({ headerActions: () => ({}) }));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => ({}),
  useMobileState: () => ({
    rows: state.rows,
    selection: { deploymentId: "dep_fixture", hostClient: state.host },
  }),
  useHostValue: <T,>(
    host: HostClient | null,
    select: (snapshot: HostSnapshot) => T,
    detached: T,
  ) => (host === null ? detached : select(host.getSnapshot())),
}));
vi.mock("../computers/home-kind.js", () => ({
  selectHomeExposure: () => undefined,
  selectHomeKind: () => undefined,
  selectHomeDeploymentId: () => null,
  usePhoneHome: () => ({ kind: state.home, computer: null }),
}));
vi.mock("../iphone-apps/context.js", () => ({
  useIphoneApps: () => ({ owner: { leaving: () => state.leaving } }),
  useIphoneAppsState: () => ({
    snapshot: { enrollment: state.enrollment, deviceName: "Alex's iPhone" },
  }),
}));
vi.mock("../phone-setup/phone-setup.js", () => ({ phoneMembership: () => state.membership }));
vi.mock("../phone-setup/move-phone-here.js", () => ({ movePhoneHere: async () => undefined }));
vi.mock("./open-task.js", () => ({ useOpenTask: () => ({}) }));
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
vi.mock("./change-main-computer.js", () => ({ ChangeMainComputer: () => null }));
// The sheet draws nothing here, so neither does what it holds.
vi.mock("./add-device-guide.js", () => ({
  AddDeviceGuide: () => null,
  addDeviceGuideSections: () => [],
}));
vi.mock("./device-app-setup-sheet.js", () => ({
  DeviceAppSetupSheet: ({ definition }: { definition: { id: string } }) => {
    state.settingUp = definition.id;
    return null;
  },
}));
vi.mock("./native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    if (props.sections.some(({ key }) => key === "main")) state.page = props;
    return null;
  },
}));
const { DevicesSettingsController } = await import("./settings-devices-controller.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  state.page = null;
  state.host = null;
  state.home = null;
  state.navigated.length = 0;
  state.settingUp = null;
  state.membership = { state: "none" };
  state.enrollment = null;
  state.leaving = null;
  state.rows = [{ deploymentId: "dep_fixture", name: "Opensteer" }];
  state.sheets = [];
});

async function render(home: HomeKindFact, run: () => Promise<void>, accessRulesAvailable = false) {
  const host = new MockHostClient({ latencyMs: 0, accessRulesAvailable });
  host.connection.start();
  await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"), {
    timeout: 2000,
  });
  await vi.waitFor(() => expect(host.getSnapshot().machines.length).toBeGreaterThan(0));
  state.host = host;
  state.home = home;
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<DevicesSettingsController />));
    await vi.waitFor(() => expect(state.page).not.toBeNull());
    await run();
  } finally {
    act(() => root.unmount());
    host.dispose();
  }
}

const section = (key: string) => state.page!.sections.find((candidate) => candidate.key === key);
const label = (row: NativeSettingsRow) =>
  row.kind === "button" ? `${row.label} — ${row.detail ?? ""}` : row.label;

it.each([
  {
    known: "not known",
    leaving: { deploymentId: "dep_studio" },
    leaves:
      "The Opensteer app on this iPhone signs out of Studio. If screen control is set up there, the iPhone stays with screen control only.",
  },
  {
    known: "as Studio last said",
    leaving: { deploymentId: "dep_studio", screen: true },
    leaves: "This iPhone stays in Studio with screen control only.",
  },
])(
  "asks before using this phone here, leaving the other Opensteer in the shared words: $known",
  async ({ leaving, leaves }) => {
    state.membership = { state: "elsewhere", deploymentName: "Studio" };
    state.enrollment = { state: "enrolled", deploymentId: "dep_studio", runnerId: "rnr_elsewhere" };
    state.leaving = leaving;
    state.rows = [
      { deploymentId: "dep_fixture", name: "Opensteer" },
      { deploymentId: "dep_studio", name: "Studio", status: "connected" },
    ];
    await render({ kind: "mac", from: "exposure" }, async () => {
      const here = state
        .page!.sections.flatMap((candidate) => candidate.rows)
        .find((row) => row.key === "this-phone");
      if (here?.kind !== "button") throw new Error("This phone isn't offered here");
      await act(async () => here.onPress());
      expect(state.sheets.at(-1)).toMatchObject({
        title: "Use this iPhone here instead?",
        message: `${leaves} Browser profiles kept on this iPhone for it are deleted. Your agents keep running on Studio. Then you set it up here.`,
        options: ["Use it here", "Cancel"],
        destructiveButtonIndex: 0,
      });
    });
  },
);

it("opens Apple Messages setup from Device data tools", async () => {
  await render({ kind: "mac", from: "exposure" }, async () => {
    await vi.waitFor(() => expect(section("device-data-tools")?.title).toBe("Device data tools"));
    const messages = section("device-data-tools")?.rows.find(
      (row) => row.label === "Apple Messages",
    );
    expect(messages).toMatchObject({
      kind: "button",
      detail: expect.stringMatching(/^Requires a Mac · /u),
    });
    if (messages?.kind !== "button") throw new Error("Missing Messages setup");
    await act(async () => messages.onPress?.());
    expect(state.settingUp).toBe("apple-messages");
  });
});

it("leads with where your agents run, once, then lists other Computers and Phones", async () => {
  await render({ kind: "mac", from: "exposure" }, async () => {
    const main = section("main");
    expect(main?.title).toBe("Your agents run on");
    expect(main?.rows.map(label)).toEqual(["Mac mini — Awake"]);
    expect(main?.footer?.text).toBe(
      "Opensteer runs on Mac mini. Agents reach your other devices through it.",
    );
    const computers = section("computers");
    expect(computers?.title).toBe("Computers");
    const lines = computers!.rows.map(label);
    expect(lines.some((line) => line.startsWith("Mac mini"))).toBe(false);
    expect(lines.some((line) => line.startsWith("Alex's MacBook Pro — Awake"))).toBe(true);
    expect(lines.some((line) => line.startsWith("Studio iMac — Asleep"))).toBe(true);

    const phones = section("phones");
    expect(phones?.title).toBe("Phones");
    expect(phones?.rows.length).toBeGreaterThan(0);

    const row = main!.rows[0];
    if (row?.kind !== "button") throw new Error("The Main computer row does not open");
    await act(async () => row.onPress());
    expect(state.navigated).toEqual([
      {
        route: "SettingsDeviceDetail",
        params: {
          deploymentId: "dep_fixture",
          machineId: "rnr_11111111-1111-4111-8111-111111111111",
        },
      },
    ]);
  });
});

it("names a Cloud Computer main computer for what it is", async () => {
  await render({ kind: "cloud", from: "account" }, async () => {
    expect(section("main")?.rows.map(label)).toEqual(["Cloud Computer — On"]);
  });
});

it("groups the devices with current presets, keeping status and opening the same device route", async () => {
  await render(
    { kind: "mac", from: "exposure" },
    async () => {
      await vi.waitFor(() =>
        expect(label(section("main")!.rows[0]!)).toContain("Full access, 4 changed"),
      );
      expect(section("device-data-tools")).toBeUndefined();
      expect(section("phones")?.title).toBe("Other devices");
      const air = section("phones")?.rows.find((r) => r.label === "MacBook Air");
      expect(air).toMatchObject({ detail: "Full access, 1 changed · Awake" });
      if (air?.kind !== "button") throw new Error("missing Mac");
      await act(async () => air.onPress());
      expect(state.navigated.at(-1)).toMatchObject({
        route: "SettingsDeviceDetail",
        params: { machineId: air.key },
      });
    },
    true,
  );
});
