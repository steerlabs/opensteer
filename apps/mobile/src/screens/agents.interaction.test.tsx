// @vitest-environment happy-dom

import { MockHostClient, mockAgentWorkAgents, mockConnectedAgents } from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
import type { AgentConnectionConsent } from "@opensteer/protocol";
import { act, type ComponentProps, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectAgentSheet } from "./external-agent-setup-sheet.js";
import { SheetChromeContext } from "../ui/sheet-chrome-context.js";
import { WorkspaceItems, WorkspaceRoute, type WorkspaceList } from "../voice/workspace-items.js";

const state = vi.hoisted(() => ({
  host: null as unknown,
  goBack: vi.fn(),
  dispatch: vi.fn(),
  sheet: null as ComponentProps<typeof ConnectAgentSheet> | null,
}));

vi.mock("expo-file-system", () => ({
  File: class {
    exists = false;
  },
  Paths: { cache: "cache" },
}));
vi.mock("react-native", () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: "ios", select: (options: { ios?: unknown }) => options.ios },
  Pressable: (props: {
    accessibilityHint?: string;
    accessibilityLabel?: string;
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    disabled?: boolean;
    onPress?: () => void;
    ref?: Ref<HTMLButtonElement>;
    testID?: string;
  }) => (
    <button
      aria-description={props.accessibilityHint}
      aria-label={props.accessibilityLabel}
      data-testid={props.testID}
      disabled={props.disabled}
      onClick={props.onPress}
      ref={props.ref}
    >
      {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
    </button>
  ),
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  ScrollView: (props: { children?: ReactNode; testID?: string; ref?: Ref<HTMLElement> }) => (
    <main data-testid={props.testID} ref={props.ref}>
      {props.children}
    </main>
  ),
  View: (props: { children?: ReactNode; testID?: string; ref?: Ref<HTMLDivElement> }) => (
    <div data-testid={props.testID} ref={props.ref}>
      {props.children}
    </div>
  ),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    push: (name: string, params: object) => ({ type: "PUSH", payload: { name, params } }),
  },
  useNavigation: () => ({
    dispatch: state.dispatch,
    goBack: state.goBack,
    getState: () => undefined,
  }),
}));
vi.mock("./deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(() => state.host),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileState: () => ({ selection: { deploymentId: "deployment-a", hostClient: state.host } }),
  useHostValue: (_host: unknown, _select: unknown, fallback: unknown) => fallback,
}));
vi.mock("./use-settings-host.js", () => ({
  useSettingsHost: () => ({
    machines: [],
    identityConfig: {
      exposure: "networked",
      publicOrigin: "https://home.example",
      deployment: { name: "Cloud Computer" },
    },
  }),
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode; style?: unknown }) => (
    <span data-amber={JSON.stringify(props.style ?? null).includes("#dfb36b") || undefined}>
      {props.children}
    </span>
  ),
  StatusDot: (props: { tone: string; ring?: boolean }) => (
    <i data-dot={props.tone} data-ring={props.ring === true ? "" : undefined} />
  ),
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/stacked-layout.js", () => ({ useStackedLayout: () => false }));
vi.mock("../ui/glass.js", () => ({ GlassSurface: () => null, useLiquidGlass: () => false }));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 12, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/screen.js", () => ({
  useCenteredContentInsets: () => ({ paddingLeft: 16, paddingRight: 16 }),
  useGutter: () => 16,
  useReadingColumn: () => ({}),
}));
vi.mock("./external-agent-mark.js", () => ({
  ExternalAgentMark: (props: { working?: boolean }) => (
    <i data-mark data-working={props.working === true} />
  ),
  externalAgentMarkRing: 5,
}));
vi.mock("./native-settings-page.js", () => ({ NativeSettingsPage: () => null }));
vi.mock("./external-agent-setup-sheet.js", () => ({
  ConnectAgentSheet: (props: ComponentProps<typeof ConnectAgentSheet>) => {
    state.sheet = props;
    return null;
  },
}));

const { AgentsScreen } = await import("./agents.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  document.body.replaceChildren();
  state.sheet = null;
  vi.clearAllMocks();
});

async function open(
  client: MockHostClient,
  items = new Map<string, WorkspaceList>(),
  native = false,
  connect?: "choose" | "chatgpt" | "claude",
) {
  host = client;
  state.host = client;
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <WorkspaceItems
        value={(key, list) => {
          if (list) items.set(key, list);
          else items.delete(key);
        }}
      >
        <WorkspaceRoute value="agents">
          <SheetChromeContext value={native ? { top: 64, setOptions: () => undefined } : null}>
            <AgentsScreen
              route={
                {
                  key: "agents",
                  name: "Agents",
                  params: { deploymentId: "deployment-a", connect },
                } as never
              }
            />
          </SheetChromeContext>
        </WorkspaceRoute>
      </WorkspaceItems>,
    ),
  );
  return container;
}
const rows = (container: Element) => [
  ...container.querySelectorAll<HTMLButtonElement>('[data-testid^="agent-row:"]'),
];
const rowNamed = (container: Element, label: string) =>
  rows(container).find((row) => row.getAttribute("aria-label")?.startsWith(label));
const button = (container: Element, label: string) =>
  [...container.querySelectorAll("button")].find(
    (candidate) =>
      candidate.getAttribute("aria-label") === label || candidate.textContent === label,
  );
const pushed = () => state.dispatch.mock.calls.map(([action]) => action.payload);

const seeded = () =>
  new MockHostClient({ latencyMs: 0, connections: mockConnectedAgents("seeded").connections });

describe("the list of agents on the phone", () => {
  it.each(["native", "sticky"])(
    "reads only the visible rows under the %s bar after scrolling",
    async (bar) => {
      const sample = mockConnectedAgents("seeded").connections[0]!;
      const connections = Array.from({ length: 40 }, () => ({
        ...sample,
        id: createId("agentConnection"),
      }));
      const client = new MockHostClient({ latencyMs: 0, connections, connectionConsent: grok });
      const items = new Map<string, WorkspaceList>();
      const page = await open(client, items, bar === "native");
      await vi.waitFor(() => expect(rows(page)).toHaveLength(41));
      const sheet = page.querySelector("main")!;
      const measure = vi
        .spyOn(sheet, "getBoundingClientRect")
        .mockReturnValue(new DOMRect(0, 100, 320, 192));
      if (bar === "sticky")
        vi.spyOn(sheet.firstElementChild!, "getBoundingClientRect").mockReturnValue(
          new DOMRect(0, 100, 320, 64),
        );
      const ids = rows(page).map((row) =>
        row.dataset.testid!.replace(/^agent-row:(?:sign-in:)?/u, ""),
      );
      expect(ids[0]).toBe(grok.requestId);
      let offset = 0;
      for (const [index, row] of rows(page).entries())
        vi.spyOn(row, "getBoundingClientRect").mockImplementation(
          () => new DOMRect(0, 164 + index * 48 - offset, 320, 48),
        );
      expect(measure).not.toHaveBeenCalled();
      const visible = () => items.get("agents")?.visibleIds();
      expect(visible()).toEqual(ids.slice(0, 2));
      // With every row still mounted, move beyond the first 32 without triggering a render.
      offset = 34 * 48;
      expect(visible()).toEqual(ids.slice(34, 36));
      await act(async () => rows(page)[35]!.click());
      expect(pushed()[0].params.connectionId).toBe(visible()![1]);
      await act(async () => button(page, "Connect an agent")!.click());
      expect(visible()).toBeUndefined();
      await act(async () => state.sheet!.onClose());
      expect(visible()).toEqual(ids.slice(34, 36));
      act(() => root!.unmount());
      root = undefined;
      expect(items.size).toBe(0);
    },
  );

  it("lists every connected agent in one shape, the busy ones set apart by a hairline only", async () => {
    const client = seeded();
    client.mockAgentWork();
    const page = await open(client);
    await vi.waitFor(() => expect(rows(page).length).toBe(6));
    // Names plain, never quoted; no section names, no state words of their own.
    expect(page.textContent).not.toMatch(/[“”]/u);
    expect(page.textContent).not.toMatch(/Connected|Disconnected/u);
    // At work: ringed, a green dot, where it works on the first line and the step under it.
    const claude = rowNamed(page, "Claude, working")!;
    expect(claude.querySelector("[data-mark]")?.getAttribute("data-working")).toBe("true");
    expect(claude.querySelector("[data-dot]")?.getAttribute("data-dot")).toBe("green");
    expect(claude.textContent).toContain("Travel");
    expect(claude.textContent).toContain("Check the opening times");
    expect(claude.getAttribute("aria-label")).toMatch(/^Claude, working in Travel/u);
    // Stopped by the person: a ring rather than a dot, and its line says so.
    const stopped = rowNamed(page, "AgentPay")!;
    expect(stopped.querySelector("[data-mark]")?.getAttribute("data-working")).toBe("false");
    expect(stopped.querySelector("[data-dot]")?.hasAttribute("data-ring")).toBe(true);
    expect(stopped.getAttribute("aria-label")).toMatch(/^AgentPay\. Stopped/u);
    // Quiet: no ring, no dot, and nothing more than its name and when it was last used.
    const chatgpt = rowNamed(page, "ChatGPT")!;
    expect(chatgpt.querySelector("[data-dot]")).toBeNull();
    // Busy rows first, then the hairline, then the quiet ones.
    const split = page.querySelector('[data-testid="agents-split"]')!;
    const order = [
      ...page.querySelectorAll('[data-testid^="agent-row:"], [data-testid="agents-split"]'),
    ];
    const at = order.indexOf(split);
    expect(order.slice(0, at).every((row) => row.querySelector("[data-dot]"))).toBe(true);
    expect(
      order.slice(at + 1).some((row) => row.querySelector("[data-dot]:not([data-ring])")),
    ).toBe(false);
  });

  it("draws no hairline when every agent is quiet", async () => {
    const page = await open(seeded());
    await vi.waitFor(() => expect(rows(page).length).toBe(6));
    expect(page.querySelector('[data-testid="agents-split"]')).toBeNull();
  });

  it("opens a working agent’s page with its activity and Stop", async () => {
    const client = seeded();
    client.mockAgentWork();
    const page = await open(client);
    await vi.waitFor(() => expect(rowNamed(page, "Claude, working")).toBeDefined());
    await act(async () => rowNamed(page, "Claude, working")!.click());
    expect(state.goBack).toHaveBeenCalledOnce();
    expect(state.dispatch.mock.calls[0]?.[0].type).toBe("PUSH");
    expect(pushed()).toEqual([
      {
        name: "ConnectedAgent",
        params: {
          deploymentId: "deployment-a",
          connectionId: mockAgentWorkAgents.working,
        },
      },
    ]);
  });

  it("puts an asking agent first, its ask in amber, and opens its thread, where the ask stands", async () => {
    const client = seeded();
    // Grok waits on the person's answer to its operation.
    client.mockAgentWork();
    const page = await open(client);
    await vi.waitFor(() => expect(rows(page)[0]?.getAttribute("aria-label")).toMatch(/, asking/u));
    const asking = rows(page)[0]!;
    expect(asking.querySelector("[data-dot]")?.getAttribute("data-dot")).toBe("amber");
    expect(asking.querySelector("[data-amber]")).not.toBeNull();
    await act(async () => asking.click());
    expect(pushed()).toEqual([
      {
        name: "AgentView",
        params: {
          deploymentId: "deployment-a",
          connectionId: mockAgentWorkAgents.waiting,
        },
      },
    ]);
  });

  it("opens a quiet agent’s page to adjust its access", async () => {
    const page = await open(seeded());
    await vi.waitFor(() => expect(rowNamed(page, "AgentPay")).toBeDefined());
    await act(async () => rowNamed(page, "AgentPay")!.click());
    expect(pushed()).toEqual([
      {
        name: "ConnectedAgent",
        params: { deploymentId: "deployment-a", connectionId: expect.stringMatching(/^mcn_/u) },
      },
    ]);
  });

  it("puts a sign-in waiting for the person first, with Review into its consent", async () => {
    const client = new MockHostClient({
      latencyMs: 0,
      connections: mockConnectedAgents("seeded").connections,
      connectionConsent: grok,
    });
    const page = await open(client);
    await vi.waitFor(() => expect(rows(page)[0]?.textContent).toContain("Review"));
    const signIn = rows(page)[0]!;
    // Not yet the person's: its self-given name keeps its quotation marks, as its consent says.
    expect(signIn.textContent).toContain("“⁨Grok⁩”");
    expect(signIn.getAttribute("aria-label")).toMatch(/asking to connect/u);
    await act(async () => signIn.click());
    expect(state.goBack).toHaveBeenCalledOnce();
    expect(pushed()).toEqual([
      {
        name: "AgentAuthorization",
        params: { deploymentId: "deployment-a", requestId: grok.requestId },
      },
    ]);
  });

  it.each(["choose", "chatgpt", "claude"] as const)(
    "opens %s from New task once, after the Home is ready",
    async (connect) => {
      await open(seeded(), new Map(), false, connect);
      await vi.waitFor(() => expect(state.sheet?.open).toBe(true));
      expect(state.sheet?.picked).toBe(connect === "choose" ? null : connect);
      await act(async () => state.sheet?.onClose());
      expect(state.sheet?.open).toBe(false);
    },
  );

  it("opens Connect over the list, and Manage agents in Settings", async () => {
    const page = await open(seeded());
    await vi.waitFor(() => expect(button(page, "Connect an agent")?.disabled).toBe(false));
    expect(state.sheet?.open).toBe(false);
    await act(async () => button(page, "Connect an agent")!.click());
    expect(state.sheet?.open).toBe(true);
    expect(state.sheet).not.toHaveProperty("plan");
    // Connect stands over the list: the list stays open beneath it.
    expect(state.goBack).not.toHaveBeenCalled();
    await act(async () => button(page, "Manage agents")!.click());
    expect(state.goBack).toHaveBeenCalledOnce();
    expect(pushed()).toEqual([
      { name: "SettingsExternalAgents", params: { deploymentId: "deployment-a" } },
    ]);
  });

  it("says one calm line with Connect when no agent is connected", async () => {
    const page = await open(new MockHostClient({ latencyMs: 0 }));
    await vi.waitFor(() =>
      expect(page.textContent).toContain("Use Opensteer from the AI you already use."),
    );
    expect(rows(page)).toHaveLength(0);
    expect(button(page, "Connect an agent")).toBeDefined();
  });

  it("waits for a connection instead of loading for ever, then lists the agents once it is back", async () => {
    const client = seeded();
    const { connection } = client;
    const away = { ...connection.getSnapshot(), phase: "recovering" as const };
    const listeners = new Set<() => void>();
    let offline = true;
    Object.defineProperty(client, "connection", {
      value: {
        dispose: () => connection.dispose(),
        getSnapshot: () => (offline ? away : connection.getSnapshot()),
        retry: () => undefined,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => void listeners.delete(listener);
        },
      },
    });
    const page = await open(client);
    expect(page.querySelector('[data-testid="connection-gate"]')?.textContent).toContain(
      "aren't saved on this phone",
    );
    expect(page.textContent).not.toContain("Loading");
    expect(button(page, "Close")).toBeDefined();
    offline = false;
    await act(async () => {
      for (const listener of listeners) listener();
    });
    await vi.waitFor(() => expect(rows(page).length).toBeGreaterThan(0));
    expect(page.querySelector('[data-testid="connection-gate"]')).toBeNull();
  });

  it("closes from its bar", async () => {
    const page = await open(seeded());
    expect(page.textContent).toContain("Agents");
    await act(async () => button(page, "Close")!.click());
    expect(state.goBack).toHaveBeenCalledOnce();
    expect(state.dispatch).not.toHaveBeenCalled();
  });
});

const grok: AgentConnectionConsent = {
  requestId: "g".repeat(43),
  clientName: "Grok",
  redirectUri: "https://grok.com/oauth/callback",
  resource: "https://home.example/mcp",
  expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
};

it("shows a service mark on a waiting row only for a verified sign-in started here", async () => {
  const { signInAgentRow } = await import("./agent-row-model.js");
  const claude = mockConnectedAgents("seeded").connections.find(({ label }) => label === "Claude")!;
  const claim = {
    ...grok,
    clientName: "Claude",
    redirectUri: "https://claude.ai/api/mcp/auth_callback",
    createdAt: new Date().toISOString(),
    expected: true,
  };
  const verified = {
    ...claim,
    identity: claude.identity!,
    identityAtConsent: claude.identityAtConsent!,
  };
  expect(signInAgentRow(claim).mark.providerId).toBeNull();
  expect(signInAgentRow({ ...verified, expected: false }).mark.providerId).toBeNull();
  expect(signInAgentRow(verified).mark.providerId).toBe("anthropic");
});
