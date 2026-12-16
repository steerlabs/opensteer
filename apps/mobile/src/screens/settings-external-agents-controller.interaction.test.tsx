// @vitest-environment happy-dom

import { act } from "react";
import { readAsDrawn } from "./read-as-drawn.test-support.js";
import { createRoot, type Root } from "react-dom/client";
import { AgentConnectionIdSchema } from "@opensteer/core";
import { HostClientRequestError, remoteAccessStallMs } from "@opensteer/client/host";
import { MockHostClient, mockConnectedAgents } from "@opensteer/client/mock";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeSettingsPageProps, NativeSettingsRow } from "./native-settings-page.types.js";
import type { ConnectAgentSheet } from "./external-agent-setup-sheet.js";
import type { AgentConnectionConsent } from "@opensteer/protocol";
import type { ComponentProps, ReactElement } from "react";

type ConnectAgentSheetProps = ComponentProps<typeof ConnectAgentSheet>;

const state = vi.hoisted(() => ({
  host: null as unknown,
  page: null as NativeSettingsPageProps | null,
  remote: { status: null, error: "The computer did not answer." } as {
    status: unknown;
    error: string | null;
  },
  navigate: vi.fn(),
  exposure: "networked" as "networked" | "loopback",
  sheet: null as ConnectAgentSheetProps | null,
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
  ConnectAgentSheet: (props: ConnectAgentSheetProps) => {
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
  vi.useRealTimers();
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
    expect(section("connect")?.rows.map((row) => row.label)).toEqual(["Connect an agent"]);
    // With agents listed, no hero line under it.
    expect(section("connect")?.footer).toBeUndefined();
    expect(section("connected")?.title).toBe("Connected");
    // The person's own list: names drawn plainly, never in quotation marks.
    expect(lines("connected")).toEqual([
      ["Grok", "Shopping profile · Supervised"],
      ["Claude", "Everything · Full access"],
      ["Trip planner", "Tasks · Auto"],
      ["Errand", "Nothing chosen · Supervised"],
      ["Claude Code", "Tasks · Auto"],
      ["ChatGPT", "Nothing chosen · Supervised"],
    ]);
    expect(lines("disconnected")).toEqual([
      ["Shop helper", "Check its last action"],
      ["Old notes agent", "Disconnected"],
      ["Old search agent", "Expired"],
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

  it("reads each agent as the list of agents does: ringed while it works, told apart by a word", async () => {
    const seeded = mockConnectedAgents("seeded").connections;
    const claude = seeded.find(({ label }) => label === "Claude")!;
    const twin = {
      ...claude,
      id: AgentConnectionIdSchema.parse("mcn_00000000-0000-4000-8000-0000000000f1"),
      credential: "token" as const,
    };
    const client = new MockHostClient({ latencyMs: 0, connections: [...seeded, twin] });
    client.mockAgentWork();
    await open(client);
    await vi.waitFor(() => expect(section("connected")?.rows.length).toBe(7));
    const rows = section("connected")!.rows as Extract<NativeSettingsRow, { kind: "button" }>[];
    const claudes = rows.filter(
      ({ label }) => label.startsWith("Claude") && label !== "Claude Code",
    );
    expect(claudes.map(({ label }) => label)).toEqual(["Claude", "Claude · Token"]);
    // At work, its row says the step under way rather than what it can use, and its mark is ringed.
    await vi.waitFor(() =>
      expect((claudes[0]!.lead as ReactElement<{ working: boolean }>).props.working).toBe(true),
    );
    expect(claudes[0]!.detail).not.toBe("Everything · Full access");
    expect((claudes[1]!.lead as ReactElement<{ working: boolean }>).props.working).toBe(false);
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
    expect(section("disconnected")?.rows.map((row) => row.label)).toEqual(["Shop helper"]);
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
      ["Couldn’t check whether other devices can use Opensteer", "The computer did not answer."],
    ]);
    expect(connectRow().disabled).toBe(true);
  });

  it("says Opensteer can't be reached while signed out, with Sign in", async () => {
    state.exposure = "loopback";
    state.remote = { status: { access: { mode: "off", route: null } }, error: null };
    await open(new MockHostClient({ latencyMs: 0 }));
    await vi.waitFor(() => expect(section("notice")).toBeDefined());
    expect(section("notice")?.rows.map((row) => row.label)).toEqual([
      "Opensteer can’t be reached from other devices",
      "Sign in",
    ]);
    const signIn = section("notice")!.rows[1] as Extract<NativeSettingsRow, { kind: "button" }>;
    await act(async () => signIn.onPress());
    expect(state.navigate).toHaveBeenCalledWith("SettingsAccount", {
      deploymentId: "deployment-a",
    });
  });

  it("says Connecting…, with nothing to press, while its computer is signed in and connects by itself", async () => {
    state.exposure = "loopback";
    state.remote = {
      status: { access: { accountLink: { state: "active" }, mode: "off", route: null } },
      error: null,
    };
    await open(new MockHostClient({ latencyMs: 0 }));
    await vi.waitFor(() => expect(section("notice")).toBeDefined());
    expect(section("notice")?.rows.map((row) => row.label)).toEqual(["Connecting…"]);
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
      section("connect")?.rows.map((row) => row.kind === "button" && row.disabled === true);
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

  it("offers Connect once the list has loaded on a networked Home, with the hero line when empty", async () => {
    await open(new MockHostClient({ latencyMs: 0 }));
    await vi.waitFor(() => expect(connectRow().disabled).toBe(false));
    expect(section("connect")?.footer?.text).toBe("Use Opensteer from the AI you already use.");
    expect(section("notice")).toBeUndefined();
    expect(state.sheet?.open).toBe(false);
    await act(async () => connectRow().onPress());
    expect(state.sheet).toMatchObject({ open: true, tab: "agent", picked: null, address });
  });

  it("says when Connect is healing, never offers its address, and lets the person try again", async () => {
    state.exposure = "loopback";
    state.remote = healing({ state: "connecting", since: new Date().toISOString() });
    const client = new MockHostClient({ latencyMs: 0 });
    const dispatch = vi.spyOn(client, "dispatch");
    await open(client);
    await vi.waitFor(() =>
      expect(section("notice")?.rows.map((row) => row.label)).toEqual(["Connecting…"]),
    );
    await act(async () => connectRow().onPress());
    expect(state.sheet?.address).toBeNull();
    state.remote = healing({ state: "down", since: new Date(Date.now() - 600_000).toISOString() });
    await act(async () => root!.render(<ExternalAgentsSettingsController />));
    expect(section("notice")?.rows.map((row) => row.label)).toEqual([
      "Can’t reach Opensteer right now.",
      "Try again",
    ]);
    const retry = section("notice")!.rows[1] as Extract<NativeSettingsRow, { kind: "button" }>;
    await act(async () => retry.onPress());
    const repairs = [
      expect.objectContaining({
        type: "personal.remoteAccess.request",
        intent: { action: "repair" },
      }),
    ];
    expect(dispatch.mock.calls.map(([command]) => command)).toEqual(repairs);
    // Admitted is not done: Try again stays busy until the Home's repair settles.
    for (const operation of ["pending", "running"]) {
      state.remote = healing(
        { state: "down", since: new Date(Date.now() - 600_000).toISOString() },
        { intent: { action: "repair" }, state: operation },
      );
      await act(async () => root!.render(<ExternalAgentsSettingsController />));
      expect(repairRow()).toMatchObject({ label: "Connecting…", disabled: true });
      await act(async () => repairRow().onPress());
      expect(dispatch.mock.calls.map(([command]) => command)).toEqual(repairs);
    }
    state.remote = healing(
      { state: "down", since: new Date(Date.now() - 600_000).toISOString() },
      { intent: { action: "repair" }, state: "failed" },
    );
    await act(async () => root!.render(<ExternalAgentsSettingsController />));
    expect(repairRow()).toMatchObject({ label: "Try again", disabled: false });
  });

  it("offers Try again the moment reconnecting has gone on too long, with no other redraw", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const start = new Date("2026-12-04T12:00:00.000Z");
    vi.setSystemTime(start);
    state.exposure = "loopback";
    state.remote = healing({
      state: "connecting",
      since: new Date(start.getTime() - remoteAccessStallMs + 5_000).toISOString(),
    });
    await open(new MockHostClient({ latencyMs: 0 }));
    expect(section("notice")?.rows.map((row) => row.label)).toEqual(["Connecting…"]);
    await act(async () => vi.advanceTimersByTime(4_000));
    expect(section("notice")?.rows.map((row) => row.label)).toEqual(["Connecting…"]);
    await act(async () => vi.advanceTimersByTime(1_100));
    expect(section("notice")?.rows.map((row) => row.label)).toEqual([
      "Can’t reach Opensteer right now.",
      "Try again",
    ]);
    // One timer for that moment, not a poll.
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
  });

  it("lists sign-ins waiting to connect, live, each opening its consent", async () => {
    const client = new MockHostClient({ latencyMs: 0, connectionConsent: grok });
    await open(client);
    await vi.waitFor(() => expect(section("waiting")).toBeDefined());
    expect(section("waiting")?.title).toBe("Waiting to connect");
    expect(state.page?.sections.map(({ key }) => key).slice(0, 2)).toEqual(["connect", "waiting"]);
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

  it.each(["claude", "claude-code", "codex", "cursor"] as const)(
    "gives %s its card, tells the Home when its first action is pressed, and opens its sign-in",
    async (id) => {
      const client = new MockHostClient({ latencyMs: 0 });
      const dispatch = vi.spyOn(client, "dispatch");
      await open(client);
      await vi.waitFor(() => expect(connectRow().disabled).toBe(false));
      await act(async () => connectRow().onPress());
      await act(async () => state.sheet!.onPick(id));
      expect(state.sheet).toMatchObject({ picked: id, address, waiting: false });
      expect(dispatch).not.toHaveBeenCalled();
      await act(async () => state.sheet!.onExpect(id));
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
      expect(state.sheet?.open).toBe(false);
    },
  );

  it("tells the Home nothing for a generic client, and offers an unexpected sign-in to review", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    const dispatch = vi.spyOn(client, "dispatch");
    await open(client);
    await vi.waitFor(() => expect(connectRow().disabled).toBe(false));
    await act(async () => connectRow().onPress());
    await act(async () => state.sheet!.onTab("url"));
    await act(async () => state.sheet!.onExpect(null));
    // A copied address names nobody the Home could expect.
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
    expect(state.sheet?.open).toBe(false);
  });

  it("offers a token when an app reached Opensteer but didn't sign in, and makes one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2026-12-04T12:00:00.000Z");
    vi.setSystemTime(start);
    const client = new MockHostClient({ latencyMs: 0 });
    await open(client);
    await vi.waitFor(() => expect(connectRow().disabled).toBe(false));
    await act(async () => connectRow().onPress());
    await act(async () => state.sheet!.onPick("claude-code"));
    vi.setSystemTime(new Date(start.getTime() + 1_000));
    client.recordConnectionAttempt({
      id: "a1",
      at: new Date().toISOString(),
      route: "remote",
      reason: "no-credential",
      agent: "claude-code",
      signInStartedAt: null,
    });
    // A terminal agent signs in as a second step: it is given longer first.
    vi.setSystemTime(new Date(start.getTime() + 50_000));
    await act(async () => state.sheet!.onExpect("claude-code"));
    await vi.waitFor(() => expect(state.sheet?.quiet).toEqual({ name: "Claude Code" }));
    await act(async () => state.sheet!.onUseToken("Claude Code"));
    expect(state.sheet).toMatchObject({
      tab: "token",
      tokenForm: { name: "Claude Code", mode: "approval-required" },
      made: null,
    });
    await act(async () => state.sheet!.onCreateToken());
    expect(state.sheet?.made).toEqual({ token: expect.stringMatching(/^ost_mcp_/u), url: address });
    expect(state.sheet?.madeConnected).toBeNull();
    // A token made here is not an agent arriving.
    await vi.waitFor(() => expect(section("connected")?.rows).toHaveLength(1));
    expect(state.sheet?.connected).toBeNull();
    // Once the token makes its first authenticated MCP call, madeConnected flips while keeping made.
    const listed = await client.rpc["connections.list"]({});
    if (!listed.ok) throw new Error("expected connections list");
    const created = listed.data.connections[0]!;
    await act(async () => client.useConnection(created.id));
    await vi.waitFor(() => expect(state.sheet?.madeConnected).toBe("Claude Code"));
    expect(state.sheet?.made).toEqual({ token: expect.stringMatching(/^ost_mcp_/u), url: address });
  });

  it("keeps the token it made through tab switches, an expected sign-in and a failed refresh, until Done", async () => {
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
    const dispatch = vi.spyOn(client, "dispatch");
    await open(client);
    await vi.waitFor(() => expect(connectRow().disabled).toBe(false));
    await act(async () => connectRow().onPress());
    await act(async () => state.sheet!.onPick("claude"));
    await act(async () => state.sheet!.onExpect("claude"));
    await act(async () => state.sheet!.onTab("token"));
    await act(async () =>
      state.sheet!.onTokenForm({ name: "CI script", mode: "approval-required" }),
    );
    // A failed create and its retry are one token: the page keeps its key.
    dispatch.mockRejectedValueOnce(new Error("offline"));
    await act(async () => state.sheet!.onCreateToken());
    expect(state.sheet).toMatchObject({
      tokenError: "The token couldn’t be created. Try again.",
      creatingToken: false,
      made: null,
    });
    await act(async () => state.sheet!.onTab("agent"));
    await act(async () => state.sheet!.onTab("token"));
    expect(state.sheet?.tokenForm).toEqual({ name: "CI script", mode: "approval-required" });
    await act(async () => state.sheet!.onCreateToken());
    const keys = dispatch.mock.calls
      .map(([command]) => command)
      .filter(({ type }) => type === "connection.token.create")
      .map((command) => (command as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    const made = state.sheet!.made!;
    expect(made).toEqual({ token: expect.stringMatching(/^ost_mcp_/u), url: address });
    await act(async () => state.sheet!.onTab("prompt"));
    expect(state.sheet?.made).toBe(made);
    // Claude's expected sign-in waits on the page rather than closing the sheet over the token.
    await act(async () => client.arriveSignIn({ consent: claude("c"), code: "137904" }));
    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.sheet).toMatchObject({ open: true, made });
    expect(section("waiting")?.rows).toHaveLength(1);
    // A refresh that fails gates the page, but does not take the token away.
    failing = true;
    await act(async () => {
      for (const listener of changed) listener();
    });
    await vi.waitFor(() => expect(section("read-failed")).toBeDefined());
    expect(state.sheet).toMatchObject({ open: true, made });
    // Done is the person's: then it is gone.
    await act(async () => state.sheet!.onClose());
    expect(state.sheet).toMatchObject({ open: false, made: null });
  });

  it("keeps a token being made through tab switches, and starts no second one until it answers", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    const dispatch = client.dispatch.bind(client);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const sent = vi.fn();
    vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type === "connection.token.create") {
        sent(command);
        await held;
      }
      return dispatch(command);
    });
    await open(client);
    await vi.waitFor(() => expect(connectRow().disabled).toBe(false));
    await act(async () => connectRow().onPress());
    await act(async () => state.sheet!.onTab("token"));
    await act(async () =>
      state.sheet!.onTokenForm({ name: "CI script", mode: "approval-required" }),
    );
    let creating!: Promise<void>;
    await act(async () => {
      creating = state.sheet!.onCreateToken();
    });
    // A second press in the same moment starts nothing.
    await act(async () => state.sheet!.onCreateToken());
    expect(sent).toHaveBeenCalledOnce();
    // Away and back before the Home answers: the same token is still being made.
    await act(async () => state.sheet!.onTab("agent"));
    await act(async () => state.sheet!.onUseToken("Claude Code"));
    expect(state.sheet).toMatchObject({
      tab: "token",
      creatingToken: true,
      tokenForm: { name: "CI script", mode: "approval-required" },
      made: null,
    });
    // Neither an edit nor another create starts a second token.
    await act(async () =>
      state.sheet!.onTokenForm({ name: "Another script", mode: "full-access" }),
    );
    expect(state.sheet?.tokenForm).toEqual({ name: "CI script", mode: "approval-required" });
    await act(async () => state.sheet!.onCreateToken());
    expect(sent).toHaveBeenCalledOnce();
    await act(async () => {
      release();
      await creating;
    });
    const made = state.sheet!.made!;
    expect(made).toEqual({ token: expect.stringMatching(/^ost_mcp_/u), url: address });
    expect(state.sheet?.creatingToken).toBe(false);
    // Once shown, nothing replaces it.
    await act(async () => state.sheet!.onCreateToken());
    expect(sent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ label: "CI script" }));
    expect(state.sheet?.made).toBe(made);
  });

  it("drops a token answered after the sheet closed, so an expected sign-in and a failed refresh still act", async () => {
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
    const dispatch = client.dispatch.bind(client);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type === "connection.token.create") await held;
      return dispatch(command);
    });
    await open(client);
    await vi.waitFor(() => expect(connectRow().disabled).toBe(false));
    await act(async () => connectRow().onPress());
    await act(async () => state.sheet!.onPick("claude"));
    await act(async () => state.sheet!.onExpect("claude"));
    await act(async () => state.sheet!.onTab("token"));
    await act(async () =>
      state.sheet!.onTokenForm({ name: "CI script", mode: "approval-required" }),
    );
    let creating!: Promise<void>;
    await act(async () => {
      creating = state.sheet!.onCreateToken();
    });
    // The person closes the sheet before the Home answers; the answer comes after.
    await act(async () => state.sheet!.onClose());
    await act(async () => {
      release();
      await creating;
    });
    expect(state.sheet).toMatchObject({ open: false, made: null });
    // Nothing is held over the closed sheet: Claude's expected sign-in opens its consent.
    await act(async () => client.arriveSignIn({ consent: claude("c"), code: "137904" }));
    await vi.waitFor(() =>
      expect(state.navigate).toHaveBeenCalledWith("AgentAuthorization", {
        deploymentId: "deployment-a",
        requestId: "c".repeat(43),
      }),
    );
    // Opened again, Connect starts clean, and a failed refresh closes it as it should.
    await vi.waitFor(() => expect(connectRow().disabled).toBe(false));
    await act(async () => connectRow().onPress());
    expect(state.sheet).toMatchObject({ open: true, made: null });
    failing = true;
    await act(async () => {
      for (const listener of changed) listener();
    });
    await vi.waitFor(() => expect(section("read-failed")).toBeDefined());
    expect(state.sheet).toMatchObject({ open: false, made: null });
  });

  it("keeps the sheet open through a failed refresh while a token is being made, so it is shown", async () => {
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
    const dispatch = client.dispatch.bind(client);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type === "connection.token.create") await held;
      return dispatch(command);
    });
    await open(client);
    await vi.waitFor(() => expect(connectRow().disabled).toBe(false));
    await act(async () => connectRow().onPress());
    await act(async () => state.sheet!.onTab("token"));
    await act(async () =>
      state.sheet!.onTokenForm({ name: "CI script", mode: "approval-required" }),
    );
    let creating!: Promise<void>;
    await act(async () => {
      creating = state.sheet!.onCreateToken();
    });
    // The list fails to refresh while the Home is still making the token.
    failing = true;
    await act(async () => {
      for (const listener of changed) listener();
    });
    await vi.waitFor(() => expect(section("read-failed")).toBeDefined());
    expect(state.sheet).toMatchObject({ open: true, made: null });
    await act(async () => {
      release();
      await creating;
    });
    expect(state.sheet).toMatchObject({
      open: true,
      made: { token: expect.stringMatching(/^ost_mcp_/u), url: address },
    });
  });
});

const address = "https://home.example/mcp";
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
function healing(
  reach: { state: string; since: string },
  operation: { intent: { action: string }; state: string } | null = null,
) {
  return {
    status: {
      access: {
        mode: "connect",
        route: { document: { route: { origin: "https://mac.connect.example" } } },
      },
      operation,
      reach,
    },
    error: null,
  };
}
function repairRow() {
  const found = section("notice")?.rows[1];
  if (found?.kind !== "button") throw new Error("No Try again row");
  return found;
}
function connectRow() {
  const found = section("connect")?.rows[0];
  if (found?.kind !== "button") throw new Error("No Connect an agent row");
  return found;
}

it("lists grants and creates a token with the same selected access form", async () => {
  const client = new MockHostClient({ latencyMs: 0, accessRulesAvailable: true });
  const dispatch = vi.spyOn(client, "dispatch");
  await open(client);
  await vi.waitFor(() =>
    expect(lines("connected")).toEqual(
      expect.arrayContaining([["Codex", expect.stringContaining("Everything I’ve allowed")]]),
    ),
  );
  await act(async () => connectRow().onPress());
  await act(async () => state.sheet!.onTab("token"));
  const get = (key: string) =>
    state.page?.sections.flatMap((s) => s.rows).find((r) => r.key === key);
  await vi.waitFor(() =>
    expect(get("everything")).toMatchObject({ selected: true, disabled: false }),
  );
  const name = get("name"),
    selected = get("selected");
  if (name?.kind !== "input" || selected?.kind !== "choice") throw new Error("no form");
  await act(async () => selected.onPress());
  const field = get("name");
  if (field?.kind !== "input") throw new Error("no field");
  await act(async () => field.onChange("CI script"));
  const create = get("create");
  if (create?.kind !== "primary" || create.disabled) throw new Error("cannot create");
  await act(async () => create.onPress());
  await vi.waitFor(() => expect(state.sheet?.made).toBeTruthy());
  expect(
    dispatch.mock.calls.find(([cmd]) => cmd.type === "connection.token.create")?.[0],
  ).toMatchObject({
    label: "CI script",
    grant: { scope: "selected", resources: [] },
    accessMode: "approval-required",
  });
});
