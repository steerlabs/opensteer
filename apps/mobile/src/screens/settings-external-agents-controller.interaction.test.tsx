// @vitest-environment happy-dom

import { act } from "react";
import { readAsDrawn } from "./read-as-drawn.test-support.js";
import { createRoot, type Root } from "react-dom/client";
import {
  claudeCodeAddCommand,
  claudeConnectorLink,
  codexAddCommand,
  cursorInstallLink,
  externalAgentGuides,
  HostClientRequestError,
} from "@opensteer/client/host";
import { MockHostClient, mockConnectedAgents } from "@opensteer/client/mock";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeSettingsPageProps, NativeSettingsRow } from "./native-settings-page.types.js";
import type { ExternalAgentSetupSheet } from "./external-agent-setup-sheet.js";
import type { AgentConnectionConsent } from "@opensteer/protocol";
import type { ComponentProps } from "react";

type ExternalAgentSetupSheetProps = ComponentProps<typeof ExternalAgentSetupSheet>;

const state = vi.hoisted(() => ({
  host: null as unknown,
  page: null as NativeSettingsPageProps | null,
  remote: { status: null, error: "The computer did not answer." } as {
    status: unknown;
    error: string | null;
  },
  navigate: vi.fn(),
  exposure: "networked" as "networked" | "loopback",
  sheet: null as ExternalAgentSetupSheetProps | null,
}));

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: state.navigate }),
}));
vi.mock("@opensteer/client/react", async (load) => ({
  ...(await load<typeof import("@opensteer/client/react")>()),
  usePersonalRemoteAccess: () => state.remote,
}));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileState: () => ({ selection: { deploymentId: "deployment-a", hostClient: state.host } }),
}));
vi.mock("./use-settings-host.js", () => ({
  useSettingsHost: () => ({
    machines: [],
    identityConfig: {
      exposure: state.exposure,
      publicOrigin: "https://home.example",
      deployment: { name: "Cloud Computer" },
    },
  }),
}));
vi.mock("./native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    state.page = readAsDrawn(props);
    return null;
  },
}));
vi.mock("./external-agent-mark.js", () => ({ ExternalAgentMark: () => null }));
vi.mock("./external-agent-setup-sheet.js", () => ({
  ExternalAgentSetupSheet: (props: ExternalAgentSetupSheetProps) => {
    state.sheet = props;
    return null;
  },
}));

const { ExternalAgentsSettingsController } =
  await import("./settings-external-agents-controller.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  document.body.replaceChildren();
  state.page = null;
  state.sheet = null;
  state.exposure = "networked";
  state.remote = { status: null, error: "The computer did not answer." };
  vi.clearAllMocks();
});

async function open(client: MockHostClient) {
  host = client;
  state.host = client;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<ExternalAgentsSettingsController />));
}
const section = (key: string) => state.page?.sections.find((candidate) => candidate.key === key);
const lines = (key: string) =>
  section(key)?.rows.map((row) => [row.label, "detail" in row ? row.detail : undefined]);

describe("Connected agents on the phone", () => {
  it("says who is connected and what each can use, then the disconnected ones with their outcome", async () => {
    await open(
      new MockHostClient({ latencyMs: 0, connections: mockConnectedAgents("seeded").connections }),
    );
    await vi.waitFor(() => expect(section("disconnected")).toBeDefined());
    expect(section("lead")?.footer?.text).toBe(
      "Connect Opensteer to ChatGPT, Claude and other agents, so they can get things done for you. You choose what each can use.",
    );
    expect(section("connected")?.title).toBe("Connected");
    expect(lines("connected")).toEqual([
      ["“Grok”", "Shopping profile · Supervised"],
      ["Claude", "Everything · Full access"],
      ["“Trip planner”", "Tasks · Auto"],
      ["Errand", "Nothing chosen · Supervised"],
      ["“Claude Code”", "Tasks · Auto"],
      ["ChatGPT", "Nothing chosen · Supervised"],
    ]);
    expect(lines("disconnected")).toEqual([
      ["“Shop helper”", "Check its last action"],
      ["“Old notes agent”", "Disconnected"],
      ["“Old search agent”", "Expired"],
    ]);
    const grok = section("connected")!.rows[0] as Extract<NativeSettingsRow, { kind: "button" }>;
    expect(grok).toMatchObject({ opens: true });
    expect(grok.lead).toBeDefined();
    await act(async () => grok.onPress());
    expect(state.navigate).toHaveBeenCalledWith("ConnectedAgent", {
      deploymentId: "deployment-a",
      connectionId: "mcn_00000000-0000-4000-8000-000000000001",
    });
  });

  it("lists chats with the connected agents, each opening as the connected agent it is", async () => {
    await open(new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("chats") }));
    await vi.waitFor(() => expect(section("disconnected")).toBeDefined());
    expect(lines("connected")).toEqual([
      ["Claude", "Everything · Full access"],
      ["Slack", "Direct messages to “Workshop” on Slack · Tasks · Supervised"],
      ["Slack · #team", "“#team” on Slack, through “Workshop” · Tasks · Supervised"],
      ["iMessage", "Paused · its replies are held until it’s back"],
      ["Slack · On-call", "Paused · its replies are held until it’s back"],
    ]);
    expect(lines("disconnected")).toEqual([["Slack · #standup", "Disconnected"]]);
    const team = section("connected")!.rows[2] as Extract<NativeSettingsRow, { kind: "button" }>;
    await act(async () => team.onPress());
    expect(state.navigate).toHaveBeenCalledWith("ConnectedAgent", {
      deploymentId: "deployment-a",
      connectionId: "mcn_00000000-0000-4000-8000-0000000000c2",
    });
  });

  it("lists only connected agents from a Home without grants", async () => {
    await open(
      new MockHostClient({
        latencyMs: 0,
        grantsAvailable: false,
        connections: mockConnectedAgents("seeded").connections,
      }),
    );
    await vi.waitFor(() => expect(section("connected")?.rows).toHaveLength(6));
    // Without includeRevoked an older Home leaves a stopped connection off the list.
    expect(section("disconnected")?.rows.map((row) => row.label)).toEqual(["“Shop helper”"]);
  });

  it("draws placeholders until the list arrives, and Try again when it can't be read", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    const list = client.rpc["connections.list"];
    let fail: ((error: Error) => void) | undefined;
    Object.defineProperty(client.rpc, "connections.list", {
      value: vi
        .fn()
        .mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
        .mockImplementation(list),
      configurable: true,
    });
    await open(client);
    expect(section("connected")?.rows.every((row) => row.kind === "placeholder")).toBe(true);
    await act(async () => fail!(new Error("offline")));
    await vi.waitFor(() =>
      expect(section("connected")?.footer?.text).toBe("Couldn’t load your connected agents."),
    );
    await act(async () => section("connected")!.footer!.link!.onPress());
    await vi.waitFor(() => expect(section("connected")).toBeUndefined());
  });

  it("blocks setup and says why when Remote access can't be read", async () => {
    state.exposure = "loopback";
    await open(new MockHostClient({ latencyMs: 0 }));
    await vi.waitFor(() => expect(section("notice")).toBeDefined());
    expect(lines("notice")).toEqual([
      ["Couldn’t check Remote access", "The computer did not answer."],
    ]);
    expect(
      section("add")?.rows.every((row) => row.kind === "button" && row.disabled === true),
    ).toBe(true);
  });

  it("asks for Remote access first, with the way to turn it on", async () => {
    state.exposure = "loopback";
    state.remote = { status: { access: { mode: "off", route: null } }, error: null };
    await open(new MockHostClient({ latencyMs: 0 }));
    await vi.waitFor(() => expect(section("notice")).toBeDefined());
    expect(section("notice")?.rows.map((row) => row.label)).toEqual([
      "Turn on Remote access first",
      "Turn on",
    ]);
    const turnOn = section("notice")!.rows[1] as Extract<NativeSettingsRow, { kind: "button" }>;
    await act(async () => turnOn.onPress());
    expect(state.navigate).toHaveBeenCalledWith("SettingsAccount", {
      deploymentId: "deployment-a",
    });
  });

  it("after a refresh of the list fails, says so and starts no setup until it is read again", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    const changed: (() => void)[] = [];
    const subscribe = client.subscribeConnectionsChanged.bind(client);
    vi.spyOn(client, "subscribeConnectionsChanged").mockImplementation((listener) => {
      changed.push(listener);
      return subscribe(listener);
    });
    const real = client.rpc["connections.list"];
    let failing = false;
    Object.defineProperty(client.rpc, "connections.list", {
      value: async (input: Parameters<typeof real>[0]) => {
        if (failing)
          throw new HostClientRequestError({ code: "internal", message: "down", status: 503 });
        return real(input);
      },
      configurable: true,
    });
    await open(client);
    const adds = () =>
      section("add")?.rows.map((row) => row.kind === "button" && row.disabled === true);
    await vi.waitFor(() => expect(adds()?.every((disabled) => !disabled)).toBe(true));
    failing = true;
    await act(async () => {
      for (const listener of changed) listener();
    });
    await vi.waitFor(() =>
      expect(section("read-failed")?.rows.map((row) => row.label)).toEqual([
        "Couldn’t read your connected agents.",
        "Try again",
      ]),
    );
    expect(adds()?.every((disabled) => disabled)).toBe(true);
    failing = false;
    const retry = section("read-failed")!.rows[1]!;
    if (retry.kind !== "button") throw new Error("Try again is a button");
    await act(async () => retry.onPress());
    await vi.waitFor(() => expect(adds()?.every((disabled) => !disabled)).toBe(true));
    expect(section("read-failed")).toBeUndefined();
  });

  it("offers each guide once the list has loaded on a networked Home", async () => {
    await open(new MockHostClient({ latencyMs: 0 }));
    await vi.waitFor(() =>
      expect(section("add")?.rows.every((row) => row.kind === "button" && !row.disabled)).toBe(
        true,
      ),
    );
    expect(section("add")?.rows.map((row) => row.label)).toEqual(
      externalAgentGuides.map((guide) => guide.name),
    );
    expect(section("notice")).toBeUndefined();
  });

  it("lists sign-ins waiting to connect, live, each opening its consent", async () => {
    const client = new MockHostClient({ latencyMs: 0, connectionConsent: grok });
    await open(client);
    await vi.waitFor(() => expect(section("waiting")).toBeDefined());
    expect(section("waiting")?.title).toBe("Waiting to connect");
    expect(state.page?.sections.map(({ key }) => key).slice(0, 2)).toEqual(["lead", "waiting"]);
    expect(lines("waiting")).toEqual([["“Grok”", "https://grok.com · asked just now"]]);
    await act(async () => client.arriveSignIn({ consent: claude("c"), code: "137904" }));
    expect(lines("waiting")).toEqual([
      ["“Grok”", "https://grok.com · asked just now"],
      ["Claude", "https://claude.ai · asked just now"],
    ]);
    // Not expected: listed, never opened by itself.
    expect(state.navigate).not.toHaveBeenCalled();
    const row = section("waiting")!.rows[0] as Extract<NativeSettingsRow, { kind: "button" }>;
    expect(row).toMatchObject({ opens: true });
    await act(async () => row.onPress());
    expect(state.navigate).toHaveBeenCalledWith("AgentAuthorization", {
      deploymentId: "deployment-a",
      requestId: grok.requestId,
    });
  });

  it.each([
    ["claude", { kind: "link", value: claudeConnectorLink(address) }],
    ["claude-code", { kind: "command", value: claudeCodeAddCommand(address) }],
    ["codex", { kind: "command", value: codexAddCommand(address) }],
    ["cursor", { kind: "app-link", value: cursorInstallLink(address) }],
  ] as const)(
    "gives %s its setup, tells the Home when its first action is pressed, and opens its sign-in",
    async (id, setup) => {
      const client = new MockHostClient({ latencyMs: 0 });
      const dispatch = vi.spyOn(client, "dispatch");
      await open(client);
      await vi.waitFor(() => expect(addRow(id).disabled).toBe(false));
      await act(async () => addRow(id).onPress());
      expect(state.sheet?.guide?.id).toBe(id);
      expect(state.sheet?.address).toMatchObject({ kind: "address", url: address, setup });
      expect(state.sheet?.waiting).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
      await act(async () => state.sheet!.onExpect());
      expect(dispatch.mock.calls.map(([command]) => command)).toEqual([
        expect.objectContaining({ type: "connection.intent.create", agent: id }),
      ]);
      expect(state.sheet?.waiting).toBe(true);
      if (id !== "claude") return;
      // Its sign-in arrives as the one the person just chose: straight into its consent.
      await act(async () => client.arriveSignIn({ consent: claude("c"), code: "137904" }));
      await vi.waitFor(() =>
        expect(state.navigate).toHaveBeenCalledWith("AgentAuthorization", {
          deploymentId: "deployment-a",
          requestId: "c".repeat(43),
        }),
      );
      expect(state.sheet?.guide).toBeNull();
    },
  );

  it("keeps today's steps for an agent without a link or command, and offers an unexpected sign-in to review", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    const dispatch = vi.spyOn(client, "dispatch");
    await open(client);
    await vi.waitFor(() => expect(addRow("other").disabled).toBe(false));
    await act(async () => addRow("other").onPress());
    expect(state.sheet?.address).toEqual({ kind: "address", url: address });
    await act(async () => state.sheet!.onExpect());
    // "Another agent" names nobody the Home could expect.
    expect(dispatch).not.toHaveBeenCalled();
    expect(state.sheet?.waiting).toBe(true);
    await act(async () => client.arriveSignIn({ consent: grok, code: "137904" }));
    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.sheet?.arrived?.name).toEqual({ name: "Grok" });
    await act(async () => state.sheet!.arrived!.onReview());
    expect(state.navigate).toHaveBeenCalledWith("AgentAuthorization", {
      deploymentId: "deployment-a",
      requestId: grok.requestId,
    });
    expect(state.sheet?.guide).toBeNull();
  });
});

const address = "https://home.example/internal/v1/mcp";
const grok: AgentConnectionConsent = {
  requestId: "g".repeat(43),
  clientName: "Grok",
  redirectUri: "https://grok.com/oauth/callback",
  resource: address,
  expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
};
function claude(letter: string): AgentConnectionConsent {
  const seeded = mockConnectedAgents("seeded").connections.find(({ label }) => label === "Claude")!;
  return {
    requestId: letter.repeat(43),
    clientName: "Claude",
    redirectUri: "https://claude.ai/api/mcp/auth_callback",
    resource: address,
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    identity: seeded.identity!,
    identityAtConsent: seeded.identityAtConsent!,
  };
}
function addRow(id: string) {
  const found = section("add")?.rows.find((candidate) => candidate.key === id);
  if (found?.kind !== "button") throw new Error(`No guide ${id}`);
  return found;
}
