// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessRead } from "@opensteer/client/access";
import type { ThreadPlacementOption } from "@opensteer/client/host";
import { MockHostClient, mockCompanyState } from "@opensteer/client/mock";
import { PluginIdSchema } from "@opensteer/core";
import { desktopWithPermissions } from "../devices/device-permissions.test-support.js";
import type { AddHarnessAccount } from "../account-sign-in-dialog.js";
import { HomeSetupStep } from "../devices/home-setup-step.js";
import { SetupPage } from "./setup-page.js";

type Listener = () => void;

const state = vi.hoisted(() => {
  const remoteListeners = new Set<() => void>();
  const accessListeners = new Set<(snapshot: unknown) => void>();
  return { accessListeners, remoteListeners };
});

function placement(overrides: Partial<ThreadPlacementOption>): ThreadPlacementOption {
  const modelSelection = { modelId: "model", options: {}, providerId: "anthropic" };
  return {
    accessModes: null,
    accountName: "Claude Code",
    available: true,
    availability: "configured",
    continuationIdentity: null,
    defaultAccount: true,
    detail: "",
    driverKind: "claude",
    engineName: "Claude Code",
    environmentId: "env_main",
    environmentKind: "main",
    harnessAuthenticationAllowed: true,
    harnessInstanceId: "hin_claude",
    models: [
      {
        displayName: "Model",
        isDefault: true,
        modelId: "model",
        options: [],
        providerId: "anthropic",
      },
    ],
    modelSelection,
    observedConnections: [],
    setupAvailable: true,
    setupMethods: [],
    source: null,
    sourceId: "anthropic",
    whereLabel: "Studio Mac",
    ...overrides,
  } as unknown as ThreadPlacementOption;
}

const codex = (overrides: Partial<ThreadPlacementOption> = {}) =>
  placement({
    accountName: "Codex",
    driverKind: "codex",
    engineName: "Codex",
    harnessInstanceId: "hin_codex",
    models: [
      { displayName: "GPT", isDefault: true, modelId: "gpt", options: [], providerId: "openai" },
    ] as never,
    modelSelection: { modelId: "gpt", options: {}, providerId: "openai" } as never,
    sourceId: "openai",
    ...overrides,
  });

function mainEnvironment(drivers: unknown[] = [driver("claude", "anthropic")]) {
  return {
    connected: true,
    harnessAuthenticationAllowed: true,
    harnessDrivers: drivers,
    id: "env_main",
    kind: "main",
  };
}

function driver(driverKind: string, sourceId: string) {
  return {
    accessModes: [],
    driverKind,
    readiness: "configured",
    sources: [
      {
        fields: [],
        kind: "first-party",
        label: sourceId,
        sourceId,
        stateKinds: ["ambient", "isolated"],
      },
    ],
  };
}

const shell = vi.hoisted(() => ({
  deploymentAccess: null as unknown,
  desktopBridge: null as unknown,
  desktopDeployment: null as unknown,
  executionPreferences: { accessMode: "approval-required", history: [] as unknown[] },
  hostClient: {
    finishAiSetup: vi.fn(async () => undefined),
    // Connected: the screen's actions go out rather than being held as not sent.
    connection: {
      getSnapshot: () => ({
        phase: "ready",
        network: "online",
        scope: {
          authorityKey: "host",
          deploymentId: "deployment",
          viewerId: "viewer",
          loginId: "login",
        },
        readyRevision: 1,
        showInterruption: false,
        issue: null,
        trying: false,
      }),
      subscribe: () => () => undefined,
      retry: () => undefined,
    },
    dispatch: vi.fn(),
    rememberExecution: vi.fn(),
    rpc: {
      "browser.sources.get": vi.fn(),
      "personal.remoteAccess.get": vi.fn(),
      "sessions.list": vi.fn(),
    },
    subscribePersonalRemoteAccess: vi.fn(),
  },
  addHarnessAccount: null,
  openHarnessAuthentication: vi.fn(),
  placements: [] as ThreadPlacementOption[],
  refreshHarnessCatalog: vi.fn(async () => true),
  snapshot: {
    connection: "connected",
    deploymentId: "dep_6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b",
    environments: [] as unknown[],
    harnesses: [] as unknown[],
    machines: [] as unknown[],
    identityConfig: {
      deployment: { name: "Studio Mac" },
      portalOrigin: "https://app.opensteer.test",
    },
    threads: [] as unknown[],
    voiceThreadId: null,
  },
}));
vi.mock("../app-shell.js", () => ({ useOptionalShell: () => shell, useShell: () => shell }));
const shellHost = shell.hostClient;
const shellSnapshot = shell.snapshot;
const homeNext = vi.fn();

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let container: HTMLDivElement;
let remoteStatus: Record<string, unknown>;

beforeEach(() => {
  localStorage.clear();
  state.remoteListeners.clear();
  state.accessListeners.clear();
  shell.placements = [placement({})];
  shell.executionPreferences = { accessMode: "approval-required", history: [] };
  shell.desktopBridge = null;
  shell.desktopDeployment = null;
  shell.deploymentAccess = null;
  shell.snapshot.environments = [mainEnvironment()];
  shell.hostClient.rememberExecution.mockResolvedValue({});
  shell.hostClient.rpc["sessions.list"].mockResolvedValue({ data: { sessions: [] }, ok: true });
  remoteStatus = {
    access: { accountLink: null, generation: 1, mode: "off", route: null, schemaVersion: 2 },
    accountIssuer: "https://accounts.opensteer.test",
    executorConnected: true,
    operation: null,
    revision: 1,
  };
  shell.hostClient.rpc["personal.remoteAccess.get"].mockImplementation(async () => ({
    data: remoteStatus,
    ok: true,
  }));
  shell.hostClient.subscribePersonalRemoteAccess.mockImplementation((listener: Listener) => {
    state.remoteListeners.add(listener);
    return () => state.remoteListeners.delete(listener);
  });
  Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  shell.hostClient = shellHost;
  shell.snapshot = shellSnapshot;
  strict = false;
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function mount() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await render();
}

/** The app runs under StrictMode; a test opts in where effect replay matters. */
let strict = false;

async function render() {
  const requested = localStorage.getItem(`opensteer.setup.v1:${shell.snapshot.deploymentId}`);
  const entry =
    requested === "permissions" && shell.desktopBridge ? (
      <HomeSetupStep
        bridge={shell.desktopBridge as never}
        onNext={homeNext}
        progress={{ journey: "start", step: 2 }}
      />
    ) : (
      <SetupPage />
    );
  const tree = (
    <MemoryRouter initialEntries={["/get-started"]}>
      <Routes>
        <Route element={entry} path="/get-started" />
        <Route
          element={
            <p>
              Task home <Link to="/tasks/first">Open task</Link>
            </p>
          }
          path="/"
        />
        <Route element={<p>First task</p>} path="/tasks/:threadId" />
        <Route element={<p>AI settings</p>} path="/settings/ai" />
      </Routes>
    </MemoryRouter>
  );
  await act(async () => root?.render(strict ? <StrictMode>{tree}</StrictMode> : tree));
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (!found) throw new Error(`No button named ${label}: ${document.body.textContent ?? ""}`);
  return found;
}

function radio(label: string): HTMLInputElement {
  const found = [...container.querySelectorAll("label.option-row")]
    .find((row) => row.textContent?.includes(label))
    ?.querySelector<HTMLInputElement>('input[type="radio"]');
  if (!found) throw new Error(`No choice named ${label}`);
  return found;
}

function moreAi(): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button.option-row")].find(
    (row) => row.querySelector(".option-row__title")?.textContent === "More AI",
  );
  if (!found) throw new Error("No More AI row");
  return found;
}

function desktopBridge(permission: "granted" | "denied" = "denied") {
  const access = {
    account: { available: true, status: "signed-in" },
    deployments: [],
    personalAccountLink: { status: "linked" },
  };
  return {
    access,
    bridge: {
      ...desktopWithPermissions({
        accessibility: permission,
        "full-disk-access": "denied",
        "screen-recording": permission,
      }).bridge,
      getDeploymentAccessSnapshot: vi.fn(async () => access),
      linkPersonal: vi.fn(async () => undefined),
      onDeploymentAccessSnapshotChanged: vi.fn((listener: (snapshot: unknown) => void) => {
        state.accessListeners.add(listener);
        return () => state.accessListeners.delete(listener);
      }),
      onPasswordsStatusChanged: vi.fn(() => () => undefined),
      openExternalUrl: vi.fn(async () => ({ opened: true })),
      openNotificationSettings: vi.fn(async () => undefined),
      passwordsOpen: vi.fn(async () => undefined),
      passwordsStatus: vi.fn(async () => ({ availability: "unsupported", reason: "platform" })),
      recheckLocalEngines: vi.fn(async () => undefined),
      signIn: vi.fn(async () => undefined),
      tailscaleShare: vi.fn(),
      tailscaleStatus: vi.fn(async () => ({ state: "not-installed" })),
      testNotification: vi.fn(async () => ({ outcome: "sent" })),
      unlinkPersonal: vi.fn(),
    },
  };
}

function onThisMac(bridge: unknown, access: object) {
  shell.desktopBridge = bridge;
  shell.desktopDeployment = { kind: "personal", name: "Studio Mac", onThisComputer: true };
  // The deployment this window views is the desktop's own personal one.
  Object.assign(access, { personalSetup: { deploymentId: shell.snapshot.deploymentId } });
  shell.deploymentAccess = access;
}

/** Past what agents can use here, which this computer is asked first. */
function atAiStep() {
  localStorage.setItem(`opensteer.setup.v1:${shell.snapshot.deploymentId}`, "ai");
}

it("finishes on the ready AI, named for the app, with one press", async () => {
  shell.snapshot.environments = [{ ...mainEnvironment(), name: "Studio Mac" }];
  await mount();
  expect(container.querySelector(".setup-frame__title")?.textContent).toBe(
    "Which AI should your agents use?",
  );
  expect(radio("Claude Code").checked).toBe(true);
  // Off the computer the agents run on, Claude says where it is signed in.
  expect(container.textContent).toContain("Signed in on Studio Mac");
  // Off the computer the app runs on, the AI is the only step.
  expect(container.textContent).not.toContain("Connect your phone");
  await act(async () => button("Finish setup").click());
  expect(shell.hostClient.finishAiSetup).toHaveBeenCalledOnce();
  expect(shell.hostClient.rememberExecution).toHaveBeenCalledWith({
    selection: {
      environmentId: "env_main",
      harnessInstanceId: "hin_claude",
      modelSelection: expect.objectContaining({ modelId: "model", providerId: "anthropic" }),
    },
  });
  expect(container.textContent).toContain("Task home");
});

it.each([
  ["the company set up", { company: { required: true } }, "Acme has set one up for you."],
  ["is the person's own", {}, "Sign in to one you already pay for."],
])("says where the AI comes from when the one there %s", async (_whose, account, sentence) => {
  shell.placements = [placement({})];
  shell.snapshot = {
    ...shellSnapshot,
    company: mockCompanyState("plain"),
    harnesses: [{ id: "hin_claude", ...account }],
  } as unknown as typeof shell.snapshot;
  await mount();
  expect(container.textContent).toContain(sentence);
});

it("says that the company takes no AI of the person's own, and offers no way in to one", async () => {
  shell.placements = [placement({ accountName: "Acme AI", sourceId: "openai-compatible" })];
  shell.snapshot = {
    ...shellSnapshot,
    company: mockCompanyState("limited"),
  } as typeof shell.snapshot;
  await mount();
  expect(radio("Acme AI").checked).toBe(true);
  expect(container.textContent).toContain("Your own AINot allowed by Acme.");
  const labels = [...container.querySelectorAll("button")].map(({ textContent }) => textContent);
  expect(labels.join()).not.toMatch(/Sign in|Install|Get|More AI/u);
});

it("lets the person pick another ready AI", async () => {
  shell.placements = [placement({}), codex()];
  shell.snapshot.environments = [
    mainEnvironment([driver("claude", "anthropic"), driver("codex", "openai")]),
  ];
  await mount();
  // Codex signs in with the person's ChatGPT plan.
  expect(container.textContent).toContain("Signed in with ChatGPT");
  await act(async () => radio("Codex").click());
  expect(radio("Codex").checked).toBe(true);
  expect(radio("Claude Code").checked).toBe(false);
  await act(async () => button("Finish setup").click());
  expect(shell.hostClient.rememberExecution).toHaveBeenCalledWith({
    selection: expect.objectContaining({ harnessInstanceId: "hin_codex" }),
  });
});

it("signs a plan in through its own way in, skipping the API-key choice", async () => {
  shell.placements = [
    placement({}),
    codex({
      available: false,
      availability: "authentication-required",
      setupMethods: [
        { kind: "secret-input", label: "OpenAI API key", methodId: "codex-api-key" },
        { kind: "device-code", label: "ChatGPT subscription", methodId: "codex-subscription" },
      ] as never,
    }),
  ];
  shell.snapshot.environments = [
    mainEnvironment([driver("claude", "anthropic"), driver("codex", "openai")]),
  ];
  await mount();
  expect(container.textContent).toContain("Uses your ChatGPT plan");
  await act(async () => button("Sign in with ChatGPT").click());
  expect(shell.openHarnessAuthentication).toHaveBeenCalledWith(
    expect.objectContaining({ harnessInstanceId: "hin_codex" }),
    { methodId: "codex-subscription" },
  );
  // Coming back to the window re-reads a sign-in finished in the browser.
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(shell.refreshHarnessCatalog).toHaveBeenCalledWith(
    expect.objectContaining({ harnessInstanceId: "hin_codex" }),
  );
});

it("offers to get a plan's app when it is not installed, and looks again on return", async () => {
  const { access, bridge } = desktopBridge();
  onThisMac(bridge, access);
  atAiStep();
  shell.placements = [codex()];
  shell.snapshot.environments = [
    mainEnvironment([
      driver("codex", "openai"),
      { driverKind: "claude", readiness: "unavailable", reason: "not installed" },
    ]),
  ];
  await mount();
  expect(container.textContent).toContain("Not installed");
  await act(async () => button("Get").click());
  expect(bridge.openExternalUrl).toHaveBeenCalledWith({
    url: "https://code.claude.com/docs/en/setup",
  });
  expect(container.textContent).toContain("Install it. It shows up here on its own.");
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(bridge.recheckLocalEngines).toHaveBeenCalled();
});

it("installs a missing CLI in place without leaving the app and handles install failure", async () => {
  const { access, bridge } = desktopBridge();
  onThisMac(bridge, access);
  atAiStep();
  shell.placements = [codex()];
  shell.snapshot.environments = [
    mainEnvironment([
      driver("codex", "openai"),
      {
        driverKind: "claude",
        install: {
          manualCommand: "curl -fsSL https://claude.ai/install.sh | bash",
          status: "available",
        },
        readiness: "unavailable",
        reason: "not installed",
      },
    ]),
  ];
  shell.hostClient.dispatch.mockResolvedValue({
    install: { status: "installing" },
    type: "harness.install",
  });
  (shell.hostClient as { refresh?: ReturnType<typeof vi.fn> }).refresh = vi.fn(
    async () => undefined,
  );
  await mount();
  await act(async () => button("Install").click());
  expect(shell.hostClient.dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      driverKind: "claude",
      environmentId: "env_main",
      type: "harness.install",
    }),
  );
  expect(bridge.openExternalUrl).not.toHaveBeenCalled();

  // Runner reporting failed install offers both Try again and Docs fallback.
  shell.snapshot.environments = [
    mainEnvironment([
      driver("codex", "openai"),
      {
        detail: "Installer exited with code 1.",
        driverKind: "claude",
        install: {
          detail: "Installer exited with code 1.",
          status: "failed",
        },
        readiness: "unavailable",
        reason: "not installed",
      },
    ]),
  ];
  await render();
  expect(container.textContent).toContain("Installer exited with code 1.");
  expect(button("Try again")).toBeTruthy();
  await act(async () => button("Docs").click());
  expect(bridge.openExternalUrl).toHaveBeenCalledWith({
    url: "https://code.claude.com/docs/en/setup",
  });
});

it("prefers 1-click browser OAuth on local Mac / Desktop and device code on plain web", async () => {
  const dualMethodCodex = codex({
    available: false,
    availability: "authentication-required",
    setupMethods: [
      { kind: "browser-code", label: "ChatGPT in browser", methodId: "codex-subscription-browser" },
      { kind: "device-code", label: "ChatGPT device code", methodId: "codex-subscription" },
      { kind: "secret-input", label: "OpenAI API key", methodId: "codex-api-key" },
    ] as never,
  });
  shell.placements = [placement({}), dualMethodCodex];
  shell.snapshot.environments = [
    mainEnvironment([driver("claude", "anthropic"), driver("codex", "openai")]),
  ];

  // Plain web -> device code
  await mount();
  await act(async () => button("Sign in with ChatGPT").click());
  expect(shell.openHarnessAuthentication).toHaveBeenLastCalledWith(
    expect.objectContaining({ harnessInstanceId: "hin_codex" }),
    { methodId: "codex-subscription" },
  );

  // Local Mac / Desktop -> 1-click browser OAuth
  const { access, bridge } = desktopBridge();
  onThisMac(bridge, access);
  await render();
  await act(async () => button("Sign in with ChatGPT").click());
  expect(shell.openHarnessAuthentication).toHaveBeenLastCalledWith(
    expect.objectContaining({ harnessInstanceId: "hin_codex" }),
    { methodId: "codex-subscription-browser" },
  );
});

it("waits for this computer to report its AI instead of calling it empty", async () => {
  shell.placements = [];
  shell.snapshot.environments = [mainEnvironment([])];
  await mount();
  expect(container.textContent).not.toContain("No AI is available");
  expect(button("Finish setup").disabled).toBe(true);
  // Nothing to pick yet is no reason to be stuck here.
  expect(button("Skip for now").disabled).toBe(false);
  await act(async () => button("Skip for now").click());
  expect(shell.hostClient.finishAiSetup).toHaveBeenCalledOnce();
});

it("keeps the step open with the reason when the choice cannot be saved", async () => {
  shell.hostClient.rememberExecution.mockRejectedValueOnce(new Error("Opensteer is offline."));
  await mount();
  await act(async () => button("Finish setup").click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "Couldn't confirm this was saved.",
  );
  expect(button("Finish setup").disabled).toBe(false);
});

it("stays in the first task if the AI choice saves after skipping setup on this Mac", async () => {
  strict = true;
  const { access, bridge } = desktopBridge();
  onThisMac(bridge, access);
  atAiStep();
  const save = Promise.withResolvers<void>();
  shell.hostClient.rememberExecution.mockReturnValueOnce(save.promise);
  await mount();

  await act(async () => button("Finish setup").click());
  expect(button("Finishing…").disabled).toBe(true);
  await act(async () => button("Skip for now").click());
  await act(async () =>
    container.querySelector<HTMLAnchorElement>('a[href="/tasks/first"]')!.click(),
  );
  expect(container.textContent).toBe("First task");

  await act(async () => save.resolve());
  expect(container.textContent).toBe("First task");
  expect(shell.hostClient.finishAiSetup).toHaveBeenCalledOnce();
});

it("goes straight from the AI step into Home on a Mac without up-front permissions or phone steps", async () => {
  const { access, bridge } = desktopBridge();
  onThisMac(bridge, access);
  atAiStep();
  const key = `opensteer.setup.v1:${shell.snapshot.deploymentId}`;
  await mount();
  expect(container.textContent).toContain("Signed in on this computer");
  expect(localStorage.getItem(key)).toBe("ai");

  // Finishing the AI step finishes onboarding directly into Home.
  await act(async () => button("Finish setup").click());
  expect(container.textContent).toContain("Task home");
  expect(container.textContent).not.toContain("Let macOS allow it");
  expect(container.textContent).not.toContain("Connect your phone");
  expect(localStorage.getItem(key)).toBeNull();
});

const slack = { displayName: "Slack", bundleId: "com.tinyspeck.slackmacgap", teamId: "BQR82RBBHL" };
const messagesPlugin = PluginIdSchema.parse("plg_apple_messages");

/** The computer the agents run on. */
async function onHomeWithRules(permission: "granted" | "denied") {
  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  // Slack asks and the Messages plugin is off here: choices of its own beside the preset.
  const { deviceId } = (await host.getAccess()).devices.find((device) => device.main)!;
  await host.setAccess({ kind: "app", deviceId, app: slack, rule: "ask" });
  await host.setAccess({
    kind: "plugin",
    pluginId: messagesPlugin,
    source: { kind: "device", deviceId },
    rule: "refuse",
  });
  (shell as { hostClient: unknown }).hostClient = host;
  (shell as { snapshot: unknown }).snapshot = host.getSnapshot();
  const { access, bridge } = desktopBridge(permission);
  onThisMac(bridge, access);
  localStorage.setItem(`opensteer.setup.v1:${shell.snapshot.deploymentId}`, "permissions");
  await mount();
  await act(async () => {
    await vi.waitFor(() => expect(container.textContent).toContain("Full access"), loaded);
  });
  return { bridge, host };
}

/**
 * A wait for what the screen shows, not for a number of turns: the save and the permission read
 * behind Continue settle in however many turns a busy machine takes, so a run beside many other
 * workers waits longer instead of failing.
 */
const loaded = { timeout: 4_000, interval: 20 } as const;

function preset(label: string): HTMLInputElement {
  const found = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(
    (input) => input.closest("label")?.textContent?.startsWith(label),
  );
  if (!found) throw new Error(`No preset named ${label}`);
  return found;
}

it("asks what agents can use here in one wide step, and saves it on Continue", async () => {
  const { bridge, host } = await onHomeWithRules("granted");
  expect(container.querySelector(".setup-frame__title")?.textContent).toBe(
    "What can agents use on this computer?",
  );
  expect(container.querySelector(".setup-frame--wide")).not.toBeNull();
  expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Set up");
  // Its name, notifications and Chrome are asked nowhere here.
  expect(container.querySelector('input[type="text"]')).toBeNull();
  expect(container.querySelector('input[role="switch"]')).toBeNull();
  expect(container.textContent).not.toContain("Connect your Chrome");
  // Where the tasks run, files are always on and No access isn't a choice.
  expect(container.textContent).toContain("Files and commands are always on here");
  expect(() => preset("No access")).toThrow("No preset named");
  const save = vi.spyOn(host, "setAccess");
  await act(async () => preset("Ask first").click());
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(() => expect(homeNext).toHaveBeenCalledTimes(1));
  });
  // Narrower first, so nothing here is more open while the rest saves; it ends on Ask first.
  expect(save.mock.calls.at(0)?.[0]).toMatchObject({ kind: "device", access: "ask" });
  expect((await host.getAccess()).devices.find((device) => device.main)).toMatchObject({
    access: "ask",
    apps: { own: null, set: [] },
  });
  expect(bridge.testNotification).toHaveBeenCalledTimes(1);
});

it("stops when access here changes elsewhere after the person chose, and starts from it", async () => {
  const { host } = await onHomeWithRules("granted");
  const main = (await host.getAccess()).devices.find((device) => device.main)!;
  const shown = (label: string) =>
    container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)?.value;
  await act(async () => preset("Ask first").click());
  // Meanwhile Slack is turned off for agents from another device. Ask first replaces every
  // choice under it, so the screen alone would never show that.
  const save = vi.spyOn(host, "setAccess");
  await act(async () => {
    await host.setAccess({ kind: "app", deviceId: main.deviceId, app: slack, rule: "refuse" });
  });
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(
      () => expect(container.textContent).toContain("This setting changed on another device"),
      loaded,
    );
  });
  // Nothing of the person's saved, and the choices start again from what holds now.
  expect(save).toHaveBeenCalledTimes(1);
  expect(homeNext).not.toHaveBeenCalled();
  await act(async () => {
    await vi.waitFor(() => expect(shown("Slack")).toBe("refuse"), loaded);
  });
  const other = container.querySelector<HTMLSelectElement>('select[aria-label="Other apps"]')!;
  await act(async () => {
    other.value = "ask";
    other.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(() => expect(homeNext).toHaveBeenCalledTimes(1), loaded);
  });
  const apps = (await host.getAccess()).devices.find((device) => device.main)!.apps!;
  expect(apps.own).toBe("ask");
  expect(apps.set.find((row) => row.app.displayName === "Slack")).toMatchObject({
    rule: "refuse",
  });
});

it("shows what holds after saving, so Back from macOS never hides a change made elsewhere", async () => {
  const { host } = await onHomeWithRules("denied");
  const main = (await host.getAccess()).devices.find((device) => device.main)!;
  await act(async () => preset("Ask first").click());
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(() => expect(container.textContent).toContain("Allow Computer Use"), loaded);
  });
  await act(async () => {
    await host.setAccess({ kind: "app", deviceId: main.deviceId, app: slack, rule: "refuse" });
  });
  await act(async () => button("Back").click());
  await act(async () => {
    await vi.waitFor(
      () =>
        expect(
          container.querySelector<HTMLSelectElement>('select[aria-label="Slack"]')?.value,
        ).toBe("refuse"),
      loaded,
    );
  });
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(() => expect(container.textContent).toContain("Allow Computer Use"), loaded);
  });
  const apps = (await host.getAccess()).devices.find((device) => device.main)!.apps!;
  expect(apps.set.find((row) => row.app.displayName === "Slack")).toMatchObject({
    rule: "refuse",
  });
});

it("keeps the choices after a failed save, and stops if access here changed before the retry", async () => {
  const { host } = await onHomeWithRules("granted");
  const main = (await host.getAccess()).devices.find((device) => device.main)!;
  await act(async () => preset("Ask first").click());
  vi.spyOn(host, "setAccess").mockRejectedValueOnce(new Error("Offline"));
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(() => expect(button("Continue").disabled).toBe(false), loaded);
  });
  expect(preset("Ask first").checked).toBe(true);
  await act(async () => {
    await host.setAccess({ kind: "app", deviceId: main.deviceId, app: slack, rule: "refuse" });
  });
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(
      () => expect(container.textContent).toContain("This setting changed on another device"),
      loaded,
    );
  });
  expect(homeNext).not.toHaveBeenCalled();
  const after = (await host.getAccess()).devices.find((device) => device.main)!;
  expect(after.access).toBe(main.access);
  expect(after.apps!.set.find((row) => row.app.displayName === "Slack")).toMatchObject({
    rule: "refuse",
  });
});

it("stops when a change made on another device lands as Continue is pressed, and shows it", async () => {
  const { host } = await onHomeWithRules("granted");
  const main = (await host.getAccess()).devices.find((device) => device.main)!;
  const shown = (label: string) =>
    container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)?.value;
  const pick = async (label: string, value: string) => {
    const select = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    await act(async () => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  // Other apps is Off here, and Slack allowed on its own.
  await act(async () => {
    await host.setAccess({ kind: "apps", deviceId: main.deviceId, rule: "selected" });
    await host.setAccess({ kind: "app", deviceId: main.deviceId, app: slack, rule: "allow" });
    await vi.waitFor(() => expect(shown("Slack")).toBe("allow"), loaded);
  });
  // Slack Off now follows Other apps; it is no choice of its own.
  await pick("Slack", "refuse");
  // Other apps is allowed elsewhere just as setup reads what to save over.
  const read = host.getAccess.bind(host);
  const save = vi.spyOn(host, "setAccess");
  vi.spyOn(host, "getAccess").mockImplementationOnce(async (...args) => {
    await host.setAccess({ kind: "apps", deviceId: main.deviceId, rule: "allow" });
    return read(...args);
  });
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(
      () => expect(container.textContent).toContain("This setting changed on another device"),
      loaded,
    );
  });
  // Nothing of the person's saved, and Slack shows what it would be now.
  expect(save).toHaveBeenCalledTimes(1);
  expect(homeNext).not.toHaveBeenCalled();
  await act(async () => {
    await vi.waitFor(() => expect(shown("Slack")).toBe("allow"), loaded);
  });
  await pick("Slack", "refuse");
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(() => expect(homeNext).toHaveBeenCalledTimes(1), loaded);
  });
  // Other apps stays allowed as it was set elsewhere, and Slack is Off as chosen after.
  const apps = (await read()).devices.find((device) => device.main)!.apps!;
  expect(apps.own).toBe("allow");
  expect(apps.set.find((row) => row.app.displayName === "Slack")).toMatchObject({
    rule: "refuse",
  });
});

it("offers to turn on Computer Use after Continue while macOS keeps it off, and can be skipped", async () => {
  const { bridge } = await onHomeWithRules("denied");
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(() => expect(container.textContent).toContain("Allow Computer Use"), loaded);
  });
  expect(homeNext).not.toHaveBeenCalled();
  await act(async () => button("Back").click());
  expect(container.textContent).toContain("What can agents use on this computer?");
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(() => expect(container.textContent).toContain("Allow Computer Use"), loaded);
  });
  expect(bridge.turnOnPermissions).not.toHaveBeenCalled();
  await act(async () => button("Skip for now").click());
  expect(homeNext).toHaveBeenCalledTimes(1);
});

it("adds a plan's account with only the plan's own way in, under StrictMode as the app runs", async () => {
  strict = true;
  const addHarnessAccount = vi.fn();
  (shell as { addHarnessAccount: unknown }).addHarnessAccount = addHarnessAccount;
  shell.snapshot.environments = [
    mainEnvironment([driver("claude", "anthropic"), driver("antigravity", "google")]),
  ];
  await mount();
  // Gemini waits under More AI; the step leads with Claude Code and Codex.
  expect(container.textContent).not.toContain("Gemini");
  await act(async () => moreAi().click());
  await act(async () => button("Sign in").click());
  expect(addHarnessAccount).toHaveBeenCalledTimes(1);
  const added = addHarnessAccount.mock.calls[0]![0] as AddHarnessAccount;
  expect(added.request).toMatchObject({
    driverKind: "antigravity",
    sourceId: "google",
    stateKind: "isolated",
    type: "harness.create",
  });
  expect(
    added.selectMethod?.([
      { inputLabel: "Key", kind: "secret-input", label: "Key", methodId: "key" },
      { kind: "browser-code", label: "Google account", methodId: "google" },
    ]),
  ).toBe("google");
  // A plan is never a pasted key, so an account offering only keys has no way in here.
  expect(
    added.selectMethod?.([
      { inputLabel: "Key", kind: "secret-input", label: "Key", methodId: "key" },
    ]),
  ).toBeUndefined();
});

describe("Reaching this Mac from other devices", () => {
  const accountA = { issuer: "https://accounts.opensteer.test", subject: "acct_a" };
  const settle = async () => {
    for (let flush = 0; flush < 6; flush += 1) await act(async () => undefined);
  };

  // Desktop main's reconciler makes a signed-in Mac's Opensteer the account's and reachable
  // (apps/desktop/src/connections/main-computer.ts); Setup asks for none of it.
  it("never links this Mac or turns Remote access on itself, signed in or not", async () => {
    const { bridge } = desktopBridge();
    onThisMac(bridge, {
      account: { available: true, status: "signed-in", ...accountA },
      deployments: [],
      personalAccountLink: { status: "unlinked" },
    });
    atAiStep();
    await mount();
    await act(async () => {
      await vi.waitFor(
        () => expect(container.textContent).toContain("Which AI should your agents use?"),
        loaded,
      );
    });
    // Then long enough for anything Setup might start on its own to have started.
    await settle();
    expect(bridge.linkPersonal).not.toHaveBeenCalled();
    expect(bridge.signIn).not.toHaveBeenCalled();
    expect(
      shell.hostClient.dispatch.mock.calls.filter(
        ([command]) => (command as { type: string }).type === "personal.remoteAccess.request",
      ),
    ).toHaveLength(0);
  });
});

it("surfaces the onboarding telemetry toggle on the AI step, acknowledges notice on leave, and does not re-emit on re-entry", async () => {
  let telemetryState = {
    available: true,
    enabled: true,
    envDisabledBy: null as null,
    preferenceEnabled: true,
    noticeAcknowledged: false,
  };
  const telemetryListeners = new Set<(next: typeof telemetryState) => void>();
  const recorded: unknown[] = [];
  const setEnabled = vi.fn(async (enabled: boolean) => {
    telemetryState = {
      ...telemetryState,
      enabled,
      preferenceEnabled: enabled,
      noticeAcknowledged: true,
    };
    for (const listener of telemetryListeners) listener(telemetryState);
    return telemetryState;
  });
  const acknowledgeNotice = vi.fn(async () => {
    telemetryState = { ...telemetryState, noticeAcknowledged: true };
    for (const listener of telemetryListeners) listener(telemetryState);
    return telemetryState;
  });
  const { access, bridge } = desktopBridge();
  const bridgeWithTelemetry = {
    ...bridge,
    telemetry: {
      get: vi.fn(async () => telemetryState),
      setEnabled,
      acknowledgeNotice,
      onChanged: (listener: (next: typeof telemetryState) => void) => {
        telemetryListeners.add(listener);
        return () => telemetryListeners.delete(listener);
      },
      record: vi.fn(async (payload: unknown) => {
        recorded.push(payload);
      }),
    },
  };
  onThisMac(bridgeWithTelemetry, access);
  shell.placements = [placement({})];

  atAiStep();
  await mount();
  const privacySwitch = container.querySelector<HTMLInputElement>('input[role="switch"]');
  expect(privacySwitch).not.toBeNull();
  expect(privacySwitch?.checked).toBe(true);
  expect(container.textContent).toContain("Help improve Opensteer");

  await act(async () => {
    privacySwitch?.click();
  });
  expect(setEnabled).toHaveBeenCalledWith(false);
  expect(privacySwitch?.checked).toBe(false);

  await act(async () => button("Finish setup").click());
  // The last event waits on the permission read, which settles in as many turns as it takes.
  await act(async () => {
    await vi.waitFor(() => expect(recorded).toHaveLength(3), loaded);
  });
  expect(acknowledgeNotice).toHaveBeenCalled();
  expect(container.textContent).toContain("Task home");

  expect(recorded).toEqual([
    { name: "onboarding_step", properties: { step: "ai", action: "viewed" } },
    { name: "onboarding_step", properties: { step: "ai", action: "completed" } },
    {
      name: "onboarding_finished",
      properties: {
        aiReadyCountBucket: "1",
        permissionsGrantedCount: 0,
        phoneMode: "skipped",
        phonePaired: false,
      },
    },
  ]);

  // Re-opening Setup from the computer menu after finishing must not re-fire funnel events.
  recorded.length = 0;
  atAiStep();
  await mount();
  await act(async () => button("Finish setup").click());
  for (let flush = 0; flush < 3; flush += 1) await act(async () => undefined);
  expect(recorded).toEqual([]);
});

it("leaves the macOS step for what holds now when apps are turned off elsewhere", async () => {
  const { host } = await onHomeWithRules("denied");
  const main = (await host.getAccess()).devices.find((device) => device.main)!;
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(() => expect(container.textContent).toContain("Allow Computer Use"), loaded);
  });
  await act(async () => {
    await host.setAccess({ kind: "apps", deviceId: main.deviceId, rule: "refuse" });
  });
  await act(async () => {
    await vi.waitFor(
      () => expect(container.textContent).toContain("What can agents use on this computer?"),
      loaded,
    );
  });
  expect(container.textContent).not.toContain("Allow Computer Use");
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(() => expect(homeNext).toHaveBeenCalledTimes(1), loaded);
  });
  expect((await host.getAccess()).devices.find((device) => device.main)!.apps!.rule).toBe("refuse");
});

it("keeps what was chosen for this computer's plugins whichever preset is picked, and says so", async () => {
  const { host } = await onHomeWithRules("granted");
  const main = (await host.getAccess()).devices.find((device) => device.main)!;
  const own = async () =>
    (await host.getAccess()).plugins.flatMap((plugin) =>
      plugin.sources
        .filter(({ source }) => source.kind === "device" && source.deviceId === main.deviceId)
        .map(({ own, tools }) => ({ id: plugin.pluginId, own, tools })),
    );
  const before = await own();
  expect(before).toContainEqual(expect.objectContaining({ id: messagesPlugin, own: "refuse" }));
  expect(container.textContent).toContain(
    "What you chose for this computer’s plugins stays as it is. Change it in Plugins.",
  );
  for (const label of ["Ask first", "Full access"]) {
    homeNext.mockClear();
    await act(async () => preset(label).click());
    // The pick shows as chosen: what isn't on this screen doesn't turn it into Custom.
    expect(preset(label).checked).toBe(true);
    await act(async () => button("Continue").click());
    await act(async () => {
      await vi.waitFor(() => expect(homeNext).toHaveBeenCalledTimes(1), loaded);
    });
    expect(await own()).toEqual(before);
    expect(preset(label).checked).toBe(true);
  }
  expect((await host.getAccess()).devices.find((device) => device.main)).toMatchObject({
    access: "allow",
    apps: { own: null, set: [] },
  });
});

const turnOnOffered = () =>
  [...container.querySelectorAll("button")].some(
    (element) => element.textContent === "Turn on" && !element.disabled,
  );

it("asks macOS for nothing while it can't read what this computer allows", async () => {
  const { host } = await onHomeWithRules("denied");
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(() => expect(turnOnOffered()).toBe(true), loaded);
  });
  const reads = vi.spyOn(host, "getAccess").mockRejectedValue(new Error("No answer"));
  await act(async () => accessRead(host).refresh());
  await act(async () => {
    await vi.waitFor(() => expect(button("Try again")).toBeTruthy(), loaded);
  });
  expect(container.textContent).toContain("Allow Computer Use");
  expect(turnOnOffered()).toBe(false);
  // Nor while a retry hasn't answered yet.
  let fail = () => undefined as void;
  reads.mockImplementation(
    () => new Promise((_, reject) => (fail = () => reject(new Error("No answer")))),
  );
  await act(async () => button("Try again").click());
  expect(container.textContent).toContain("Allow Computer Use");
  expect(turnOnOffered()).toBe(false);
  await act(async () => fail());
  await act(async () => {
    await vi.waitFor(() => expect(button("Try again")).toBeTruthy(), loaded);
  });
  reads.mockRestore();
  await act(async () => button("Try again").click());
  await act(async () => {
    await vi.waitFor(() => expect(turnOnOffered()).toBe(true), loaded);
  });
});

it("offers no macOS permission once the Home stops listing this computer", async () => {
  const { host } = await onHomeWithRules("denied");
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(() => expect(container.textContent).toContain("Allow Computer Use"), loaded);
  });
  const view = await host.getAccess();
  vi.spyOn(host, "getAccess").mockResolvedValue({
    ...view,
    devices: view.devices.filter((device) => !device.main),
  });
  await act(async () => accessRead(host).refresh());
  await act(async () => {
    await vi.waitFor(() => expect(turnOnOffered()).toBe(false), loaded);
  });
  expect(container.textContent).toContain("What can agents use on this computer?");
});

it("asks macOS only if an app is allowed, whatever Other apps is", async () => {
  const { host } = await onHomeWithRules("denied");
  const main = (await host.getAccess()).devices.find((device) => device.main)!;
  // No app has a choice of its own, and every other one is Off: agents can use none.
  await act(async () => {
    await host.setAccess({ kind: "device", deviceId: main.deviceId, access: "allow", reset: true });
  });
  const other = container.querySelector<HTMLSelectElement>('select[aria-label="Other apps"]')!;
  await act(async () => {
    other.value = "refuse";
    other.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(() => expect(homeNext).toHaveBeenCalledTimes(1), loaded);
  });
  expect(container.textContent).not.toContain("Allow Computer Use");
  // One app allowed is enough to need it.
  await act(async () => {
    await host.setAccess({ kind: "app", deviceId: main.deviceId, app: slack, rule: "ask" });
  });
  await act(async () => button("Continue").click());
  await act(async () => {
    await vi.waitFor(() => expect(container.textContent).toContain("Allow Computer Use"), loaded);
  });
  expect(homeNext).toHaveBeenCalledTimes(1);
});
