// @vitest-environment happy-dom
import { MockHostClient, type MockCompanyScene } from "@opensteer/client/mock";
import { unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import { companyHomeSays } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NativeSettingsPageProps } from "../screens/native-settings-page.types.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const phone = vi.hoisted(() => ({
  alert: vi.fn(),
  announced: vi.fn(),
  host: null as HostClient | null,
  goBack: vi.fn(),
  navigate: vi.fn(),
  openURL: vi.fn(async () => true),
  openDeployment: vi.fn(async (_id: string) => undefined),
  page: null as NativeSettingsPageProps | null,
  popUp: null as { title: string; detail?: string; onClose?: () => void } | null,
  rows: [] as { deploymentId: string; name: string; status: string }[],
  signOut: vi.fn(async () => undefined),
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibilityWithOptions: phone.announced },
  ActivityIndicator: () => null,
  Alert: { alert: phone.alert },
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Linking: { openURL: phone.openURL },
  Modal: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  Platform: { OS: "android" },
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: <T,>(value: T) => value },
  useWindowDimensions: () => ({ height: 800, width: 400 }),
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({
  initialWindowMetrics: null,
  SafeAreaProvider: ({ children }: { children: ReactNode }) => children,
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: phone.goBack, navigate: phone.navigate }),
}));
vi.mock("../screens/native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    phone.page = props;
    return null;
  },
}));
vi.mock("../screens/deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => phone.host,
}));
vi.mock("../navigation-ref.js", () => ({ resetToDeployment: vi.fn() }));
vi.mock("../screens/cloud-computer-ids.js", () => ({ useCloudComputerIds: () => new Set() }));
vi.mock("../screens/phone-sign-out.js", () => ({
  signOutOfAccount: (_: unknown, run: (signOut: () => Promise<void>) => void) => run(phone.signOut),
}));
vi.mock("../theme.js", () => ({ color: {}, space: {} }));
vi.mock("../ui/client-feedback.js", () => ({
  failureWords: (error: unknown) => (error instanceof Error ? error.message : null),
}));
vi.mock("../ui/notifications-context.js", () => ({ useOptionalMobileNotifications: () => null }));
vi.mock("../ui/mobile-client-context.js", () => {
  const state = () => ({
    rows: phone.rows,
    selection: { deploymentId: "dep_1", hostClient: phone.host },
  });
  const client = {
    getSnapshot: state,
    openDeployment: phone.openDeployment,
    subscribe: () => () => undefined,
  };
  return {
    useMobileClient: () => client,
    useMobileState: state,
    useSelectedHostClient: () => phone.host,
  };
});
vi.mock("../ui/primitives.js", () => {
  const Text = ({ children }: { children: ReactNode }) => <p>{children}</p>;
  const Button = ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  );
  return {
    AppText: Text,
    DisplayTitle: Text,
    PrimaryButton: Button,
    QuietButton: Button,
    SecondaryButton: Button,
  };
});
vi.mock("../thread/composer-notice.js", () => ({
  ComposerNotice: (props: {
    action: { label: string; onPress: () => void } | null;
    children: ReactNode;
  }) => (
    <div>
      {props.children}
      {props.action ? <button onClick={props.action.onPress}>{props.action.label}</button> : null}
    </div>
  ),
}));
vi.mock("../ui/pop-up.js", () => ({
  useStandingPopUp: (_id: string, notice: typeof phone.popUp) => void (phone.popUp = notice),
}));
const { CompanyEndedNotice, CompanyHeldNotice } = await import("./company-notices.js");
const { CompanyGateOverlay } = await import("./company-lazy.js");
// Loaded ahead: these tests move the clock by hand, which nothing that loads goes by.
await import("./company-gate.js");
const { SettingsCompanyScreen } = await import("./settings-company-controller.js");
const page = <SettingsCompanyScreen route={{ params: { deploymentId: "dep_1" } }} />;

let client: MockHostClient;
/** Every command this screen sent the Home, in order. */
let commands: string[];
let root: Root | undefined;
beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  act(() => root?.unmount());
  client.dispose();
  document.body.replaceChildren();
  Object.assign(phone, { page: null, rows: [] });
  vi.clearAllMocks();
  vi.useRealTimers();
});

const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
async function show(node: ReactNode, scene: MockCompanyScene, away = false, joinMs = 1_000) {
  client = new MockHostClient({ company: { away, joinMs }, latencyMs: 0 });
  client.mockCompany(scene);
  commands = [];
  const send = client.rpc["commands.dispatch"];
  Object.defineProperty(client.rpc, "commands.dispatch", {
    value: (...sent: Parameters<typeof send>) => {
      commands.push(sent[0].type);
      return send(...sent);
    },
  });
  client.connection.start();
  phone.host = client;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(node));
  await pass(300);
}
const text = () => document.body.textContent ?? "";
const press = (label: string) =>
  act(async () =>
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent === label)!
      .click(),
  );
const rows = () => phone.page!.sections.flatMap((section) => section.rows);
const labels = () => rows().map(({ label }) => label);
const tap = (label: string) =>
  act(async () => {
    const row = rows().find((candidate) => candidate.label === label);
    if (!row || !("onPress" in row)) throw new Error(`No ${label} among ${labels().join(", ")}`);
    row.onPress!();
  });

it("joins again at the address it knows, shown in full, and sends nothing before the press", async () => {
  await show(page, "join-again");
  await tap("Join again");
  await pass(5_000);
  expect(rows()[0]).toMatchObject({
    label: "Company server",
    detail: "https://opensteer.acme.example",
  });
  expect(rows().some(({ kind }) => kind === "input")).toBe(false);
  expect(phone.openURL).not.toHaveBeenCalled();
  expect(commands).toEqual([]);
  expect(labels().join(" ")).toMatch(/Acme can give.*Acme can limit.*Acme may see what goes/u);
  await tap("Continue to opensteer.acme.example");
  expect(commands).toEqual(["company.join"]);
  expect(phone.openURL).toHaveBeenCalledWith(expect.stringMatching(/\/join/u));
  expect(labels()).toContain("Continue in your browser");
  await pass(4_000);
  expect(labels()).toContain("Joined");
});

it("says a refusal right above the button that was pressed, and reads it aloud", async () => {
  await show(page, "join-again");
  const refusal = "nowhere.acme.example isn't a company's server.";
  await act(async () =>
    client.mockCompany("join-again", { server: "https://nowhere.acme.example" }),
  );
  await tap("Join again");
  await tap("Continue to nowhere.acme.example");
  const [facts, next] = phone.page!.sections.slice(-2);
  expect(facts!.footer).toMatchObject({ text: expect.stringContaining(refusal), tone: "danger" });
  expect(next!.rows[0]).toMatchObject({ kind: "primary" });
  expect(phone.announced).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(refusal), {
    queue: true,
  });
});

it("says where to join before anything is pressed, on a phone away from the computer", async () => {
  await show(page, "join-again", true);
  await tap("Join again");
  expect(labels()).toContainEqual(expect.stringContaining("Joining has to be done on Studio Mac."));
  expect(labels().join(" ")).not.toContain("Continue");
});

it("has no page, and asks nothing, without a company", async () => {
  await show(page, "none");
  expect(phone.page).toBeNull();
  expect(phone.goBack).toHaveBeenCalled();
  expect(commands).toEqual([]);
});

it("opens each given thing where it lives, and asks before leaving", async () => {
  await show(page, "joined");
  await tap("Linear");
  expect(phone.navigate).toHaveBeenCalledWith("PluginDetail", {
    deploymentId: "dep_1",
    pluginId: "plg_linear",
  });
  await tap("Leave Acme…");
  expect(client.getSnapshot().company).not.toBeNull();
  const buttons = phone.alert.mock.calls[0]![2] as { text: string; onPress?: () => void }[];
  await act(async () => buttons.find(({ text }) => text === "Leave")!.onPress!());
  expect(client.getSnapshot().company).toBeNull();
  // There is no such page without one.
  expect(phone.goBack).toHaveBeenCalled();
});

it("holds a line above the message box only while work waits", async () => {
  await show(null, "waiting");
  await act(async () =>
    root!.render(<CompanyHeldNotice deploymentId="dep_1" hostClient={client} />),
  );
  expect(text()).toContain("New work is waiting for Acme");
  await press("Check now");
  expect(text()).toBe("");
  await act(async () => client.mockCompany("join-again"));
  await press("Join again");
  expect(phone.navigate).toHaveBeenCalledWith("SettingsCompany", { deploymentId: "dep_1" });
});

it("says once that a company ended, until it is put away", async () => {
  await show(null, "ended");
  await act(async () => root!.render(<CompanyEndedNotice hostClient={client} />));
  expect(phone.popUp).toMatchObject({
    title: "Acme",
    detail: expect.stringContaining("Acme ended this computer's access."),
  });
  await act(async () => phone.popUp!.onClose!());
  expect(client.getSnapshot().company).toBeNull();
  expect(phone.popUp).toBeNull();
});

it("covers the whole phone when the gate closes an open connection, and signs out", async () => {
  await show(<CompanyGateOverlay />, "joined");
  expect(text()).toBe("");
  await act(async () => client.mockCompany("locked"));
  await pass(1_000);
  expect(text()).toContain("Join Acme to use Opensteer here");
  await press("Sign out");
  expect(phone.signOut).toHaveBeenCalledOnce();
  await press("Join Acme");
  await pass(12_000);
  expect(client.connection.getSnapshot().phase).toBe("ready");
  expect(text()).toBe("");
});

it.each([
  ["at the computer", false, "Opensteer is stopped on this computer"],
  ["away from it", true, "Opensteer is stopped on Studio Mac"],
])("says only that the rules can't be used while they can't, %s", async (_, away, title) => {
  await show(<CompanyGateOverlay />, "locked-failed", away);
  await pass(1_000);
  // What the join before came to.
  expect(text()).toContain("You signed in to Acme as sam@acme.example");

  const problem = companyHomeSays.unusable("settings.json is not valid JSON.");
  await act(async () =>
    client.mockCompany("locked-failed", { status: "untrusted", problem, supportUrl: null }),
  );
  await pass(6_000);
  expect(text()).toBe(`${title}${problem}Questions? Ask your company’s IT.Sign out`);
});

it("says it also over a join that is open in the browser, and goes back to that", async () => {
  await show(<CompanyGateOverlay />, "locked", false, 60_000);
  await pass(1_000);
  await press("Join Acme");
  expect(text()).toContain("Continue in your browser");
  const ask = client.rpc["company.get"];
  const { company, ...open } = await ask({}).then(unwrapRpcResult);
  const problem = companyHomeSays.unusable("settings.json is not valid JSON.");
  let broken = true;
  Object.defineProperty(client.rpc, "company.get", {
    value: async () => ({
      ok: true,
      data: { ...open, company: broken ? { ...company, status: "untrusted", problem } : company },
    }),
  });
  await pass(6_000);
  expect(text()).toBe(`Opensteer is stopped on this computer${problem}Get help from AcmeSign out`);
  broken = false;
  await pass(6_000);
  expect(text()).toContain("Continue in your browser");
});

it("opens another Opensteer from the gate, as the phone's own list would", async () => {
  phone.rows = [
    { deploymentId: "dep_1", name: "Work Mac", status: "connected" },
    { deploymentId: "dep_2", name: "Home Mac", status: "offline" },
    { deploymentId: "dep_3", name: "Old Mac", status: "unverified" },
  ];
  await show(<CompanyGateOverlay />, "locked");
  await pass(1_000);
  // Neither the one that waits, nor one the list itself would not open.
  expect(text()).not.toMatch(/Open (Work|Old) Mac/u);
  await press("Open Home Mac");
  expect(phone.openDeployment).toHaveBeenCalledExactlyOnceWith("dep_2");
});
