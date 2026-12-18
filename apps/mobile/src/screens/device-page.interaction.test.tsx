// @vitest-environment happy-dom
import { act, type ReactElement, type ReactNode } from "react";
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
import { RunnerIdSchema } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import type { NativeSettingsPageProps, NativeSettingsRow } from "./native-settings-page.types.js";

/*
 * One page per device. What can go wrong:
 * - a device shows something twice — two statuses, two Removes, two Stops or Opens — because
 *   two pages that each had it were joined;
 * - what is using the device now is buried under its settings, or Remove is not last;
 * - a kind of device loses one of its parts: its apps and approvals, an
 *   iPhone's data apps, Terminal and folders, a phone's screen;
 * - a session's task or a phone's screen is presented over the page rather than pushed.
 */

const state = vi.hoisted(() => ({
  host: null as HostClient | null,
  page: null as NativeSettingsPageProps | null,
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
}));
vi.mock("react-native", () => ({
  Alert: { alert: state.alert },
  Linking: {},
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
  DeploymentGate: () => null,
}));
vi.mock("../ui/mobile-client-context.js", () => {
  const snapshot = () => ({ rows: [{ deploymentId: "dep_fixture", name: "Alex's Mac" }] });
  return {
    useMobileClient: () => ({ signOut: state.signOut }),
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
  useIphoneApps: () => ({}),
  useIphoneAppsState: () => ({
    changes: {},
    queued: [],
    snapshot: {
      connection: "online",
      enrollment: state.enrollment,
      issue: null,
      issueMessage: null,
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
// The React Native blocks a native section holds, named by the page's own words for them.
vi.mock("../computers/computer-use-block.js", () => ({
  ComputerUseBlock: () => null,
  ComputerUseSessionRow: () => null,
  computerSessionOwnerTitle: (session: { threadTitle: string | null }) =>
    session.threadTitle ?? "Untitled thread",
  useComputerSessionOwners: () => null,
}));
vi.mock("../computers/computer-app-approval.js", () => ({ ComputerSetupApprovals: () => null }));
vi.mock("../iphone-apps/iphone-apps-block.js", () => ({ IphoneAppsBlock: () => null }));
vi.mock("../iphone-apps/remote-iphone-apps-block.js", () => ({
  RemoteIphoneAppsBlock: () => null,
}));
vi.mock("./settings-device-capabilities.js", () => ({ SettingsDeviceCapabilities: () => null }));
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
  state.host = null;
  state.home = null;
  state.enrollment = null;
  state.focused = true;
});

const homeMac = "rnr_11111111-1111-4111-8111-111111111111";
const macBook = "rnr_33333333-3333-4333-8333-333333333333";
const agentPhone = "rnr_cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const workIphone = "dev_eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const alexIphone = "rnr_55555555-5555-4555-8555-555555555555";

const rows = (): readonly NativeSettingsRow[] => state.page!.sections.flatMap(({ rows }) => rows);
const keys = (): readonly string[] => state.page!.sections.map(({ key }) => key);
const row = (key: string): NativeSettingsRow | undefined => rows().find((row) => row.key === key);
/** The React Native blocks on the page, by name, in order, through any view that groups them. */
const blocks = (): readonly string[] =>
  rows().flatMap((row) => (row.kind === "content" ? named(row.content) : []));
function named(node: ReactNode): readonly string[] {
  if (Array.isArray(node)) return node.flatMap(named);
  if (typeof node !== "object" || node === null || !("type" in node)) return [];
  const element = node as ReactElement<{ children?: ReactNode }>;
  const name = typeof element.type === "function" ? element.type.name : "";
  return name in blockNames
    ? [blockNames[name as keyof typeof blockNames]]
    : named(element.props.children);
}
const blockNames = {
  ComputerUseBlock: "computer-use",
  ComputerUseSessionRow: "session",
  ComputerSetupApprovals: "setup-approvals",
  IphoneAppsBlock: "this-iphone-apps",
  RemoteIphoneAppsBlock: "remote-iphone-apps",
  SettingsDeviceCapabilities: "capabilities",
} as const;

/**
 * The page of one of the mock Home's devices, once its apps and approvals are read. `serve`
 * changes what the Home says, such as listing its phones as a Home that unifies them would.
 */
async function open(
  machineId: string,
  run: (host: MockHostClient) => Promise<void>,
  serve?: Serve,
) {
  const host = new MockHostClient({ latencyMs: 0 });
  host.connection.start();
  await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"), {
    timeout: 2000,
  });
  if (serve) serveAs(host, serve);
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
      expect(row("placeholder"), "its apps were never read").toBeUndefined();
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
        "agent",
        "apps",
        "reach",
        "power",
        "home-remote",
        "cloud-computer",
      ]);
      expect(state.page!.sections.find(({ key }) => key === "live")?.rows).toHaveLength(2);
      expect(state.page!.sections.find(({ key }) => key === "name")?.footer?.text).toBe(
        "Runs your agents",
      );
      expect(blocks()).toEqual([
        "session",
        "session",
        "setup-approvals",
        "computer-use",
        "capabilities",
      ]);
      expectOnce();
    });
  });

  it("shows a Mac device its switches, apps and approvals, Terminal and folders, then Remove last", async () => {
    await open(macBook, async () => {
      expect(keys()).toEqual(["name", "agent", "apps", "reach", "power", "remove"]);
      expect(blocks()).toEqual(["setup-approvals", "computer-use", "capabilities"]);
      expect(row("details"), "the old way to a second page").toBeUndefined();
      expectOnce();
    });
  });

  it("warns before removing managed Linux, without changing ordinary device removal", async () => {
    await open(macBook, async (host) => {
      const remove = row("remove");
      if (remove?.kind !== "button") throw new Error("Device removal was not offered");
      await act(async () => remove.onPress());
      expect(state.alert).toHaveBeenCalledOnce();
      expect(state.alert.mock.calls[0]![1]).not.toContain("incur charges");

      const location = host.getSnapshot().environments.find((entry) => entry.runnerId === macBook)!;
      location.managedWorkspace = true;
      await act(async () => remove.onPress());
      expect(state.alert).toHaveBeenCalledTimes(2);
      const message = state.alert.mock.calls[1]![1];
      expect(message).toContain("doesn’t stop Linux");
      expect(message).toContain("incur charges");
      expect(message).toContain("Settings → Account → Opensteer Cloud Computer");
    });
  });

  it("shows an Android phone its live session, its screen once with Open, and Remove", async () => {
    await open(agentPhone, async (host) => {
      expect(keys()).toEqual(["name", "live", "agent", "screen", "reach", "remove"]);
      expect(blocks()).toEqual(["session", "capabilities"]);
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

  it("shows a Mac-driven phone its Agents section, screen control and two ways out, and nothing a computer has", async () => {
    await open(workIphone, async () => {
      expect(keys()).toEqual(["name", "agent", "screen", "remove"]);
      expect(blocks()).toEqual([]);
      expect(
        state.page!.sections.find(({ key }) => key === "remove")!.rows.map(({ key }) => key),
      ).toEqual(["disconnect", "remove"]);
      expectOnce();
    });
  });

  it("shows another iPhone the apps that can only be narrowed from here", async () => {
    await open(alexIphone, async () => {
      expect(keys()).toEqual(["name", "agent", "screen", "apps", "reach", "remove"]);
      expect(blocks()).toEqual(["remote-iphone-apps", "capabilities"]);
      expectOnce();
    });
  });

  it("shows this iPhone its own apps, its notifications, and Sign out once", async () => {
    state.enrollment = { state: "enrolled", runnerId: alexIphone, deploymentId: "dep_fixture" };
    await open(alexIphone, async () => {
      expect(keys()).toEqual(["name", "agent", "screen", "apps", "here", "remove"]);
      expect(blocks()).toEqual(["this-iphone-apps"]);
      expect(state.page!.sections.find(({ key }) => key === "name")?.footer?.text).toBe(
        "This device · Online · Agents can use its apps while Opensteer is open",
      );
      expect(row("remove")).toMatchObject({ label: "Sign out" });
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
      expect(keys()).toEqual(["name", "live", "agent", "apps", "reach", "home-cloud"]);
      expectOnce();
    });
  });
});

it("shows the requested Let agents use value while saving and the Home's answer afterward", async () => {
  await open(macBook, async (host) => {
    const saved = Promise.withResolvers<void>();
    const update = host.updateMachineAccess.bind(host);
    vi.spyOn(host, "updateMachineAccess").mockImplementation(async (input) => {
      await saved.promise;
      return update(input);
    });
    const apps = () => {
      const found = row("use");
      if (found?.kind !== "toggle") throw new Error("Missing Let agents use switch");
      return found;
    };
    try {
      const before = apps().value;
      await act(async () => apps().onChange(!before));
      expect(apps()).toMatchObject({ value: !before, disabled: true, detail: "Saving…" });
      await act(async () => saved.resolve());
      expect(apps()).toMatchObject({ value: !before, disabled: false });
    } finally {
      saved.resolve();
    }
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

it("refreshes and explains a conflicting device-page switch without retrying the edit", async () => {
  await open(macBook, async (host) => {
    const update = vi.spyOn(host, "updateMachineAccess").mockResolvedValue({ outcome: "conflict" });
    const refresh = vi.spyOn(host, "refresh");
    const toggle = rows().find((row) => row.kind === "toggle");
    if (toggle?.kind !== "toggle") throw new Error("Device switch was not offered");
    await act(async () => toggle.onChange(!toggle.value));
    await vi.waitFor(
      async () => {
        await act(async () => undefined);
        expect(
          state.page!.sections.some(({ footer }) =>
            footer?.text.includes("changed on another device"),
          ),
          "The policy conflict notice never appeared",
        ).toBe(true);
      },
      { timeout: 1000 },
    );
    expect(update).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalled();
  });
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
        command.type === "phone.screen.detach" || command.type === "integration.disconnect"
          ? ({ ...command } as never)
          : send(command),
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
          label: "Agents can see and control this screen",
        });
        expect(row("access")).toMatchObject({
          kind: "chips",
          value: "read-write",
          choices: [
            expect.objectContaining({ value: "none", label: "Off" }),
            expect.objectContaining({ value: "read", label: "View only" }),
            expect.objectContaining({ value: "read-write", label: "View and control" }),
          ],
        });
        expect(row("pause"), "Pause is the phone's own").toBeUndefined();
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
        for (const key of ["access", "pause", "open", "turn-off"])
          expect(row(key), key).toBeUndefined();
        expect(section("remove")!.rows.map(({ key }) => key)).toEqual(["remove"]);
        expect(row("remove")).toMatchObject({ label: "Sign out" });
        expectOnce();
        // The words every place that signs this phone out of one Opensteer uses: with no screen
        // control it leaves, its browser profiles are deleted, and the agents go on.
        await act(async () => press("remove"));
        expect(asked().title).toBe(`Sign out of Alex's Mac on this ${thisPhoneNoun}?`);
        expect(asked().message).toMatch(
          new RegExp(
            `^This ${thisPhoneNoun} is removed from Alex's Mac\\. Browser profiles kept on this ${thisPhoneNoun} for it are deleted\\. Your agents (keep running|stay) on .+\\.$`,
            "u",
          ),
        );
        expect(asked().go).toMatchObject({ text: "Sign out", style: "destructive" });
      },
      listed(agentPhone, pixelAppOnly),
    );
  });

  it("signs this phone out, never removing it while its screen control stays on, and Pause turns access off", async () => {
    state.enrollment = { state: "enrolled", runnerId: pixelApp, deploymentId: "dep_fixture" };
    await open(
      agentPhone,
      async (host) => {
        expect(section("name")?.footer?.text).toMatch(/^This device/u);
        const dispatch = answering(host);

        await act(async () => press("pause"));
        await vi.waitFor(() =>
          expect(dispatch).toHaveBeenCalledWith(
            expect.objectContaining({ type: "integration.disconnect" }),
          ),
        );

        expect(section("remove")!.rows.map(({ key }) => key)).toEqual(["turn-off", "remove"]);
        expect(row("remove")).toMatchObject({ label: "Sign out" });
        await act(async () => press("remove"));
        expect(asked().title).toBe(`Sign out of Alex's Mac on this ${thisPhoneNoun}?`);
        expect(asked().message).toContain(
          `This ${thisPhoneNoun} stays in Alex's Mac with screen control only. Browser profiles kept on this ${thisPhoneNoun} for it are deleted.`,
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

  it("offers no Turn off where the Home would remove the phone with its screen control", async () => {
    await open(
      agentPhone,
      async () => {
        expect(row("turn-off")).toBeUndefined();
        expect(row("remove")).toMatchObject({ label: "Remove phone" });
      },
      (snapshot) => ({
        ...listed(agentPhone, pixel)(snapshot),
        unifiedPhonesAvailable: false,
      }),
    );
  });

  it("sets what agents may do on the screen in one write where the Home serves phones whole", async () => {
    await open(
      agentPhone,
      async (host) => {
        const update = vi.spyOn(host, "updateMachineAccess");
        const dispatch = answering(host);
        const access = row("access");
        if (access?.kind !== "chips") throw new Error("No Access chips");
        await act(async () => access.onChange("none"));
        await vi.waitFor(() =>
          expect(dispatch).toHaveBeenCalledWith(
            expect.objectContaining({ type: "integration.disconnect" }),
          ),
        );
        await act(async () => access.onChange("read"));
        await vi.waitFor(() =>
          expect(dispatch).toHaveBeenCalledWith(
            expect.objectContaining({
              type: "integration.computer.setup.set",
              input: expect.objectContaining({ access: "read" }),
            }),
          ),
        );
        expect(update).not.toHaveBeenCalled();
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

  it("turns an iPhone's screen control off on every Mac in one command, in Android's words", async () => {
    await open(
      workIphone,
      async (host) => {
        // Its status is the phone's, as its app is; its screen's is in its own section.
        expect(section("name")?.footer?.text).toBe("Online");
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

  it("lets an iPhone with its app go through its one Mac on an older Home", async () => {
    await open(
      workIphone,
      async () => {
        expect(section("remove")!.rows.map(({ key }) => key)).toEqual(["disconnect", "remove"]);
      },
      (snapshot) => ({
        ...listed(workIphone, iphoneWithApp)(snapshot),
        unifiedPhonesAvailable: false,
      }),
    );
  });

  it("shows an iPhone's screen control through its Mac", async () => {
    await open(workIphone, async () => {
      expect(section("screen")?.title).toBe("Screen control");
      expect(row("screen-status")).toMatchObject({
        tone: "good",
        label: "Agents can see and control this screen",
        detail: "Through Alex’s MacBook Pro",
      });
      expect(screenWords()).not.toContain("Opensteer Screen Control");
      expect(section("screen")?.footer?.text).toContain("Auto‑Lock");
      expectOnce();
    });
  });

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
