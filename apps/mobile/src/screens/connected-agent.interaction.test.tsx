// @vitest-environment happy-dom

import { agentBrowserRoom } from "@opensteer/client/test-support";
import { ThreadIdSchema } from "@opensteer/core";
import { readAsDrawn } from "./read-as-drawn.test-support.js";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { agentUseWords } from "@opensteer/client/access";
import { HostTransportError } from "@opensteer/client/connections";
import { agentWords, HostClientRequestError, mutationIdempotencyKey } from "@opensteer/client/host";
import { MockHostClient, mockConnectedAgents } from "@opensteer/client/mock";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  NativeSettingsPageProps,
  NativeSettingsRow,
  NativeSettingsSection,
} from "./native-settings-page.types.js";

interface AlertButton {
  readonly text: string;
  readonly onPress?: () => void;
}
const state = vi.hoisted(() => ({
  page: null as NativeSettingsPageProps | null,
  /** The gate stands in the page's place. */
  gate: false,
  sheet: null as NativeSettingsPageProps | null,
  alerts: [] as { title: string; body: string; buttons: readonly AlertButton[] }[],
  goBack: vi.fn(),
  navigate: vi.fn(),
  setOptions: vi.fn(),
  rename: null as null | {
    agents: { update: (...args: never[]) => Promise<unknown> };
    connection: { id: string; label: string; grantRevision?: number };
    onClose: () => void;
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios", Version: "26", select: (choices: { ios?: unknown }) => choices.ios },
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  Alert: {
    alert: (title: string, body: string, buttons: readonly AlertButton[]) =>
      state.alerts.push({ title, body, buttons }),
  },
}));
vi.mock("./external-agent-mark.js", () => ({ ExternalAgentMark: () => null }));
// The rename dialog as the page hands it over: what it renames and where it saves.
vi.mock("./rename-agent-dialog.js", () => ({
  RenameAgentDialog: (props: NonNullable<typeof state.rename>) => {
    state.rename = props;
    return null;
  },
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../ui/action-line.js", () => ({ ActionLine: () => null }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    goBack: state.goBack,
    navigate: state.navigate,
    setOptions: state.setOptions,
  }),
}));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => {
    state.gate = true;
    return null;
  },
  useAttachedHost: () => null,
}));
vi.mock("./native-settings-page.js", async () => {
  const { useEffect } = await import("react");
  return {
    NativeSettingsPage: (props: NativeSettingsPageProps) => {
      const sheet = props.sheet !== undefined;
      if (sheet) state.sheet = props;
      else state.page = readAsDrawn(props);
      useEffect(
        () => () => {
          if (sheet) state.sheet = null;
        },
        [sheet],
      );
      return (
        <>
          {props.sections.flatMap(({ rows }) =>
            rows.map((row) =>
              row.kind === "content" ? <div key={row.key}>{row.content}</div> : null,
            ),
          )}
        </>
      );
    },
  };
});

const { ConnectedAgentController } = await import("./connected-agent.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  document.body.replaceChildren();
  state.page = null;
  state.gate = false;
  state.sheet = null;
  state.rename = null;
  state.alerts = [];
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const grok = "mcn_00000000-0000-4000-8000-000000000001";
const claude = "mcn_00000000-0000-4000-8000-000000000002";
const trips = "mcn_00000000-0000-4000-8000-000000000003";
const shopHelper = "mcn_00000000-0000-4000-8000-000000000004";
const oldNotes = "mcn_00000000-0000-4000-8000-000000000005";
const oldSearch = "mcn_00000000-0000-4000-8000-000000000009";
const shopping = "bpr_00000000-0000-4000-8000-000000000003";
const macMini = "rnr_11111111-1111-4111-8111-111111111111";

async function open(
  connectionId: string,
  client = new MockHostClient({
    latencyMs: 0,
    connections: mockConnectedAgents("seeded").connections,
  }),
) {
  host = client;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root!.render(
      <ConnectedAgentController
        connectionId={connectionId}
        deploymentId="deployment-a"
        host={client}
      />,
    ),
  );
  await vi.waitFor(() =>
    expect(section("status") ?? section("now") ?? section("who")).toBeDefined(),
  );
  const more = section("options")?.rows.find((r) => r.key === "more");
  if (more?.kind === "button" && !more.disabled) await press(more);
  return client;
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
  if (target.kind !== "button" && target.kind !== "choice")
    throw new Error(`${target.kind} can't be pressed`);
  await act(async () => target.onPress());
}
async function turn(target: NativeSettingsRow, on: boolean) {
  if (target.kind !== "toggle") throw new Error(`${target.kind} is not a switch`);
  await act(async () => target.onChange(on));
}
async function answer(text: string) {
  const alert = state.alerts.at(-1);
  const button = alert?.buttons.find((candidate) => candidate.text === text);
  if (!button?.onPress) throw new Error(`no ${text} in ${alert?.title}`);
  await act(async () => button.onPress!());
}
const status = () => section("status")!.rows[0] as Extract<NativeSettingsRow, { kind: "status" }>;

describe("one connected agent on the phone", () => {
  it("says why with the gate when nothing of it was read and its Home can't be reached", async () => {
    host = new MockHostClient({ latencyMs: 0 });
    vi.spyOn(host.connection, "getSnapshot").mockReturnValue({
      ...host.connection.getSnapshot(),
      phase: "connecting",
      showInterruption: true,
    });
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root!.render(
        <ConnectedAgentController connectionId={grok} deploymentId="deployment-a" host={host!} />,
      ),
    );
    expect(state.gate).toBe(true);
    expect(state.page, "loading bars that never end").toBeNull();
  });

  it("says that the company refuses it, and still disconnects it", async () => {
    const client = await open(grok);
    expect(section("status")).toBeUndefined();
    await act(async () => client.mockCompany("limited"));
    expect(status()).toMatchObject({ label: "Not allowed by Acme.", tone: "neutral" });
    const rows = state.page!.sections.flatMap((each) => each.rows);
    expect(rows.some(({ label }) => label.startsWith("Disconnect"))).toBe(true);
  });

  it("opens its one thread from Activity, and keeps no Now or Earlier of its own", async () => {
    const client = new MockHostClient({ ...mockConnectedAgents("seeded"), latencyMs: 0 });
    client.mockAgentWork();
    await open(claude, client);
    expect(section("now")).toBeUndefined();
    expect(section("earlier")).toBeUndefined();
    expect(row("thread", "stop")).toMatchObject({ label: "Stop", kind: "button" });
    const thread = row("thread", "open-thread");
    expect(thread).toMatchObject({
      kind: "button",
      opens: true,
      label: agentWords("agent.activity.title"),
    });
    await press(thread);
    expect(state.navigate).toHaveBeenCalledWith("AgentView", {
      deploymentId: "deployment-a",
      connectionId: claude,
    });
  });

  it("names it plainly in the navigation title, isolated, as the person's own list does", async () => {
    await open(grok);
    expect(state.setOptions).toHaveBeenLastCalledWith({ title: "\u2068Grok\u2069" });
  });

  it("distinguishes the verified destination from the name the agent claims", async () => {
    const {
      identity: _identity,
      identityAtConsent: _record,
      ...agent
    } = mockConnectedAgents("seeded").connections.find((c) => c.id === claude)!;
    await open(
      claude,
      new MockHostClient({ latencyMs: 0, connections: [{ ...agent, label: "My helper" }] }),
    );
    expect(state.setOptions).toHaveBeenLastCalledWith({ title: "\u2068My helper\u2069" });
    expect(readAsDrawn(row("who", "who").label)).toBe(
      "Access goes to claude.ai. It calls itself “Claude”, not verified.",
    );
  });

  it("renames it in place, against the revision it was read at, and the title follows", async () => {
    await open(trips);
    const name = row("about", "name");
    expect(name).toMatchObject({ kind: "button", detail: "Trip planner", opens: true });
    await press(name);
    const dialog = () => state.rename;
    expect(dialog()?.connection).toMatchObject({ id: trips, label: "Trip planner" });
    const { renameConnectedAgent } = await import("@opensteer/client/host");
    await act(async () => {
      await renameConnectedAgent(
        dialog()!.agents as never,
        dialog()!.connection as never,
        "  Weekend trips  ",
      );
    });
    await vi.waitFor(() =>
      expect(state.setOptions).toHaveBeenLastCalledWith({ title: "\u2068Weekend trips\u2069" }),
    );
  });

  it("keeps Disconnect progress visible while the agent is still at work", async () => {
    const seed = mockConnectedAgents("seeded");
    const fixture = seed.connections.find(({ id }) => id === shopHelper)!;
    const client = new MockHostClient({
      ...seed,
      connections: seed.connections.map((connection) =>
        connection.id === claude
          ? { ...connection, revokedAt: fixture.revokedAt, state: fixture.state }
          : connection,
      ),
      latencyMs: 0,
    });
    client.mockAgentWork();
    await open(claude, client);
    expect(section("status")?.rows[0]).toMatchObject({ label: "Stopping its work" });
    expect(status().steps?.map(({ state }) => state)).toEqual(["done", "current", "pending"]);
  });

  it.each([390, 1440])(
    "shows an active connection after verification is withdrawn at %d px",
    async (width) => {
      vi.spyOn(window, "innerWidth", "get").mockReturnValue(width);
      const connections = mockConnectedAgents("seeded").connections;
      const connection = connections.find(({ label }) => label === "ChatGPT")!;
      const client = new MockHostClient({
        latencyMs: 0,
        connections: [{ ...connection, verificationWithdrawnAt: "2026-11-20T11:00:00.000Z" }],
      });
      await open(connection.id, client);
      expect(row("withdrawn", "withdrawn").label).toMatch(/^No longer verified since /u);
      // Its name is the title; the who rows add only where its access goes.
      // What the origin is (outside name quoted), then the origin, which the row draws as an address.
      expect(section("who")?.rows).toEqual([
        expect.objectContaining({
          addressIn: "detail",
          detail: "https://chatgpt.com",
          label: "Holds the access: “ChatGPT”",
        }),
      ]);
      expect(section("withdrawn")?.footer?.text).toBe("Check its last action or disconnect it.");
      expect(readAsDrawn(row("withdrawn", "disconnect").label)).toBe("Disconnect “ChatGPT”");
    },
  );

  it("shows what it can use, its mode, and who it says it is while idle", async () => {
    await open(trips);
    expect(state.setOptions).toHaveBeenCalledWith({ title: "\u2068Trip planner\u2069" });
    expect(section("now")).toBeUndefined();
    expect(section("status")).toBeUndefined();
    const keys = state.page!.sections.map(({ key }) => key);
    expect(keys.filter((key) => key !== "devices" && key !== "plugins")).toEqual([
      "thread",
      "who",
      "may-use",
      "mode",
      "options",
      "scope",
      "tasks",
      "about",
      "end",
    ]);
    // Each device and plugin is a row that opens in place; the summary says what is shared.
    expect(section("scope")?.footer?.text).toBe("Tasks");
    expect(row("devices", `device:${macMini}`)).toMatchObject({
      kind: "button",
      expanded: false,
      label: "Mac mini",
      symbol: expect.any(String),
      value: "Files and commands with Tasks",
    });
    await press(row("plugins", "more"));
    // A plugin is a switch, unless it has several accounts or computers: its row opens those.
    expect(
      section("plugins")?.rows.flatMap(({ key, kind }) => (kind === "toggle" ? [] : [[key, kind]])),
    ).toEqual([
      ["more", "button"],
      ["plugin:plg_gmail", "button"],
      ["plugin:plg_apple_messages", "button"],
    ]);
    expect(row("tasks", "tasks")).toMatchObject({ value: true });
    // A mode this page doesn't offer still says what it is.
    expect(row("mode", "current")).toMatchObject({ kind: "text", label: "Auto" });
    expect(section("earlier")).toBeUndefined();
    expect(
      section("about")?.rows.map((candidate) => [
        candidate.label,
        "detail" in candidate ? candidate.detail : null,
      ]),
    ).toEqual([
      // Its name is the person's own word for it, and opens to be changed.
      ["Name", "Trip planner"],
      ["Calls itself", "TravelBot Agent"],
      ["Address it uses", "https://trips.example"],
      // The day it was added, never read as where it stands now.
      ["Added", expect.any(String)],
      ["Ends if unused", expect.any(String)],
    ]);
    expect(readAsDrawn(row("end", "disconnect"))).toMatchObject({
      label: "Disconnect “Trip planner”",
      destructive: true,
    });
  });

  it("saves a browser switch immediately and shows the warning only while on", async () => {
    const client = await open(grok);
    const dispatch = vi.spyOn(client, "dispatch");
    await press(row("options", "more"));
    expect(section("mode")?.title).toBe("Before it makes changes");
    expect(section("scope")).toBeUndefined();
    const profile = () => row("may-use", "profile:" + shopping);
    expect(profile()).toMatchObject({
      kind: "toggle",
      value: true,
      detail: expect.stringContaining("It can use and copy every sign-in in this browser."),
    });
    await turn(profile(), false);
    await vi.waitFor(() => expect(profile()).toMatchObject({ value: false, disabled: false }));
    expect(profile()).toMatchObject({ detail: "Saved" });
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "connection.update", connectionId: grok }),
    );
    expect(state.alerts).toHaveLength(0);
  });

  it("saves each change against the revision it was made on", async () => {
    const client = await open(grok);
    const dispatch = vi.spyOn(client, "dispatch");
    expect(section("mode")?.rows.map(({ key }) => key)).toEqual([
      "approval-required",
      "full-access",
    ]);
    const tasks = row("tasks", "tasks");
    if (tasks.kind !== "toggle") throw new Error("Tasks is a switch");
    await act(async () => tasks.onChange(true));
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "connection.update",
        connectionId: grok,
        expectedRevision: 1,
        grant: {
          scope: "selected",
          tasks: true,
          resources: [{ kind: "browser-profile", profileId: shopping }],
        },
      }),
    );
    // Said on the switch itself, where the person is looking, and nowhere else.
    await vi.waitFor(() =>
      expect(row("tasks", "tasks")).toMatchObject({ detail: expect.stringMatching(/ · Saved$/u) }),
    );
    expect(section("note")).toBeUndefined();
    await press(row("mode", "full-access"));
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "connection.update",
        expectedRevision: 2,
        accessMode: "full-access",
      }),
    );
    expect(dispatch.mock.lastCall![0]).not.toHaveProperty("grant");
  });

  it("shows what is set now when another device changed it first", async () => {
    const client = await open(grok);
    const real = client.dispatch.bind(client);
    vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type === "connection.update")
        throw new HostClientRequestError({ code: "conflict", message: "changed", status: 409 });
      return real(command);
    });
    await press(row("mode", "full-access"));
    await vi.waitFor(() =>
      expect(section("conflict")?.footer?.text).toBe(
        "This changed on another device. Showing what’s set now.",
      ),
    );
    expect(row("mode", "approval-required")).toMatchObject({ selected: true });
    expect(section("error")).toBeUndefined();
  });

  it("asks before limiting an agent that could do everything", async () => {
    const client = await open(claude);
    const dispatch = vi.spyOn(client, "dispatch");
    await press(row("scope", "selected"));
    expect(state.alerts.at(-1)).toMatchObject({
      title: "Limit “\u2068Claude\u2069” to what you choose?",
      body: "It stops being able to use anything you don’t pick.",
    });
    expect(dispatch).not.toHaveBeenCalled();
    await answer("Limit");
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "connection.update",
        grant: { scope: "selected", tasks: false, resources: [] },
      }),
    );
  });

  it("saves each thing on a device as it is chosen, creating a new profile first", async () => {
    const client = new MockHostClient({
      latencyMs: 0,
      connections: mockConnectedAgents("seeded").connections,
    });
    const getAccess = client.getAccess;
    vi.spyOn(client, "getAccess").mockImplementation(async () => {
      const access = await getAccess();
      if (access.reach) delete access.reach.browserOnUpdate;
      return access;
    });
    await open(grok, client);
    const real = client.dispatch.bind(client);
    const created = "bpr_00000000-0000-4000-8000-0000000000aa";
    const dispatch = vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type === "browser.profile.create")
        return {
          type: "browser.profile.create",
          profile: { id: created, name: "Grok", homeRunnerId: null },
        } as never;
      return real(command);
    });
    const mac = `device:${macMini}`;
    await press(row("devices", mac));
    expect(dispatch).not.toHaveBeenCalled();
    await turn(row("may-use", "new"), true);
    expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual([
      "browser.profile.create",
      "connection.update",
    ]);
    expect(dispatch.mock.calls[1]![0]).toMatchObject({
      grant: {
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "browser-profile", profileId: shopping },
          { kind: "browser-profile", profileId: created },
        ],
      },
    });
  });

  it("explains the empty grant and a full computer on the agent’s page", async () => {
    const client = new MockHostClient({
      latencyMs: 0,
      connections: mockConnectedAgents("seeded").connections.map((connection) =>
        connection.id === grok
          ? { ...connection, grant: { scope: "selected" as const, tasks: false, resources: [] } }
          : connection,
      ),
    });
    vi.spyOn(client, "getSnapshot").mockReturnValue({
      ...client.getSnapshot(),
      ...agentBrowserRoom(macMini, 0),
    });
    await open(grok, client);
    expect(row("may-use", "new")).toMatchObject({
      value: false,
      disabled: true,
      detail: "No room for another browser on Mac mini right now.",
    });
    expect(section("may-use")?.footer?.text).toBe(
      "It can’t use anything yet. Switch something on here.",
    );
  });

  it("keeps the saved access when another profile takes the last place", async () => {
    const client = new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("seeded") });
    vi.spyOn(client, "getSnapshot").mockReturnValue({
      ...client.getSnapshot(),
      ...agentBrowserRoom(macMini, 1),
    });
    await open(grok, client);
    vi.spyOn(client, "dispatch").mockRejectedValueOnce(
      new HostClientRequestError({
        code: "conflict",
        message: "This cloud browser has one profile.",
        status: 409,
      }),
    );
    await turn(row("may-use", "new"), true);
    expect(section("conflict")).toBeUndefined();
    expect(section("note")).toBeUndefined();
    expect(row("may-use", "new")).toMatchObject({
      value: false,
      disabled: true,
      detail: "No room for another browser on Mac mini right now.",
    });
    expect(row("may-use", `profile:${shopping}`)).toMatchObject({ value: true });
  });

  it("makes one profile for the agent and shows it as on, not offering another", async () => {
    const client = await open(grok);
    const dispatch = vi.spyOn(client, "dispatch");
    const mac = `device:${macMini}`;
    await press(row("devices", mac));
    await turn(row("may-use", "new"), true);
    const profiles = () =>
      client.getSnapshot().browserProfiles.filter(({ name }) => name === "Grok’s browser");
    await vi.waitFor(() =>
      expect(
        section("may-use")?.rows.find(({ label }) => label === "Grok’s browser"),
      ).toMatchObject({
        detail: expect.stringContaining("It can use and copy every sign-in in this browser."),
        value: true,
      }),
    );
    expect(profiles()).toHaveLength(1);
    expect(profiles()[0]?.madeFor).toBe(grok);
    expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual(["connection.update"]);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      newBrowser: { homeRunnerId: expect.any(String) },
    });
    expect(dispatch.mock.calls[0]![0]).not.toHaveProperty("sawSignInWarning");
    expect(section("may-use")?.rows.some(({ key }) => key === "new")).toBe(false);
  });

  it("keeps a saved plugin in place after taking its last choice away", async () => {
    const connection = mockConnectedAgents("seeded").connections.find((c) => c.id === grok)!;
    await open(
      grok,
      new MockHostClient({
        latencyMs: 0,
        connections: [
          {
            ...connection,
            grant: {
              scope: "selected",
              tasks: false,
              resources: [
                {
                  kind: "plugin",
                  target: { kind: "installed", pluginId: "plg_linear" },
                  access: "read-write",
                },
              ],
            },
          },
        ],
      }),
    );
    expect(row("plugins", "more")).toMatchObject({ expanded: false, label: "14 more plugins" });
    await press(row("plugins", "more"));
    await turn(row("plugins", "plugin:plg_linear"), false);
    await vi.waitFor(() =>
      expect(row("plugins", "plugin:plg_linear")).toMatchObject({ value: false, disabled: false }),
    );
    expect(section("plugins")?.rows[0]?.key).toBe("plugin:plg_linear");
    await press(row("plugins", "more"));
    expect(section("plugins")?.rows.map((r) => r.key)).toEqual(["more"]);
    expect(row("plugins", "more")).toMatchObject({ label: "15 plugins" });
  });
  it("saves read-only for the agent where the person's own limit already leaves no more", async () => {
    const client = await open(grok);
    const dispatch = vi.spyOn(client, "dispatch");
    const gmail = "plugin:plg_gmail";
    // It has two accounts, so its row opens them, none chosen, instead of being a switch.
    await press(row("plugins", "more"));
    await press(row("plugins", gmail));
    const headings = () =>
      section("plugins")!.rows.flatMap((each) =>
        each.kind === "text" && each.role === "heading" ? [each.label] : [],
      );
    expect(headings()).toEqual(["Choose which accounts it can use."]);
    for (const account of [0, 1]) {
      // A switch, which says what a tap does; "No access" beside it would say it twice.
      const shown = row("plugins", `${gmail}:${account}`);
      expect(shown).toMatchObject({
        kind: "toggle",
        value: false,
        spoken: expect.stringMatching(/, Gmail$/u),
      });
      expect(shown).not.toHaveProperty("detail");
      await turn(shown, true);
      await vi.waitFor(() =>
        expect(row("plugins", `${gmail}:${account}`)).toMatchObject({
          value: true,
          disabled: false,
        }),
      );
    }
    // The tools it may use are a list of their own.
    expect(headings()).toHaveLength(2);
    // Given, it is the same row over the same accounts, with one act that takes it all away.
    expect(row("plugins", gmail)).toMatchObject({ kind: "button", expanded: true });
    await press(row("plugins", `${gmail}:everywhere`));
    await vi.waitFor(() =>
      expect(row("plugins", `${gmail}:everywhere`)).toMatchObject({
        label: "Bring back Gmail",
        disabled: false,
      }),
    );
    expect(row("plugins", `${gmail}:1`)).toMatchObject({ value: false });
    // Said where the change was, not still at the account changed before it.
    await vi.waitFor(() => expect(row("plugins", gmail)).toMatchObject({ detail: "Saved" }));
    for (const account of [0, 1])
      expect(row("plugins", `${gmail}:${account}`)).not.toHaveProperty("detail");
    await press(row("plugins", `${gmail}:everywhere`));
    await vi.waitFor(() =>
      expect(row("plugins", `${gmail}:everywhere`)).toMatchObject({
        label: "Turn off Gmail",
        disabled: false,
      }),
    );
    await vi.waitFor(() =>
      expect(row("plugins", `${gmail}:all`)).toMatchObject({
        label: "All tools you allow",
        selected: true,
        disabled: false,
      }),
    );
    expect(row("plugins", `${gmail}:limit`).label).toBe(
      "You allow only read-only tools for alex@work.example.",
    );
    await press(row("plugins", `${gmail}:readOnly`));
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "connection.update",
        grant: expect.objectContaining({
          resources: expect.arrayContaining([
            expect.objectContaining({ kind: "plugin", access: "read" }),
          ]),
        }),
      }),
    );
  });

  it("disconnects after confirming: Revoked at once, then the outcome the Home reports, then removes it", async () => {
    const client = await open(grok);
    const list = client.rpc["connections.list"];
    const held: (() => void)[] = [];
    Object.defineProperty(client.rpc, "connections.list", {
      value: vi.fn(
        (...args: Parameters<typeof list>) =>
          new Promise((done) => held.push(() => done(list(...args)))),
      ),
      configurable: true,
    });
    const dispatch = vi.spyOn(client, "dispatch");
    await press(row("end", "disconnect"));
    expect(state.alerts.at(-1)).toMatchObject({
      title: "Disconnect “\u2068Grok\u2069”?",
      body: "It stops right away and can’t use anything again unless you connect it again. Tabs it was using stay open so you can check them.",
    });
    expect(dispatch).not.toHaveBeenCalled();
    await answer("Disconnect");
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "connection.revoke", connectionId: grok }),
    );
    await vi.waitFor(() =>
      expect(readAsDrawn(status().label)).toBe("“Grok” can’t do anything now"),
    );
    expect(status().steps?.map((step) => step.state)).toEqual(["done", "current", "pending"]);
    expect(section("scope")).toBeUndefined();
    Object.defineProperty(client.rpc, "connections.list", { value: list, configurable: true });
    await act(async () => {
      for (const release of held) release();
    });
    await vi.waitFor(() => expect(status()).toMatchObject({ label: "Disconnected", tone: "good" }));
    expect(section("status")?.footer?.text).toContain("everything it was doing has stopped");
    await press(row("end", "remove"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "connection.remove", connectionId: grok }),
    );
    expect(state.goBack).toHaveBeenCalledOnce();
  });

  it("keeps Stopping and a lost last action apart, with nothing to disconnect or remove", async () => {
    await open(shopHelper);
    expect(status()).toMatchObject({ label: "Stopping its work" });
    expect(readAsDrawn(section("status")?.footer?.text ?? "")).toContain(
      "“Shop helper” already can’t use anything",
    );
    expect(section("uncertain")?.rows[0]).toMatchObject({
      tone: "attention",
      label: "Check its last action",
    });
    expect(section("end")).toBeUndefined();
  });

  it("offers Remove from list for a stopped agent", async () => {
    await open(oldNotes);
    expect(status()).toMatchObject({ label: "Disconnected", tone: "good" });
    expect(row("end", "remove").label).toBe("Remove from list");
  });

  it("shows an expired agent with its quoted reconnect sentence and Remove from list", async () => {
    await open(oldSearch);
    expect(status()).toMatchObject({ label: "Expired", tone: "neutral" });
    expect(readAsDrawn(section("status")?.footer?.text ?? "")).toContain(
      "Connect it again from “Old search agent” to use it.",
    );
    expect(row("end", "remove").label).toBe("Remove from list");
  });

  it("stays on the page, saying why, when Remove from list was not confirmed", async () => {
    const client = await open(oldNotes);
    vi.spyOn(client, "dispatch").mockRejectedValue(
      new HostClientRequestError({ code: "unavailable", message: "down", status: 503 }),
    );
    await press(row("end", "remove"));
    await vi.waitFor(() => expect(section("error")?.footer?.tone).toBe("danger"));
    expect(state.goBack).not.toHaveBeenCalled();
  });

  it("says when an agent isn't connected anymore", async () => {
    host = new MockHostClient({ latencyMs: 0 });
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root!.render(
        <ConnectedAgentController connectionId={grok} deploymentId="deployment-a" host={host!} />,
      ),
    );
    await vi.waitFor(() =>
      expect(row("gone", "gone").label).toBe("This agent isn’t connected anymore."),
    );
  });
});

/** Pauses Workshop, as a person does on Messaging: its chats pause with it. */
async function pauseWorkshop(client: MockHostClient) {
  const dashboard = await client.rpc["channels.get"]({});
  if (!dashboard.ok) throw new Error("No messaging accounts");
  const workshop = dashboard.data.connections.find(
    ({ displayName }) => displayName === "Workshop",
  )!;
  await client.dispatch({
    type: "channel.connection.status.set",
    connectionId: workshop.id,
    status: "paused",
    idempotencyKey: mutationIdempotencyKey("channel-status"),
  });
}

describe("a chat on the phone", () => {
  const chat = (n: number) => `mcn_00000000-0000-4000-8000-0000000000c${n}`;
  const chats = () => new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("chats") });
  /** The Home takes each Stop of a Run; the Run ends only when the test lets it. */
  const holdInterrupts = (client: MockHostClient) => {
    const held: Extract<Parameters<MockHostClient["dispatch"]>[0], { type: "run.interrupt" }>[] =
      [];
    const real = client.dispatch.bind(client);
    vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type !== "run.interrupt") return real(command);
      held.push(command);
      return { type: "run.interrupt", wasDuplicate: false };
    });
    return held;
  };

  it("shows where a live chat listens, who can give it work, its work with Stop, and Disconnect", async () => {
    const client = await open(chat(1), chats());
    expect(row("chat-where", "where").label).toBe("Direct messages to “Workshop” on Slack");
    expect(row("chat-speakers", "speakers")).toMatchObject({
      label: "You, as “Tim”",
      detail:
        "Only messages you send as “Tim” give this agent work. To use another account, add it on Messaging: the new one replaces this one.",
    });
    expect(section("chat-speakers")?.footer?.text).toBe(
      "This is chosen when the chat is added and can’t be changed. To change it, disconnect this chat and add it again.",
    );
    const interrupts = holdInterrupts(client);
    await press(row("chat-tasks", "thr_00000000-0000-4000-8000-0000000000c1-stop"));
    expect(interrupts).toEqual([
      expect.objectContaining({
        threadId: "thr_00000000-0000-4000-8000-0000000000c1",
        runId: "run_00000000-0000-4000-8000-0000000000c1",
      }),
    ]);
    // Taken, and the task still runs until its device answers: it says so, and asks no second time.
    expect(row("chat-tasks", "thr_00000000-0000-4000-8000-0000000000c1-stop")).toMatchObject({
      label: "Stopping…",
      disabled: true,
    });
    expect(readAsDrawn(row("end", "disconnect").label)).toBe("Disconnect “Slack”");
  });

  it("ends Stopping… when the Run ends, as the task's own updates say, and gives its next Run a Stop of its own", async () => {
    const client = await open(chat(1), chats());
    const task = "thr_00000000-0000-4000-8000-0000000000c1";
    const key = `${task}-stop`;
    const real = client.dispatch.bind(client);
    const interrupts = holdInterrupts(client);
    await press(row("chat-tasks", key));
    expect(row("chat-tasks", key)).toMatchObject({ label: "Stopping…", disabled: true });
    // Its device answers: the Run ends, and nothing about the connection changes.
    const changed = vi.fn();
    const unsubscribe = client.subscribeConnectionsChanged(changed);
    await act(async () => void (await real(interrupts[0]!)));
    await vi.waitFor(() =>
      expect(section("chat-tasks")?.rows.map(({ key }) => key)).not.toContain(key),
    );
    expect(row("chat-tasks", task)).toMatchObject({ detail: "Not running" });
    expect(changed).not.toHaveBeenCalled();
    unsubscribe();
    // The task is given more work: a new Run, which has a Stop of its own. The preview's reply
    // waits on a timer that is held here, so the Run is still at work when it is stopped.
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    await act(async () => client.resumeThreadInputQueue(task));
    void real({
      type: "thread.sendMessage",
      threadId: ThreadIdSchema.parse(task),
      content: [{ type: "text", text: "One more thing" }],
      delivery: "queue",
      idempotencyKey: "chat-next-run",
    });
    const stoppable = () =>
      section("chat-tasks")?.rows.some((candidate) => candidate.key === key) === true;
    for (let step = 0; step < 50 && !stoppable(); step++)
      await act(async () => void (await vi.advanceTimersToNextTimerAsync()));
    expect(row("chat-tasks", key)).toMatchObject({ label: "Stop", disabled: false });
    await press(row("chat-tasks", key));
    vi.useRealTimers();
    expect(interrupts).toHaveLength(2);
    expect(new Set(interrupts.map(({ runId }) => runId)).size).toBe(2);
  });

  it("shows a Stop in flight as Stopping and sends no second one", async () => {
    const client = await open(chat(1), chats());
    let finish = () => {};
    const real = client.dispatch.bind(client);
    const stop = vi
      .spyOn(client, "dispatch")
      .mockImplementation((command) =>
        command.type === "run.interrupt"
          ? new Promise(
              (done) => (finish = () => done({ type: "run.interrupt", wasDuplicate: false })),
            )
          : real(command),
      );
    const key = "thr_00000000-0000-4000-8000-0000000000c1-stop";
    await press(row("chat-tasks", key));
    expect(row("chat-tasks", key)).toMatchObject({ label: "Stopping…", disabled: true });
    await press(row("chat-tasks", key));
    expect(stop.mock.calls.filter(([command]) => command.type === "run.interrupt")).toHaveLength(1);
    await act(async () => finish());
    // Taken: it reads Stopping… until the Home says the task no longer runs.
    expect(row("chat-tasks", key)).toMatchObject({ label: "Stopping…", disabled: true });
  });

  it("keeps what a paused chat holds on screen when an edit met a newer one", async () => {
    const client = await open(chat(3), chats());
    const real = client.dispatch.bind(client);
    vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type === "connection.update")
        throw new HostClientRequestError({ code: "conflict", message: "changed", status: 409 });
      return real(command);
    });
    await press(row("mode", "auto"));
    await vi.waitFor(() =>
      expect(section("conflict")?.footer?.text).toBe(
        "This changed on another device. Showing what’s set now.",
      ),
    );
    expect(section("status")?.footer?.text).toContain(
      "Messages sent while this is paused arrive when it’s back;",
    );
  });

  it.each([
    [2, "Messages sent while this is paused are not delivered."],
    [
      3,
      "Messages sent while this is paused arrive when it’s back; one sent more than an hour before is answered that it came too late.",
    ],
    [4, "It says: Slack says the token was revoked."],
  ])(
    "says what a paused chat holds and what becomes of what is sent to it (chat %i)",
    async (n, sentence) => {
      const client = chats();
      // #team speaks through Workshop: paused only once Workshop is.
      if (n === 2) await pauseWorkshop(client);
      await open(chat(n), client);
      expect(status()).toMatchObject({ label: "Paused", tone: "attention" });
      expect(section("status")?.footer?.text).toContain(sentence);
      expect(section("end")?.rows[0]?.label).toMatch(/^Disconnect /u);
    },
  );

  it.each(["approval-required", "full-access"] as const)(
    "describes sign-ins for a chat for you alone with everything allowed in %s",
    async (accessMode) => {
      const scene = mockConnectedAgents("chats");
      const connections = scene.connections.map((item) =>
        item.id === chat(1)
          ? { ...item, accessMode, grant: { scope: "everything" as const } }
          : item,
      );
      await open(chat(1), new MockHostClient({ latencyMs: 0, ...scene, connections }));
      await vi.waitFor(() => expect(section("scope")).toBeDefined());
      const text = section("scope")?.footer?.text;
      expect(section("tasks")).toBeUndefined();
      expect(text?.split(agentUseWords.everyBrowser)).toHaveLength(2);
      expect(text?.includes(agentUseWords.settings)).toBe(accessMode === "full-access");
    },
  );

  it("offers an anyone chat only what it may hold, and limits a chat with its tasks kept", async () => {
    await open(chat(2), chats());
    const labels = (state.page?.sections ?? []).flatMap((s) => s.rows.map((r) => r.label));
    expect(labels).not.toContain(agentWords("consent.scope.everything.label"));
    const keys = state.page!.sections.map(({ key }) => key);
    expect(keys).toContain("plugins");
    // No device, browser profile or switch for the tasks every chat has.
    expect(keys).not.toContain("devices");
    expect(keys).not.toContain("profiles");
    expect(keys).not.toContain("tasks");
    // A chat for you alone that can do everything is limited with Tasks kept, never refused.
    const scene = mockConnectedAgents("chats");
    const everything = scene.connections.map((row) =>
      row.id === chat(1) ? { ...row, grant: { scope: "everything" as const } } : row,
    );
    const owner = new MockHostClient({ latencyMs: 0, ...scene, connections: everything });
    host?.dispose();
    act(() => root?.unmount());
    await open(chat(1), owner);
    const dispatch = vi.spyOn(owner, "dispatch");
    await press(row("scope", "selected"));
    await answer(agentWords("agent.narrow.confirm"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "connection.update",
        grant: { scope: "selected", tasks: true, resources: [] },
      }),
    );
  });

  it("says, where an anyone chat's mode is chosen, what the people there can have it do", async () => {
    await open(chat(2), chats());
    // The conversation's name is someone else's: drawn as a name, in quotation marks.
    expect(readAsDrawn(row("mode", "auto"))).toMatchObject({
      detail:
        "People in “#team” can have it act without asking you whenever the engine’s own safety check allows it. That can reach files outside its folder.",
    });
    expect(readAsDrawn(row("mode", "full-access"))).toMatchObject({
      detail:
        "Never asks. People in “#team” can have it do anything on its computer that your user account can.",
    });
    expect(row("mode", "approval-required")).toMatchObject({
      detail: "Asks you before anything that changes something.",
    });
    // A chat that answers only you reads as a connected agent does: its tasks work in Agent home.
    host?.dispose();
    act(() => root?.unmount());
    await open(chat(1), chats());
    // A chat has no direct actions: each of the four modes means something for its tasks.
    expect(section("mode")?.rows.map(({ key }) => key)).toEqual([
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ]);
    expect(row("mode", "full-access")).toMatchObject({
      detail:
        "Never asks. It can change anything in your Agent home, and anything else on that computer that your user account can.",
    });
  });

  it("says a chat's page could not be read when the read failed, never that it is gone", async () => {
    const client = chats();
    Object.defineProperty(client.rpc, "connections.list", {
      value: vi.fn(async () => {
        throw new HostClientRequestError({ code: "internal", message: "down", status: 503 });
      }),
      configurable: true,
    });
    host = client;
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root!.render(
        <ConnectedAgentController
          connectionId={chat(1)}
          deploymentId="deployment-a"
          host={client}
        />,
      ),
    );
    await vi.waitFor(() => expect(section("unreadable")).toBeDefined());
    expect(row("unreadable", "unreadable").label).toBe("Couldn’t read your connected agents.");
    expect(section("gone")).toBeUndefined();
  });

  it("after a refresh fails on a page read before, offers only Try again", async () => {
    const client = chats();
    const changed: (() => void)[] = [];
    const subscribe = client.subscribeConnectionsChanged.bind(client);
    vi.spyOn(client, "subscribeConnectionsChanged").mockImplementation((listener) => {
      changed.push(listener);
      return subscribe(listener);
    });
    await open(chat(1), client);
    expect(section("chat-where")).toBeDefined();
    Object.defineProperty(client.rpc, "connections.list", {
      value: vi.fn(async () => {
        throw new HostClientRequestError({ code: "internal", message: "down", status: 503 });
      }),
      configurable: true,
    });
    await act(async () => {
      for (const listener of changed) listener();
    });
    await vi.waitFor(() => expect(section("read-failed")).toBeDefined());
    // Every row that acts, found by enumeration: only Try again.
    const acting = (state.page?.sections ?? []).flatMap((candidate) =>
      candidate.rows
        .filter(
          (candidateRow) =>
            (candidateRow.kind === "button" && !candidateRow.opens) ||
            candidateRow.kind === "toggle" ||
            candidateRow.kind === "input" ||
            candidateRow.kind === "choice" ||
            candidateRow.kind === "chips",
        )
        .map((candidateRow) => candidateRow.label),
    );
    expect(acting).toEqual(["Try again"]);
  });

  it("shows a chat none of a signed-in agent's identity lines", async () => {
    await open(chat(2), chats());
    expect(section("who")).toBeUndefined();
    const labels = (state.page?.sections ?? []).flatMap((s) => s.rows.map((r) => r.label));
    for (const id of ["agent.about.says", "agent.about.origin"] as const)
      expect(labels, id).not.toContain(agentWords(id));
    expect(labels.join(" ")).not.toMatch(/Says it is|an app on a computer/u);
  });

  it("says a reply may have been sent, never that it failed", async () => {
    await open(chat(4), chats());
    expect(row("chat-unknown", "unknown").label).toBe(
      "1 reply may have been sent. Opensteer couldn’t confirm it arrived, so it won’t send it again.",
    );
  });

  it("says why an ended chat ended, and offers no Stop, Disconnect or resume", async () => {
    await open(chat(5), chats());
    expect(row("chat-ended", "ended").label).toBe(
      "You disconnected it. To use it again, add the chat again on Messaging.",
    );
    const buttons = (state.page?.sections ?? []).flatMap((s) =>
      s.rows.filter((r) => r.kind === "button").map((r) => r.label),
    );
    expect(buttons.filter((label) => /^(Stop|Disconnect|Resume)/u.test(label))).toEqual([]);
  });

  it("says who can give a chat work when nobody is linked as you yet", async () => {
    await open(chat(4), chats());
    expect(row("chat-speakers", "speakers")).toMatchObject({
      label: "You, once you add your account",
      detail:
        "Opensteer doesn’t know which Slack account is yours yet. Add yours on Messaging; until then, nothing sent here gives this agent work.",
    });
  });

  it("says a chat ended with its account", async () => {
    const client = chats();
    const dashboard = await client.rpc["channels.get"]({});
    if (!dashboard.ok) throw new Error("No messaging accounts");
    await client.dispatch({
      type: "channel.connection.status.set",
      connectionId: dashboard.data.connections.find(({ displayName }) => displayName === "On-call")!
        .id,
      status: "revoked",
      idempotencyKey: mutationIdempotencyKey("channel-remove"),
    });
    await open(chat(4), client);
    await vi.waitFor(() =>
      expect(row("chat-ended", "ended").label).toBe(
        "Its messaging account was disconnected. To use it again, add the chat again on Messaging.",
      ),
    );
  });

  it("says it couldn't confirm the task was stopped when the answer is lost, and keeps Stop enabled", async () => {
    const client = await open(chat(1), chats());
    const real = client.dispatch.bind(client);
    vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type !== "run.interrupt") return real(command);
      throw new HostTransportError("timed-out");
    });
    await press(row("chat-tasks", "thr_00000000-0000-4000-8000-0000000000c1-stop"));
    await vi.waitFor(() => expect(state.alerts.at(-1)?.title).toBe("Stop"));
    expect(state.alerts.at(-1)?.body).toContain("Couldn't confirm the task was stopped.");
    expect(row("chat-tasks", "thr_00000000-0000-4000-8000-0000000000c1-stop")).toMatchObject({
      label: "Stop",
      disabled: false,
    });
  });

  it("says why a task could not be stopped, in words, never the raw error", async () => {
    const client = await open(chat(1), chats());
    const real = client.dispatch.bind(client);
    vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type !== "run.interrupt") return real(command);
      throw new HostClientRequestError({ code: "unavailable", message: "down", status: 503 });
    });
    await press(row("chat-tasks", "thr_00000000-0000-4000-8000-0000000000c1-stop"));
    await vi.waitFor(() => expect(state.alerts.at(-1)?.title).toBe("Stop"));
    expect(state.alerts.at(-1)?.body).toBeTruthy();
    expect(state.alerts.at(-1)?.body).not.toContain("down");
    expect(row("chat-tasks", "thr_00000000-0000-4000-8000-0000000000c1-stop")).toMatchObject({
      label: "Stop",
      disabled: false,
    });
  });

  it("saves an anyone chat's safety mode and then a plugin, refusing neither", async () => {
    const client = await open(chat(2), chats());
    const dispatch = vi.spyOn(client, "dispatch");
    await press(row("mode", "auto"));
    await vi.waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "connection.update", accessMode: "auto" }),
      ),
    );
    expect(state.alerts).toEqual([]);
    await vi.waitFor(() => expect(section("status")).toBeDefined());
    const stripe = "plugin:plg_stripe";
    await turn(row("plugins", stripe), true);
    await vi.waitFor(() =>
      expect(dispatch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "connection.update",
          grant: expect.objectContaining({
            scope: "selected",
            tasks: true,
            resources: [expect.objectContaining({ kind: "plugin" })],
          }),
        }),
      ),
    );
    expect(state.alerts).toEqual([]);
  });

  it("offers no Plugins where the chat's shape does not", async () => {
    const scene = mockConnectedAgents("chats");
    const client = new MockHostClient({
      latencyMs: 0,
      ...scene,
      connections: scene.connections.map((row) =>
        row.id === chat(3)
          ? {
              ...row,
              bridge: {
                ...row.bridge!,
                grantShape: { everything: false, resources: [], tasks: "required" as const },
              },
            }
          : row,
      ),
    });
    await open(chat(2), client);
    const listed = () =>
      state.page!.sections.filter(({ key }) => key === "devices" || key === "plugins");
    await vi.waitFor(() => expect(listed().length).toBeGreaterThan(0));
    act(() => root?.unmount());
    await open(chat(3), client);
    await vi.waitFor(() => expect(section("scope")).toBeDefined());
    expect(listed()).toEqual([]);
  });

  it("offers Remove from list on an ended chat only, never on a live or paused one", async () => {
    for (const [n, removable] of [
      [1, false],
      [2, false],
      [3, false],
      [4, false],
      [5, true],
    ] as const) {
      await open(chat(n), chats());
      const labels = (state.page?.sections ?? []).flatMap((s) => s.rows.map((r) => r.label));
      expect(labels.includes("Remove from list"), `chat ${n}`).toBe(removable);
      act(() => root?.unmount());
    }
  });

  it("says a chat is at work when its page lists a task running, from that one list", async () => {
    await open(chat(1), chats());
    expect(status().label).not.toBe("Not doing anything");
    expect(section("status")?.footer?.text).toContain("Summarize my week");
  });
});

describe("what a connected agent may use on the phone, device by device", () => {
  const helper = "mcn_00000000-0000-4000-8000-000000000010";
  const deskAgent = "mcn_00000000-0000-4000-8000-000000000012";
  const covering = () => new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("covering") });
  const mac = `device:${macMini}`;
  const thing = (label: string) => {
    const found = section("devices")?.rows.find((candidate) => candidate.label === label);
    if (!found) throw new Error(`no ${label} on the Mac`);
    return found;
  };

  it("lets everything on a device stand for each thing on it, until it is chosen one by one", async () => {
    const client = await open(helper, covering());
    const dispatch = vi.spyOn(client, "dispatch");
    expect(row("devices", mac)).toMatchObject({
      detail: expect.stringContaining(
        "It can use and copy every sign-in in browsers you share on this computer, now and later.",
      ),
    });
    await press(row("devices", mac));
    expect(thing("Everything on this device")).toMatchObject({
      value: true,
      disabled: false,
      detail: expect.stringContaining(
        "It can use and copy every sign-in in browsers you share on this computer, now and later.",
      ),
    });
    expect(thing("Computer Use")).toMatchObject({
      value: true,
      disabled: true,
      detail: "Can’t be left out of the whole device",
    });
    // A plugin on it can still be given less.
    expect(row("plugins", "plugin:plg_apple_messages")).toMatchObject({
      kind: "button",
      value: "Included with the device",
    });
    await turn(thing("Everything on this device"), false);
    await vi.waitFor(() => expect(thing("Computer Use")).toMatchObject({ value: false }));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "connection.update",
        connectionId: helper,
        expectedRevision: 1,
        grant: {
          scope: "selected",
          tasks: true,
          resources: [{ kind: "browser-profile", profileId: shopping }],
        },
      }),
    );
  });

  it("lets a removed device's choice be taken off", async () => {
    const client = await open(deskAgent, covering());
    const dispatch = vi.spyOn(client, "dispatch");
    const gone = section("other")!.rows[0]!;
    expect(gone).toMatchObject({ kind: "toggle", label: "Not available", value: true });
    await turn(gone, false);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "connection.update",
        grant: { scope: "selected", tasks: false, resources: [] },
      }),
    );
  });
});

it("gives and takes a plugin, saves the mode and keeps the other device choices", async () => {
  const client = new MockHostClient({ latencyMs: 0, accessAsks: "seeded" });
  const dispatch = vi.spyOn(client, "dispatch");
  await open("mcn_00000000-0000-4000-8000-000000000091", client);
  await vi.waitFor(() =>
    expect(row("scope", "selected")).toMatchObject({ selected: true, disabled: false }),
  );
  expect(section("mode")?.rows.map((r) => r.label)).toEqual(["Ask me", "Don’t ask"]);
  const github = "plugin:plg_github";
  await press(row("plugins", "more"));
  await turn(row("plugins", github), true);
  await vi.waitFor(() =>
    expect(row("plugins", github)).toMatchObject({ value: true, disabled: false }),
  );
  await turn(row("plugins", github), false);
  await vi.waitFor(() =>
    expect(row("plugins", github)).toMatchObject({ value: false, disabled: false }),
  );
  await press(row("mode", "full-access"));
  await vi.waitFor(() =>
    expect(row("mode", "full-access")).toMatchObject({ selected: true, disabled: false }),
  );
  const key = "device:rnr_11111111-1111-4111-8111-111111111111";
  await press(row("devices", key));
  expect(section("devices")?.rows.some((r) => r.kind === "toggle" && r.value)).toBe(true);
  expect(dispatch.mock.calls.length).toBeGreaterThanOrEqual(3);
});

it("preserves an existing Auto mode through grant changes until explicitly replaced", async () => {
  const client = new MockHostClient({
    latencyMs: 0,
    connections: mockConnectedAgents("seeded").connections,
  });
  const dispatch = vi.spyOn(client, "dispatch");
  await open(trips, client);
  await vi.waitFor(() =>
    expect(row("mode", "current")).toMatchObject({ kind: "text", label: "Auto" }),
  );
  await turn(row("tasks", "tasks"), false);
  await vi.waitFor(() =>
    expect(row("tasks", "tasks")).toMatchObject({ disabled: false, value: false }),
  );
  expect(
    dispatch.mock.calls.find(([cmd]) => cmd.type === "connection.update")?.[0],
  ).not.toHaveProperty("accessMode");
  expect(row("mode", "current").label).toBe("Auto");
  await press(row("mode", "approval-required"));
  await vi.waitFor(() =>
    expect(row("mode", "approval-required")).toMatchObject({ selected: true, disabled: false }),
  );
  expect(section("mode")?.rows.map((r) => r.label)).toEqual(["Ask me", "Don’t ask"]);
});
