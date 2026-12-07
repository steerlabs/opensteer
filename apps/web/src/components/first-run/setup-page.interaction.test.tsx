// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadPlacementOption } from "@opensteer/client/host";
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
  refreshHarnessCatalog: vi.fn(async () => undefined),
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
        onNext={() => undefined}
        progress={{ count: 1, index: 0 }}
      />
    ) : (
      <SetupPage />
    );
  const tree = (
    <MemoryRouter initialEntries={["/get-started"]}>
      <Routes>
        <Route element={entry} path="/get-started" />
        <Route element={<p>Task home</p>} path="/" />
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

function radio(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('[role="radio"]')].find((element) =>
    element.textContent?.includes(label),
  );
  if (!found) throw new Error(`No choice named ${label}`);
  return found as HTMLButtonElement;
}

function desktopBridge(overrides: Record<string, unknown> = {}) {
  const access = {
    account: { available: true, status: "signed-in" },
    deployments: [],
    personalAccountLink: { status: "linked" },
  };
  return {
    access,
    bridge: {
      computerUsePermissionsGet: vi.fn(async () => ({
        accessibility: "denied",
        screenRecording: "denied",
      })),
      getDeploymentAccessSnapshot: vi.fn(async () => access),
      linkPersonal: vi.fn(async () => undefined),
      onDeploymentAccessSnapshotChanged: vi.fn((listener: (snapshot: unknown) => void) => {
        state.accessListeners.add(listener);
        return () => state.accessListeners.delete(listener);
      }),
      onPasswordsStatusChanged: vi.fn(() => () => undefined),
      openComputerUsePermissionsPanel: vi.fn(async () => ({ opened: true })),
      openExternalUrl: vi.fn(async () => ({ opened: true })),
      openNotificationSettings: vi.fn(async () => undefined),
      passwordsOpen: vi.fn(async () => undefined),
      passwordsStatus: vi.fn(async () => ({ availability: "unsupported", reason: "platform" })),
      recheckLocalEngines: vi.fn(async () => undefined),
      signIn: vi.fn(async () => undefined),
      tailscaleShare: vi.fn(),
      tailscaleStatus: vi.fn(async () => ({ state: "not-installed" })),
      testNotification: vi.fn(async () => ({ outcome: "sent" })),
      checkFullDiskAccess: vi.fn(async () => ({ granted: false })),
      unlinkPersonal: vi.fn(),
      ...overrides,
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

it("starts the first task on the ready AI, named for the plan, with one press", async () => {
  await mount();
  expect(container.textContent).toContain("Claude");
  expect(container.textContent).toContain("Signed in");
  expect(radio("Claude").getAttribute("aria-checked")).toBe("true");
  // Off the computer the app runs on, the AI is the only step.
  expect(container.textContent).not.toContain("Connect your phone");
  await act(async () => button("Continue").click());
  expect(shell.hostClient.rememberExecution).toHaveBeenCalledWith({
    selection: {
      environmentId: "env_main",
      harnessInstanceId: "hin_claude",
      modelSelection: expect.objectContaining({ modelId: "model", providerId: "anthropic" }),
    },
  });
  expect(container.textContent).toContain("Task home");
});

it("lets the person pick another ready AI", async () => {
  shell.placements = [placement({}), codex()];
  shell.snapshot.environments = [
    mainEnvironment([driver("claude", "anthropic"), driver("codex", "openai")]),
  ];
  await mount();
  await act(async () => radio("ChatGPT").click());
  expect(radio("ChatGPT").getAttribute("aria-checked")).toBe("true");
  await act(async () => button("Continue").click());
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
  await act(async () => button("Sign in").click());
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
  shell.placements = [codex()];
  shell.snapshot.environments = [
    mainEnvironment([
      driver("codex", "openai"),
      { driverKind: "claude", readiness: "unavailable", reason: "not installed" },
    ]),
  ];
  await mount();
  expect(container.textContent).toContain("Not on this computer");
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
  await act(async () => button("Sign in").click());
  expect(shell.openHarnessAuthentication).toHaveBeenLastCalledWith(
    expect.objectContaining({ harnessInstanceId: "hin_codex" }),
    { methodId: "codex-subscription" },
  );

  // Local Mac / Desktop -> 1-click browser OAuth
  const { access, bridge } = desktopBridge();
  onThisMac(bridge, access);
  await render();
  await act(async () => button("Sign in").click());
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
  expect(button("Continue").disabled).toBe(true);
});

it("keeps the step open with the reason when the choice cannot be saved", async () => {
  shell.hostClient.rememberExecution.mockRejectedValueOnce(new Error("Opensteer is offline."));
  await mount();
  await act(async () => button("Continue").click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "Couldn't confirm this was saved.",
  );
  expect(button("Continue").disabled).toBe(false);
});

it("goes straight from Your AI into Home on a Mac without up-front permissions or phone steps", async () => {
  const { access, bridge } = desktopBridge();
  onThisMac(bridge, access);
  const key = `opensteer.setup.v1:${shell.snapshot.deploymentId}`;
  await mount();
  expect(container.textContent).toContain("Using Claude");
  expect(localStorage.getItem(key)).toBe("ai");

  // Continuing on Your AI finishes onboarding directly into Home.
  await act(async () => button("Continue").click());
  expect(container.textContent).toContain("Task home");
  expect(container.textContent).not.toContain("Let macOS allow it");
  expect(container.textContent).not.toContain("Connect your phone");
  expect(localStorage.getItem(key)).toBeNull();
});

it("shows Home only what it can change, and asks macOS once notifications stay on", async () => {
  const { access, bridge } = desktopBridge({
    computerUsePermissionsGet: vi.fn(async () => ({
      accessibility: "granted",
      screenRecording: "granted",
    })),
  });
  onThisMac(bridge, access);
  localStorage.setItem(`opensteer.setup.v1:${shell.snapshot.deploymentId}`, "permissions");
  await mount();
  expect(container.textContent).not.toContain("Files and commands");
  expect(container.textContent).not.toContain("Saved passwords");
  await act(async () => button("Continue").click());
  expect(bridge.testNotification).toHaveBeenCalledTimes(1);
  // The helper's grants are read, so a Mac that has them says so.
  expect(container.textContent).toContain("Allowed");
});

it("adds a plan's account with only the plan's own way in, under StrictMode as the app runs", async () => {
  strict = true;
  const addHarnessAccount = vi.fn();
  (shell as { addHarnessAccount: unknown }).addHarnessAccount = addHarnessAccount;
  shell.snapshot.environments = [
    mainEnvironment([driver("claude", "anthropic"), driver("antigravity", "google")]),
  ];
  await mount();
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
    await mount();
    await settle();
    expect(container.textContent).toContain("Your AI");
    expect(bridge.linkPersonal).not.toHaveBeenCalled();
    expect(bridge.signIn).not.toHaveBeenCalled();
    expect(
      shell.hostClient.dispatch.mock.calls.filter(
        ([command]) => (command as { type: string }).type === "personal.remoteAccess.request",
      ),
    ).toHaveLength(0);
  });
});

describe("Connect your Chrome, on Your agent on this Mac", () => {
  const chromeCalls = () => [
    ...shell.hostClient.rpc["browser.sources.get"].mock.calls,
    ...shell.hostClient.dispatch.mock.calls.filter(
      ([command]) => (command as { type: string }).type === "browser.source.pair",
    ),
  ];

  it("is one optional row that opens Add a device's Chrome panel only when pressed", async () => {
    const { access, bridge } = desktopBridge();
    onThisMac(bridge, access);
    localStorage.setItem(`opensteer.setup.v1:${shell.snapshot.deploymentId}`, "permissions");
    shell.hostClient.rpc["browser.sources.get"].mockResolvedValue({
      data: { sources: [], sites: [] },
      ok: true,
    });
    await mount();
    expect(container.textContent).toContain("Your agent on this Mac");
    expect(container.textContent).toContain("Connect your Chrome");
    expect(container.textContent).toContain("Use sign-ins from the Chrome you already use.");
    expect(document.querySelector('[data-testid="add-chrome"]')).toBeNull();
    expect(chromeCalls()).toEqual([]);
    await act(async () => button("Connect").click());
    expect(document.querySelector('[role="dialog"] [data-testid="add-chrome"]')).not.toBeNull();
    await act(async () => button("Done").click());
    expect(document.querySelector('[data-testid="add-chrome"]')).toBeNull();
  });

  it("lets the step finish without Chrome, calling nothing for it", async () => {
    const { access, bridge } = desktopBridge();
    onThisMac(bridge, access);
    localStorage.setItem(`opensteer.setup.v1:${shell.snapshot.deploymentId}`, "permissions");
    shell.hostClient.dispatch.mockResolvedValue({});
    await mount();
    await act(async () => button("Continue").click());
    for (let flush = 0; flush < 3; flush += 1) await act(async () => undefined);
    expect(container.textContent).not.toContain("Connect your Chrome");
    expect(chromeCalls()).toEqual([]);
  });
});

it("surfaces the onboarding telemetry toggle on Step 1, acknowledges notice on leave, and does not re-emit on re-entry", async () => {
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

  await act(async () => button("Continue").click());
  for (let flush = 0; flush < 3; flush += 1) await act(async () => undefined);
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
  await mount();
  await act(async () => button("Continue").click());
  for (let flush = 0; flush < 3; flush += 1) await act(async () => undefined);
  expect(recorded).toEqual([]);
});
