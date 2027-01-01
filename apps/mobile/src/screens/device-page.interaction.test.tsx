// @vitest-environment happy-dom
import { act, useState, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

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
import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { RunnerIdSchema, type DevicePermissionsMap } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { homeOff } from "./home-off.test-support.js";
import type { NativeSettingsPageProps, NativeSettingsRow } from "./native-settings-page.types.js";

/*
 * One page per device. What can go wrong:
 * - a device shows something twice — two statuses, two Removes, two Stops or Opens — because
 *   two pages that each had it were joined;
 * - what is using the device now is buried under its settings, or Remove is not last;
 * - a kind of device loses one of its parts: what agents may use on it, a phone's own features,
 *   its screen;
 * - iOS is asked from anywhere but the phone itself, or keeps something off and nobody is told;
 * - a session's task or a phone's screen is presented over the page rather than pushed.
 */

const state = vi.hoisted(() => ({
  host: null as HostClient | null,
  page: null as NativeSettingsPageProps | null,
  /** The gate stands in the page's place. */
  gate: false,
  home: null as {
    kind: import("@opensteer/client/computers").HomeKindFact;
    computer: import("@opensteer/control-plane-protocol").CloudComputerView | null;
  } | null,
  enrollment: null as { state: "enrolled"; runnerId: string; deploymentId: string } | null,
  alert: vi.fn(),
  signOut: vi.fn(async () => undefined),
  goBack: vi.fn(),
  dispatch: vi.fn(),
  focused: true,
  openThread: vi.fn(),
  openOwner: vi.fn(),
  settings: vi.fn(async () => undefined),
  asked: vi.fn(async () => undefined),
  chosen: vi.fn(async () => undefined),
  permissions: {} as DevicePermissionsMap,
  issue: null as string | null,
}));
vi.mock("react-native", () => ({
  Alert: { alert: state.alert },
  Linking: { openSettings: state.settings },
  Platform: { OS: "android" },
  StyleSheet: { create: <T,>(styles: T) => styles },
  View: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: object) => ({ name, params, type: "PUSH" }) },
  useNavigation: () => ({
    dispatch: state.dispatch,
    goBack: state.goBack,
    isFocused: () => state.focused,
    navigate: () => undefined,
    setOptions: () => undefined,
  }),
}));
vi.mock("./deployment-gate.js", () => ({
  useAttachedHost: () => state.host,
  DeploymentGate: () => {
    state.gate = true;
    return null;
  },
}));
vi.mock("../ui/mobile-client-context.js", () => {
  const snapshot = () => ({ rows: [{ deploymentId: "dep_fixture", name: "Alex's Mac" }] });
  return {
    useMobileClient: () => ({
      countUnsent: () => ({ messages: 0, drafts: 0 }),
      signOut: state.signOut,
    }),
    useMobileSelector: (select: (value: unknown) => unknown) => select(snapshot()),
    useMobileState: snapshot,
  };
});
vi.mock("../computers/home-kind.js", () => ({
  selectHomeExposure: () => undefined,
  selectHomeKind: () => undefined,
  selectHomeDeploymentId: () => null,
  usePhoneHome: () => state.home ?? { kind: { kind: "mac", from: "exposure" }, computer: null },
}));
vi.mock("../iphone-apps/context.js", () => ({
  useIphoneApps: () => ({ requestPermission: state.asked, chooseShared: state.chosen }),
  useIphoneAppsState: () => ({
    snapshot: {
      connection: "online",
      enrollment: state.enrollment,
      issue: state.issue,
      issueMessage: null,
      permissions: state.permissions,
    },
  }),
}));
vi.mock("../navigation-ref.js", () => ({ resetToDeployments: () => undefined }));
vi.mock("../ui/notifications-context.js", () => ({
  useMobileNotifications: () => ({}),
  usePushRegistration: () => ({
    status: "signed-out",
    preferences: { approvalsEnabled: false, runOutcomesEnabled: false },
  }),
}));
vi.mock("./open-task.js", () => ({
  useOpenTask: () => ({
    openThread: state.openThread,
    openOwner: state.openOwner,
    openNewTask: async () => undefined,
  }),
}));
// The live session rows a native section holds.
vi.mock("../computers/session-row.js", () => ({
  ComputerUseSessionRow: () => null,
  computerSessionOwnerTitle: (session: { threadTitle: string | null }) =>
    session.threadTitle ?? "Untitled thread",
  // A hook of its own, as the real one is: a render that skips it is the crash it was.
  useComputerSessionOwners: () => useState(null)[0],
}));
vi.mock("./native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    state.page = props;
    return null;
  },
}));
const { DevicePageScreen } = await import("./device-page.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => {
  state.alert.mockClear();
  state.signOut.mockClear();
  state.goBack.mockClear();
  state.dispatch.mockClear();
  state.openThread.mockClear();
  state.openOwner.mockClear();
  state.page = null;
  state.gate = false;
  state.host = null;
  state.home = null;
  state.enrollment = null;
  state.focused = true;
  state.permissions = {};
  state.issue = null;
  state.settings.mockClear();
  state.asked.mockClear();
  state.chosen.mockClear();
});

const homeMac = "rnr_11111111-1111-4111-8111-111111111111";
const macBook = "rnr_33333333-3333-4333-8333-333333333333";
const agentPhone = "rnr_cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const workIphone = "dev_eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const alexIphone = "rnr_55555555-5555-4555-8555-555555555555";

const rows = (): readonly NativeSettingsRow[] => state.page!.sections.flatMap(({ rows }) => rows);
const keys = (): readonly string[] => state.page!.sections.map(({ key }) => key);
const row = (key: string): NativeSettingsRow | undefined => rows().find((row) => row.key === key);
/** The live sessions drawn on the page. */
const live = () => rows().filter((row) => row.kind === "content").length;
/**
 * The page of one of the mock Home's devices, once its access is read. `serve`
 * changes what the Home says, such as listing its phones as a Home that unifies them would.
 */
async function open(
  machineId: string,
  run: (host: MockHostClient) => Promise<void>,
  serve?: Serve,
  /** What the device last said its own system allows. */
  permissions?: DevicePermissionsMap,
) {
  const host = new MockHostClient({ latencyMs: 0 });
  host.connection.start();
  await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"), {
    timeout: 2000,
  });
  if (serve) serveAs(host, serve);
  if (permissions) {
    const machine = host.getSnapshot().machines.find(({ id }) => id === machineId)!;
    Object.assign(machine, { facts: { ...machine.facts, permissions } });
  }
  state.host = host;
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () =>
      root.render(
        <DevicePageScreen route={{ params: { deploymentId: "dep_fixture", machineId } }} />,
      ),
    );
    await vi.waitFor(async () => {
      await act(async () => undefined);
      expect(row("0"), "its access was never read").toBeUndefined();
      expect(rows().length).toBeGreaterThan(0);
    });
    await run(host);
  } finally {
    act(() => root.unmount());
    host.dispose();
  }
}

/** Serves the Home's snapshot as `serve` changes it, the same object until the Home's changes. */
type Serve = <Snapshot extends HostSnapshot>(snapshot: Snapshot) => Snapshot;

function serveAs(host: MockHostClient, serve: Serve): void {
  const read = host.getSnapshot.bind(host);
  let seen: ReturnType<typeof read> | null = null;
  let served: ReturnType<typeof read> | null = null;
  vi.spyOn(host, "getSnapshot").mockImplementation(() => {
    const now = read();
    if (now !== seen) {
      seen = now;
      served = serve(now);
    }
    return served!;
  });
}

/** One device listed as `as` makes it. */
function listed(machineId: string, as: (machine: MachineSummary) => MachineSummary): Serve {
  return (snapshot) => ({
    ...snapshot,
    machines: snapshot.machines.map((machine) =>
      machine.id === machineId ? as(machine) : machine,
    ),
  });
}

/** Each named section once, and nothing it holds said twice. */
function expectOnce(): void {
  expect(new Set(keys()).size).toBe(keys().length);
  const labels = rows()
    .filter((row) => row.kind === "button")
    .map((row) => row.label);
  expect(labels.filter((label) => /^(Remove|Sign out)/u.test(label))).toHaveLength(
    keys().includes("remove") ? 1 : 0,
  );
  expect(labels.filter((label) => label === "Open screen").length).toBeLessThanOrEqual(1);
  expect(rows().filter((row) => row.kind === "status").length).toBeLessThanOrEqual(1);
  expect(rows().some((row) => row.kind === "button" && row.label === "Stop")).toBe(false);
}

describe("one page for every kind of device", () => {
  it("shows a Mac Home what is using it, what agents may use, and how it is reached, with no Remove", async () => {
    await open(homeMac, async () => {
      expect(keys()).toEqual([
        "name",
        "live",
        "preset",
        "access",
        "profiles",
        "power",
        "home-remote",
        "cloud-computer",
      ]);
      expect(live()).toBe(2);
      expect(state.page!.sections.find(({ key }) => key === "name")?.footer?.text).toBe(
        "Runs your agents",
      );
      expectOnce();
    });
  });

  it("shows a Mac device one choice, its apps, files and plugins, then Remove last", async () => {
    await open(macBook, async () => {
      expect(keys()).toEqual(["name", "preset", "access", "power", "remove"]);
      expect(state.page!.sections.find(({ key }) => key === "access")?.rows).toMatchObject([
        { key: "apps", kind: "button" },
        { key: "files", kind: "button" },
        { key: "plugins", kind: "button" },
      ]);
      expect(live()).toBe(0);
      expectOnce();
    });
  });

  it("says why the Home lets a device in no more, before that it sleeps, and still removes it", async () => {
    await open(
      macBook,
      async () => {
        const name = state.page!.sections.find(({ key }) => key === "name");
        expect(name?.footer?.text).toBe("Not allowed by Acme.");
        expect(keys()).toContain("remove");
        expect(rows().some(({ key }) => key === "asleep")).toBe(false);
      },
      listed(macBook, (machine) => ({
        ...machine,
        asleepSince: new Date().toISOString(),
        status: "offline",
        refused: "Not allowed by Acme.",
      })),
    );
  });

  it("warns before removing managed Linux, without changing ordinary device removal", async () => {
    await open(macBook, async (host) => {
      const remove = row("remove");
      if (remove?.kind !== "button") throw new Error("Device removal was not offered");
      await act(async () => remove.onPress());
      expect(state.alert).toHaveBeenCalledOnce();
      expect(state.alert.mock.calls[0]![1]).not.toContain("cost money");

      const location = host.getSnapshot().environments.find((entry) => entry.runnerId === macBook)!;
      location.managedWorkspace = true;
      await act(async () => remove.onPress());
      expect(state.alert).toHaveBeenCalledTimes(2);
      const message = state.alert.mock.calls[1]![1];
      expect(message).toContain("doesn’t stop Linux");
      expect(message).toContain("cost money");
      expect(message).toContain("Settings → Account → Opensteer Cloud Computer");
    });
  });

  it("shows an Android phone its live session, its screen once with Open, and Remove", async () => {
    await open(agentPhone, async (host) => {
      expect(keys()).toEqual(["name", "live", "preset", "features", "screen", "remove"]);
      expect(live()).toBe(1);
      expectOnce();

      const opened = row("open");
      if (opened?.kind !== "button") throw new Error("Open screen was not offered");
      const openTab = vi.spyOn(host, "openTab").mockResolvedValue({ tabId: "tab_phone" } as never);
      await act(async () => opened.onPress());
      await vi.waitFor(() =>
        expect(state.dispatch).toHaveBeenCalledWith({
          name: "WorkspaceBrowser",
          params: { deploymentId: "dep_fixture", tabId: "tab_phone" },
          type: "PUSH",
        }),
      );
      expect(openTab).toHaveBeenCalledWith({ computerId: agentPhone, kind: "phone" });
    });
  });

  it("opens nothing for a person who left before the phone's tab opened", async () => {
    await open(agentPhone, async (host) => {
      vi.spyOn(host, "openTab").mockImplementation(async () => {
        state.focused = false;
        return { tabId: "tab_phone" } as never;
      });
      const opened = row("open");
      if (opened?.kind !== "button") throw new Error("Open screen was not offered");
      await act(async () => opened.onPress());
      expect(state.dispatch).not.toHaveBeenCalled();
    });
  });

  it("opens the task or connected agent a live session works for", async () => {
    await open(agentPhone, async () => {
      const live = state.page!.sections.find(({ key }) => key === "live")!.rows[0]!;
      if (live.kind !== "content") throw new Error("The session was not a row of its own");
      const content = live.content as ReactElement<{
        onOpenOwner: (owner: unknown) => void;
        session: { owner: unknown };
      }>;
      content.props.onOpenOwner(content.props.session.owner);
      expect(state.openOwner).toHaveBeenCalledWith(content.props.session.owner);
    });
  });

  it("shows a Mac-driven phone its one choice, its screen and two ways out, and nothing a computer has", async () => {
    await open(workIphone, async () => {
      expect(keys()).toEqual(["name", "preset", "features", "screen", "remove"]);
      expect(state.page!.sections.find(({ key }) => key === "features")).toMatchObject({
        rows: [{ key: "screen", label: "Screen", value: "allow" }],
      });
      // Its screen goes through a Mac: nothing on it waits for the Opensteer app.
      expect(state.page!.sections.find(({ key }) => key === "features")?.footer).toBeUndefined();
      expect(
        state.page!.sections.find(({ key }) => key === "remove")!.rows.map(({ key }) => key),
      ).toEqual(["disconnect", "remove"]);
      expectOnce();
    });
  });

  it("shows a Cloud Computer Home its status in place of the Cloud Computer offer", async () => {
    state.home = {
      kind: { kind: "cloud", from: "account" } satisfies HomeKindFact,
      computer: {
        id: "cc_00000000-0000-4000-8000-000000000002",
        egress: "assigned",
        status: "running",
        reason: null,
      } as unknown as CloudComputerView,
    };
    await open(homeMac, async () => {
      expect(keys()).toEqual(["name", "live", "preset", "access", "profiles", "home-cloud"]);
      expectOnce();
    });
  });
});

/*
 * An iPhone's own features, in place on its page. On that phone each says what iOS allows and has
 * the one button that changes it; on any other device it says so with no button.
 */
describe("what an iPhone has of its own", () => {
  const features = () => state.page!.sections.find(({ key }) => key === "features")!;
  const feature = (kind: string) => {
    const found = row(kind);
    if (found?.kind !== "chips") throw new Error(`${kind} was not listed`);
    return found;
  };
  const press = async (key: string) => {
    const found = row(key);
    if (found?.kind !== "button") throw new Error(`${key} was not offered`);
    await act(async () => found.onPress());
  };

  it("chooses each on another iPhone, and says where iOS has to turn one on", async () => {
    await open(
      alexIphone,
      async (host) => {
        expect(keys()).toEqual(["name", "preset", "features", "profiles", "screen", "remove"]);
        expect(features().rows.map(({ label }) => label)).toEqual([
          "Photos",
          "Location",
          "Calendar",
          "Contacts",
          "Reminders",
        ]);
        expect(features().footer?.text).toBe(
          "These work only while Opensteer is open on the iPhone.",
        );
        expect(feature("photos").thing?.detail).toBe("Only the photos you picked");
        expect(feature("calendar").thing?.detail).toBe(
          "Open Opensteer on Alex's iPhone to turn it on.",
        );
        await act(async () => feature("contacts").onChange("refuse"));
        await vi.waitFor(() =>
          expect(feature("contacts")).toMatchObject({ value: "refuse", disabled: false }),
        );
        const phone = (await host.getAccess()).devices.find((d) => d.deviceId === alexIphone);
        expect(phone?.features.find(({ kind }) => kind === "contacts")?.own).toBe("refuse");
        expectOnce();
      },
      undefined,
      { photos: "limited", calendars: "requestable", contacts: "granted" },
    );
  });

  it("asks iOS, opens its picker or its Settings from this phone alone", async () => {
    state.enrollment = { state: "enrolled", runnerId: alexIphone, deploymentId: "dep_fixture" };
    state.permissions = {
      photos: "limited",
      location: "requestable",
      calendars: "write-only",
      contacts: "denied",
      reminders: "granted",
    };
    await open(alexIphone, async () => {
      expect(keys()).toEqual([
        "name",
        "preset",
        "features",
        "profiles",
        "screen",
        "here",
        "remove",
      ]);
      expect(state.page!.sections.find(({ key }) => key === "name")?.footer?.text).toBe(
        "This device · Awake",
      );
      // One row each: what iOS keeps off says only that, and what it limits is in the same menu.
      expect(features().rows.map(({ label }) => label)).toEqual([
        "Photos",
        "Location",
        "Calendar",
        "Contacts",
        "Reminders",
      ]);
      expect(row("location")).toMatchObject({ acts: "Turn on", spoken: "Turn on Location" });
      expect(row("location")).not.toHaveProperty("detail");
      expect(row("contacts")).toMatchObject({
        detail: "Off in iPhone Settings",
        acts: "Open Settings",
        spoken: "Open Settings for Contacts",
      });
      expect(feature("photos").choices.at(-1)?.label).toBe("Choose photos");
      expect(feature("calendar").thing?.detail).toBe("Agents can add, not read");
      expect(feature("reminders").thing?.detail).toBeNull();
      await act(async () => feature("photos").onChange("choose"));
      expect(state.chosen).toHaveBeenCalledWith("photos");
      await press("location");
      expect(state.asked).toHaveBeenCalledExactlyOnceWith("location");
      await press("contacts");
      expect(state.settings).toHaveBeenCalledOnce();
      expect(row("remove")).toMatchObject({ label: "Sign out" });
      expectOnce();

      // Refused by the person, it asks nothing of iOS.
      const contacts = row("contacts");
      if (contacts?.kind !== "button") throw new Error("Contacts is off in iOS");
      await act(async () => contacts.actions![0]!.onPress());
      await vi.waitFor(() => expect(feature("contacts").value).toBe("refuse"));
    });
  });

  it("offers the update this phone needs, and nothing else needs", async () => {
    state.enrollment = { state: "enrolled", runnerId: alexIphone, deploymentId: "dep_fixture" };
    await open(alexIphone, async () => expect(row("update")).toBeUndefined());
    state.issue = "needs-update";
    await open(alexIphone, async () => {
      expect(state.page!.sections.find(({ key }) => key === "name")?.footer?.text).toBe(
        `This device · Update Opensteer on this ${thisPhoneNoun}`,
      );
      expect(row("update")).toMatchObject({ kind: "primary", label: "Update" });
    });
  });

  it("limits a feature to its reading tools in place", async () => {
    await open(alexIphone, async () => {
      expect(feature("location").thing?.onOpen, "one tool is no choice").toBeUndefined();
      await act(async () => feature("calendar").thing!.onOpen!());
      expect(feature("calendar").thing?.expanded).toBe(true);
      const reading = row("calendar:readOnly");
      if (reading?.kind !== "choice") throw new Error("no tool choice");
      await act(async () => reading.onPress());
      await vi.waitFor(() => expect(feature("calendar").thing?.detail).toBe("Read-only tools"));
      await act(async () => feature("calendar").thing!.onOpen!());
      expect(row("calendar:readOnly")).toBeUndefined();
    });
  });

  it("keeps the choices of a phone set to No access, and offers nothing to change", async () => {
    state.enrollment = { state: "enrolled", runnerId: alexIphone, deploymentId: "dep_fixture" };
    await open(alexIphone, async () => {
      const off = row("none");
      if (off?.kind !== "choice") throw new Error("no preset");
      await act(async () => off.onPress());
      await vi.waitFor(() => expect(keys()).not.toContain("features"));
      expect(state.page!.sections.find(({ key }) => key === "preset")?.footer?.text).toMatch(
        /^Agents can’t use this iPhone or ask to\./u,
      );
    });
  });
});

it("says why with the gate when nothing of a device was read and its Home can't be reached", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  vi.spyOn(host.connection, "getSnapshot").mockReturnValue({
    ...host.connection.getSnapshot(),
    phase: "connecting",
    showInterruption: true,
  });
  state.host = host;
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () =>
      root.render(
        <DevicePageScreen
          route={{ params: { deploymentId: "dep_fixture", machineId: macBook } }}
        />,
      ),
    );
    expect(state.gate).toBe(true);
    expect(state.page, "loading bars that never end").toBeNull();
  } finally {
    act(() => root.unmount());
    host.dispose();
  }
});

it("says why while its Home is off, never that the device is gone, and opens once it is back", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  const { back } = homeOff(host);
  state.host = host;
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () =>
      root.render(
        <DevicePageScreen
          route={{ params: { deploymentId: "dep_fixture", machineId: macBook } }}
        />,
      ),
    );
    expect(state.gate).toBe(true);
    expect(state.page).toBeNull();
    await act(back);
    await vi.waitFor(async () => {
      await act(async () => undefined);
      expect(keys()).toContain("preset");
    });
  } finally {
    act(() => root.unmount());
    host.dispose();
  }
});

it.each([false, true])(
  "checks the Mac again when confirming a switch from the cloud (removed %s)",
  async (removed) => {
    const otherMac = RunnerIdSchema.parse("rnr_44444444-4444-4444-8444-444444444444");
    await open(
      macBook,
      async (host) => {
        await act(async () => host.mockMainComputer("ok"));
        const move = row("run-agents-here");
        if (move?.kind !== "button") throw new Error("Switch was not offered");
        await act(async () => move.onPress());
        const buttons = state.alert.mock.lastCall![2] as { text: string; onPress?: () => void }[];
        const confirm = buttons.find(({ text }) => text === "Switch")!.onPress!;
        if (removed) {
          await act(async () => {
            await host.dispatch({
              type: "machine.revoke",
              machineId: otherMac,
              idempotencyKey: "remove-mac",
            });
          });
          await vi.waitFor(() => expect(row("run-agents-here")).toBeUndefined());
        }
        // The native alert outlives the Settings row that opened it.
        const dispatch = vi.spyOn(host, "dispatch");
        await act(async () => confirm());
        const starts = dispatch.mock.calls.filter(
          ([command]) => command.type === "mainComputer.change.start",
        );
        expect(starts).toHaveLength(removed ? 0 : 1);
        if (removed)
          expect(state.alert).toHaveBeenLastCalledWith(
            "You can’t switch to this computer right now.",
          );
      },
      (snapshot) => ({
        ...snapshot,
        identityConfig: { ...snapshot.identityConfig!, homeKind: "cloud-computer" },
        machines: snapshot.machines
          .filter(({ id }) => id === macBook || id === otherMac || id === homeMac)
          .map((machine) =>
            machine.id === macBook
              ? { ...machine, name: "Office PC", device: { form: "desktop", platform: "windows" } }
              : machine,
          ),
      }),
    );
  },
);

it("says a device is gone when it goes away while its page is open", async () => {
  await open(macBook, async (host) => {
    expect(keys()).toContain("preset");
    await act(async () => {
      await host.dispatch({
        type: "machine.revoke",
        machineId: RunnerIdSchema.parse(macBook),
        idempotencyKey: "gone",
      });
    });
    await vi.waitFor(() =>
      expect(rows()).toEqual([
        { key: "gone", kind: "text", label: "This device is no longer part of this Opensteer." },
      ]),
    );
  });
});

it("keeps native Cancel setup on the device page when redemption won", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  const minted = await host.dispatch({
    type: "runner.enrollment.createLocal",
    name: "Server",
    allowedModules: ["shell"],
    idempotencyKey: "pending",
  });
  if (minted.type !== "runner.enrollment.createLocal") throw new Error("Setup was not minted");
  const send = host.dispatch.bind(host);
  const dispatch = vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
    if (command.type === "runner.enrollment.retire") host.connectLocalRunner(minted.token);
    return send(command);
  });
  const refresh = vi.spyOn(host, "refresh");
  host.connection.start();
  await vi.waitFor(
    () => expect(host.connection.getSnapshot().phase, "never attached").toBe("ready"),
    { timeout: 2000 },
  );
  state.host = host;
  const root = createRoot(document.createElement("div"));
  const finished = () =>
    rows().some((row) => row.kind === "text" && row.label.includes("finished joining"));
  try {
    await act(async () =>
      root.render(
        <DevicePageScreen
          route={{ params: { deploymentId: "dep_fixture", machineId: minted.enrollmentId } }}
        />,
      ),
    );
    const cancel = row("cancel");
    if (cancel?.kind !== "button") throw new Error("Cancel setup was not offered");
    await act(async () => cancel.onPress());
    await vi.waitFor(
      async () => {
        await act(async () => undefined);
        expect(finished(), "The consumed setup notice never appeared").toBe(true);
      },
      { timeout: 1000 },
    );
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "runner.enrollment.retire",
        enrollmentId: minted.enrollmentId,
      }),
    );
    expect(refresh).toHaveBeenCalled();
    expect(state.goBack).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.dispose();
  }
});

it("shows the Temporary marker and one-sentence notice on a temporary computer's page", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  const minted = await host.dispatch({
    type: "runner.enrollment.createLocal",
    name: "Cloud GPU",
    allowedModules: ["agents", "shell"],
    ephemeral: true,
    idempotencyKey: "temp-mobile-page",
  });
  if (minted.type !== "runner.enrollment.createLocal") throw new Error("Setup was not minted");
  const runnerId = host.connectLocalRunner(minted.token);
  host.connection.start();
  await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"), {
    timeout: 2000,
  });
  state.host = host;
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () =>
      root.render(
        <DevicePageScreen
          route={{ params: { deploymentId: "dep_fixture", machineId: runnerId } }}
        />,
      ),
    );
    await vi.waitFor(async () => {
      await act(async () => undefined);
      expect(row("placeholder")).toBeUndefined();
    });
    const nameSection = state.page!.sections.find((section) => section.key === "name");
    expect(nameSection?.footer?.text).toContain("Temporary");
    expect(nameSection?.footer?.text).toContain(
      "This computer is removed once it has been disconnected for 10 minutes. A restart or a short network drop keeps it.",
    );
  } finally {
    act(() => root.unmount());
    host.dispose();
  }
});

/*
 * A phone's Screen control, on both platforms. What can go wrong:
 * - a phone without screen control is not told how to set it up;
 * - an Android phone is told about a Mac, in words written for an iPhone;
 * - signing this phone out removes a phone that keeps its screen control;
 * - turning screen control off signs the app out, or is offered where the Home would remove it;
 * - an iPhone's screen control is turned off in other words, or one Mac at a time, where the Home
 *   turns it off whole.
 */
describe("a phone's screen control", () => {
  const pixelApp = RunnerIdSchema.parse("rnr_c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1");
  const pixelScreen = RunnerIdSchema.parse(agentPhone);
  const app = {
    role: "self" as const,
    runnerId: pixelApp,
    runnerName: "Pixel 7",
    generation: 1,
    attached: true,
  };
  const helper = { ...app, role: "screen" as const, runnerId: pixelScreen };

  /** Pixel 7 as one phone: its Opensteer app beside the screen control it had first. */
  const pixel = (machine: MachineSummary): MachineSummary => ({
    ...machine,
    kind: "phone",
    selfRunnerId: pixelApp,
    drivers: [app, helper],
    phoneDisplay: { ...machine.phoneDisplay!, driver: helper },
  });
  /** Pixel 7 with only its Opensteer app: its screen control was never set up. */
  const pixelAppOnly = (machine: MachineSummary): MachineSummary => ({
    ...pixel(machine),
    drivers: [app],
    phoneDisplay: null,
    computerUse: null,
  });
  const reasonOf = (kind: string) => (machine: MachineSummary) => {
    const listed = pixel(machine);
    return {
      ...listed,
      phoneDisplay: {
        ...listed.phoneDisplay!,
        control: { state: "unavailable", reason: { kind } },
      },
    } as MachineSummary;
  };

  const section = (key: string) => state.page!.sections.find((entry) => entry.key === key);
  const screenWords = () => JSON.stringify(section("screen"));
  const press = (key: string) => {
    const found = row(key);
    if (found?.kind !== "button") throw new Error(`${key} was not offered`);
    found.onPress();
  };
  /** The last confirmation asked, and its button that goes ahead. */
  const asked = () => {
    const [title, message, buttons] = state.alert.mock.lastCall as [
      string,
      string,
      { text: string; style?: string; onPress?: () => void }[],
    ];
    return { title, message, go: buttons.find(({ style }) => style !== "cancel")! };
  };
  /** Answers screen control's own commands for a phone listed over the mock Home's own row. */
  const answering = (host: MockHostClient) => {
    const send = host.dispatch.bind(host);
    return vi
      .spyOn(host, "dispatch")
      .mockImplementation(async (command) =>
        command.type === "phone.screen.detach" ? ({ ...command } as never) : send(command),
      );
  };

  it("shows an Android phone with its app its screen in Android's words, then Turn off before Remove", async () => {
    await open(
      agentPhone,
      async (host) => {
        expect(section("screen")?.title).toBe("Screen control");
        expect(row("screen-status")).toMatchObject({
          kind: "status",
          tone: "good",
          label: "Awake",
        });
        // What agents may do with it is chosen once, with the phone's other things.
        expect(section("features")?.rows).toMatchObject([{ key: "screen", value: "allow" }]);
        expect(screenWords()).not.toMatch(/Mac/u);
        expect(screenWords()).toContain("Opensteer Screen Control");
        expect(section("remove")!.rows.map(({ key }) => key)).toEqual(["turn-off", "remove"]);
        expect(row("remove")).toMatchObject({ label: "Remove phone" });
        expectOnce();

        const dispatch = answering(host);
        await act(async () => press("turn-off"));
        expect(asked().title).toBe("Turn off screen control?");
        expect(asked().message).toContain("stays signed in");
        await act(async () => asked().go.onPress!());
        await vi.waitFor(() =>
          expect(dispatch).toHaveBeenCalledWith(
            expect.objectContaining({ type: "phone.screen.detach", deviceId: agentPhone }),
          ),
        );
        expect(dispatch).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "machine.revoke" }),
        );

        await act(async () => press("remove"));
        expect(asked().title).toBe("Remove Pixel 7?");
        expect(asked().message).toContain("Opensteer app");
        expect(asked().message).toContain("screen control");
      },
      listed(agentPhone, pixel),
    );
  });

  it.each([
    "driver-offline",
    "driver-stopped",
    "paused",
    "locked",
    "permission-required",
    "driver-update-required",
    "helper-unavailable",
  ])("says what stops an Android phone's screen (%s) without naming a Mac", async (kind) => {
    await open(
      agentPhone,
      async () => {
        const status = row("screen-status");
        if (status?.kind !== "status") throw new Error("Screen control has no status");
        expect(status.label).not.toBe("");
        expect(screenWords()).not.toMatch(/Mac|iPhone/u);
        expectOnce();
      },
      listed(agentPhone, reasonOf(kind)),
    );
  });

  it("asks an Android phone for Accessibility in Android's words", async () => {
    await open(
      agentPhone,
      async () => {
        expect(row("screen-status")).toMatchObject({ tone: "attention", label: "Needs setup" });
        expect(row("screen-status")).toMatchObject({
          detail: expect.stringContaining("Accessibility"),
        });
      },
      listed(agentPhone, reasonOf("permission-required")),
    );
  });

  it("names the profile and sign-ins lost when this phone signs out but keeps screen control", async () => {
    state.enrollment = { state: "enrolled", runnerId: pixelApp, deploymentId: "dep_fixture" };
    await open(
      agentPhone,
      async (host) => {
        expect(
          host.getSnapshot().browserProfiles.filter((profile) => profile.homeRunnerId === pixelApp),
        ).toMatchObject([{ name: "Shopping" }]);
        await act(async () => press("remove"));
        expect(asked().message).toContain("When Alex's Mac receives the sign-out request");
        expect(asked().message).toContain("stays listed with screen control only");
        expect(asked().message).toContain("browser profile Shopping and the sign-ins saved in it");
        expect(asked().message).toContain("restart the app");
        expect(asked().message).not.toMatch(/Personal|automations|tasks waiting|passwords/i);
        expect(asked().go).toMatchObject({ text: "Sign out", style: "destructive" });
      },
      (snapshot) => ({
        ...listed(agentPhone, pixel)(snapshot),
        browserProfiles: snapshot.browserProfiles.map((profile) =>
          profile.name === "Shopping" ? { ...profile, homeRunnerId: pixelApp } : profile,
        ),
      }),
    );
  });

  it("tells a phone without screen control how to set it up, and signs it out and removes it", async () => {
    state.enrollment = { state: "enrolled", runnerId: pixelApp, deploymentId: "dep_fixture" };
    await open(
      agentPhone,
      async () => {
        expect(row("screen-status")).toMatchObject({
          kind: "status",
          label: "Not set up",
          detail:
            "Let agents see and tap this phone’s screen. Set it up in Opensteer on a computer with this phone plugged in.",
        });
        for (const key of ["open", "turn-off"]) expect(row(key), key).toBeUndefined();
        expect(section("remove")!.rows.map(({ key }) => key)).toEqual(["remove"]);
        expect(row("remove")).toMatchObject({ label: "Sign out" });
        expectOnce();
        // The words every place that signs this phone out of one Opensteer uses: with no screen
        // control it leaves, its browser profiles are deleted, and the agents go on.
        await act(async () => press("remove"));
        expect(asked().title).toBe(`Sign out of Alex's Mac on this ${thisPhoneNoun}?`);
        expect(asked().message).toContain(
          `When Alex's Mac receives the sign-out request, this ${thisPhoneNoun} is removed. Browser profiles kept on this ${thisPhoneNoun} for it are deleted.`,
        );
        expect(asked().message).toContain("restart the app");
        expect(asked().message).toMatch(/ Your agents (keep running|stay) on .+\.$/u);
        expect(asked().go).toMatchObject({ text: "Sign out", style: "destructive" });
      },
      listed(agentPhone, pixelAppOnly),
    );
  });

  it("signs this phone out, never removing it while its screen control stays on", async () => {
    state.enrollment = { state: "enrolled", runnerId: pixelApp, deploymentId: "dep_fixture" };
    await open(
      agentPhone,
      async (host) => {
        expect(section("name")?.footer?.text).toMatch(/^This device/u);
        const dispatch = answering(host);

        expect(section("remove")!.rows.map(({ key }) => key)).toEqual(["turn-off", "remove"]);
        expect(row("remove")).toMatchObject({ label: "Sign out" });
        await act(async () => press("remove"));
        expect(asked().title).toBe(`Sign out of Alex's Mac on this ${thisPhoneNoun}?`);
        expect(asked().message).toContain(
          `When Alex's Mac receives the sign-out request, this ${thisPhoneNoun} stays listed with screen control only. Browser profiles kept on this ${thisPhoneNoun} for it are deleted.`,
        );
        expect(asked().message).toMatch(/ Your agents (keep running|stay) on .+\.$/u);
        expect(asked().go).toMatchObject({ text: "Sign out", style: "destructive" });
        await act(async () => asked().go.onPress!());
        expect(state.signOut).toHaveBeenCalledWith("dep_fixture");
        expect(dispatch).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "machine.revoke" }),
        );
      },
      listed(agentPhone, pixel),
    );
  });

  /** Alex's Work iPhone with the Opensteer app signed in beside the Mac it goes through. */
  const iphoneWithApp = (machine: MachineSummary): MachineSummary => ({
    ...machine,
    selfRunnerId: RunnerIdSchema.parse("rnr_c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2"),
    drivers: [
      { ...app, runnerId: RunnerIdSchema.parse("rnr_c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2") },
      ...(machine.drivers ?? []),
    ],
  });

  it("says nothing of how a device is once the Home can't be reached", async () => {
    await open(
      workIphone,
      async (host) => {
        expect(section("name")?.footer?.text).toBe("Awake");
        expect(section("screen")).toBeDefined();
        await act(async () => host.connection.stop());
        expect(section("name")?.footer).toBeUndefined();
        expect(section("screen")).toBeUndefined();
      },
      listed(workIphone, iphoneWithApp),
    );
  });

  it("turns an iPhone's screen control off on every Mac in one command, in Android's words", async () => {
    await open(
      workIphone,
      async (host) => {
        // Its status is the phone's, as its app is; its screen's is in its own section.
        expect(section("name")?.footer?.text).toBe("Awake");
        expect(section("remove")!.rows.map(({ key }) => key)).toEqual(["turn-off", "remove"]);
        const dispatch = answering(host);
        await act(async () => press("turn-off"));
        expect(asked().title).toBe("Turn off screen control?");
        expect(asked().message).toBe(
          "Agents will no longer see or tap Work iPhone’s screen. The Opensteer app stays signed in on Work iPhone. You can set it up again any time.",
        );
        await act(async () => asked().go.onPress!());
        await vi.waitFor(() =>
          expect(dispatch).toHaveBeenCalledWith(
            expect.objectContaining({ type: "phone.screen.detach", deviceId: workIphone }),
          ),
        );
      },
      listed(workIphone, iphoneWithApp),
    );
  });

  it("shows an iPhone's screen control through its Mac", async () => {
    await open(workIphone, async () => {
      expect(section("screen")?.title).toBe("Screen control");
      expect(row("screen-status")).toMatchObject({
        tone: "good",
        label: "Awake",
        detail: "Through Alex’s MacBook Pro",
      });
      expect(screenWords()).not.toContain("Opensteer Screen Control");
      expect(section("screen")?.footer?.text).toContain("Auto‑Lock");
      expectOnce();
    });
  });

  it.each([
    [alexIphone, false],
    [workIphone, true],
  ] as const)(
    "keeps only existing screen controls on a Cloud Computer without a Mac (%s)",
    async (id, paired) => {
      await open(
        id,
        async () => {
          expect(section("name")).toBeDefined();
          expect(Boolean(section("screen"))).toBe(paired);
        },
        (snapshot) => ({
          ...snapshot,
          identityConfig: { ...snapshot.identityConfig!, homeKind: "cloud-computer" },
          machines: snapshot.machines.filter((machine) => machine.kind !== "computer"),
        }),
      );
    },
  );

  it("tells an iPhone without screen control to set it up on a Mac", async () => {
    await open(alexIphone, async () => {
      expect(row("screen-status")).toMatchObject({
        label: "Not set up",
        detail:
          "Let agents see and tap this iPhone’s screen. Set it up in Opensteer on a Mac with this iPhone plugged in.",
      });
    });
  });
});
