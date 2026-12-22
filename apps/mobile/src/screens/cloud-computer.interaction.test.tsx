// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { homeKindWords } from "@opensteer/client/computers";
import { CloudComputerSessionProvider, useCloudComputerSession } from "@opensteer/client/react";
import type { LinuxWorkspace } from "@opensteer/control-plane-protocol";
import type {
  DesktopCloudComputerActResult,
  DesktopCloudComputerReadResult,
} from "@opensteer/protocol/desktop";
import {
  MockCloudComputerAccount,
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
  owner: "owner" as string | null,
  selected: null as string | null,
  rows: [] as { deploymentId: string; origin: string; kindLabel?: string }[],
  navigate: vi.fn(),
  goBack: vi.fn(),
  reset: vi.fn(),
  copy: vi.fn(async () => undefined),
}));

vi.mock("react-native", () => ({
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
vi.mock("../ui/copy-mark.js", () => ({ useCopy: () => ({ copied: false, copy: state.copy }) }));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => state.client,
  useMobileState: () => ({
    rows: state.rows,
    selection: { deploymentId: state.selected },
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

async function openWorkspace(overrides: Partial<LinuxWorkspace> = {}, personalLinux = false) {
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
const limitRow = (key: string) => row("worker-limits", key, state.sheet);
const workerRow = (id: string) => row("active-workers", id, state.sheet);
const runningWorker = {
  id: "9a6b51ff-9f7d-4cc3-8b2a-8d7e151d81f7",
  startedAt: "2026-11-12T10:00:00.000Z",
  state: "running",
} as const;
const otherWorker = {
  id: "f08467b1-26a0-42ba-a9ee-b6f95db52277",
  startedAt: "2026-11-12T10:02:00.000Z",
  state: "starting",
} as const;
async function chooseWorkerOption(key: string, value: string) {
  const picker = limitRow(key);
  if (picker.kind !== "chips") throw new Error("Missing worker picker");
  await act(async () => picker.onChange(value));
}
async function confirm(text: string) {
  const choice = state.alerts.at(-1)?.buttons.find((button) => button.text === text);
  if (!choice?.onPress) throw new Error(`Missing confirmation for ${text}`);
  await act(async () => choice.onPress?.());
}

describe("Opensteer Cloud Computer on the phone", () => {
  it("says what it is, what changes, and the website to set it up on, with no price and no purchase button", async () => {
    await open("none");
    expect(section("linux-workspace")).toBeUndefined();
    expect(section("points")?.rows.map((candidate) => candidate.label)).toEqual([
      "Works while your computer sleeps",
      "A browser with a steady address",
      "A snapshot every day",
      "Your computer can join it",
    ]);
    // The stores' rules decide whether a phone may show a price; until then it shows none.
    expect(section("price")).toBeUndefined();
    const shown = state.page!.sections.flatMap((candidate) => [
      ...candidate.rows.flatMap((r) => [r.label, "detail" in r ? r.detail : undefined]),
      candidate.footer?.text,
    ]);
    expect(shown.join(" ")).not.toContain("$");
    expect(shown.join(" ")).toContain(
      "Tasks and automations assigned to your computer still need it awake.",
    );
    expect(section("changes")?.rows[0]?.label).toBe(
      "If Opensteer runs on one of your computers, keep it awake after checkout. Opensteer moves automatically when work finishes, and that computer stays one of your devices. Sign in to your sites and AI accounts again on the Cloud Computer.",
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
    expect(row("status", "browser-address")).toMatchObject({
      detail: "203.0.113.24",
      addressIn: "detail",
    });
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
    expect(section("status")?.footer?.text).toContain("Change… next to Your agents run on");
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

  it("suspends after confirming, then resumes", async () => {
    const { act: acted } = await open("ready");
    await press(row("power", "suspend"));
    expect(state.alerts.at(-1)?.title).toBe("Suspend Cloud Computer?");
    expect(state.alerts.at(-1)?.body).toContain("saved files and installed software stay on disk");
    expect(state.alerts.at(-1)?.body).toContain("Linux sessions end and workers are erased.");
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
      /^Your subscription needs attention\. Unless the payment is fixed, it’s deleted on .*2027 with its disk and snapshots, and nothing on it can be brought back\. If you have a Linux workspace,/u,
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
        "Your Cloud Computer was deleted. Copies are gone for good within three days.",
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

    it("keeps a lapsed one's deletion day and what is lost, with nothing about payment", () =>
      withoutOffer(async () => {
        await open("lapsed");
        expect(section("status")?.footer?.text).toMatch(
          /^It’s deleted on .*2027 with its disk and snapshots, and nothing on it can be brought back\. If you have a Linux workspace, its files, installed software and workers are deleted too\.$/u,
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
        "Deleting. Waiting for Stripe to end the subscription.",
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
        expect(linux("allow-workers").label).toBe("Allow workers");
        await press(row("power", "delete"));
        expect(row("delete", "linux", state.sheet).label).toContain(
          "files and workers will be deleted",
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

    it("deletes with no payment words, then says only that it's gone, with Done", () =>
      withoutOffer(async () => {
        await open("ready");
        await press(row("power", "delete"));
        expect(section("delete", state.sheet)?.footer?.text).toBe(
          "Opensteer deletes the computer and its disk, including its browser profiles and tasks, and its backups. Copies are gone for good within three days. This can’t be undone.",
        );
        expect(shown()).not.toMatch(/Stripe|subscription|refund/u);
        const word = row("delete", "word", state.sheet);
        if (word.kind !== "input") throw new Error("not an input");
        await act(async () => word.onChange("delete"));
        await press(row("delete", "confirm", state.sheet));
        await vi.waitFor(() =>
          expect(section("deleted")?.footer?.text).toBe(
            "Your Cloud Computer was deleted. Copies are gone for good within three days.",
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
  it("shows only worker usage on Accounts without owner controls", async () => {
    const { update } = await openWorkspace({ activeWorkers: 1 });
    expect(linux("workers")).toMatchObject({ detail: "1 in use." });
    expect(linuxKeys()).not.toContain("allow-workers");
    expect(linuxKeys()).not.toContain("stop-workers");
    expect(linuxKeys()).not.toContain("active-workers");
    await update({ workerAccess: { limit: 1, revision: 1 } });
    expect(linuxKeys()).toContain("stop-workers");
    expect(linuxKeys()).not.toContain("active-workers");
    await update({ activeWorkers: 0, workerLimit: 0, workerAccess: { limit: 0, revision: 1 } });
    expect(linux("workers")).toMatchObject({
      detail: expect.stringContaining("New workers are unavailable"),
    });
    expect(linuxKeys()).not.toContain("allow-workers");
  });

  it("requires confirmation to allow one worker for eight hours by default", async () => {
    const { act: acted } = await openWorkspace({ workerAccess: { revision: 0, limit: 0 } });
    expect(linux("workers")).toMatchObject({ detail: expect.stringContaining("Off.") });
    expect(linuxKeys()).not.toContain("stop-workers");
    await press(linux("allow-workers"));
    expect(limitRow("limit")).toMatchObject({ kind: "chips", menu: true, value: "1" });
    expect(limitRow("duration")).toMatchObject({ kind: "chips", menu: true, value: "8" });
    expect(section("worker-limits", state.sheet)?.rows.map(({ key }) => key)).not.toContain(
      "software",
    );
    const consent = limitRow("consent").label;
    expect(consent).toContain("one worker at a time for 8 hours from now");
    expect(consent).toContain("files and sign-ins");
    expect(consent).toContain("spending");
    expect(consent).not.toContain("$");
    expect(section("website-checkout")).toBeUndefined();
    await act(async () => state.sheet!.sheet!.onClose());
    expect(acted).not.toHaveBeenCalled();
    await press(linux("allow-workers"));
    await press(limitRow("confirm"));
    expect(state.sheet).toBeNull();
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: {
        revision: 12,
        change: { kind: "allow-workers", accessRevision: 0, limit: 1, durationHours: 8 },
      },
    });
  });

  it("refuses stale personal approvals when the revision changes or the grant expires", async () => {
    vi.useFakeTimers();
    try {
      const access = {
        revision: 5,
        limit: 2,
        expiresAt: new Date(Date.now() + 1_000).toISOString(),
      };
      const { act: acted, update } = await openWorkspace({ workerAccess: access }, true);
      await press(linux("allow-workers"));
      const saved = limitRow("confirm");
      await update({ workerAccess: { ...access, revision: 6 } });
      expect(limitRow("changed").label).toContain("Linux changed");
      await press(saved);
      expect(state.alerts.at(-1)?.title).toBe("Computer changed");
      await press(linux("allow-workers"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_001);
      });
      await press(limitRow("confirm"));
      expect(state.alerts.at(-1)?.title).toBe("Computer changed");
      expect(acted).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["1", 1],
    ["24", 24],
    ["always", null],
  ] as const)(
    "updates worker limits within current capacity for %s",
    async (value, durationHours) => {
      const { act: acted } = await openWorkspace({
        workerAccess: { revision: 8, limit: 2 },
        activeWorkers: 2,
        workerLimit: 3,
      });
      expect(linux("workers")).toMatchObject({
        detail: expect.stringContaining("Up to 2 at a time until you turn workers off"),
      });
      expect(linux("allow-workers").label).toBe("Change limits");
      await press(linux("allow-workers"));
      expect(limitRow("limit")).toMatchObject({
        value: "2",
        choices: [
          { value: "2", label: "2" },
          { value: "3", label: "3" },
        ],
      });
      await chooseWorkerOption("limit", "1");
      await chooseWorkerOption("limit", "4");
      expect(limitRow("limit")).toMatchObject({ value: "2" });
      await chooseWorkerOption("limit", "3");
      await chooseWorkerOption("duration", value);
      expect(limitRow("consent").label).toContain("up to 3 workers");
      if (durationHours === null) {
        expect(limitRow("consent").label).toContain("until you turn workers off");
        expect(limitRow("consent").label).not.toContain("time runs out");
      }
      expect(acted).not.toHaveBeenCalled();
      expect(limitRow("confirm").label).toBe("Update limits");
      await press(limitRow("confirm"));
      expect(acted).toHaveBeenCalledExactlyOnceWith({
        action: "workspace",
        id: mockCloudComputerId,
        request: {
          revision: 12,
          change: { kind: "allow-workers", accessRevision: 8, limit: 3, durationHours },
        },
      });
    },
  );

  it("confirms the full worker ID and stops only that worker, even with new workers disabled", async () => {
    const { act: acted, update } = await openWorkspace({
      activeWorkers: 2,
      workerLimit: 0,
      workerAccess: { revision: 7, limit: 2 },
      workers: [runningWorker, otherWorker],
    });
    expect(linuxKeys()).not.toContain("allow-workers");
    expect(linux("active-workers")).toMatchObject({ opens: true, disabled: false });
    await press(linux("active-workers"));
    expect(state.sheet?.sheet?.title).toBe("Active workers");
    expect(section("active-workers", state.sheet)?.rows).toHaveLength(2);
    expect(workerRow(runningWorker.id)).toMatchObject({
      label: "Stop Worker 9a6b51ff",
      detail: expect.stringMatching(/running/i),
    });
    expect(workerRow(otherWorker.id)).toMatchObject({ detail: expect.stringMatching(/starting/i) });
    await press(workerRow(otherWorker.id));
    const prompt = state.alerts.at(-1)!;
    expect(prompt.title).toBe("Worker f08467b1");
    expect(prompt.body).toContain(otherWorker.id);
    expect(prompt.body).not.toContain(runningWorker.id);
    expect(prompt.body).toContain("will be lost");
    expect(prompt.body).toContain("Other workers keep running");
    expect(prompt.buttons[0]).toMatchObject({ text: "Cancel", style: "cancel" });
    expect(prompt.buttons[1]).toMatchObject({ text: "Stop worker", style: "destructive" });
    expect(acted).not.toHaveBeenCalled();
    // Refresh can change the display order. The confirmation belongs to the full ID.
    await update({ workers: [otherWorker, runningWorker] });
    await confirm("Stop worker");
    expect(state.sheet).toBeNull();
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: {
        revision: 12,
        change: { kind: "stop-worker", accessRevision: 7, workerId: otherWorker.id },
      },
    });
  });

  it.each(["starting", "stopping"] as const)(
    "keeps individual stop available while Linux is %s",
    async (status) => {
      const { act: acted } = await openWorkspace({
        state: status,
        activeWorkers: 1,
        workerAccess: { revision: 4, limit: 1 },
        workers: [{ ...runningWorker, state: "unavailable" }],
      });
      await press(linux("active-workers"));
      expect(workerRow(runningWorker.id)).toMatchObject({ disabled: false });
      await press(workerRow(runningWorker.id));
      await confirm("Stop worker");
      expect(acted).toHaveBeenCalledExactlyOnceWith({
        action: "workspace",
        id: mockCloudComputerId,
        request: {
          revision: 12,
          change: { kind: "stop-worker", accessRevision: 4, workerId: runningWorker.id },
        },
      });
    },
  );

  it("rejects a stale worker alert even if the replacement has the same short ID", async () => {
    const initial = {
      activeWorkers: 1,
      workerAccess: { revision: 7, limit: 2 },
      workers: [runningWorker],
    };
    const { act: acted, update } = await openWorkspace(initial);
    await press(linux("active-workers"));
    for (const patch of [
      { workers: [{ ...runningWorker, id: "9a6b51ff-9f7d-4cc3-8b2a-8d7e151d81f8" }] },
      { workers: [{ ...runningWorker, startedAt: otherWorker.startedAt }] },
      { workers: [{ ...runningWorker, state: "unavailable" as const }] },
      { workers: [runningWorker, otherWorker] },
      { workers: undefined },
      { workerAccess: { revision: 8, limit: 2 } },
      { workerAccess: undefined },
      { workers: [], activeWorkers: 0 },
    ]) {
      await update(initial);
      await press(workerRow(runningWorker.id));
      await update(patch);
      await confirm("Stop worker");
      expect(state.alerts.at(-1)?.title).toBe("Linux changed");
    }
    expect(workerRow("empty").label).toBe("No active workers.");
    expect(linuxKeys()).not.toContain("active-workers");
    expect(acted).not.toHaveBeenCalled();
  });

  it("ignores an old sheet or background stop and blocks repeats while a stop is pending", async () => {
    const { act: acted } = await openWorkspace({
      activeWorkers: 1,
      workerAccess: { revision: 6, limit: 1 },
      workers: [runningWorker],
    });
    await press(linux("active-workers"));
    await press(workerRow(runningWorker.id));
    state.focused = false;
    await confirm("Stop worker");
    state.focused = true;
    state.foreground = false;
    await confirm("Stop worker");
    state.foreground = true;
    await act(async () => state.sheet!.sheet!.onClose());
    await press(linux("active-workers"));
    await confirm("Stop worker");
    expect(acted).not.toHaveBeenCalled();

    const reply = Promise.withResolvers<DesktopCloudComputerActResult>();
    acted.mockReturnValueOnce(reply.promise);
    await press(workerRow(runningWorker.id));
    await confirm("Stop worker");
    expect(linux("active-workers")).toMatchObject({ disabled: true });
    expect(linux("stop-workers")).toMatchObject({ disabled: true });
    await press(linux("active-workers"));
    await confirm("Stop worker");
    expect(state.sheet).toBeNull();
    expect(acted).toHaveBeenCalledTimes(1);
    await act(async () =>
      reply.resolve({ ok: false, failure: { kind: "refused", message: "Worker finished." } }),
    );
    expect(section("linux-workspace")?.footer?.text).toBe("Worker finished.");
  });

  it("can still revoke access during a provider pause and warns before stopping workers", async () => {
    const { act: acted } = await openWorkspace({
      workerAccess: { revision: 4, limit: 3 },
      workerLimit: 0,
      activeWorkers: 2,
    });
    expect(linuxKeys()).not.toContain("allow-workers");
    expect(linux("stop")).toMatchObject({ disabled: false });
    await press(linux("stop-workers"));
    const prompt = state.alerts.at(-1)!;
    expect(prompt.body).toContain("erases all running workers");
    expect(prompt.body).toContain("will be lost");
    expect(prompt.buttons.at(-1)).toMatchObject({ style: "destructive" });
    expect(acted).not.toHaveBeenCalled();
    await confirm("Turn off workers");
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 12, change: { kind: "stop-workers", accessRevision: 4 } },
    });
  });

  it.each(["starting", "stopping"] as const)(
    "keeps revocation available while Linux is %s",
    async (state) => {
      const { act: acted } = await openWorkspace({
        state,
        workerAccess: { revision: 6, limit: 1 },
      });
      expect(linuxKeys()).not.toContain("allow-workers");
      expect(linux("stop-workers")).toMatchObject({ disabled: false });
      await press(linux("stop-workers"));
      await confirm("Turn off workers");
      expect(acted).toHaveBeenCalledExactlyOnceWith({
        action: "workspace",
        id: mockCloudComputerId,
        request: { revision: 12, change: { kind: "stop-workers", accessRevision: 6 } },
      });
    },
  );

  it("rejects stale sheets and alerts even when the Linux revision stays the same", async () => {
    const { update, act: acted } = await openWorkspace({ workerAccess: { revision: 2, limit: 2 } });
    await press(linux("allow-workers"));
    const saved = limitRow("confirm");
    await update({ workerLimit: 1 });
    expect(limitRow("changed").label).toContain("Linux changed");
    await press(saved);
    expect(state.alerts.at(-1)?.title).toBe("Linux changed");
    for (const patch of [
      { activeWorkers: 1 },
      { workerAccess: { revision: 3, limit: 2 } },
      { workerAccess: undefined },
    ]) {
      await press(linux("stop-workers"));
      await update(patch);
      await confirm("Turn off workers");
      expect(state.alerts.at(-1)?.title).toBe("Linux changed");
    }
    expect(acted).not.toHaveBeenCalled();
  });

  it("blocks both worker actions during an in-flight change", async () => {
    const { act: acted } = await openWorkspace({ workerAccess: { revision: 4, limit: 1 } });
    const reply = Promise.withResolvers<DesktopCloudComputerActResult>();
    acted.mockReturnValueOnce(reply.promise);
    await press(linux("stop-workers"));
    await press(linux("allow-workers"));
    await press(limitRow("confirm"));
    expect(linux("allow-workers")).toMatchObject({ disabled: true });
    expect(linux("stop-workers")).toMatchObject({ disabled: true });
    await press(linux("allow-workers"));
    await confirm("Turn off workers");
    expect(state.sheet).toBeNull();
    expect(acted).toHaveBeenCalledTimes(1);
    await act(async () =>
      reply.resolve({
        ok: false,
        failure: { kind: "refused", message: "Check the latest limits." },
      }),
    );
    expect(section("linux-workspace")?.footer?.text).toBe("Check the latest limits.");
  });

  it("tracks expiring worker access on manually stopped Linux until access ends", async () => {
    vi.useFakeTimers();
    const expiresAt = "2030-01-01T08:00:00.000Z";
    const { read, update } = await openWorkspace({
      state: "stopped",
      workerAccess: { revision: 6, limit: 2, expiresAt },
    });
    expect(linux("workers")).toMatchObject({
      detail: expect.stringContaining(new Date(expiresAt).toLocaleString()),
    });
    expect(linuxKeys()).toContain("stop-workers");
    expect(linuxKeys()).not.toContain("allow-workers");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(read).toHaveBeenCalledTimes(2);
    await update({ workerAccess: { revision: 6, limit: 0, expiresAt } });
    expect(linuxKeys()).not.toContain("stop-workers");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(read).toHaveBeenCalledTimes(3);
    await update({ state: "running" });
    expect(linux("workers")).toMatchObject({ detail: expect.stringContaining("Off.") });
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
    expect(state.alerts.at(-1)?.body).toContain("stops and erases all running workers");
    const prompt = state.alerts.at(-1)!;
    expect(prompt.title).toBe("Stop Linux?");
    expect(prompt.body).toContain("programs and SSH sessions");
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

  it("distinguishes sleep from a manual stop, follows transitions and retries a failed start", async () => {
    const { update, act: acted } = await openWorkspace({ state: "stopped" });
    expect(linux("status").label).toBe("Linux is stopped");
    expect(linux("always-on")).toMatchObject({
      detail: expect.stringContaining("If Linux stopped after being idle"),
    });
    expect(linux("always-on")).toMatchObject({ detail: expect.stringContaining("charges") });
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
