// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

// The offer ships switched off until the Cloud Computer launches; these tests read it on.
const offer = vi.hoisted(() => ({ on: true }));
vi.mock("../computers/cloud-computer-offer.js", () => ({
  get phoneOffersCloudComputer() {
    return offer.on;
  },
}));
import { MockHostClient } from "@opensteer/client/mock";
import type { HomeKindFact } from "@opensteer/client/computers";
import type { CloudComputerView } from "@opensteer/control-plane-protocol";
import type { HostClient } from "@opensteer/client/host";
import type { DeviceFacts } from "@opensteer/core";
import type { NativeSettingsPageProps, NativeSettingsRow } from "./native-settings-page.types.js";

type AlertButton = { readonly text: string; readonly onPress?: () => void };
const state = vi.hoisted(() => ({
  host: null as HostClient | null,
  page: null as NativeSettingsPageProps | null,
  home: null as { kind: HomeKindFact; computer: CloudComputerView | null } | null,
  alerts: [] as { title: string; buttons: readonly AlertButton[] }[],
  navigated: [] as string[],
}));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  Linking: {},
  StyleSheet: { create: <T,>(styles: T) => styles },
  View: () => null,
  Alert: {
    alert: (title: string, _message: string, buttons: readonly AlertButton[]) =>
      state.alerts.push({ title, buttons }),
  },
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    setOptions: () => undefined,
    goBack: () => undefined,
    navigate: (route: string) => state.navigated.push(route),
  }),
}));
vi.mock("./deployment-gate.js", () => ({
  useAttachedHost: () => state.host,
  DeploymentGate: () => null,
}));
vi.mock("../ui/mobile-client-context.js", () => {
  const snapshot = () => ({ rows: [] });
  return {
    useMobileClient: () => ({}),
    useMobileSelector: (select: (value: unknown) => unknown) => select(snapshot()),
    useMobileState: snapshot,
  };
});
vi.mock("../computers/home-kind.js", () => ({
  selectHomeExposure: () => undefined,
  selectHomeKind: () => undefined,
  selectHomeDeploymentId: () => null,
  usePhoneHome: () => state.home,
}));
vi.mock("../iphone-apps/context.js", () => ({
  useIphoneApps: () => ({}),
  useIphoneAppsState: () => ({ snapshot: { enrollment: null } }),
}));
vi.mock("./open-task.js", () => ({ useOpenTask: () => ({}) }));
vi.mock("../computers/session-row.js", () => ({
  ComputerUseSessionRow: () => null,
  computerSessionOwnerTitle: (session: { threadTitle: string | null }) =>
    session.threadTitle ?? "Untitled thread",
  useComputerSessionOwners: () => null,
}));
vi.mock("../navigation-ref.js", () => ({ resetToDeployments: () => undefined }));
vi.mock("../ui/notifications-context.js", () => ({
  useMobileNotifications: () => ({}),
  usePushRegistration: () => ({
    status: "signed-out",
    preferences: { approvalsEnabled: false, runOutcomesEnabled: false },
  }),
}));
vi.mock("./native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    state.page = props;
    return null;
  },
}));
const { DevicePageScreen } = await import("./device-page.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const homeMac = "rnr_11111111-1111-4111-8111-111111111111";
const laptop = "rnr_33333333-3333-4333-8333-333333333333";
const fact = (kind: HomeKindFact["kind"]): HomeKindFact => ({
  kind,
  from: kind === "cloud" ? "account" : "exposure",
});

afterEach(() => {
  state.page = null;
  state.host = null;
  state.home = null;
  state.alerts.length = 0;
  state.navigated.length = 0;
});

async function open(
  machineId: string,
  run: (host: MockHostClient) => Promise<void>,
  facts?: DeviceFacts,
) {
  const host = new MockHostClient({ latencyMs: 0 });
  host.connection.start();
  await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"), {
    timeout: 2000,
  });
  await vi.waitFor(() =>
    expect(host.getSnapshot().machines.some(({ id }) => id === machineId)).toBe(true),
  );
  if (facts)
    Object.assign(
      host.getSnapshot().machines.find(({ id }) => id === machineId)!,
      { facts },
    );
  state.host = host;
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () =>
      root.render(
        <DevicePageScreen route={{ params: { deploymentId: "dep_fixture", machineId } }} />,
      ),
    );
    await run(host);
  } finally {
    act(() => root.unmount());
    host.dispose();
  }
}

const rows = (): readonly NativeSettingsRow[] => state.page!.sections.flatMap(({ rows }) => rows);
const keys = () => rows().map(({ key }) => key);

it("shows a Mac Home its Remote access and the Cloud Computer entry, and nothing a server shows", async () => {
  state.home = { kind: fact("mac"), computer: null };
  await open(homeMac, async () => {
    expect(keys()).toContain("remote-access");
    expect(keys()).toContain("cloud-computer");
    expect(keys()).not.toContain("address");
    const remote = rows().find(({ key }) => key === "remote-access");
    if (remote?.kind !== "button") throw new Error("Remote access was not a row");
    await act(async () => remote.onPress());
    expect(state.navigated).toEqual(["SettingsAccount"]);
  });
});

it("shows a Mac Home no Cloud Computer entry while the phone doesn't offer one", async () => {
  offer.on = false;
  try {
    state.home = { kind: fact("mac"), computer: null };
    await open(homeMac, async () => {
      expect(keys()).toContain("remote-access");
      expect(keys()).not.toContain("cloud-computer");
    });
  } finally {
    offer.on = true;
  }
});

it("shows a server Home its address and owner, never Remote access or the Cloud Computer offer", async () => {
  state.home = { kind: fact("server"), computer: null };
  await open(homeMac, async (host) => {
    const address = rows().find(({ key }) => key === "address");
    expect(address).toMatchObject({
      label: "Address",
      detail: host.getSnapshot().identityConfig?.publicOrigin,
    });
    expect(keys()).not.toContain("remote-access");
    expect(keys()).not.toContain("cloud-computer");
  });
});

it("explains a traffic rest on the device page before Account settings arrive", async () => {
  state.home = { kind: { kind: "cloud", from: "home" }, computer: null };
  await open(homeMac, async (host) => {
    const main = host.getSnapshot().environments.find((env) => env.kind === "main")!;
    main.managedWorkspace = true;
    main.trafficRestUntil = "2099-01-08T00:00:00Z";
    await act(async () => {
      host.setMachineStatus(homeMac, "offline");
      host.setEnvironmentConnected(main.id, false);
    });
    expect(state.page?.sections.find(({ key }) => key === "name")?.footer).toMatchObject({
      text: expect.stringMatching(/traffic.*2099-01-08 00:00 UTC/iu),
    });
  });
});

it("shows a Cloud Computer Home its status, and never the Cloud Computer offer", async () => {
  state.home = {
    kind: fact("cloud"),
    computer: {
      id: "cc_00000000-0000-4000-8000-000000000002",
      egress: "assigned",
      status: "suspended",
      reason: "You suspended this Cloud Computer.",
      reasonCode: "cloud-computer-owner-suspended",
    } as CloudComputerView,
  };
  await open(homeMac, async () => {
    const status = rows().find(({ key }) => key === "cloud-status");
    expect(status).toMatchObject({
      label: "Opensteer Cloud Computer",
      detail: "Suspended · You suspended this Cloud Computer.",
    });
    expect(keys()).not.toContain("cloud-computer");
    expect(keys()).not.toContain("remote-access");
  });
});

it.each([
  ["suspended", "Suspended · Review the Account."],
  ["needs_attention", "Needs attention · Review the Account."],
  ["ready", ""],
] as const)(
  "preserves Account facts for %s when the Home stops answering",
  async (status, detail) => {
    const computer = {
      id: "cc_00000000-0000-4000-8000-000000000002",
      egress: "assigned",
      personalLinux: true,
      status,
      reason: "Review the Account.",
    } as CloudComputerView;
    state.home = { kind: { ...fact("cloud"), personalComputer: computer }, computer };
    await open(homeMac, async (host) => {
      await act(async () => host.connection.stop());
      const row = rows().find(({ key }) => key === "cloud-status");
      expect(row).toMatchObject({ detail });
      if (status === "needs_attention") expect(row).toMatchObject({ tone: "attention" });
    });
  },
);

it("resets exceptions on the main computer and keeps its sessions and management", async () => {
  state.home = { kind: fact("mac"), computer: null };
  await open(homeMac, async (host) => {
    await vi.waitFor(() => expect(keys()).toContain("allow"));
    // The apps it always allows are what Full access says anyway.
    expect(keys()).not.toContain("reset");
    const { apps, deviceId } = (await host.getAccess()).devices[0]!;
    const [{ app }] = apps!.set as [(typeof apps & object)["set"][number]];
    await act(async () => {
      await host.setAccess({ kind: "app", deviceId, app, rule: "refuse" });
    });
    await vi.waitFor(() => expect(keys()).toContain("reset"));
    expect(keys()).toEqual(
      expect.arrayContaining([
        "name",
        "ask",
        "allow",
        "remote-access",
        "cloud-computer",
        "apps",
        "files",
        "plugins",
      ]),
    );
    expect(keys()).not.toContain("none");
    expect(rows().find((r) => r.key === "files")).toMatchObject({
      kind: "text",
      detail: expect.stringContaining("Always on"),
    });
    expect(state.page?.sections.find((s) => s.key === "live")?.rows.length).toBeGreaterThan(0);
    const reset = rows().find((r) => r.key === "reset");
    if (reset?.kind !== "button") throw new Error("no reset");
    // Nothing is cleared before the person has read what goes and says so.
    await act(async () => reset.onPress());
    expect(state.alerts).toHaveLength(1);
    expect((await host.getAccess()).devices[0]?.changed).toBeGreaterThan(0);
    const yes = state.alerts[0]!.buttons.at(-1)!;
    expect(yes.text).toBe("Reset");
    await act(async () => yes.onPress!());
    await vi.waitFor(() => expect(keys()).not.toContain("reset"));
    expect((await host.getAccess()).devices[0]?.changed).toBe(0);
  });
});
it("turns a secondary device off and keeps its choices", async () => {
  state.home = { kind: fact("mac"), computer: null };
  await open(laptop, async (host) => {
    await vi.waitFor(() => expect(keys()).toContain("none"));
    const off = rows().find((r) => r.key === "none");
    if (off?.kind !== "choice") throw new Error("no preset");
    await act(async () => off.onPress());
    await vi.waitFor(async () => expect((await host.getAccess()).devices[1]?.access).toBe("none"));
    expect(state.page?.sections.find((s) => s.key === "preset")?.footer?.text).toContain("saved");
    const files = rows().find((r) => r.key === "files");
    if (files?.kind !== "button") throw new Error("no files page");
    await act(async () => files.onPress());
    expect(state.navigated).toContain("SettingsAccess");
  });
});

it("says what a Mac's own system keeps off and where to turn it on, and nothing it hasn't said", async () => {
  state.home = { kind: fact("mac"), computer: null };
  const detailOf = (key: string) => {
    const found = rows().find((row) => row.key === key);
    return found && "detail" in found ? found.detail : undefined;
  };
  await open(
    laptop,
    async (host) => {
      const { name } = host.getSnapshot().machines.find(({ id }) => id === laptop)!;
      await vi.waitFor(() => expect(keys()).toContain("plugins"));
      expect(detailOf("apps")).toBe(`Off · Turn it on from ${name}.`);
      expect(detailOf("files")).toBe(
        `1 folder · macOS blocks some folders. Allow them from ${name}.`,
      );
    },
    {
      permissions: {
        accessibility: "denied",
        "full-disk-access": "denied",
      },
    },
  );
});
