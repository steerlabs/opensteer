// @vitest-environment happy-dom

import { MockPersonalHost } from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
import { HttpHostClient, type HostClient, type HostSnapshot } from "@opensteer/client/host";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  beforeRemoveListeners: new Set<(event: { data: { action: { type: string } } }) => void>(),
  canGoBack: true,
  focused: true,
  signingIn: false,
  signedIn: () => {},
  goBack: vi.fn(),
  hostClient: null as HostClient | null,
  navigate: vi.fn(),
  signInCalls: [] as unknown[],
  createCalls: [] as unknown[],
}));

vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => state.focused,
  useNavigation: () => ({
    addListener: (
      event: string,
      listener: (event: { data: { action: { type: string } } }) => void,
    ) => {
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
  useAccountSignIn: (
    _client: HostClient,
    report: (outcome: { kind: "done"; message: string }) => void,
  ) => {
    state.signedIn = () => report({ kind: "done", message: "Account added" });
    return {
      addAccount: vi.fn(),
      createAccount: (input: unknown) => state.createCalls.push(input),
      sheet: state.signingIn ? <div>Signing in</div> : null,
      signIn: (input: unknown) => state.signInCalls.push(input),
    };
  },
}));

const { SetupAiScreen, useAiSetup } = await import("./setup-ai.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
let container: HTMLDivElement;

function makeHostClient(snapshot: Partial<HostSnapshot>) {
  const listeners = new Set<() => void>();
  let current = {
    personalSettings: { aiSetup: "due" },
    connection: "connected",
    deploymentId: "dep_mobile_1",
    environments: [],
    executionPreferences: { accessMode: "approval-required", history: [] },
    harnesses: [],
    loadedResources: ["settings", "environment", "harness", "harness-catalog"],
    machines: [],
    ...snapshot,
  } as unknown as HostSnapshot;
  const connection = {
    scope: {
      authorityKey: "home",
      deploymentId: "dep_mobile_1",
      loginId: "login",
      viewerId: "ada",
    },
  };
  const client = {
    connection: { getSnapshot: () => connection, subscribe: () => () => undefined },
    dispatch: vi.fn(async () => ({ install: { status: "installing" }, type: "harness.install" })),
    getSnapshot: () => current,
    finishAiSetup: vi.fn(async () => {
      current = { ...current, personalSettings: { ...current.personalSettings!, aiSetup: "done" } };
      for (const listener of listeners) listener();
    }),
    refresh: vi.fn(async () => undefined),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return client as unknown as HostClient & {
    dispatch: ReturnType<typeof vi.fn>;
    refresh: ReturnType<typeof vi.fn>;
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
  state.signingIn = false;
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
  it("lists plans, signs in to ChatGPT with device code on mobile, and installs missing CLIs in place", async () => {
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

    expect(container.textContent).toContain("Which AI do you already pay for?");
    expect(container.textContent).toContain("ChatGPT");
    expect(container.textContent).toContain("Claude");
    expect(container.textContent).not.toContain("Continue");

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

  it("offers no sign-in while accounts are still being read", async () => {
    // An account not read yet would look like a missing one, and signing in would add a second.
    state.hostClient = makeHostClient({
      environments: [mainEnvironment([runnableDriver("codex", "openai")])],
      loadedResources: ["settings", "environment"],
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const route = {
      key: "setup-ai",
      name: "SetupAi",
      params: { deploymentId: "dep_mobile_1" },
    } as never;
    await act(async () => root?.render(<SetupAiScreen route={route} />));
    expect(container.textContent).toContain("Checking AI on");
    expect(container.textContent).not.toContain("Sign in to ChatGPT");
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });

  it("keeps the other plans behind one row that names them", async () => {
    state.hostClient = makeHostClient({
      environments: [
        mainEnvironment([runnableDriver("codex", "openai"), runnableDriver("cursor", "cursor")]),
      ],
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const route = {
      key: "setup-ai",
      name: "SetupAi",
      params: { deploymentId: "dep_mobile_1" },
    } as never;
    await act(async () => root?.render(<SetupAiScreen route={route} />));
    const signIns = () =>
      [...container.querySelectorAll("button")].filter(
        ({ textContent }) => textContent === "Sign in",
      );
    expect(signIns()).toHaveLength(1);
    await act(async () => button("Another AICursor").click());
    expect(signIns()).toHaveLength(2);
    expect(container.textContent).not.toContain("Another AI");
  });

  it("keeps Add an AI open with the notice after the last plan signs in", async () => {
    const driver = runnableDriver("codex", "openai");
    const client = (ready: boolean) =>
      makeHostClient({
        personalSettings: { aiSetup: "done" } as HostSnapshot["personalSettings"],
        environments: [
          mainEnvironment(
            [driver],
            [
              {
                harnessInstanceId: "hin_codex",
                connections: [],
                status: ready ? "ready" : "authentication-required",
                models: ready
                  ? [
                      {
                        modelId: "gpt",
                        displayName: "GPT",
                        isDefault: true,
                        providerId: "openai",
                        options: [],
                      },
                    ]
                  : [],
                setupMethods: [{ kind: "device-code", methodId: "device-code", label: "Sign in" }],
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
            name: "Codex",
            sourceId: "openai",
            stateKind: "isolated",
          },
        ] as never,
      });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const draw = () =>
      root?.render(
        <SetupAiScreen
          route={
            {
              key: "add",
              name: "SetupAi",
              params: { deploymentId: "dep_mobile_1", add: true },
            } as never
          }
        />,
      );
    state.hostClient = client(false);
    await act(async () => draw());
    expect(container.textContent).toContain("ChatGPT");
    await act(async () => button("Sign in").click());
    await act(async () => {
      state.hostClient = client(true);
      state.signedIn();
      draw();
    });
    expect(container.textContent).toContain("Account added");
    expect(container.textContent).not.toContain("ChatGPT");
    expect(container.textContent).toContain("Settings → AI");
    expect(state.goBack).not.toHaveBeenCalled();
    expect(state.beforeRemoveListeners.size).toBe(0);
  });

  it("says that a sleeping Cloud Computer sleeps, and offers to wake it", async () => {
    state.hostClient = makeHostClient({
      environments: [
        {
          ...mainEnvironment([]),
          can: { executeTasks: true, wakeWorkspace: true },
          connected: false,
          managedWorkspace: true,
        },
      ] as never,
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <SetupAiScreen
          route={
            { key: "setup", name: "SetupAi", params: { deploymentId: "dep_mobile_1" } } as never
          }
        />,
      ),
    );
    expect(container.textContent).toContain("Your Cloud Computer is asleep.");
    expect(container.textContent).not.toContain("offline");
    expect(button("Wake computer").disabled).toBe(false);
  });

  it("waits for the open sign-in step before closing, and stays open in Settings", async () => {
    const client = makeHostClient({});
    state.hostClient = client;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const draw = (add = false) =>
      act(async () =>
        root?.render(
          <SetupAiScreen
            route={
              {
                key: "setup",
                name: "SetupAi",
                params: { deploymentId: "dep_mobile_1", add },
              } as never
            }
          />,
        ),
      );
    state.signingIn = true;
    await draw();
    await act(async () => client.finishAiSetup());
    expect(state.goBack).not.toHaveBeenCalled();
    state.signingIn = false;
    await draw();
    expect(state.goBack).toHaveBeenCalledOnce();
    await draw(true);
    expect(state.goBack).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("Which AI");
  });
});

describe("useAiSetup", () => {
  function Probe({ client }: { readonly client: HostClient | null }) {
    const due = useAiSetup(client, "dep_mobile_1");
    return <span>{due ? "due" : "not-due"}</span>;
  }

  const lists = ["environment", "harness", "harness-catalog"] as const;
  const orders = lists.flatMap((first) =>
    lists
      .filter((second) => second !== first)
      .flatMap((second) => {
        const last = lists.find((kind) => kind !== first && kind !== second)!;
        return [
          { order: ["settings", first, second, last] },
          { order: [first, second, last, "settings"] },
        ];
      }),
  );

  function phoneHost(order: string[], setup: "due" | "done" | "older" = "done") {
    const dispatch = vi.fn();
    const host = new MockPersonalHost();
    const deploymentId = createId("deployment");
    const gates = new Map(order.map((kind) => [kind, Promise.withResolvers<void>()]));
    const change: { epoch?: string; sessionId?: string } = {};
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      capabilities: setup === "older" ? [] : ["ai-setup-v1"],
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith("/commands.dispatch")) {
          dispatch();
          throw new Error("Offline");
        }
        if (!url.pathname.endsWith("/resources.detail.get")) return host.fetch(input, init);
        const { kind } = JSON.parse(url.searchParams.get("input")!);
        await gates.get(kind)?.promise;
        const response = await host.fetch(input, init);
        if (setup === "done" || kind !== "settings") return response;
        const body = await response.json();
        if (setup === "older") delete body.data.data.settings.aiSetup;
        else body.data.data.settings.aiSetup = "due";
        return Response.json(body);
      },
      webSocketFactory: () => {
        const socket = host.connect();
        const deliver = socket.deliver.bind(socket);
        socket.deliver = (frame) => {
          if (
            frame.type === "host.snapshot" &&
            "subscriptionId" in frame &&
            frame.subscriptionId === "shell"
          ) {
            const snapshot = frame.snapshot as { session: object };
            return deliver({
              ...frame,
              snapshot: {
                ...snapshot,
                deploymentId,
                ...(change.epoch ? { epoch: change.epoch } : {}),
                ...(change.sessionId
                  ? { session: { ...snapshot.session, sessionId: change.sessionId } }
                  : {}),
              },
            } as typeof frame);
          }
          deliver(frame);
        };
        return socket;
      },
    });
    return { client, host, change, gates, dispatch };
  }

  it.each(orders)("never opens on a completed Home with $order", async ({ order }) => {
    const { client, host, change: identity, gates } = phoneHost(order);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    try {
      await act(async () => {
        root?.render(<Probe client={client} />);
        await client.load();
      });
      const watch = () => {
        const s = client.getSnapshot();
        void s.environments;
        void s.harnesses;
        void s.personalSettings;
      };
      watch();
      for (const kind of order) {
        gates.get(kind)!.resolve();
        await act(async () =>
          vi.waitFor(() => expect(client.getSnapshot().loadedResources).toContain(kind), {
            interval: 5,
            timeout: 3000,
          }),
        );
        expect(state.navigate).not.toHaveBeenCalled();
      }
      expect(client.getSnapshot().personalSettings?.aiSetup).toBe("done");
      expect(
        client.getSnapshot().environments.some((env) => env.kind === "main" && env.connected),
      ).toBe(true);
      await act(async () => {
        for (const socket of host.sockets) socket.close();
        await client.refresh({ retryConnection: true });
      });
      for (const change of ["epoch", "session"]) {
        if (change === "epoch") identity.epoch = crypto.randomUUID();
        else identity.sessionId = createId("authSession");
        await act(async () => {
          host.repairShell();
          watch();
          await vi.waitFor(
            () => {
              if (identity.sessionId)
                expect(client.getSnapshot().sessionId).toBe(identity.sessionId);
              expect(client.getSnapshot().personalSettings?.aiSetup).toBe("done");
            },
            { interval: 5, timeout: 3000 },
          );
        });
        expect(state.navigate).not.toHaveBeenCalled();
      }
    } finally {
      client.dispose();
      host.dispose();
    }
  });

  it("lets notifications through on an older Home and finishes locally without sending a command", async () => {
    const { client, host, dispatch } = phoneHost([], "older");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    try {
      await client.load();
      await act(async () => root?.render(<Probe client={client} />));
      await act(async () => {
        await vi.waitFor(() => expect(client.getSnapshot().personalSettings).not.toBeNull());
      });
      expect(client.getSnapshot().personalSettings?.aiSetup).toBeUndefined();
      expect(container.textContent).toBe("not-due");
      await act(async () => {
        await client.finishAiSetup();
        for (const socket of host.sockets) socket.close();
        await client.refresh({ retryConnection: true });
        await client.refresh({ resources: ["settings"] });
      });
      expect(container.textContent).toBe("not-due");
      expect(state.navigate).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      client.dispose();
      host.dispose();
    }
  });

  it("opens once on due, then stays closed after Skip even when its send fails", async () => {
    const { client, host } = phoneHost([], "due");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    try {
      await client.load();
      await act(async () => {
        root?.render(<Probe client={client} />);
      });
      await act(async () => {
        await vi.waitFor(() => expect(client.getSnapshot().environments.length).toBeGreaterThan(0));
        await vi.waitFor(() => expect(client.getSnapshot().personalSettings?.aiSetup).toBe("due"));
      });
      expect(state.navigate).toHaveBeenCalledOnce();
      await act(async () => {
        await expect(client.finishAiSetup()).rejects.toThrow();
      });
      await act(async () => {
        for (const socket of host.sockets) socket.close();
        await client.refresh({ retryConnection: true });
        await client.refresh({ resources: ["settings"] });
      });
      expect(client.getSnapshot().personalSettings?.aiSetup).toBe("done");
      expect(state.navigate).toHaveBeenCalledOnce();
    } finally {
      client.dispose();
      host.dispose();
    }
  });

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

  it("opens once when the Home says setup is due and its main computer is connected", async () => {
    const client = makeHostClient({
      environments: [mainEnvironment([runnableDriver("codex", "openai")])],
      harnesses: [],
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<Probe client={client} />));

    expect(container.textContent).toBe("due");
    expect(state.navigate).toHaveBeenCalledOnce();
    expect(state.navigate).toHaveBeenCalledWith("SetupAi", { deploymentId: "dep_mobile_1" });
  });

  it.each([
    ["GO_BACK", true],
    ["POP", true],
    // A notification or link replaced the screens: the person has not answered.
    ["RESET", false],
  ])("on %s, finishing setup is %s", async (type, finishes) => {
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
      for (const listener of state.beforeRemoveListeners) listener({ data: { action: { type } } });
    });
    expect(container.textContent?.startsWith("not-due")).toBe(finishes);
    expect(client.finishAiSetup).toHaveBeenCalledTimes(finishes ? 1 : 0);
    // It is already on its way out: going back again would close the screen under it.
    expect(state.goBack).not.toHaveBeenCalled();
    expect(state.navigate).toHaveBeenCalledOnce();
  });

  // Not read yet holds what comes after setup. A Home that never says is not waited for.
  it.each([
    [null, "due"],
    [{ aiSetup: "done" }, "not-due"],
    [{}, "not-due"],
  ])(
    "stays closed for %j even when only environments have arrived, and holds the rest: %s",
    async (personalSettings, holds) => {
      const client = makeHostClient({
        personalSettings: personalSettings as HostSnapshot["personalSettings"],
        environments: [mainEnvironment([runnableDriver("codex", "openai")])],
      });
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
      await act(async () => root?.render(<Probe client={client} />));
      expect(state.navigate).not.toHaveBeenCalled();
      expect(container.textContent).toBe(holds);
    },
  );
});
