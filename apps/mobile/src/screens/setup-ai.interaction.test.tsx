// @vitest-environment happy-dom

import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  beforeRemoveListeners: new Set<() => void>(),
  canGoBack: true,
  focused: true,
  goBack: vi.fn(),
  hostClient: null as HostClient | null,
  navigate: vi.fn(),
  signInCalls: [] as unknown[],
  createCalls: [] as unknown[],
}));

vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => state.focused,
  useNavigation: () => ({
    addListener: (event: string, listener: () => void) => {
      if (event === "beforeRemove") state.beforeRemoveListeners.add(listener);
      return () => state.beforeRemoveListeners.delete(listener);
    },
    canGoBack: () => state.canGoBack,
    goBack: state.goBack,
    navigate: state.navigate,
  }),
}));

vi.mock("react-native", () => ({
  ActivityIndicator: () => <span>loading</span>,
  Linking: { openURL: vi.fn(async () => undefined) },
  Platform: { OS: "ios", select: (input: { default?: unknown }) => input.default },
  Pressable: ({
    accessibilityRole,
    accessibilityState,
    children,
    onPress,
  }: {
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
    children?: ReactNode;
    onPress?: () => void;
  }) => (
    <button
      aria-checked={accessibilityState?.checked}
      onClick={onPress}
      role={accessibilityRole}
      type="button"
    >
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: <T,>(value: T) => value, hairlineWidth: 1 },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native-svg", () => ({ default: () => null, Path: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../tabs/viewer-open.js", () => ({ useShowTab: () => vi.fn() }));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
  useReadingColumn: () => ({}),
}));
vi.mock("../ui/primitives.js", () => {
  const button = ({
    disabled,
    label,
    onPress,
  }: {
    disabled?: boolean;
    label: string;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress} type="button">
      {label}
    </button>
  );
  return {
    AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    DisplayTitle: ({ children }: { children?: ReactNode }) => <h1>{children}</h1>,
    Notice: ({ detail, title }: { detail: string; title: string }) => (
      <p role="alert">
        {title}: {detail}
      </p>
    ),
    PrimaryButton: button,
    RowGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    SecondaryButton: button,
  };
});
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => <div>gate</div>,
  useAttachedHost: () => state.hostClient,
}));
vi.mock("./use-account-sign-in.js", () => ({
  placementSignIn: (placement: {
    environmentId: string;
    harnessInstanceId: string;
    engineName: string;
    whereLabel: string;
  }) => ({
    environmentId: placement.environmentId,
    harnessInstanceId: placement.harnessInstanceId,
    title: `Sign in to ${placement.engineName}`,
    whereLabel: placement.whereLabel,
  }),
  useAccountSignIn: () => ({
    addAccount: vi.fn(),
    createAccount: (input: unknown) => state.createCalls.push(input),
    sheet: null,
    signIn: (input: unknown) => state.signInCalls.push(input),
  }),
}));

const { SetupAiScreen, resetDismissedAiSetup, useAiSetup } = await import("./setup-ai.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
let container: HTMLDivElement;

function makeHostClient(snapshot: Partial<HostSnapshot>) {
  const listeners = new Set<() => void>();
  const current = {
    connection: "connected",
    deploymentId: "dep_mobile_1",
    environments: [],
    executionPreferences: { accessMode: "approval-required", history: [] },
    harnesses: [],
    machines: [],
    ...snapshot,
  } as unknown as HostSnapshot;
  const client = {
    dispatch: vi.fn(async () => ({ install: { status: "installing" }, type: "harness.install" })),
    getSnapshot: () => current,
    refresh: vi.fn(async () => undefined),
    rememberExecution: vi.fn(async () => undefined),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return client as unknown as HostClient & {
    dispatch: ReturnType<typeof vi.fn>;
    refresh: ReturnType<typeof vi.fn>;
    rememberExecution: ReturnType<typeof vi.fn>;
  };
}

function mainEnvironment(
  drivers: unknown[],
  catalogs: unknown[] = [],
): HostSnapshot["environments"][number] {
  return {
    can: { executeTasks: true },
    connected: true,
    harnessAuthenticationAllowed: true,
    harnessCatalogs: catalogs,
    harnessDrivers: drivers,
    id: "env_main",
    kind: "main",
    name: "Cloud Computer",
    runnerId: "rnr_cloud",
  } as unknown as HostSnapshot["environments"][number];
}

function runnableDriver(driverKind: string, sourceId: string) {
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

beforeEach(() => {
  resetDismissedAiSetup();
  state.beforeRemoveListeners.clear();
  state.canGoBack = true;
  state.focused = true;
  state.goBack.mockReset();
  state.navigate.mockReset();
  state.signInCalls.length = 0;
  state.createCalls.length = 0;
  state.hostClient = null;
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  vi.clearAllMocks();
});

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (!found) throw new Error(`No button named ${label}: ${container.textContent ?? ""}`);
  return found;
}

describe("SetupAiScreen (mobile)", () => {
  it("lists ready plans, signs in to ChatGPT with device code on mobile, and installs missing CLIs in place", async () => {
    const client = makeHostClient({
      environments: [
        mainEnvironment(
          [
            runnableDriver("codex", "openai"),
            {
              driverKind: "claude",
              install: {
                manualCommand: "curl -fsSL https://claude.ai/install.sh | bash",
                status: "available",
              },
              readiness: "unavailable",
              reason: "Claude Code not installed",
            },
          ],
          [
            {
              connections: [],
              harnessInstanceId: "hin_codex",
              models: [],
              setupMethods: [
                {
                  kind: "browser-code",
                  label: "ChatGPT in browser",
                  methodId: "codex-subscription-browser",
                },
                {
                  kind: "device-code",
                  label: "ChatGPT device code",
                  methodId: "codex-subscription",
                },
              ],
              status: "authentication-required",
            },
          ],
        ),
      ],
      harnesses: [
        {
          driverKind: "codex",
          enabled: true,
          environmentId: "env_main",
          id: "hin_codex",
          isDefault: true,
          name: "Codex",
          sourceId: "openai",
          stateKind: "isolated",
        },
      ] as never,
    });
    state.hostClient = client;

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const route = {
      key: "setup-ai",
      name: "SetupAi",
      params: { deploymentId: "dep_mobile_1" },
    } as never;
    await act(async () => root?.render(<SetupAiScreen route={route} />));

    expect(container.textContent).toContain("Your AI");
    expect(container.textContent).toContain("ChatGPT");
    expect(container.textContent).toContain("Claude");
    expect(button("Continue").disabled).toBe(true);

    // Tapping Sign in on ChatGPT chooses device-code (phone-first) rather than browser loopback.
    await act(async () => button("Sign in").click());
    expect(state.signInCalls).toHaveLength(1);
    const call = state.signInCalls[0] as {
      harnessInstanceId: string;
      selectMethod?: (methods: unknown[]) => string | undefined;
    };
    expect(call.harnessInstanceId).toBe("hin_codex");
    expect(call.selectMethod?.([])).toBe("codex-subscription");

    // Tapping Install dispatches harness.install directly on the Home.
    await act(async () => button("Install").click());
    expect(client.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        driverKind: "claude",
        environmentId: "env_main",
        type: "harness.install",
      }),
    );
    expect(client.refresh).toHaveBeenCalledOnce();
  });

  it("remembers the selected ready AI on Continue and closes the modal", async () => {
    const client = makeHostClient({
      environments: [
        mainEnvironment(
          [runnableDriver("claude", "anthropic")],
          [
            {
              connections: [],
              harnessInstanceId: "hin_claude",
              models: [
                {
                  displayName: "Claude Sonnet",
                  isDefault: true,
                  modelId: "claude-sonnet",
                  options: [],
                  providerId: "anthropic",
                },
              ],
              setupMethods: [],
              status: "ready",
            },
          ],
        ),
      ],
      harnesses: [
        {
          driverKind: "claude",
          enabled: true,
          environmentId: "env_main",
          id: "hin_claude",
          isDefault: true,
          name: "Claude Code",
          sourceId: "anthropic",
          stateKind: "ambient",
        },
      ] as never,
    });
    state.hostClient = client;

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const route = {
      key: "setup-ai",
      name: "SetupAi",
      params: { deploymentId: "dep_mobile_1" },
    } as never;
    await act(async () => root?.render(<SetupAiScreen route={route} />));

    expect(button("Continue").disabled).toBe(false);
    await act(async () => button("Continue").click());
    expect(client.rememberExecution).toHaveBeenCalledWith({
      selection: expect.objectContaining({
        environmentId: "env_main",
        harnessInstanceId: "hin_claude",
      }),
    });
    expect(state.goBack).toHaveBeenCalledOnce();
  });
});

describe("useAiSetup", () => {
  function Probe({ client }: { readonly client: HostClient | null }) {
    const due = useAiSetup(client, "dep_mobile_1");
    return <span>{due ? "due" : "not-due"}</span>;
  }

  it("explains where to check startup on a sleeping Cloud Computer, without requesting a sign-in", async () => {
    const main = mainEnvironment([runnableDriver("codex", "openai")]);
    const client = makeHostClient({
      environments: [{ ...main, managedWorkspace: true, connected: false, status: "disconnected" }],
      harnesses: [],
    });
    state.hostClient = client;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const route = {
      key: "setup-ai",
      name: "SetupAi",
      params: { deploymentId: "dep_mobile_1" },
    } as never;
    await act(async () =>
      root?.render(
        <>
          <Probe client={client} />
          <SetupAiScreen route={route} />
        </>,
      ),
    );
    expect(state.navigate).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Sign in once on your Cloud Computer");
    expect(container.textContent).toContain("Settings → Account → Cloud Computer");
  });

  it("navigates to SetupAi when a Home has zero ready AI and actionable plans", async () => {
    const client = makeHostClient({
      environments: [mainEnvironment([runnableDriver("codex", "openai")])],
      harnesses: [],
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<Probe client={client} />));

    expect(container.textContent).toBe("due");
    expect(state.navigate).toHaveBeenCalledWith("SetupAi", { deploymentId: "dep_mobile_1" });
  });

  it("stops being due once SetupAiScreen is dismissed via header close / swipe / back (beforeRemove)", async () => {
    const client = makeHostClient({
      environments: [mainEnvironment([runnableDriver("codex", "openai")])],
      harnesses: [],
    });
    state.hostClient = client;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const route = {
      key: "setup-ai",
      name: "SetupAi",
      params: { deploymentId: "dep_mobile_1" },
    } as never;
    await act(async () =>
      root?.render(
        <>
          <Probe client={client} />
          <SetupAiScreen route={route} />
        </>,
      ),
    );
    expect(container.textContent).toContain("due");
    expect(state.beforeRemoveListeners.size).toBe(1);

    await act(async () => {
      for (const listener of state.beforeRemoveListeners) listener();
    });
    expect(container.textContent).toContain("not-due");
  });

  it("does not interrupt when the Home already has a ready AI", async () => {
    const client = makeHostClient({
      environments: [
        mainEnvironment(
          [runnableDriver("claude", "anthropic")],
          [
            {
              connections: [],
              harnessInstanceId: "hin_claude",
              models: [
                {
                  displayName: "Claude Sonnet",
                  isDefault: true,
                  modelId: "claude-sonnet",
                  options: [],
                  providerId: "anthropic",
                },
              ],
              setupMethods: [],
              status: "ready",
            },
          ],
        ),
      ],
      harnesses: [
        {
          driverKind: "claude",
          enabled: true,
          environmentId: "env_main",
          id: "hin_claude",
          isDefault: true,
          name: "Claude Code",
          sourceId: "anthropic",
          stateKind: "ambient",
        },
      ] as never,
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<Probe client={client} />));

    expect(container.textContent).toBe("not-due");
    expect(state.navigate).not.toHaveBeenCalled();
  });
});
