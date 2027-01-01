// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { homeKindWords } from "@opensteer/client/computers";
import { CloudComputerSessionProvider, useCloudComputerSession } from "@opensteer/client/react";
import {
  LinuxWorkspaceSchema,
  supportEmail,
  type LinuxWorkspace,
} from "@opensteer/control-plane-protocol";
import { rpcSuccess } from "@opensteer/protocol";
import type {
  DesktopCloudComputerActResult,
  DesktopCloudComputerReadResult,
} from "@opensteer/protocol/desktop";
import {
  MockCloudComputerAccount,
  MockHostClient,
  mockCloudComputerAddress,
  mockCloudComputerDeploymentId,
  mockCloudComputerId,
  type MockCloudComputerScene,
} from "@opensteer/client/mock";
import { afterEach, describe, expect, it, vi } from "vitest";

// The offer ships switched off until the Cloud Computer launches; these tests read it on.
const offer = vi.hoisted(() => ({ on: true }));
vi.mock("../computers/cloud-computer-offer.js", () => ({
  get phoneOffersCloudComputer() {
    return offer.on;
  },
}));
import type {
  NativeSettingsPageProps,
  NativeSettingsRow,
  NativeSettingsSection,
} from "./native-settings-page.types.js";

interface AlertButton {
  readonly text: string;
  readonly style?: string;
  readonly onPress?: () => void;
}
const state = vi.hoisted(() => ({
  page: null as NativeSettingsPageProps | null,
  sheet: null as NativeSettingsPageProps | null,
  alerts: [] as { title: string; body: string; buttons: readonly AlertButton[] }[],
  focused: true,
  onFocus: null as (() => void) | null,
  foreground: true,
  appState: null as ((state: string) => void) | null,
  client: null as unknown,
  host: null as MockHostClient | null,
  owner: "owner" as string | null,
  selected: null as string | null,
  rows: [] as { deploymentId: string; origin: string; kindLabel?: string }[],
  navigate: vi.fn(),
  goBack: vi.fn(),
  reset: vi.fn(),
  copy: vi.fn(async (_text: string) => true),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Alert: {
    alert: (title: string, body: string, buttons: readonly AlertButton[]) =>
      state.alerts.push({ title, body, buttons }),
  },
  AppState: {
    get currentState() {
      return state.foreground ? "active" : "background";
    },
    addEventListener: (_event: string, listener: (value: string) => void) => {
      state.appState = listener;
      return { remove: () => (state.appState = null) };
    },
  },
}));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => state.focused,
  useNavigation: () => ({
    navigate: state.navigate,
    goBack: state.goBack,
    isFocused: () => state.focused,
    addListener: (event: "focus" | "blur", listener: () => void) => {
      if (event === "focus") state.onFocus = listener;
      return () => {
        if (state.onFocus === listener) state.onFocus = null;
      };
    },
  }),
}));
vi.mock("../navigation-ref.js", () => ({
  resetToDeployment: state.reset,
  holdForCloudSettings: () => () => {},
  openCloudSettings: (deploymentId: string, page: string) => state.navigate(page, { deploymentId }),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: state.copy }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/foreground.js", () => ({ useAppForeground: () => state.foreground }));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => state.client,
  useMobileState: () => ({
    rows: state.rows,
    selection: { deploymentId: state.selected, hostClient: state.host },
    account: {
      account: {
        status: state.owner ? "signed-in" : "signed-out",
        identity: state.owner ? { subject: state.owner } : null,
      },
    },
  }),
}));
vi.mock("./native-settings-page.js", async () => {
  const { useEffect } = await import("react");
  return {
    NativeSettingsPage: (props: NativeSettingsPageProps) => {
      const sheet = props.sheet !== undefined;
      if (sheet) state.sheet = props;
      else state.page = props;
      useEffect(
        () => () => {
          if (sheet) state.sheet = null;
        },
        [sheet],
      );
      return null;
    },
  };
});

const { CloudComputerScreen } = await import("./cloud-computer.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  state.page = null;
  state.sheet = null;
  state.alerts = [];
  state.focused = true;
  state.foreground = true;
  state.owner = "owner";
  state.selected = null;
  state.host?.dispose();
  state.host = null;
  state.rows = [];
  vi.useRealTimers();
  vi.clearAllMocks();
});

const cloudDeployment = mockCloudComputerDeploymentId;

/** The phone keeps one client while navigation may remove and reopen the settings screen. */
function PhoneSession({ visible = true }: { readonly visible?: boolean }) {
  const client = state.client as { cloudComputers: MockCloudComputerAccount };
  const session = useCloudComputerSession(
    client.cloudComputers,
    state.owner === null ? null : { issuer: "https://accounts.test", subject: state.owner },
  );
  return (
    <CloudComputerSessionProvider value={session}>
      {visible ? <CloudComputerScreen /> : null}
    </CloudComputerSessionProvider>
  );
}

async function open(
  scene: MockCloudComputerScene,
  options: {
    readonly listed?: boolean;
    readonly portalOrigin?: string | null;
    readonly account?: MockCloudComputerAccount;
    readonly session?: boolean;
  } = {},
) {
  const account = options.account ?? new MockCloudComputerAccount(scene);
  const read = vi.spyOn(account, "read");
  const actSpy = vi.spyOn(account, "act");
  const refreshDirectory = vi.fn(async (): Promise<void> => undefined);
  const openDeployment = vi.fn(async (deploymentId: string) => {
    state.selected = deploymentId;
    return undefined;
  });
  state.client = {
    getSnapshot: () => ({ selection: { deploymentId: state.selected } }),
    cloudComputers: account,
    portalOrigin:
      options.portalOrigin === undefined ? "https://app.opensteer.example" : options.portalOrigin,
    openDeployment,
    refreshDirectory,
  };
  if (options.listed !== false)
    state.rows = [{ deploymentId: cloudDeployment, origin: mockCloudComputerAddress }];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(options.session ? <PhoneSession /> : <CloudComputerScreen />));
  await vi.waitFor(() => expect(section("loading")).toBeUndefined());
  return { account, read, act: actSpy, refreshDirectory, openDeployment };
}
function section(key: string, page = state.page): NativeSettingsSection | undefined {
  return page?.sections.find((candidate) => candidate.key === key);
}
function row(sectionKey: string, key: string, page = state.page): NativeSettingsRow {
  const found = section(sectionKey, page)?.rows.find((candidate) => candidate.key === key);
  if (!found) throw new Error(`no row ${sectionKey}/${key}`);
  return found;
}
async function press(target: NativeSettingsRow) {
  if (target.kind !== "button") throw new Error(`${target.kind} can't be pressed`);
  await act(async () => target.onPress());
}

async function openWorkspace(
  overrides: Partial<LinuxWorkspace> = {},
  personalLinux = false,
  given = false,
) {
  const account = new MockCloudComputerAccount("ready");
  const result = await account.read();
  if (!result.ok) throw new Error("Missing Cloud Computer fixture");
  const ready = result.data.computers[0];
  if (ready?.status !== "ready") throw new Error("Expected ready Cloud Computer");
  let workspace: LinuxWorkspace = {
    state: "running",
    revision: 12,
    keys: [],
    alwaysOn: false,
    activeWorkers: 0,
    workerLimit: 4,
    idleMinutes: 30,
    ...overrides,
  };
  const current = () => ({
    ...ready,
    workspace,
    ...(personalLinux ? { personalLinux: true as const } : {}),
    ...(given ? { given: true as const } : {}),
  });
  account.read = async () => ({
    ok: true,
    data: { ...result.data, computers: [current()] },
  });
  account.act = async () => ({ ok: true, data: current() });
  return {
    ...(await open("ready", { account })),
    update: async (patch: Partial<LinuxWorkspace>) => {
      workspace = { ...workspace, ...patch };
      await act(async () => state.appState!("active"));
    },
  };
}

const linux = (key: string) => row("linux-workspace", key);
const linuxKeys = () => section("linux-workspace")?.rows.map((item) => item.key);
async function confirm(text: string) {
  const choice = state.alerts.at(-1)?.buttons.find((button) => button.text === text);
  if (!choice?.onPress) throw new Error(`Missing confirmation for ${text}`);
  await act(async () => choice.onPress?.());
}

describe("Opensteer Cloud Computer on the phone", () => {
  it("keeps the last good reading during a poll but hides it after failure until recovery", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const host = new MockHostClient({ latencyMs: 0 });
      state.host = host;
      const sample = rpcSuccess({
        reporting: { destination: "operator" },
        problems: [],
        body: null,
        workspaceDisk: { freeBytes: 0, folders: [] },
      });
      const read = vi.fn(async () => sample);
      Object.assign(host, { rpc: { "problems.get": read } });
      await openWorkspace({}, true);
      state.selected = cloudDeployment;
      await act(async () => root!.render(<CloudComputerScreen />));
      const lead = () => section("lead")?.footer?.text;
      expect(lead()).toContain("disk is full");
      const copy = section("lead")?.footer?.link;
      expect(copy?.label).toBe("Copy support address");
      expect(state.copy).not.toHaveBeenCalled();
      state.copy.mockResolvedValueOnce(false);
      await act(async () => copy!.onPress());
      expect(state.alerts.at(-1)).toMatchObject({
        title: "Copy unavailable",
        body: "You can find the support address in the disk warning.",
      });
      expect(lead()).toContain(supportEmail);
      await act(async () => copy!.onPress());
      expect(state.copy.mock.calls).toEqual([[supportEmail], [supportEmail]]);
      let fail!: () => void;
      read.mockImplementationOnce(
        () =>
          new Promise<never>((_, reject) => {
            fail = () => reject(new Error("Unavailable"));
          }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(lead()).toContain("disk is full");
      await act(async () => {
        fail();
      });
      expect(lead()).not.toContain("disk is full");
      expect(section("lead")?.footer?.link).toBeFalsy();
      let finish!: () => void;
      read.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(sample);
          }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(lead()).not.toContain("disk is full");
      await act(async () => {
        finish();
      });
      expect(lead()).toContain("disk is full");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      0,
      `This computer's disk is full, so new work may not start. If your agent can still answer, ask it what takes up the space. Otherwise write to us: ${supportEmail}. We answer as soon as we can.`,
    ],
    [4096, "Less than 1 MiB free"],
    [
      1024 ** 2,
      "Ubuntu's disk is almost full. Ask your agent to show you large files before you decide what to remove.",
    ],
    [
      undefined,
      `Opensteer's disk is low on space. Write to us: ${supportEmail}. We answer as soon as we can.`,
    ],
  ] as const)(
    "shows disk help only for the selected Cloud Computer (%s free)",
    async (freeBytes, expected) => {
      const host = new MockHostClient({ latencyMs: 0 });
      state.host = host;
      const read = vi.fn(async () =>
        rpcSuccess({
          reporting: { destination: "operator" },
          problems: [],
          body: JSON.stringify({
            schema: 1,
            home: "cloud-computer",
            version: "0.2.287",
            disk: "85-95",
          }),
          ...(freeBytes !== undefined && {
            workspaceDisk: { freeBytes, folders: [{ name: "private folder", bytes: 300 }] },
          }),
        }),
      );
      Object.assign(host, { rpc: { "problems.get": read } });
      await openWorkspace({}, true);
      expect(read).not.toHaveBeenCalled();
      state.selected = cloudDeployment;
      await act(async () => root!.render(<CloudComputerScreen />));
      await vi.waitFor(() => expect(section("lead")?.footer?.text).toContain(expected));
      if (freeBytes !== undefined)
        expect(section("lead")?.footer?.text).toContain("\n\nOpensteer's disk");
      expect(section("lead")?.footer?.text).toContain(
        `Opensteer's disk is low on space. Write to us: ${supportEmail}. We answer as soon as we can.`,
      );
      if (freeBytes === undefined)
        expect(section("lead")?.footer?.text).not.toMatch(/ask your agent|Agent home/iu);
      expect(section("lead")?.footer?.text).not.toMatch(/private folder|try again/iu);
      expect(section("lead")?.footer?.link?.label).toBe("Copy support address");
      state.selected = null;
      await act(async () => root!.render(<CloudComputerScreen />));
      expect(section("lead")?.footer?.text).not.toContain(expected);
      expect(section("lead")?.footer?.link).toBeFalsy();
    },
  );

  it("says what it is, what changes, and the website to set it up on, with no price and no purchase button", async () => {
    await open("none");
    expect(section("linux-workspace")).toBeUndefined();
    expect(section("points")?.rows.map((candidate) => candidate.label)).toEqual([
      "Works while your computer sleeps",
      "A saved copy of each disk",
      "Your computer can join it",
    ]);
    // The stores' rules decide whether a phone may show a price; until then it shows none.
    expect(section("price")).toBeUndefined();
    const shown = state.page!.sections.flatMap((candidate) => [
      ...candidate.rows.flatMap((r) => [r.label, "detail" in r ? r.detail : undefined]),
      candidate.footer?.text,
    ]);
    expect(shown.join(" ")).not.toContain("$");
    expect(shown).not.toContain("Your agents can use websites there while your computer is off.");
    expect(shown.join(" ")).toContain("can’t promise to bring anything back from one");
    expect(shown.join(" ")).toContain(
      "Only those that work with files on your computer need it awake.",
    );
    expect(section("changes")?.rows[0]?.label).toBe(
      "If Opensteer runs on one of your computers, everything in it is copied to your Cloud Computer while you work: tasks, messages, automations, connected apps and your agents’ files. You switch when you like, in Devices. Sign in to your AI accounts once on your Cloud Computer.",
    );
    expect(row("website-checkout", "address")).toMatchObject({
      kind: "status",
      detail: "https://app.opensteer.example/cloud-computer/checkout",
      addressIn: "detail",
    });
    expect(section("website-checkout")?.footer?.text).toContain(
      "Set up your Cloud Computer on the Opensteer website",
    );
    const labels = state.page!.sections.flatMap((candidate) => candidate.rows.map((r) => r.label));
    expect(labels).not.toContain("Continue to checkout");
    await press(row("website-checkout", "copy"));
    expect(state.copy).toHaveBeenCalledWith(
      "https://app.opensteer.example/cloud-computer/checkout",
    );
  });

  it("says Not available yet, with no website to buy one on, while the Account sells none", async () => {
    await open("not-for-sale");
    expect(row("price", "price")).toMatchObject({ label: "Not available yet" });
    expect(section("website-checkout")).toBeUndefined();
  });

  it("reads again whenever the person comes back to the app", async () => {
    const { read } = await open("none");
    await act(async () => state.appState!("active"));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("shows the Account's own setup steps while preparing", async () => {
    await open("preparing");
    expect(row("preparing", "status")).toMatchObject({
      label: "Preparing your Cloud Computer",
      steps: [
        { label: "Payment confirmed", state: "done" },
        { label: "Setting up your computer", state: "current" },
        { label: "Starting Opensteer", state: "pending" },
        { label: "Adding it to your account", state: "pending" },
      ],
    });
  });

  it("shows one honest step while preparing when the Account reports none", async () => {
    const account = new MockCloudComputerAccount("preparing");
    const real = account.read.bind(account);
    account.read = async () => {
      const result = await real();
      return result.ok
        ? {
            ...result,
            data: {
              ...result.data,
              computers: [{ id: mockCloudComputerId, egress: "pending", status: "preparing" }],
            },
          }
        : result;
    };
    await open("preparing", { account });
    expect(row("preparing", "status")).toMatchObject({
      steps: [
        { label: "Setting up your computer", state: "current" },
        { label: "Ready", state: "pending" },
      ],
    });
  });

  it("shows the shared folder observation separately from a running computer", async () => {
    const since = "2026-12-29T04:30:00.000Z";
    const { update } = await openWorkspace({ device: "online" }, true);
    expect(section("shared-folder")).toBeUndefined();
    await update({ sharedFolder: { state: "stopped", since } });
    expect(row("shared-folder", "warning")).toMatchObject({
      kind: "status",
      tone: "attention",
      detail: expect.stringContaining("Saving in ~/projects has stopped"),
    });
    const keys = state.page!.sections.map((item) => item.key);
    expect(keys.indexOf("shared-folder")).toBeLessThan(keys.indexOf("status"));
    expect(row("status", "status").label).toBe("Running");
    await update({ sharedFolder: null });
    expect(section("shared-folder")).toBeUndefined();
    await update({ sharedFolder: { state: "down", since } });
    expect(row("shared-folder", "warning")).toMatchObject({
      detail: expect.stringContaining("isn’t running"),
    });
  });

  it("does not recommend shutdown in Suspend while shared folder saving is stopped", async () => {
    const { update } = await openWorkspace({ device: "online" }, true);
    await update({ sharedFolder: { state: "stopped", since: "2026-12-29T04:30:00.000Z" } });
    expect(row("shared-folder", "warning")).toMatchObject({
      detail: expect.stringContaining("Don't shut down, restart or resize your computer."),
    });
    expect(row("power", "suspend")).not.toMatchObject({
      detail: expect.stringContaining("choose Shut down instead"),
    });
    await update({ sharedFolder: null });
    expect(row("power", "suspend")).toMatchObject({
      detail: expect.stringContaining("choose Shut down instead"),
    });
  });

  it("explains which work can be lost on power changes while folder saving is stopped", async () => {
    const big = { memoryGiB: 32, processors: 8, usdPerHour: 0.43 };
    const next = { memoryGiB: 16, processors: 4, usdPerHour: 0.26 };
    const { update } = await openWorkspace(
      {
        sharedFolder: { state: "stopped", since: "2026-12-29T04:30:00.000Z" },
        size: { now: big, next, big, mayGrowBig: false },
        restartNeeded: true,
        alwaysOn: true,
      },
      true,
    );
    expect(linux("update").label).not.toContain("shut down and start");
    for (const action of [linux("resize"), linux("stop"), row("power", "suspend")]) {
      await press(action);
      expect(state.alerts.at(-1)?.body).toContain("only copy of recent work");
    }
    await update({ alwaysOn: false, device: "offline" });
    expect(JSON.stringify(linux("always-on"))).not.toContain("shut it down manually");
    await update({ state: "stopped", autoWake: true });
    expect(JSON.stringify(linux("stop"))).not.toContain("Shut down to prevent");
    await update({ sharedFolder: null });
    expect(JSON.stringify(linux("stop"))).toContain("Shut down to prevent");
  });

  it("follows personal Ubuntu setup and routes AI to the one ready Cloud Computer", async () => {
    const {
      update,
      openDeployment,
      act: change,
    } = await openWorkspace({ state: "available", device: "available" }, true);
    expect(row("status", "status").label).toBe("Setting up Ubuntu");
    expect(section("linux-workspace")).toBeUndefined();
    expect(section("ready")?.rows.map((item) => item.key)).toEqual(["open"]);
    await update({ state: "running", device: "connecting" });
    expect(section("linux-workspace")?.title).toBe("Power and access");
    expect(linuxKeys()).not.toContain("connect");
    await update({ device: "online" });
    expect(row("status", "status").label).toBe("Running");
    expect(row("ready", "ai").label).toBe("Set up AI");
    expect(linuxKeys()).not.toContain("device");
    expect(openDeployment).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
    await press(row("ready", "ai"));
    expect(openDeployment).toHaveBeenCalledExactlyOnceWith(cloudDeployment);
    expect(state.navigate).toHaveBeenCalledExactlyOnceWith("SettingsAI", {
      deploymentId: cloudDeployment,
    });
  });

  it("says tasks wait for a computer that has gone offline", async () => {
    await openWorkspace({ device: "offline" }, true);
    expect(linux("status")).toMatchObject({
      label: "Reconnecting",
      detail: "Tasks wait until your computer answers again.",
    });
  });

  it("explains a restart while a personal computer can be shut down and started", async () => {
    const { act: change } = await openWorkspace(
      { state: "failed", device: "offline", workerLimit: 0 },
      true,
    );
    expect(linux("status")).toMatchObject({
      label: "Needs attention",
      detail:
        "Your computer isn’t answering. Choose Shut down, wait until it says Stopped (this can take a few minutes), then start it again. What’s running on it ends, and the last few seconds of saving can be missing. If that doesn’t help, write to us at tim@opensteer.com.",
    });
    expect(linux("stop")).toMatchObject({ label: "Shut down", disabled: false });
    expect(linux("start")).toMatchObject({ label: "Start computer", disabled: false });
    expect(section("status")?.footer?.text ?? "").not.toContain("at night");
    const reply = Promise.withResolvers<DesktopCloudComputerActResult>();
    change.mockImplementationOnce(() => reply.promise);
    await press(linux("start"));
    expect(linux("stop")).toMatchObject({ disabled: true });
    expect(JSON.stringify(linux("status"))).not.toContain("Choose Shut down");
    await act(async () =>
      reply.resolve({ ok: false, failure: { kind: "refused", message: "Unavailable" } }),
    );
  });

  it("withdraws power actions while waiting for Google capacity", async () => {
    const { act: change, update } = await openWorkspace({ state: "failed", workerLimit: 0 }, true);
    await press(linux("stop"));
    await update({ noMachine: true });
    expect(linux("status")).toMatchObject({
      detail: expect.stringContaining("No computer is free at Google right now."),
    });
    expect(linuxKeys()).not.toContain("start");
    expect(linuxKeys()).not.toContain("stop");
    await confirm("Shut down");
    expect(change).not.toHaveBeenCalled();
  });

  it("rejects a stale shutdown when a traffic pause ends while waiting for Google capacity", async () => {
    const { act: change, update } = await openWorkspace(
      {
        state: "failed",
        noMachine: true,
        trafficToday: { gb: 30.4, limitGb: 30, until: "2027-01-08T00:00:00Z", rest: "person" },
      },
      true,
    );
    await press(linux("stop"));
    await update({ trafficToday: undefined });
    expect(linuxKeys()).not.toContain("stop");
    await confirm("Shut down");
    expect(change).not.toHaveBeenCalled();
  });

  it("offers help when a personal computer needs attention", async () => {
    await openWorkspace({ state: "failed", device: "offline", activeWorkers: 1 }, true);
    expect(linux("status")).toMatchObject({
      label: "Needs attention",
      detail:
        "Your computer isn’t answering. If it isn’t back in a few minutes, write to us at tim@opensteer.com. We answer as soon as we can; at night that can be the next morning.",
    });
  });

  it("requires confirmation before discarding sleeping work on a personal computer", async () => {
    const { act: change } = await openWorkspace(
      { state: "stopped", autoWake: true, device: "offline" },
      true,
    );
    expect(linux("start").label).toBe("Wake computer");
    expect(linux("stop").label).toBe("Shut down");
    expect(linux("always-on").label).toBe("Keep computer running");
    await press(linux("stop"));
    expect(change).not.toHaveBeenCalled();
    expect(state.alerts.at(-1)?.body).toContain("work still in memory");
    await confirm("Shut down");
    expect(change).toHaveBeenCalledTimes(1);
  });

  it("discards a phone shutdown confirmation after the computer wakes", async () => {
    const { act: change, update } = await openWorkspace(
      { state: "stopped", autoWake: true, device: "offline" },
      true,
    );
    await press(linux("stop"));
    await update({ state: "running", autoWake: undefined, device: "online" });
    await confirm("Shut down");
    expect(change).not.toHaveBeenCalled();
    expect(state.alerts.at(-1)?.title).toBe("Computer changed");
  });

  it("distinguishes sleeping and stopped personal Linux and fences a setup retry on reconnect", async () => {
    const { update, act: change } = await openWorkspace(
      { state: "stopped", autoWake: true, device: "offline" },
      true,
    );
    expect(row("status", "status").label).toBe("Sleeping");
    expect(linuxKeys()).not.toContain("connect");
    await update({ autoWake: undefined });
    expect(row("status", "status").label).toBe("Stopped");
    expect(linux("start").label).toBe("Start computer");
    expect(section("ready")?.rows.map((item) => item.key)).not.toContain("ai");
    await update({ state: "running", device: "expired" });
    await press(linux("connect"));
    expect(state.alerts[0]?.body).toContain("administrator");
    await update({ device: "online" });
    await confirm("Retry setup");
    expect(change).not.toHaveBeenCalled();
    expect(state.alerts.at(-1)?.title).toBe("Computer changed");
  });

  it("omits the hosted IP when the computer runs its own browser", async () => {
    const account = new MockCloudComputerAccount("ready");
    const result = await account.read();
    if (!result.ok) throw new Error("Missing Cloud Computer fixture");
    account.read = async () => ({
      ok: true,
      data: {
        ...result.data,
        computers: [
          {
            ...result.data.computers[0]!,
            personalLinux: true,
            ownBrowser: true,
            egress: "pending",
          },
        ],
      },
    });
    await open("ready", { account });
    expect(section("status")?.rows.map((item) => item.key)).not.toContain("ip");
    expect(row("status", "region")).toMatchObject({ detail: "Council Bluffs, Iowa" });
  });

  it("is ready: opens the Home and its Connected agents through the existing open-a-Home path", async () => {
    await open("ready");
    expect(section("linux-workspace")).toBeUndefined();
    await press(row("ready", "open"));
    const client = state.client as { openDeployment: ReturnType<typeof vi.fn> };
    expect(client.openDeployment).toHaveBeenCalledWith(cloudDeployment);
    await vi.waitFor(() => expect(state.reset).toHaveBeenCalledWith(cloudDeployment));
    await press(row("ready", "agents"));
    await vi.waitFor(() =>
      expect(state.navigate).toHaveBeenCalledWith("SettingsExternalAgents", {
        deploymentId: cloudDeployment,
      }),
    );
    expect(row("status", "status")).toMatchObject({
      label: "Running",
      tone: "good",
      detail: mockCloudComputerAddress,
      addressIn: "detail",
    });
    expect(row("status", "ip").label).toBe("Browser IP · Assigned");
    expect(row("status", "region")).toMatchObject({ detail: "Council Bluffs, Iowa" });
    // The plan by its name, never its price.
    expect(row("plan", "plan")).toMatchObject({
      label: "Opensteer Cloud Computer",
      detail: "Renews Dec 20, 2026",
    });
    expect(row("website-billing", "address")).toMatchObject({
      detail: "https://app.opensteer.example/cloud-computer/billing",
      addressIn: "detail",
    });
  });

  it("syncs once and requires a listed Home and a tap before opening it", async () => {
    const { refreshDirectory, openDeployment } = await open("ready", { listed: false });
    expect(row("ready", "open")).toMatchObject({ disabled: true });
    expect(section("ready")?.footer?.text).toContain("It isn’t in your Opensteer list yet.");
    await act(async () => state.appState!("active"));
    expect(refreshDirectory).toHaveBeenCalledTimes(1);
    refreshDirectory.mockRejectedValueOnce(new Error("private directory detail"));
    await press(row("ready", "refresh-list"));
    expect(section("ready")?.footer?.text).toBe("Couldn’t refresh your Opensteer list. Try again.");
    expect(row("ready", "agents")).toMatchObject({ disabled: true });
    expect(refreshDirectory).toHaveBeenCalledTimes(2);
    state.rows.push({ deploymentId: cloudDeployment, origin: mockCloudComputerAddress });
    await act(async () => state.appState!("active"));
    expect(row("ready", "open")).toMatchObject({ disabled: false });
    expect(section("ready")?.rows.map((item) => item.key)).not.toContain("refresh-list");
    expect(openDeployment).not.toHaveBeenCalled();
    await press(row("ready", "open"));
    expect(openDeployment).toHaveBeenCalledWith(cloudDeployment);
  });

  it("waits for the directory to replace the Mac at the same Home ID and Connect address", async () => {
    const rowBeforeMove = {
      deploymentId: cloudDeployment,
      origin: mockCloudComputerAddress,
      kindLabel: homeKindWords("mac").label,
    };
    state.rows = [rowBeforeMove];
    const { read, openDeployment, refreshDirectory } = await open("waiting", { listed: false });
    expect(refreshDirectory).not.toHaveBeenCalled();
    read.mockResolvedValue(await new MockCloudComputerAccount("ready").read());
    await act(async () => state.appState!("active"));
    expect(row("ready", "open")).toMatchObject({ disabled: true });
    expect(row("ready", "agents")).toMatchObject({ disabled: true });
    expect(row("ready", "refresh-list")).toMatchObject({ disabled: false });
    await press(row("ready", "open"));
    await act(async () => state.appState!("active"));
    expect(refreshDirectory).toHaveBeenCalledTimes(1);

    state.rows = [{ ...rowBeforeMove, kindLabel: homeKindWords("server").label }];
    await act(async () => root!.render(<CloudComputerScreen />));
    expect(row("ready", "open")).toMatchObject({ disabled: false });
    expect(section("ready")?.rows.map(({ key }) => key)).not.toContain("refresh-list");
    expect(openDeployment).not.toHaveBeenCalled();
    expect(refreshDirectory).toHaveBeenCalledTimes(1);
    await press(row("ready", "open"));
    expect(state.reset).toHaveBeenCalledExactlyOnceWith(cloudDeployment);
  });

  it("explains a failed Open and allows retry without exposing the session error", async () => {
    const { openDeployment } = await open("ready");
    openDeployment.mockRejectedValueOnce(new Error("private session detail"));
    await press(row("ready", "open"));
    expect(state.alerts).toMatchObject([
      {
        title: "Couldn’t open your Cloud Computer",
        body: "Check your connection and sign-in, then try again.",
      },
    ]);
    expect(state.reset).not.toHaveBeenCalled();
    expect(state.navigate).not.toHaveBeenCalled();
    await press(row("ready", "open"));
    expect(state.reset).toHaveBeenCalledExactlyOnceWith(cloudDeployment);
    expect(openDeployment).toHaveBeenCalledTimes(2);
  });

  it("ignores a late Open error after leaving Settings or switching accounts", async () => {
    const { openDeployment } = await open("ready", { session: true });
    const away = Promise.withResolvers<undefined>();
    openDeployment.mockReturnValueOnce(away.promise);
    await press(row("ready", "agents"));
    state.focused = false;
    await act(async () => away.reject(new Error("late failure")));
    expect(state.alerts).toEqual([]);
    state.focused = true;
    const previous = Promise.withResolvers<undefined>();
    openDeployment.mockReturnValueOnce(previous.promise);
    await press(row("ready", "open"));
    expect(openDeployment).toHaveBeenCalledTimes(2);
    state.owner = "next-owner";
    await act(async () => root!.render(<PhoneSession />));
    await act(async () => previous.reject(new Error("previous owner")));
    expect(state.alerts).toEqual([]);
    expect(state.reset).not.toHaveBeenCalled();
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it("ignores directory results after sign-out, account changes and disposal", async () => {
    const { refreshDirectory, openDeployment, read } = await open("ready", {
      listed: false,
      session: true,
    });
    const previous = Promise.withResolvers<void>();
    refreshDirectory.mockReturnValueOnce(previous.promise);
    await press(row("ready", "refresh-list"));
    expect(row("ready", "refresh-list")).toMatchObject({ disabled: true });
    state.owner = null;
    read.mockResolvedValue(await new MockCloudComputerAccount("signed-out").read());
    await act(async () => root!.render(<PhoneSession />));
    expect(section("ready")).toBeUndefined();
    expect(refreshDirectory).toHaveBeenCalledTimes(2);
    state.owner = "another";
    const next = Promise.withResolvers<DesktopCloudComputerReadResult>();
    read.mockReturnValue(next.promise);
    await act(async () => root!.render(<PhoneSession />));
    expect(section("ready")).toBeUndefined();
    expect(refreshDirectory).toHaveBeenCalledTimes(2);
    const ready = await new MockCloudComputerAccount("ready").read();
    await act(async () => next.resolve(ready));
    expect(refreshDirectory).toHaveBeenCalledTimes(3);
    await act(async () => previous.reject(new Error("late failure")));
    expect(section("ready")?.footer?.text).toContain("It isn’t in your Opensteer list yet.");
    const final = Promise.withResolvers<void>();
    refreshDirectory.mockReturnValueOnce(final.promise);
    await press(row("ready", "refresh-list"));
    act(() => root!.unmount());
    root = undefined;
    await act(async () => final.resolve());
    expect(refreshDirectory).toHaveBeenCalledTimes(4);
    expect(openDeployment).not.toHaveBeenCalled();
    expect(state.reset).not.toHaveBeenCalled();
  });

  it("drops a prior owner's pending action and late refusal after navigation resets", async () => {
    const { act: acted, read } = await open("ready", { session: true });
    const reply = Promise.withResolvers<DesktopCloudComputerActResult>();
    acted.mockReturnValueOnce(reply.promise);
    await press(row("power", "suspend"));
    await confirm("Suspend");
    expect(row("power", "suspend")).toMatchObject({ disabled: true });
    await act(async () => root!.render(<PhoneSession visible={false} />));
    state.owner = "next";
    const next = Promise.withResolvers<DesktopCloudComputerReadResult>();
    read.mockReturnValue(next.promise);
    await act(async () => root!.render(<PhoneSession />));
    expect(section("ready")).toBeUndefined();
    const ready = await new MockCloudComputerAccount("ready").read();
    await act(async () => next.resolve(ready));
    expect(row("power", "suspend")).toMatchObject({ disabled: false });
    await act(async () =>
      reply.resolve({ ok: false, failure: { kind: "refused", message: "Old refusal" } }),
    );
    expect(section("power")?.footer).toBeUndefined();
    expect(row("power", "suspend")).toMatchObject({ disabled: false });
  });

  it("ignores native confirmations from the previous account", async () => {
    const { act: acted } = await open("ready", { session: true });
    await press(row("power", "suspend"));
    state.owner = "next";
    await act(async () => root!.render(<PhoneSession />));
    expect(section("ready")).toBeDefined();
    await confirm("Suspend");
    expect(acted).not.toHaveBeenCalled();
  });

  it("closes a delete sheet when the account changes under the mounted screen", async () => {
    const { act: acted, read } = await open("ready", { session: true });
    await press(row("power", "delete"));
    const word = row("delete", "word", state.sheet);
    if (word.kind !== "input") throw new Error("Missing confirmation field");
    await act(async () => word.onChange("delete"));
    expect(row("delete", "confirm", state.sheet)).toMatchObject({ disabled: false });
    state.owner = "next";
    read.mockResolvedValue(await new MockCloudComputerAccount("none").read());
    await act(async () => root!.render(<PhoneSession />));
    expect(section("points")).toBeDefined();
    expect(state.sheet).toBeNull();
    expect(acted).not.toHaveBeenCalled();
  });

  it("ignores the previous owner's late deletion without reading again", async () => {
    const { act: acted, read } = await open("ready", { session: true });
    const reply = Promise.withResolvers<DesktopCloudComputerActResult>();
    acted.mockReturnValueOnce(reply.promise);
    await press(row("power", "delete"));
    const word = row("delete", "word", state.sheet);
    if (word.kind !== "input") throw new Error("Missing confirmation field");
    await act(async () => word.onChange("delete"));
    await press(row("delete", "confirm", state.sheet));
    expect(acted).toHaveBeenCalledOnce();
    state.owner = "next";
    read.mockResolvedValue(await new MockCloudComputerAccount("none").read());
    await act(async () => root!.render(<PhoneSession />));
    expect(section("points")).toBeDefined();
    const reads = read.mock.calls.length;
    await act(async () =>
      reply.resolve({
        ok: true,
        data: { id: mockCloudComputerId, egress: "unavailable", status: "deleted" },
      }),
    );
    expect(read).toHaveBeenCalledTimes(reads);
    expect(section("deleted")).toBeUndefined();
    expect(section("points")).toBeDefined();
  });

  it("explains the move and links only to the source Home’s Devices", async () => {
    const { refreshDirectory, openDeployment, read } = await open("waiting");
    expect(section("status")?.footer?.text).toContain("until you switch, in Devices");
    expect(section("status")?.rows.map((item) => item.key)).not.toContain("devices");
    await press(row("status", "check-status"));
    expect(read).toHaveBeenCalledTimes(2);
    state.selected = cloudDeployment;
    await act(async () => root!.render(<CloudComputerScreen />));
    await press(row("status", "devices"));
    expect(state.navigate).toHaveBeenCalledWith("SettingsDevices", {
      deploymentId: cloudDeployment,
    });
    expect(openDeployment).not.toHaveBeenCalled();
    expect(refreshDirectory).not.toHaveBeenCalled();
  });

  it("lists a browser while what is sold gets one", async () => {
    const account = new MockCloudComputerAccount("none");
    const result = await account.read();
    if (!result.ok) throw new Error("Expected an offer");
    account.read = async () => ({
      ok: true,
      data: { ...result.data, offer: { ...result.data.plan, browser: true } },
    });
    await open("none", { account });
    expect(section("points")?.rows.map(({ label }) => label)).toContain("A browser of its own");
    expect(section("changes")?.rows[0]?.label).toContain("Sign in to your sites and AI accounts");
  });

  it("shows no browser row, and no extra computers on Suspend, for one that gets neither", async () => {
    const account = new MockCloudComputerAccount("ready");
    const result = await account.read();
    const ready = result.ok ? result.data.computers[0] : undefined;
    if (!result.ok || ready?.status !== "ready") throw new Error("Expected a ready computer");
    account.read = async () => ({
      ok: true,
      data: {
        ...result.data,
        computers: [
          {
            ...ready,
            egress: "pending",
            given: true,
            noBrowser: true,
            personalLinux: true,
            workspace: LinuxWorkspaceSchema.parse({
              state: "running",
              revision: 12,
              keys: [],
              alwaysOn: false,
              activeWorkers: 0,
              workerLimit: 0,
            }),
          },
        ],
      },
    });
    await open("ready", { account });
    expect(section("status")?.rows.some(({ key }) => key === "ip")).toBe(false);
    await press(row("power", "suspend"));
    expect(state.alerts.at(-1)?.body).toContain("This stops running work and closes sessions.");
    expect(state.alerts.at(-1)?.body).not.toContain("extra computers");
  });

  it("offers to keep it running only where its owner may", async () => {
    const { update } = await openWorkspace({}, true, true);
    expect(linuxKeys()).toContain("always-on");
    await update({ keepRunningOff: true });
    expect(linuxKeys()).not.toContain("always-on");
    expect(linuxKeys()).toContain("stop");
  });

  it("names extra computers on Suspend for a computer that has some", async () => {
    await openWorkspace({}, true);
    expect(section("status")?.rows.some(({ key }) => key === "ip")).toBe(true);
    await press(row("power", "suspend"));
    expect(state.alerts.at(-1)?.body).toContain("erases any extra computers");
  });

  it("suspends after confirming, then resumes", async () => {
    const { act: acted } = await open("ready");
    await press(row("power", "suspend"));
    expect(state.alerts.at(-1)?.title).toBe("Suspend Cloud Computer?");
    expect(state.alerts.at(-1)?.body).not.toContain("stay on disk");
    expect(state.alerts.at(-1)?.body).toContain(
      "its sessions end and its extra computers are erased.",
    );
    expect(state.alerts.at(-1)?.body).toContain("You can lose unsaved work");
    expect(acted).not.toHaveBeenCalled();
    await act(async () =>
      state.alerts.at(-1)!.buttons.find((button) => button.text === "Suspend")!.onPress!(),
    );
    expect(acted).toHaveBeenCalledWith({ action: "suspend", id: mockCloudComputerId });
    await vi.waitFor(() => expect(row("status", "status").label).toBe("Suspended"));
    expect(section("status")?.footer?.text).toBe("Suspended by you.");
    await press(row("power", "resume"));
    expect(acted).toHaveBeenLastCalledWith({ action: "resume", id: mockCloudComputerId });
  });

  it("says the day a computer whose payment failed is deleted", async () => {
    await open("lapsed");
    expect(section("status")?.footer?.text).toMatch(
      /^Your subscription needs attention\. Unless the payment is fixed, we can delete the computer, its disks and their copies from .*2027\. This takes a while\. You can’t count on getting anything back\. If your Cloud Computer includes a Linux workspace \(Ubuntu\),/u,
    );
  });

  it("deletes only once the word is typed, in a sheet that works on both phones", async () => {
    const { act: acted } = await open("ready");
    await press(row("power", "delete"));
    expect(state.sheet?.sheet?.title).toBe("Delete Cloud Computer?");
    const deletion = section("delete", state.sheet);
    expect(deletion?.rows.map(({ key }) => key)).toEqual(["linux", "word", "confirm"]);
    expect(deletion?.rows[0]?.label).toContain("Save any work you need");
    expect(deletion?.footer?.text).toContain("This can’t be undone.");
    expect(row("delete", "confirm", state.sheet)).toMatchObject({ disabled: true });
    const word = row("delete", "word", state.sheet);
    if (word.kind !== "input") throw new Error("not an input");
    await act(async () => word.onChange("delete"));
    expect(row("delete", "confirm", state.sheet)).toMatchObject({
      disabled: false,
      destructive: true,
    });
    await press(row("delete", "confirm", state.sheet));
    expect(acted).toHaveBeenCalledWith({
      action: "delete",
      id: mockCloudComputerId,
      confirmation: `DELETE:${mockCloudComputerId}`,
    });
    await vi.waitFor(() =>
      expect(section("deleted")?.footer?.text).toBe(
        "Your Cloud Computer was deleted. Removing its disks and their copies takes a while.",
      ),
    );
  });

  it("shows the Account's refusal as it is", async () => {
    await open("refused");
    await press(row("power", "suspend"));
    await act(async () =>
      state.alerts.at(-1)!.buttons.find((button) => button.text === "Suspend")!.onPress!(),
    );
    await vi.waitFor(() =>
      expect(section("power")?.footer).toEqual({
        text: "Cloud Computers can’t be changed right now. Try again later.",
        tone: "danger",
      }),
    );
  });

  it("shows needs attention with the Account's reason", async () => {
    await open("attention");
    expect(row("status", "status")).toMatchObject({ label: "Needs attention", tone: "attention" });
    expect(section("status")?.footer?.text).toContain("The computer didn’t start in time.");
    expect(row("status", "ip").label).toBe("Browser IP · Browsing unavailable");
    expect(section("ready")).toBeUndefined();
  });

  it("says signed out, unreachable and no Account, each with its one way on", async () => {
    await open("signed-out");
    expect(section("failed")?.footer).toMatchObject({ tone: "danger" });
    expect(row("failed", "sign-in").label).toBe("Sign in");
    act(() => root?.unmount());
    const { read } = await open("unreachable");
    expect(section("failed")?.footer?.text).toBe(
      "We couldn’t reach Opensteer. Try again in a moment.",
    );
    await press(row("failed", "retry"));
    expect(read).toHaveBeenCalledTimes(2);
    act(() => root?.unmount());
    await open("unavailable");
    expect(section("failed")?.rows).toEqual([]);
    expect(section("failed")?.footer?.text).toBe(
      "Sign-in isn’t available in this version of Opensteer.",
    );
  });

  it("gives no website to set one up on while the phone doesn't offer one", async () => {
    offer.on = false;
    try {
      await open("none");
      expect(section("website-checkout")).toBeUndefined();
    } finally {
      offer.on = true;
    }
  });

  describe("while the phone doesn't offer one", () => {
    const withoutOffer = async (check: () => Promise<void>) => {
      offer.on = false;
      try {
        await check();
      } finally {
        offer.on = true;
      }
    };
    const shown = () =>
      [state.page, state.sheet]
        .flatMap((page) => page?.sections ?? [])
        .flatMap((candidate) => [
          ...candidate.rows.flatMap((r) => [r.label, "detail" in r ? r.detail : undefined]),
          candidate.footer?.text,
        ])
        .filter(Boolean)
        .join(" ");

    const trafficNotice =
      "This computer has used up today's 30 GB of traffic, up and down together, so it rests until 2027-01-08 00:00 UTC.";
    const localReset = new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date("2027-01-08T00:00:00Z"));
    const localNotice = trafficNotice.replace(
      "2027-01-08 00:00 UTC",
      `${localReset} your time (2027-01-08 00:00 UTC)`,
    );

    it("keeps Start unavailable until the daily hold clears on return", () =>
      withoutOffer(async () => {
        const stopped = {
          state: "stopped",
          alwaysOn: false,
          keys: [],
          revision: 12,
          activeWorkers: 0,
          workerLimit: 4,
        };
        const held = LinuxWorkspaceSchema.parse({
          ...stopped,
          trafficNotice,
          trafficToday: { gb: 30.4, limitGb: 30, until: "2027-01-08T00:00:00Z", rest: "person" },
        });
        const { update, act: acted } = await openWorkspace(held, true, true);
        expect.soft(shown()).toContain(localNotice);
        expect.soft(linuxKeys()).not.toContain("start");
        expect(acted).not.toHaveBeenCalled();
        await update({ trafficToday: undefined, trafficNotice: undefined, revision: 13 });
        expect(shown()).not.toContain("2027-01-08 00:00 UTC");
        expect(linux("start").label).toBe("Start computer");
        await press(linux("start"));
        expect(acted).toHaveBeenCalledExactlyOnceWith({
          action: "workspace",
          id: mockCloudComputerId,
          request: { revision: 13, change: { kind: "start" } },
        });
      }));

    it("shows the account's refusal on Start and lets the person try after the reset", () =>
      withoutOffer(async () => {
        const { update, act: acted } = await openWorkspace({ state: "stopped" }, true, true);
        acted.mockResolvedValueOnce({
          ok: false,
          failure: { kind: "refused", message: trafficNotice },
        });
        await press(linux("start"));
        expect(section("linux-workspace")?.footer).toMatchObject({
          text: localNotice,
          tone: "danger",
        });
        expect(acted).toHaveBeenCalledOnce();
        await update({ revision: 13 });
        await press(linux("start"));
        expect(acted).toHaveBeenCalledTimes(2);
        expect(acted).toHaveBeenLastCalledWith({
          action: "workspace",
          id: mockCloudComputerId,
          request: { revision: 13, change: { kind: "start" } },
        });
        expect(shown()).not.toContain("2027-01-08 00:00 UTC");
      }));

    it("shows an existing one's status and power with no billing website or renewal", () =>
      withoutOffer(async () => {
        await open("ready");
        expect(row("status", "status")).toMatchObject({ label: "Running" });
        expect(row("plan", "plan")).toEqual({
          key: "plan",
          kind: "text",
          label: "Opensteer Cloud Computer",
        });
        expect(section("website-billing")).toBeUndefined();
        expect(row("power", "suspend").label).toBe("Suspend");
        expect(shown()).not.toMatch(/billing|Renews|cloud-computer\/billing/u);
      }));

    it("keeps the date and the removal steps on an ended gift", () =>
      withoutOffer(async () => {
        const account = new MockCloudComputerAccount("lapsed");
        const read = await account.read();
        if (!read.ok) throw new Error("Expected a lapsed computer");
        account.read = async () => ({
          ok: true,
          data: {
            ...read.data,
            computers: read.data.computers.map((view) => ({
              ...view,
              given: true as const,
              reason: "Opensteer ended this Cloud Computer.",
            })),
          },
        });
        await open("lapsed", { account });
        expect(shown()).toContain("Opensteer ended this Cloud Computer.");
        expect(shown()).toMatch(/It’s kept until .*2027 at 00:00 UTC\. After that, we can delete/u);
        expect(shown()).not.toMatch(/payment|refund|subscription|billing/iu);
      }));

    it("keeps a lapsed one's deletion day and what is lost, with nothing about payment", () =>
      withoutOffer(async () => {
        await open("lapsed");
        expect(section("status")?.footer?.text).toMatch(
          /^We can delete the computer, its disks and their copies from .*2027\. This takes a while\. You can’t count on getting anything back\. If your Cloud Computer includes a Linux workspace \(Ubuntu\), its files, installed software and extra computers are deleted too\.$/u,
        );
        expect(shown()).not.toMatch(/payment|subscription|Stripe|billing/iu);
        act(() => root?.unmount());
        const account = new MockCloudComputerAccount("lapsed");
        const real = account.read.bind(account);
        account.read = async () => {
          const read = await real();
          return read.ok
            ? {
                ...read,
                data: {
                  ...read.data,
                  computers: read.data.computers.map((view) => ({
                    ...view,
                    left: true as const,
                    reason: "Opensteer moved to another computer.",
                  })),
                },
              }
            : read;
        };
        await open("lapsed", { account });
        expect(section("status")?.footer?.text).toMatch(
          /^Opensteer moved to another computer\. It’s kept until .*2027\. After that, we can delete the computer, its disks and their copies\. This takes a while\. You can’t count on getting anything back\. If your Cloud Computer includes a Linux workspace \(Ubuntu\), its files, installed software and extra computers are deleted too\.$/u,
        );
        expect(shown()).not.toMatch(/payment|subscription|Stripe|billing/iu);
      }));

    it("says a deletion waiting on the payment provider is only being deleted", async () => {
      const pending = () => {
        const account = new MockCloudComputerAccount("ready");
        const real = account.read.bind(account);
        account.read = async () => {
          const result = await real();
          return result.ok
            ? {
                ...result,
                data: {
                  ...result.data,
                  computers: [
                    {
                      id: mockCloudComputerId,
                      egress: "unavailable",
                      status: "needs_attention",
                      reason: "Waiting for the payment provider.",
                      reasonCode: "cloud-computer-deletion-pending",
                    },
                  ],
                },
              }
            : result;
        };
        return account;
      };
      // Where the Cloud Computer is offered, the shared words stay.
      await open("ready", { account: pending() });
      expect(section("status")?.footer?.text).toBe(
        "Deleting. Your computer and its disks go first. Some copies are removed by hand within a few days.",
      );
      act(() => root?.unmount());
      await withoutOffer(async () => {
        await open("ready", { account: pending() });
        expect(row("status", "status")).toMatchObject({ label: "Needs attention" });
        expect(section("status")?.footer?.text).toBe("Your Cloud Computer is being deleted.");
        expect(shown()).not.toMatch(/payment|subscription|Stripe|billing/iu);
      });
    });

    it("keeps worker controls and the Linux deletion warning without offering a purchase", () =>
      withoutOffer(async () => {
        await openWorkspace({ device: "online", workerAccess: { revision: 0, limit: 0 } }, true);
        expect(linux("workers").label).toBe("Extra computers for heavy work");
        await press(row("power", "delete"));
        expect(row("delete", "linux", state.sheet).label).toContain(
          "files and extra computers will be deleted",
        );
        expect(shown()).not.toMatch(/checkout|payment|subscription|Stripe|billing|renew/iu);
      }));

    it("names no payment step while it is being prepared", () =>
      withoutOffer(async () => {
        await open("preparing");
        expect(row("preparing", "status")).toMatchObject({
          steps: [
            { label: "Setting up your computer", state: "current" },
            { label: "Starting Opensteer", state: "pending" },
            { label: "Adding it to your account", state: "pending" },
          ],
        });
        expect(shown()).not.toMatch(/payment|checkout/iu);
      }));

    it("shows the workspace and deletion of a given computer", () =>
      withoutOffer(async () => {
        await openWorkspace(
          {
            activeWorkers: 0,
            workerLimit: 0,
            workerDayMostUsd: 5,
            workerAccess: { revision: 1, limit: 0 },
          },
          true,
          true,
        );
        expect(linuxKeys()).not.toContain("workers");
        expect(shown()).not.toContain("Extra computers for heavy work");
        expect(section("plan")).toBeUndefined();
        await press(row("power", "delete"));
        expect(shown()).toContain(
          "We delete your Cloud Computer, its disks and their copies. This takes a while.",
        );
        expect(shown()).toContain(
          "Save your files to another computer first. Export in Settings doesn’t include Ubuntu files outside Agent home or unsent drafts. Keep the download private. Don’t share it.",
        );
        expect(shown()).toContain("Your Opensteer account stays.");
        expect(shown()).not.toMatch(/Stripe|subscription|refund|three days|billing|renews/iu);
      }));

    it("remembers that the deleted computer was given when the list is empty", () =>
      withoutOffer(async () => {
        const account = new MockCloudComputerAccount("ready");
        const read = await account.read.bind(account);
        account.read = async () => {
          const result = await read();
          if (!result.ok) return result;
          return {
            ...result,
            data: {
              ...result.data,
              computers: result.data.computers.map((computer) => ({
                ...computer,
                given: true as const,
              })),
            },
          };
        };
        await open("ready", { account });
        await press(row("power", "delete"));
        const word = row("delete", "word", state.sheet);
        if (word.kind !== "input") throw new Error("Expected confirmation");
        await act(async () => word.onChange("delete"));
        await press(row("delete", "confirm", state.sheet));
        await vi.waitFor(() =>
          expect(section("deleted")?.footer?.text).toContain("Your Opensteer account stays."),
        );
        expect(section("deleted")?.footer?.text).toContain(
          "Removing its disks and their copies takes a while.",
        );
        expect(shown()).not.toMatch(/three days|Stripe|billing/iu);
      }));

    it("deletes with no payment words, then says only that it's gone, with Done", () =>
      withoutOffer(async () => {
        await open("ready");
        await press(row("power", "delete"));
        expect(section("delete", state.sheet)?.footer?.text).toBe(
          "We delete your Cloud Computer, its disks and their copies. This takes a while. This can’t be undone.",
        );
        expect(shown()).not.toMatch(/Stripe|subscription|refund|three days/u);
        const word = row("delete", "word", state.sheet);
        if (word.kind !== "input") throw new Error("not an input");
        await act(async () => word.onChange("delete"));
        await press(row("delete", "confirm", state.sheet));
        await vi.waitFor(() =>
          expect(section("deleted")?.footer?.text).toBe(
            "Your Cloud Computer was deleted. Removing its disks and their copies takes a while.",
          ),
        );
        expect(state.page!.sections.map((candidate) => candidate.key)).toEqual(["deleted"]);
        expect(shown()).not.toMatch(/Not available yet|Works while your computer sleeps/u);
        await press(row("deleted", "done"));
        expect(state.goBack).toHaveBeenCalledTimes(1);
      }));
  });

  it("names no website it doesn't have", async () => {
    await open("none", { portalOrigin: null });
    expect(section("website-checkout")?.rows).toEqual([]);
  });
});

describe("Mobile Linux workspace settings", () => {
  async function flip(value: boolean) {
    const toggle = linux("workers");
    if (toggle.kind !== "toggle") throw new Error("Expected a switch");
    await act(async () => toggle.onChange(value));
  }
  const asked = (change: unknown) => ({
    action: "workspace",
    id: mockCloudComputerId,
    request: { revision: 12, change },
  });

  it("turns extra computers on and off with one switch and shows what they cost today", async () => {
    const { act: acted, update } = await openWorkspace({
      workerAccess: { revision: 0, limit: 0 },
      workersTodayUsd: 0.418,
    });
    expect(linux("workers")).toMatchObject({
      kind: "toggle",
      value: false,
      detail: "Tests and builds take turns on this computer. Today: $0.42.",
    });
    await flip(true);
    expect(state.alerts).toHaveLength(0);
    expect(acted).toHaveBeenLastCalledWith(
      asked({ kind: "allow-workers", accessRevision: 0, limit: 4, durationHours: null }),
    );
    await update({ workerAccess: { revision: 1, limit: 4 }, workerDayUsd: 10 });
    // The phone can't change the limit. Whoever has only the phone reads where it can be.
    expect(linux("workers")).toMatchObject({
      detail:
        "Tests and builds run on temporary computers, so this one stays free. Today: $0.42 of $10. You can change the daily limit in Opensteer on your Mac or PC.",
    });
    await flip(false);
    expect(acted).toHaveBeenLastCalledWith(asked({ kind: "stop-workers", accessRevision: 1 }));
  });

  it("asks only when turning them off would lose the work of running commands", async () => {
    const { act: acted, update } = await openWorkspace({
      state: "stopping",
      workerLimit: 0,
      activeWorkers: 2,
      workerAccess: { revision: 4, limit: 3 },
    });
    await flip(false);
    expect(state.alerts.at(-1)?.body).toContain("You lose their results.");
    expect(acted).not.toHaveBeenCalled();
    // An answer to an old question does nothing.
    await update({ workerAccess: { revision: 5, limit: 3 } });
    await confirm("Turn off");
    expect(state.alerts.at(-1)?.title).toBe("Linux changed");
    expect(acted).not.toHaveBeenCalled();
    await flip(false);
    await confirm("Turn off");
    expect(acted).toHaveBeenCalledExactlyOnceWith(
      asked({ kind: "stop-workers", accessRevision: 5 }),
    );
  });

  it("keeps an update note beside Restart now only while the computer needs it", async () => {
    const now = { memoryGiB: 16, processors: 4, usdPerHour: 0.26 };
    const big = { memoryGiB: 32, processors: 8, usdPerHour: 0.43 };
    const size = { now, big, mayGrowBig: false };
    const { act: acted, update } = await openWorkspace({ size, restartNeeded: true }, true, true);
    expect(linux("update")).toMatchObject({
      kind: "text",
      role: "note",
      label: expect.stringContaining("An update needs a restart."),
    });
    expect(linux("update").label).toContain("idle");
    expect(linuxKeys()).not.toContain("resize");
    await update({ size: { ...size, next: big }, alwaysOn: true });
    expect(linuxKeys()!.indexOf("update")).toBe(linuxKeys()!.indexOf("resize") - 1);
    expect(linux("update").label).not.toMatch(/idle|website|\$|https?:/u);
    expect(linux("resize").label).toBe("Restart now");
    await update({ restartNeeded: undefined });
    expect(linuxKeys()).not.toContain("update");
    expect(linuxKeys()).toContain("resize");
    await update({ restartNeeded: true, state: "stopped" });
    expect(linuxKeys()).not.toContain("update");
    expect(acted).not.toHaveBeenCalled();
  });

  it("shows the size without a price, and restarts into another one only after asking", async () => {
    const at = (memoryGiB: number, processors: number, usdPerHour: number) => ({
      memoryGiB,
      processors,
      usdPerHour,
    });
    const [now, big, larger] = [at(16, 4, 0.26), at(32, 8, 0.43), at(64, 16, 0.79)];
    const size = { now, big, larger, mayGrowBig: false };
    const { act: acted, update } = await openWorkspace({ size });
    expect(linux("size")).toMatchObject({ kind: "text", label: "16 GB, 4 processors" });
    expect(linuxKeys()).not.toContain("keep-size");
    expect(linuxKeys()).not.toContain("resize");

    await update({ size: { ...size, next: big } });
    expect(linux("size")).toMatchObject({
      detail: "Bigger from its next start: 32 GB, 8 processors.",
    });
    await press(linux("resize"));
    expect(acted).not.toHaveBeenCalled();
    const { title, body } = state.alerts.at(-1)!;
    expect(title).toBe("Restart now?");
    expect(body).toContain("Tasks at work go on by themselves afterwards, and programs do not.");
    // An answer to an old question does nothing.
    await update({ size: { ...size, next: larger, mayGrowBig: true } });
    await confirm("Restart now");
    expect(state.alerts.at(-1)?.title).toBe("Linux changed");
    expect(acted).not.toHaveBeenCalled();
    await press(linux("resize"));
    await confirm("Restart now");
    expect(acted).toHaveBeenCalledExactlyOnceWith(asked({ kind: "resize" }));
    await press(linux("keep-size"));
    expect(acted).toHaveBeenLastCalledWith(asked({ kind: "keep-size" }));

    // The stores' rules: no price, no website, and nothing here that costs more.
    const said = JSON.stringify([section("linux-workspace"), state.alerts]);
    expect(said).not.toMatch(/\$|website|May grow big|https?:/u);
  });

  it("shows no switch where there is nothing to switch", async () => {
    await openWorkspace({ activeWorkers: 1 });
    expect(linuxKeys()).not.toContain("workers");
  });

  it("asks the owner before setting up Linux without a key", async () => {
    const { act: acted } = await openWorkspace({
      state: "available",
      revision: 0,
      device: "available",
    });
    expect(linuxKeys()).toEqual(["status", "connect"]);
    expect(linux("connect").label).toBe("Set up and connect");
    await press(linux("connect"));
    expect(acted).not.toHaveBeenCalled();
    const prompt = state.alerts.at(-1)!;
    expect(prompt.body).toContain("No SSH key is required");
    expect(prompt.body).toContain("read and change files");
    expect(prompt.body).toContain("administrator");
    expect(prompt.body).toContain("Browser and app access start off");
    expect(prompt.buttons[0]).toMatchObject({ text: "Cancel", style: "cancel" });
    await confirm("Connect Linux");
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 0, change: { kind: "connect" } },
    });
    expect(section("website-checkout")).toBeUndefined();
    expect(row("plan", "plan").label).toBe("Opensteer Cloud Computer");
  });

  it("can withdraw an existing SSH wake shortcut on mobile but never grant one", async () => {
    const fingerprint = "SHA256:" + "B".repeat(43);
    const id = "6e739e56-8bb8-4541-9457-51930a489570";
    const key = `ssh-wake-${id}`;
    const sshWake = {
      origin: "https://account.example",
      revision: 2,
      grants: [{ id, fingerprint }],
    };
    const { act: acted, update } = await openWorkspace(
      {
        state: "stopped",
        autoWake: true,
        keys: [fingerprint],
        sshWake,
      },
      true,
    );
    expect(linux("status")).toMatchObject({
      detail: expect.stringContaining("approved SSH shortcuts"),
    });
    expect(linux(key)).toMatchObject({
      label: "Turn off SSH wake",
      detail: expect.stringContaining(fingerprint),
    });
    await press(linux(key));
    expect(state.alerts.at(-1)!.body).toContain(fingerprint);
    await update({ sshWake: { ...sshWake, revision: 3, grants: [] } });
    await confirm("Turn off SSH wake");
    expect(acted).not.toHaveBeenCalled();
    expect(linuxKeys()).not.toContain(key);
    expect(section("linux-workspace")!.rows.map((item) => item.label)).not.toContain(
      "Allow SSH wake",
    );

    await update({ state: "starting", autoWake: undefined, sshWake: { ...sshWake, revision: 4 } });
    await press(linux(key));
    await confirm("Turn off SSH wake");
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: {
        revision: 12,
        change: { kind: "ssh-wake", fingerprint, enabled: false, accessRevision: 4 },
      },
    });
  });

  it("keeps Linux available while its SSH address is still connecting", async () => {
    const { update } = await openWorkspace({
      device: "online",
      keys: ["SHA256:" + "B".repeat(43)],
    });
    expect(linux("ssh").label).toBe("Setting up SSH…");
    await update({ sshDelayed: true });
    expect(linux("ssh").label).toBe("SSH is taking longer than usual");
    expect(linux("status").label).toBe("Linux is running");
    await update({ keys: [] });
    expect(linuxKeys()).not.toContain("ssh");
  });

  it("keeps SSH-only setup on the computer until this Home supports linking", async () => {
    const { update, act: acted } = await openWorkspace({ state: "available", revision: 0 });
    expect(linuxKeys()).toEqual(["status", "ssh"]);
    await update({ connectionPendingUpdate: true });
    expect(linux("device").label).toBe("Waiting for Opensteer");
    expect(linuxKeys()).not.toContain("connect");
    expect(acted).not.toHaveBeenCalled();
  });

  it("follows device progress and confirms reconnection against the current revision", async () => {
    const { update, act: acted } = await openWorkspace({ device: "available" });
    expect(linux("connect").label).toBe("Connect to Opensteer");
    await update({ state: "starting", device: "connecting" });
    expect(linux("device").label).toBe("Connecting to Opensteer…");
    expect(linuxKeys()).not.toContain("connect");
    await update({ state: "running" });
    expect(linux("device").label).toBe("Connecting to Opensteer…");
    await update({ device: "expired" });
    expect(linux("connect")).toMatchObject({ detail: "Your last connection request expired." });
    await update({ device: "online" });
    expect(linux("device")).toMatchObject({ label: "Connected to Opensteer", tone: "good" });
    expect(linux("device")).toMatchObject({ detail: expect.stringContaining("tap Run on") });
    expect(linux("device")).toMatchObject({
      detail: expect.stringContaining("Choose AI to sign in on Linux"),
    });
    expect(linux("device")).toMatchObject({ detail: expect.stringContaining("restore access") });
    expect(linuxKeys()).not.toContain("connect");
    await update({ device: "offline", revision: 16 });
    expect(linux("connect").label).toBe("Connect again");
    expect(linux("always-on")).toMatchObject({ detail: expect.stringContaining("manually") });
    await press(linux("connect"));
    expect(state.alerts.at(-1)?.body).toContain("separate device");
    expect(acted).not.toHaveBeenCalled();
    await confirm("Connect Linux");
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 16, change: { kind: "connect" } },
    });
  });

  it("drops stale native confirmations when support changes", async () => {
    const { update, act: acted } = await openWorkspace({ device: "available" });
    await press(linux("connect"));
    await update({ connectionPendingUpdate: true, device: undefined });
    await confirm("Connect Linux");
    expect(state.alerts.at(-1)?.title).toBe("Linux changed");
    expect(linux("device").label).toBe("Waiting for Opensteer");
    expect(linuxKeys()).not.toContain("connect");
    expect(acted).not.toHaveBeenCalled();
  });

  it("warns about workers, programs and sessions and allows a manual stop", async () => {
    const { act: acted } = await openWorkspace({ activeWorkers: 2 });
    expect(linux("stop")).toMatchObject({ disabled: false });
    await press(linux("stop"));
    expect(acted).not.toHaveBeenCalled();
    expect(state.alerts.at(-1)?.body).toContain("stops and erases all running extra computers");
    const prompt = state.alerts.at(-1)!;
    expect(prompt.title).toBe("Stop Linux?");
    expect(prompt.body).toContain("programs and SSH sessions");
    expect(prompt.body).toContain("You can lose unsaved work.");
    expect(prompt.body).toContain("tasks will wait");
    expect(prompt.buttons.at(-1)?.style).toBe("destructive");
    await confirm("Stop Linux");
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 12, change: { kind: "stop" } },
    });
  });

  it("can keep Linux stopped without waking it and rejects a stale tap after an automatic wake", async () => {
    const { update, act: acted } = await openWorkspace({
      state: "stopped",
      device: "offline",
      autoWake: true,
    });
    const keep = linux("keep-stopped");
    expect(keep).toMatchObject({
      label: "Keep Linux stopped",
      detail: expect.stringContaining("until you start Linux"),
    });
    expect(keep).toMatchObject({
      detail: expect.stringContaining("Any work held only in memory is lost."),
    });
    await press(keep);
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 12, change: { kind: "stop" } },
    });
    await update({ revision: 13, autoWake: undefined });
    expect(linuxKeys()).not.toContain("keep-stopped");
    await update({ revision: 14, state: "running", device: "online" });
    expect(linuxKeys()).not.toContain("keep-stopped");
    await press(keep);
    expect(acted).toHaveBeenCalledTimes(1);
  });

  it("keeps costs off a given computer when no daily ceiling is reported", async () => {
    await openWorkspace(
      {
        workerAccess: { revision: 1, limit: 2 },
        workersTodayUsd: 0.418,
        workerDayUsd: 10,
      },
      true,
      true,
    );
    expect(linux("workers").label).toBe("Extra computers for heavy work");
    expect(JSON.stringify(linux("workers"))).not.toMatch(/\$|change the daily limit/iu);
  });

  it("keeps the notice with the computer and the daily limit by the switch", async () => {
    const trafficNotice = "This computer rests until 2027-01-08 00:00 UTC.";
    const { update } = await openWorkspace(
      {
        state: "stopped",
        trafficNotice,
        trafficToday: { gb: 30.4, limitGb: 30, until: "2027-01-08T00:00:00Z", rest: "person" },
        workerAccess: { revision: 1, limit: 4 },
        workerDayMostUsd: 5,
        workerDayUsd: 5,
        workersTodayUsd: 2,
      },
      true,
      true,
    );
    expect(row("status", "status").label).toBe("Stopped");
    expect(row("status", "traffic").label).toContain("your time (2027-01-08 00:00 UTC).");
    expect(linux("status")).not.toMatchObject({
      detail: expect.stringContaining("2027-01-08 00:00 UTC"),
    });
    expect(linuxKeys()).not.toContain("start");
    expect(linux("workers")).toMatchObject({
      detail:
        "There is a daily limit. At the limit no new extra computer starts. Running ones still take commands, but end within an hour. When none is left, commands take turns on this computer.",
    });
    expect(JSON.stringify(linux("always-on"))).not.toContain("Start your computer");
    await update({ trafficToday: undefined, trafficNotice: undefined });
    expect(linux("start").label).toBe("Start computer");
    const warning = "This computer has used 15.2 of today's 30 GB of traffic.";
    await update({ state: "running", device: "online", trafficNotice: warning });
    expect(row("status", "traffic").label).toBe(warning);
    expect(linuxKeys()).toContain("stop");
  });

  it("distinguishes sleep from a manual stop, follows transitions and retries a failed start", async () => {
    const { update, act: acted } = await openWorkspace({ state: "stopped" });
    expect(linux("status").label).toBe("Linux is stopped");
    expect(linux("status")).toMatchObject({ detail: "Start Linux to run tasks again." });
    expect(linux("always-on")).toMatchObject({
      detail: expect.stringContaining("If Linux stopped after being idle"),
    });
    expect(linux("always-on")).toMatchObject({ detail: expect.stringContaining("cost money") });
    await update({ autoWake: true });
    expect(linux("status")).toMatchObject({
      label: "Linux is sleeping",
      detail: expect.stringContaining("choose Linux and select Wake Linux"),
    });
    expect(linux("always-on")).toMatchObject({
      detail: expect.stringContaining("starts Linux now"),
    });
    await press(linux("start"));
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 12, change: { kind: "start" } },
    });
    for (const state of ["starting", "stopping"] as const) {
      await update({ state });
      expect(linuxKeys()).toEqual(["status", "always-on"]);
      expect(linux("always-on")).toMatchObject({ disabled: true });
    }
    await update({ state: "failed", autoWake: undefined, revision: 13 });
    expect(linux("status")).toMatchObject({ tone: "attention" });
    expect(linux("start").label).toBe("Start Linux");
    expect(linux("always-on")).toMatchObject({ disabled: true });
    await press(linux("start"));
    expect(acted).toHaveBeenLastCalledWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 13, change: { kind: "start" } },
    });
  });

  it("can stop a failed workspace while workers run", async () => {
    const { update, act: acted } = await openWorkspace({ state: "failed", activeWorkers: 1 });
    expect(linux("status")).toMatchObject({
      detail: expect.stringContaining("may still be running"),
    });
    expect(linux("stop")).toMatchObject({ disabled: false });
    await press(linux("stop"));
    await confirm("Stop Linux");
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 12, change: { kind: "stop" } },
    });
    await update({ state: "stopped", alwaysOn: true });
    expect(linux("always-on")).toMatchObject({
      value: true,
      detail: expect.stringContaining("After you start Linux"),
    });
  });

  it("offers Stop for Linux started elsewhere after resuming on another screen", async () => {
    vi.useFakeTimers();
    const { read, act: acted, update } = await openWorkspace({ state: "stopped" });
    expect(linuxKeys()).not.toContain("stop");
    await press(row("ready", "agents"));
    expect(state.navigate).toHaveBeenCalledWith("SettingsExternalAgents", {
      deploymentId: cloudDeployment,
    });
    state.focused = false;
    state.foreground = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    state.foreground = true;
    await update({ state: "running", revision: 13 });
    expect(read).toHaveBeenCalledOnce();
    // A manual Stop has no polling timer. Back must check the owner’s current workspace.
    state.focused = true;
    await act(async () => state.onFocus?.());
    expect(linux("status").label).toBe("Linux is running");
    expect(linuxKeys()).not.toContain("start");
    expect(read).toHaveBeenCalledTimes(2);
    expect(acted).not.toHaveBeenCalled();
    await press(linux("stop"));
    await confirm("Stop Linux");
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 13, change: { kind: "stop" } },
    });
  });

  it("does not supersede a fresh or pending Account read when Settings regains focus", async () => {
    vi.useFakeTimers();
    const { read } = await openWorkspace({ state: "available", revision: 0 });
    await act(async () => state.onFocus?.());
    expect(read).toHaveBeenCalledOnce();
    state.foreground = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    await act(async () => state.onFocus?.());
    expect(read).toHaveBeenCalledOnce();
    state.foreground = true;
    const pending = Promise.withResolvers<DesktopCloudComputerReadResult>();
    read.mockReturnValueOnce(pending.promise);
    await act(async () => state.onFocus?.());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    await act(async () => state.onFocus?.());
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => pending.resolve(await new MockCloudComputerAccount("suspended").read()));
    expect(row("status", "status").label).toBe("Suspended");
    expect(section("linux-workspace")).toBeUndefined();
  });

  it("waits for the Account before changing always-on, then shows refusals by the control", async () => {
    const { act: acted, read } = await openWorkspace({ device: "available" });
    const toggle = linux("always-on");
    if (toggle.kind !== "toggle") throw new Error("Missing Linux toggle");
    expect(toggle.value).toBe(false);
    expect(toggle.detail).toContain("30 minutes");
    const reply = Promise.withResolvers<DesktopCloudComputerActResult>();
    acted.mockReturnValueOnce(reply.promise);
    await act(async () => toggle.onChange(true));
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 12, change: { kind: "availability", alwaysOn: true } },
    });
    expect(linux("always-on")).toMatchObject({ value: false, disabled: true });
    expect(linux("connect")).toMatchObject({ disabled: true });
    expect(linux("stop")).toMatchObject({ disabled: true });
    expect(row("power", "suspend")).toMatchObject({ disabled: true });
    await act(async () =>
      reply.resolve({ ok: false, failure: { kind: "refused", message: "Refresh and try again." } }),
    );
    const footer = section("linux-workspace")?.footer;
    expect(footer).toMatchObject({ tone: "danger", text: "Refresh and try again." });
    expect(section("power")?.footer).toBeUndefined();
    await act(async () => footer!.link!.onPress());
    expect(read).toHaveBeenCalledTimes(2);
    expect(section("linux-workspace")?.footer).toBeUndefined();
  });

  it.each([
    { state: "starting" as const },
    { state: "stopping" as const },
    { device: "connecting" as const },
    { activeWorkers: 1 },
  ])("checks a live transition only while visible (%o)", async (overrides) => {
    vi.useFakeTimers();
    const { read } = await openWorkspace(overrides);
    state.focused = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    state.focused = true;
    state.foreground = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(read).toHaveBeenCalledTimes(1);
    state.foreground = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each(["stopped", "failed"] as const)(
    "checks sleeping or recovering Linux only on the visible, foreground settings page (%s)",
    async (status) => {
      vi.useFakeTimers();
      const { read } = await openWorkspace({
        state: status,
        ...(status === "stopped" ? { autoWake: true as const } : {}),
      });
      state.focused = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      state.focused = true;
      state.foreground = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(read).toHaveBeenCalledTimes(1);
      state.foreground = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(read).toHaveBeenCalledTimes(2);
    },
  );

  it("shows a recent sleep blocker until work or disconnection takes priority", async () => {
    const { update } = await openWorkspace({ idleBlocker: "ssh", device: "online" });
    expect(linux("always-on")).toMatchObject({ detail: expect.stringContaining("SSH connection") });
    await update({ idleBlocker: "program" });
    expect(linux("always-on")).toMatchObject({
      detail: expect.stringContaining("background apps"),
    });
    await update({ activeWorkers: 1 });
    expect(linux("always-on")).toMatchObject({
      detail: expect.stringContaining("while workers run"),
    });
    await update({ activeWorkers: 0, device: "offline" });
    expect(linux("always-on")).toMatchObject({ detail: expect.stringContaining("disconnected") });
  });

  it("shows the local idle estimate until a worker or lost device prevents sleep", async () => {
    const check = new Date(Date.now() + 12 * 60_000);
    const { update } = await openWorkspace({ idleCheckAt: check.toISOString(), device: "online" });
    expect(linux("always-on")).toMatchObject({
      detail: expect.stringContaining("If Linux stays idle"),
    });
    await update({ activeWorkers: 2 });
    expect(linux("always-on")).toMatchObject({
      detail: expect.stringContaining("while workers run"),
    });
    await update({ activeWorkers: 0, device: "offline" });
    expect(linux("always-on")).toMatchObject({ detail: expect.stringContaining("disconnected") });
  });

  it("lets a running service return to idle sleep without stopping Linux immediately", async () => {
    const { act: acted } = await openWorkspace({ alwaysOn: true });
    const toggle = linux("always-on");
    if (toggle.kind !== "toggle") throw new Error("Missing Linux toggle");
    expect(toggle.value).toBe(true);
    await act(async () => toggle.onChange(false));
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 12, change: { kind: "availability", alwaysOn: false } },
    });
    expect(state.alerts).toEqual([]);
  });
});
