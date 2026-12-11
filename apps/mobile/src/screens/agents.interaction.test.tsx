// @vitest-environment happy-dom

import { MockHostClient, mockAgentWorkAgents, mockConnectedAgents } from "@opensteer/client/mock";
import type { AgentConnectionConsent } from "@opensteer/protocol";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectAgentSheet } from "./external-agent-setup-sheet.js";

const state = vi.hoisted(() => ({
  host: null as unknown,
  goBack: vi.fn(),
  dispatch: vi.fn(),
  sheet: null as ComponentProps<typeof ConnectAgentSheet> | null,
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
    testID?: string;
  }) => (
    <button
      aria-description={props.accessibilityHint}
      aria-label={props.accessibilityLabel}
      data-testid={props.testID}
      disabled={props.disabled}
      onClick={props.onPress}
    >
      {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
    </button>
  ),
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  View: (props: { children?: ReactNode; testID?: string }) => (
    <div data-testid={props.testID}>{props.children}</div>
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
// Entering a root is `openTopLevel`'s own business (top-level.test.ts): here, what the list asks.
vi.mock("../top-level.js", () => ({
  enterTopLevel: (
    navigation: { dispatch: (action: object) => void },
    target: { name: string; params: object },
  ) => {
    navigation.dispatch({ type: "ENTER", payload: target });
    return true;
  },
}));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileState: () => ({ selection: { deploymentId: "deployment-a", hostClient: state.host } }),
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
vi.mock("../ui/sheet-bar.js", () => ({
  SheetBar: (props: { title: string; onClose: () => void }) => (
    <header>
      <h1>{props.title}</h1>
      <button aria-label="Close" onClick={props.onClose} />
    </header>
  ),
}));
vi.mock("../ui/sheet-scroll.js", () => ({
  SheetScroll: (props: { bar: ReactNode; children?: ReactNode; testID?: string }) => (
    <main data-testid={props.testID}>
      {props.bar}
      {props.children}
    </main>
  ),
}));
vi.mock("./external-agent-mark.js", () => ({
  ExternalAgentMark: (props: { working?: boolean }) => (
    <i data-mark data-working={props.working === true} />
  ),
  externalAgentMarkRing: 5,
}));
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

async function open(client: MockHostClient) {
  host = client;
  state.host = client;
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <AgentsScreen
        route={{ key: "agents", name: "Agents", params: { deploymentId: "deployment-a" } } as never}
      />,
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
  it("lists every connected agent in one shape, the busy ones set apart by a hairline only", async () => {
    const client = seeded();
    client.mockAgentWork();
    const page = await open(client);
    await vi.waitFor(() => expect(rows(page).length).toBe(6));
    // Names plain, never quoted; no section names, no state words of their own.
    expect(page.textContent).not.toMatch(/[“”]/u);
    expect(page.textContent).not.toMatch(/Needs you|Connected|Disconnected/u);
    // At work: ringed, a green dot, where it works on the first line and the step under it.
    const claude = rowNamed(page, "Claude, working")!;
    expect(claude.querySelector("[data-mark]")?.getAttribute("data-working")).toBe("true");
    expect(claude.querySelector("[data-dot]")?.getAttribute("data-dot")).toBe("green");
    expect(claude.textContent).toContain("Travel");
    expect(claude.getAttribute("aria-label")).toMatch(/^Claude, working in Travel on Studio Mac/u);
    // Stopped by the person: a ring rather than a dot, and its line says so.
    const errand = rowNamed(page, "Errand")!;
    expect(errand.querySelector("[data-mark]")?.getAttribute("data-working")).toBe("false");
    expect(errand.querySelector("[data-dot]")?.hasAttribute("data-ring")).toBe(true);
    expect(errand.getAttribute("aria-label")).toMatch(/^Errand\. Stopped/u);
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

  it("enters a working agent's one thread as a root, which takes the sheet away with it", async () => {
    const client = seeded();
    client.mockAgentWork();
    const page = await open(client);
    await vi.waitFor(() => expect(rowNamed(page, "Claude, working")).toBeDefined());
    await act(async () => rowNamed(page, "Claude, working")!.click());
    expect(state.goBack).not.toHaveBeenCalled();
    expect(state.dispatch.mock.calls[0]?.[0].type).toBe("ENTER");
    expect(pushed()).toEqual([
      {
        name: "AgentView",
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

  it("opens the thread of an agent with nothing under way, never Settings", async () => {
    const page = await open(seeded());
    await vi.waitFor(() => expect(rowNamed(page, "Errand")).toBeDefined());
    await act(async () => rowNamed(page, "Errand")!.click());
    expect(pushed()).toEqual([
      {
        name: "AgentView",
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

  it("opens Connect over the list, and Manage agents in Settings", async () => {
    const page = await open(seeded());
    await vi.waitFor(() => expect(button(page, "Connect an agent")?.disabled).toBe(false));
    expect(state.sheet?.open).toBe(false);
    await act(async () => button(page, "Connect an agent")!.click());
    expect(state.sheet?.open).toBe(true);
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

  it("closes from its bar", async () => {
    const page = await open(seeded());
    expect(page.querySelector("h1")?.textContent).toBe("External agents");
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
