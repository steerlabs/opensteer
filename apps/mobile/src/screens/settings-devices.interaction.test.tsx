// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient, mockCompanyState, mockIphoneRunnerId } from "@opensteer/client/mock";
import type { HomeKindFact } from "@opensteer/client/computers";
import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { homeOff } from "./home-off.test-support.js";
import type { NativeSettingsPageProps, NativeSettingsRow } from "./native-settings-page.types.js";

const state = vi.hoisted(() => ({
  /** What the screen last put in its bar. */
  bar: null as object | null,
  host: null as HostClient | null,
  page: null as NativeSettingsPageProps | null,
  /** The gate stands in the page's place. */
  gate: false,
  guide: vi.fn(() => []),
  home: null as HomeKindFact | null,
  navigated: [] as { route: string; params: unknown }[],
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
    setOptions: (options: object) => void (state.bar = options),
    navigate: (route: string, params: unknown) => state.navigated.push({ route, params }),
  }),
}));
vi.mock("../navigation-header.js", () => ({
  headerActions: ({ right }: { right: { label: string } }) => ({ plus: right.label }),
}));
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
    snapshot: {
      connection: "online",
      deviceName: "Alex's iPhone",
      enrollment: state.enrollment,
      issue: null,
      issueMessage: null,
    },
  }),
}));
vi.mock("../phone-setup/phone-membership.js", () => ({ phoneMembership: () => state.membership }));
vi.mock("../phone-setup/move-phone-here.js", () => ({ movePhoneHere: async () => undefined }));
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
// The sheet draws nothing here, so neither does what it holds.
vi.mock("./add-device-guide.js", () => ({
  AddDeviceGuide: () => null,
  addDeviceGuideSections: state.guide,
}));
vi.mock("./deployment-gate.js", () => ({
  useAttachedHost: () => state.host,
  DeploymentGate: () => {
    state.gate = true;
    return null;
  },
}));
vi.mock("./native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    if (props.sections.some(({ key }) => key === "main" || key === "ready")) state.page = props;
    return null;
  },
}));
const { DevicesSettingsController } = await import("./settings-devices-controller.js");
const { SettingsSetupScreen } = await import("./settings-setup.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  state.page = null;
  state.gate = false;
  state.guide.mockClear();
  state.host = null;
  state.home = null;
  state.navigated.length = 0;
  state.membership = { state: "none" };
  state.enrollment = null;
  state.leaving = null;
  state.rows = [{ deploymentId: "dep_fixture", name: "Opensteer" }];
  state.sheets = [];
});

async function render(
  home: HomeKindFact,
  run: () => Promise<void>,
  patch: (snapshot: HostSnapshot) => Partial<HostSnapshot> = () => ({}),
  page = <DevicesSettingsController />,
) {
  const host = new MockHostClient({ latencyMs: 0 });
  host.connection.start();
  await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"), {
    timeout: 2000,
  });
  await vi.waitFor(() => expect(host.getSnapshot().machines.length).toBeGreaterThan(0));
  const snapshot = { ...host.getSnapshot(), ...patch(host.getSnapshot()) };
  vi.spyOn(host, "getSnapshot").mockReturnValue(snapshot);
  state.host = host;
  state.home = home;
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(page));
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

it.each(["cloud", "server"] as const)(
  "gives Add a device only a server’s own address when the Home is %s",
  async (kind) => {
    const publicOrigin = "https://home.example";
    await render(
      { kind, from: "home" },
      async () => {
        expect(state.guide).toHaveBeenCalledWith(
          expect.objectContaining({
            mac: expect.objectContaining({ publicOrigin: kind === "server" ? publicOrigin : null }),
          }),
        );
      },
      (snapshot) => ({
        identityConfig: {
          ...snapshot.identityConfig!,
          exposure: "networked",
          homeKind: kind === "cloud" ? "cloud-computer" : "server",
          portalOrigin: null,
          publicOrigin,
        },
      }),
    );
  },
);

it.each([
  {
    known: "not known",
    leaving: { deploymentId: "dep_studio" },
    leaves:
      "When Studio receives the sign-out request, this iPhone stays listed only if screen control is set up.",
  },
  {
    known: "as Studio last said",
    leaving: { deploymentId: "dep_studio", screen: true },
    leaves:
      "When Studio receives the sign-out request, this iPhone stays listed with screen control only.",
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
        message: `${leaves} Browser profiles kept on this iPhone for it are deleted. You may need to restart the app to finish deleting them. Your agents keep running on Studio. Then you set it up here.`,
        options: ["Use it here", "Cancel"],
        destructiveButtonIndex: 0,
      });
    });
  },
);

it("draws the main computer once its row can open, not from its name alone", async () => {
  await render(
    { kind: "mac", from: "exposure" },
    async () => expect(section("main")?.rows[0]).toMatchObject({ kind: "placeholder" }),
    ({ loadedResources }) => ({
      machines: [],
      loadedResources: loadedResources.filter((kind) => kind !== "machine"),
    }),
  );
});

const cloudWithoutMac = ({ identityConfig, machines }: HostSnapshot): Partial<HostSnapshot> => ({
  identityConfig: { ...identityConfig!, homeKind: "cloud-computer" },
  machines: machines.filter((machine) => machine.kind !== "computer"),
});

it("also omits device offers from Setup on a Cloud Computer without a Mac", async () => {
  await render(
    { kind: "cloud", from: "home" },
    async () => {
      expect(section("ready")?.rows.length).toBeGreaterThan(0);
      expect(section("moreDevices")).toBeUndefined();
      expect(
        state
          .page!.sections.flatMap((s) => s.rows)
          .map(label)
          .join(" "),
      ).not.toContain("Add your Mac");
    },
    cloudWithoutMac,
    <SettingsSetupScreen route={{ params: { deploymentId: "dep_fixture" } }} />,
  );
});

it.each(["needs-setup", "finish-setup", "elsewhere"])(
  "offers the website instead of setting up or moving this phone to a Cloud Computer without a Mac (%s)",
  async (membership) => {
    state.membership = { state: membership, deploymentName: "Studio" };
    if (membership === "elsewhere")
      state.enrollment = { state: "enrolled", deploymentId: "dep_studio", runnerId: "rnr_other" };
    await render(
      { kind: "cloud", from: "home" },
      async () => {
        const rows = state.page!.sections.flatMap((candidate) => candidate.rows);
        expect(rows.map(label).join("\n")).not.toMatch(/Finish setting up|Use it here instead/u);
        expect(rows.some((row) => row.key === "this-phone")).toBe(false);
        expect(section("main")?.footer?.text).toBe("Please use the website for now.");
      },
      cloudWithoutMac,
    );
  },
);

it("offers Add and phone setup on a Cloud Computer with only an offline Mac", async () => {
  state.membership = { state: "needs-setup" };
  await render(
    { kind: "cloud", from: "home" },
    async () => {
      expect(state.bar).toEqual({ plus: "Add a device" });
      const phone = section("others")?.rows.find((row) => row.key === "this-phone");
      if (phone?.kind !== "button") throw new Error("Missing phone setup");
      await act(async () => phone.onPress());
      expect(state.navigated).toEqual([
        { route: "SetUpPhone", params: { deploymentId: "dep_fixture" } },
      ]);
    },
    ({ identityConfig, machines, environments }) => ({
      identityConfig: { ...identityConfig!, homeKind: "cloud-computer" },
      machines: machines.filter((m) => m.kind !== "computer" || m.status === "offline"),
      environments: environments.map((env) => ({ ...env, guestComputer: true as const })),
    }),
  );
});

it("keeps enrolled phone controls but offers no Mac or phone guide on a Cloud Computer without a Mac", async () => {
  state.membership = { state: "ready" };
  state.enrollment = {
    state: "enrolled",
    deploymentId: "dep_fixture",
    runnerId: mockIphoneRunnerId,
  };
  await render(
    { kind: "cloud", from: "home" },
    async () => {
      expect(state.bar).toMatchObject({ headerRight: undefined });
      expect(section("main")?.rows).toHaveLength(1);
      expect(state.guide).not.toHaveBeenCalled();
      const phone = section("others")?.rows.find((row) => row.key === mockIphoneRunnerId);
      if (phone?.kind !== "button") throw new Error("Missing enrolled phone");
      expect(phone.detail).toContain("This device");
      await act(async () => phone.onPress());
      expect(state.navigated).toEqual([
        {
          route: "SettingsDeviceDetail",
          params: { deploymentId: "dep_fixture", machineId: mockIphoneRunnerId },
        },
      ]);
    },
    cloudWithoutMac,
  );
});

it("keeps Add a device off with the reason while the company takes no other device", async () => {
  await render(
    { kind: "mac", from: "exposure" },
    async () => {
      expect(section("add")).toMatchObject({
        rows: [{ kind: "text", label: "Add a device" }],
        footer: { text: "Not allowed by Acme." },
      });
      expect(state.bar).toMatchObject({ headerRight: undefined });
    },
    () => ({ company: mockCompanyState("limited") }),
  );
  await render({ kind: "mac", from: "exposure" }, async () => {
    expect(section("add")).toBeUndefined();
    expect(state.bar).toEqual({ plus: "Add a device" });
  });
});

it("leads with where your agents run, once, then lists every other device", async () => {
  await render({ kind: "mac", from: "exposure" }, async () => {
    const main = section("main");
    expect(main?.title).toBe("Your agents run on");
    expect(main?.rows.map(label)).toEqual(["Mac mini — Awake"]);
    expect(main?.footer?.text).toBe("Where agents can work.");
    const others = section("others");
    expect(others?.title).toBe("Other devices");
    const lines = others!.rows.map(label);
    expect(lines.some((line) => line.startsWith("Mac mini"))).toBe(false);
    // How it is, then the one choice that holds for it.
    expect(lines).toContain("Alex's MacBook Pro — Awake · Ask first");
    expect(lines).toContain("Alex's iPhone — Awake · Full access");
    expect(lines.some((line) => line.startsWith("Studio iMac — Asleep"))).toBe(true);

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

it("says nothing of how devices are once the Home can't be reached", async () => {
  await render({ kind: "mac", from: "exposure" }, async () => {
    await act(async () => (state.host as MockHostClient).connection.stop());
    const lines = state.page!.sections.flatMap(({ rows }) => rows.map(label));
    expect(lines).toContain("Mac mini — ");
    expect(lines.join("\n")).not.toMatch(/Awake|Online|Asleep|Offline/u);
  });
});

it("says why while the Home is off, not loading bars for ever, and lists the devices once it is back", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  const { back } = homeOff(host);
  state.host = host;
  state.home = { kind: "mac", from: "exposure" };
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<DevicesSettingsController />));
    expect(state.gate).toBe(true);
    expect(state.page).toBeNull();
    await act(back);
    await vi.waitFor(async () => {
      await act(async () => undefined);
      expect(section("main")?.rows.map(label)).toEqual(["Mac mini — Awake"]);
    });
  } finally {
    act(() => root.unmount());
    host.dispose();
  }
});

it("names a Cloud Computer main computer for what it is", async () => {
  await render({ kind: "cloud", from: "account" }, async () => {
    expect(section("main")?.rows.map(label)).toEqual(["Cloud Computer — On"]);
  });
});
