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
}));
vi.mock("react-native", () => ({ Platform: { OS: "ios" }, Alert: { alert: () => undefined } }));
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
    rows: [{ deploymentId: "dep_fixture", name: "Opensteer" }],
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
  useIphoneApps: () => ({}),
  useIphoneAppsState: () => ({ snapshot: { enrollment: null, deviceName: "Alex's iPhone" } }),
}));
vi.mock("../phone-setup/phone-setup.js", () => ({ phoneMembership: () => ({ state: "none" }) }));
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
