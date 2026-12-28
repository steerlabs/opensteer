// @vitest-environment happy-dom

import { act } from "react";
import { readAsDrawn } from "./read-as-drawn.test-support.js";
import { createRoot, type Root } from "react-dom/client";
import { hostApi, type AgentConnectionConsent } from "@opensteer/protocol";
import { mockConnectedAgents } from "@opensteer/client/mock";
import { HostClientRequestError } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentAuthorizationFormProps } from "./agent-authorization-form.types.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";

type Ready = Extract<AgentAuthorizationFormProps, { kind: "ready" }>;
const state = vi.hoisted(() => ({
  host: null as unknown,
  form: null as AgentAuthorizationFormProps | null,
  openURL: vi.fn(async () => undefined),
  goBack: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("react-native", () => ({ Linking: { openURL: state.openURL } }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: state.goBack, navigate: state.navigate }),
}));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => state.host,
}));
vi.mock("./agent-authorization-form.js", () => ({
  AgentAuthorizationForm: (props: AgentAuthorizationFormProps) => {
    state.form = readAsDrawn(props);
    return props.kind === "ready" ? <span>{props.title}</span> : null;
  },
}));
const { AgentAuthorizationScreen } = await import("./agent-authorization.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  document.body.replaceChildren();
  state.form = null;
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const requestId = "g".repeat(43);
const macMini = "rnr_11111111-1111-4111-8111-111111111111";
const created = "bpr_00000000-0000-4000-8000-0000000000aa";

function consentHost(
  options: {
    readonly consent?: Partial<AgentConnectionConsent>;
    /** The code its starting page shows; without one the preview takes any. */
    readonly code?: string;
  } = {},
) {
  const client = new MockHostClient({
    latencyMs: 0,
    ...(options.code ? { connectionConsentCode: options.code } : {}),
    connectionConsent: {
      requestId,
      clientName: "Grok",
      redirectUri: "https://grok.com/oauth/callback",
      resource: "https://home.example/internal/v1/mcp",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      ...options.consent,
    },
  });
  return client;
}

async function open(client: MockHostClient, id = requestId) {
  host = client;
  state.host = client;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root!.render(
      <AgentAuthorizationScreen
        route={{ params: { deploymentId: "deployment-a", requestId: id } } as never}
      />,
    ),
  );
  await vi.waitFor(() => expect(state.form?.kind).not.toBe("loading"));
}
/** Types the code the page that started the sign-in shows, then presses Allow. */
async function allow(code = "482913") {
  await act(async () => ready().code.onChange(code));
  await act(async () => ready().onAllow());
}
function ready(): Ready {
  if (state.form?.kind !== "ready") throw new Error(`form is ${state.form?.kind}`);
  return state.form;
}
function section(key: string): NativeSettingsSection {
  const found = ready().sections?.find((candidate) => candidate.key === key);
  if (!found) throw new Error(`no section ${key}`);
  return found;
}
function row(sectionKey: string, key: string) {
  const found = section(sectionKey).rows.find((candidate) => candidate.key === key);
  if (!found) throw new Error(`no row ${key}`);
  return found;
}
function press(target: NativeSettingsRow) {
  if (target.kind === "button" || target.kind === "choice")
    return act(async () => target.onPress());
  throw new Error(`${target.kind} can't be pressed`);
}
/** The row of a plugin that is on, whose other choices open beside its switch. */
function more(key: string): NativeSettingsRow {
  const found = row("plugins", key);
  if (found.kind !== "toggle" || !found.more) throw new Error(`${key} has nothing more`);
  return { key, kind: "button", label: found.label, onPress: found.more.onOpen };
}
/** Chooses only what is picked, then opens the main computer in place. */
async function pickOnMac() {
  await press(row("devices", `device:${macMini}`));
}
function turn(target: NativeSettingsRow, on: boolean) {
  if (target.kind !== "toggle") throw new Error(`${target.kind} is not a switch`);
  return act(async () => target.onChange(on));
}

describe("agent consent on the phone", () => {
  it.each([390, 1440])("keeps the name as a claim at %d px", async (width) => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(width);
    const client = consentHost({
      consent: {
        // The preview, as the Home, cleans the name where the client registers it.
        clientName: "Grok\u202e\nVerified",
      },
    });
    await open(client);
    expect(ready()).toMatchObject({
      title: "An agent wants to connect",
      mark: null,
      label: "Grok Verified",
      who: { heading: "It calls itself: “Grok Verified”" },
    });
  });

  it("lets an agent only be denied while the company takes none, and says so", async () => {
    const client = consentHost();
    client.mockCompany("limited");
    await open(client);
    expect(ready()).toMatchObject({
      busy: null,
      error: "Not allowed by Acme.",
      selectionInvalid: true,
    });
  });

  it.each([390, 1440])("renders both verified origins at %d px", async (width) => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(width);
    const { identity, identityAtConsent } = mockConnectedAgents("seeded").connections.find(
      ({ label }) => label === "Errand",
    )!;
    await open(
      consentHost({
        consent: {
          clientName: "Client-supplied name",
          ...(identity ? { identity } : {}),
          ...(identityAtConsent ? { identityAtConsent } : {}),
        },
      }),
    );
    expect(ready()).toMatchObject({
      title: "AgentPay",
      who: {
        origins: ["Holds the access: “AgentPay” · https://agentpay.example"],
      },
    });
  });

  it("opens on a new profile alone, as the web does, and says who asks and what it can never do", async () => {
    await open(consentHost());
    const form = ready();
    expect(form.title).toBe("An agent wants to connect");
    expect(form.mark).toBeNull();
    // Grok named itself: the Home verified nothing, so no check and no logo.
    expect(form.who).toEqual({
      heading: "It calls itself: “Grok”",
      origins: [],
      verified: false,
      // Nobody chose to connect it from Opensteer: said in place of the Home's own warning.
      warning:
        "You didn’t start connecting “Grok” from Opensteer. Only allow it if you started it yourself.",
    });
    expect(form.destination).toBe("Access goes to grok.com. Anyone who runs that service gets it.");
    await vi.waitFor(() => expect(row("scope", "selected")).toMatchObject({ selected: true }));
    expect(row("scope", "everything")).toMatchObject({
      kind: "choice",
      label: "Everything I’ve allowed",
      selected: false,
    });
    // Said without opening anything: the one device with something, and what it is.
    expect(section("scope").footer?.text).toBe("1 profile");
    const devices = section("devices").rows;
    expect(devices[0]).toMatchObject({ label: "Mac mini", detail: "New dedicated profile" });
    expect(devices.slice(1).every((each) => "value" in each && each.value === "Off")).toBe(true);
    expect(row("tasks", "tasks")).toMatchObject({ value: false });
    expect(section("mode").rows.map(({ label }) => label)).toEqual(["Ask me", "Don’t ask"]);
    expect(row("mode", "approval-required")).toMatchObject({ selected: true });
    expect(section("mode").footer?.text).toContain("It can never do more than you allow.");
    // Saved passwords stay closed to it; a filled one is readable in the page, so never "can't see".
    expect(ready().finePrint).toContain("open your saved passwords or cards");
    await press(row("scope", "everything"));
    expect(section("scope").footer?.text).toBe(
      "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to. On a phone, it sees the whole screen and taps as you, in every app.",
    );
  });

  it("keeps the warning visible when the person folds the Mac's choices", async () => {
    await open(consentHost());
    await pickOnMac();
    const apps = section("devices").rows.find((item) => item.label === "Computer Use")!;
    await turn(apps, true);
    await press(row("devices", `device:${macMini}`));
    expect(section("scope").footer?.text).toContain(
      "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to.",
    );
  });

  it("chooses things device by device in place, and warns about shared sign-ins", async () => {
    await open(consentHost());
    await pickOnMac();
    const mac = `device:${macMini}`;
    expect(row("devices", mac)).toMatchObject({ label: "Mac mini", expanded: true });
    const profile = section("devices").rows.find(
      (candidate) =>
        candidate.kind === "toggle" &&
        candidate.detail === "Browser profile. It can use every site you’re signed in to there.",
    );
    if (profile?.kind !== "toggle") throw new Error("no browser profile on the Mac");
    expect(profile.value).toBe(false);
    await turn(profile, true);
    expect(row("devices", mac)).toMatchObject({
      detail: `${profile.label}, New dedicated profile`,
    });
    await turn(row("devices", `${mac}/new`), false);
    expect(row("devices", mac)).toMatchObject({ detail: profile.label });
    expect(section("scope").footer?.text).toBe("1 device");
    expect(section("shared").footer?.text).toContain(`signed in to in ${profile.label}`);
    // A phone's own features are given one by one, as its page lists them.
    await press(section("devices").rows.find(({ label }) => label === "Alex's iPhone")!);
    expect(section("devices").rows.map(({ label }) => label)).toEqual(
      expect.arrayContaining(["Photos", "Location", "Calendar", "Contacts", "Reminders"]),
    );
    // They stand under the phone they are on, never as devices of their own.
    const listed = section("devices").rows;
    expect(listed.find(({ label }) => label === "Photos")?.inside).toBe(true);
    expect(listed.find(({ label }) => label === "Alex's iPhone")?.inside).toBeUndefined();
  });

  it("says when what the person allows could not be read, with Try again", async () => {
    const client = consentHost();
    vi.spyOn(client, "getAccess").mockRejectedValueOnce(
      new HostClientRequestError({ code: "internal", message: "failed", status: 503 }),
    );
    await open(client);
    await vi.waitFor(() => expect(section("access-read").footer?.link?.label).toBe("Try again"));
    expect(ready().selectionInvalid).toBe(true);
    await act(async () => section("access-read").footer!.link!.onPress());
    await vi.waitFor(() => expect(row("scope", "everything").kind).toBe("choice"));
  });

  it("approves with exactly the chosen grant, creating the dedicated profile once across a retry", async () => {
    const client = consentHost();
    let attempts = 0;
    const dispatch = vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type === "browser.profile.create")
        return {
          type: "browser.profile.create",
          profile: { id: created, name: "Grok", homeRunnerId: macMini },
        } as never;
      if (command.type === "connection.authorize" && ++attempts === 1)
        throw new HostClientRequestError({ code: "bad_request", message: "no", status: 400 });
      return {
        type: "connection.authorize",
        completionPath: `/oauth/mcp/complete?request=${requestId}`,
      } as never;
    });
    await open(client);
    await press(row("mode", "full-access"));
    await allow();
    expect(ready().error).toBe("The connection couldn’t be approved. Try again.");
    await allow();
    expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual([
      "browser.profile.create",
      "connection.authorize",
      "connection.authorize",
    ]);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      input: { name: "Grok", homeRunnerId: macMini },
    });
    expect(dispatch.mock.calls[2]![0]).toMatchObject({
      decision: {
        kind: "approve",
        label: "Grok",
        accessMode: "full-access",
        confirmationCode: "482913",
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId: created }],
        },
      },
    });
    // The page that started it finishes it: this phone opens nothing, and says so.
    expect(state.openURL).not.toHaveBeenCalled();
    expect(state.form).toMatchObject({
      kind: "done",
      approved: true,
      title: "Done. “Grok” finishes connecting where it started.",
    });
    expect(state.goBack).not.toHaveBeenCalled();
  });

  it("lets a Home that doesn't say where profiles can live place the new one", async () => {
    const client = consentHost();
    const { browserProfileHomes: _unsaid, ...older } = client.getSnapshot();
    vi.spyOn(client, "getSnapshot").mockReturnValue(older as ReturnType<typeof client.getSnapshot>);
    const dispatch = vi.spyOn(client, "dispatch").mockImplementation(async (command) =>
      command.type === "browser.profile.create"
        ? ({
            type: "browser.profile.create",
            profile: { id: created, name: "Grok", homeRunnerId: null },
          } as never)
        : ({ type: "connection.authorize", completionPath: "/oauth/done" } as never),
    );
    await open(client);
    await vi.waitFor(() =>
      expect(row("devices", `device:${macMini}`)).toMatchObject({
        detail: "New dedicated profile",
      }),
    );
    await allow();
    const sent = dispatch.mock.calls.map(([command]) => command);
    for (const command of sent)
      expect(hostApi["commands.dispatch"].payload.safeParse(command).success).toBe(true);
    // It names no Device: that Home would not know which ones may.
    expect((sent[0] as { input: object }).input).toEqual({ name: "Grok" });
    expect(sent[1]).toMatchObject({
      decision: {
        accessMode: "approval-required",
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId: created }],
        },
      },
    });
  });

  /** Every switch for a new profile, wherever it is drawn. */
  const newSwitches = () =>
    ready()
      .sections!.flatMap(({ rows }) => rows)
      .filter((each) => each.kind === "toggle" && each.label === "New dedicated profile");
  function telling(client: MockHostClient, told: { homes?: string[]; machines?: boolean }) {
    const real = client.getSnapshot.bind(client);
    let kept: { from: unknown; as: ReturnType<typeof real> } | null = null;
    vi.spyOn(client, "getSnapshot").mockImplementation(() => {
      const from = real();
      if (kept?.from === from) return kept.as;
      const { browserProfileHomes: _homes, ...rest } = from;
      const as = {
        ...rest,
        ...(told.homes ? { browserProfileHomes: told.homes } : {}),
        ...(told.machines === false ? { machines: [] } : {}),
      } as ReturnType<typeof real>;
      kept = { from, as };
      return as;
    });
    return (next: typeof told) => {
      told = next;
      kept = null;
    };
  }

  it("shows the new profile on its device when the Home says late where one can live", async () => {
    const client = consentHost();
    const tell = telling(client, {});
    await open(client);
    await vi.waitFor(() => expect(section("tasks").rows).toHaveLength(1));
    // An edit keeps the draft made before the Home said it.
    await turn(row("tasks", "tasks"), true);
    tell({ homes: [macMini] });
    await turn(row("tasks", "tasks"), false);
    expect(row("devices", `device:${macMini}`)).toMatchObject({ detail: "New dedicated profile" });
    await pickOnMac();
    expect(newSwitches()).toMatchObject([{ value: true }]);
    // Allow makes it where the page says, not wherever the Home would.
    const dispatch = vi.spyOn(client, "dispatch").mockRejectedValueOnce(new Error("offline"));
    await allow();
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      type: "browser.profile.create",
      input: { homeRunnerId: macMini },
    });
    await turn(newSwitches()[0]!, false);
    expect(section("scope").footer?.text).toBe("Nothing yet");
  });

  it("can turn the new profile back on when only another device that could hold one is listed", async () => {
    const client = consentHost();
    const studio = client.getSnapshot().machines.find(({ name }) => name === "Studio Mac")!;
    telling(client, { homes: [macMini, studio.selfRunnerId ?? studio.id] });
    const read = client.getAccess.bind(client);
    vi.spyOn(client, "getAccess").mockImplementation(async (...input) => {
      const view = await read(...input);
      return { ...view, devices: view.devices.filter(({ deviceId }) => deviceId !== macMini) };
    });
    await open(client);
    const own = () => section("profiles").rows.find(({ key }) => key === "new")!;
    await vi.waitFor(() => expect(own()).toMatchObject({ value: true }));
    await turn(own(), false);
    expect(own()).toMatchObject({ value: false });
    await turn(own(), true);
    expect(own()).toMatchObject({ value: true });
  });

  it.each([
    ["before the devices are read", { machines: false }, true],
    ["on a device this page doesn't list", { homes: [macMini] }, false],
  ])("always has a switch for the profile Allow makes: %s", async (_when, told, listed) => {
    const client = consentHost();
    telling(client, told);
    if (!listed) {
      const read = client.getAccess.bind(client);
      vi.spyOn(client, "getAccess").mockImplementation(async (...input) => {
        const view = await read(...input);
        return { ...view, devices: view.devices.filter(({ deviceId }) => deviceId !== macMini) };
      });
    }
    const dispatch = vi.spyOn(client, "dispatch");
    await open(client);
    await vi.waitFor(() => expect(row("scope", "selected")).toMatchObject({ selected: true }));
    expect(section("scope").footer?.text).toBe("1 profile");
    expect(newSwitches()).toMatchObject([{ value: true }]);
    await turn(newSwitches()[0]!, false);
    await allow();
    expect(dispatch.mock.calls.map(([command]) => command)).toEqual([
      expect.objectContaining({
        type: "connection.authorize",
        decision: expect.objectContaining({
          grant: { scope: "selected", tasks: false, resources: [] },
        }),
      }),
    ]);
  });

  it("gives nothing of a plugin whose tools were all unticked", async () => {
    const client = consentHost();
    const dispatch = vi.spyOn(client, "dispatch");
    const linear = "plugin:plg_linear";
    await open(client);
    await pickOnMac();
    await turn(row("devices", `device:${macMini}/new`), false);
    await turn(row("plugins", linear), true);
    await press(more(linear));
    expect(row("plugins", `${linear}:selected`)).toMatchObject({
      spoken: "Specific tools, Linear",
    });
    await press(row("plugins", `${linear}:selected`));
    await press(row("plugins", `${linear}:every`));
    expect(row("plugins", linear)).toMatchObject({ value: false });
    const tools = section("plugins").rows.filter(({ key }) => key.startsWith(`${linear}:tool:`));
    expect(tools.length).toBeGreaterThan(1);
    expect(tools.every((tool) => tool.kind === "choice" && !tool.selected)).toBe(true);
    await allow();
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      type: "connection.authorize",
      decision: { grant: { scope: "selected", tasks: false, resources: [] } },
    });
  });

  it("gives everything the person allows without creating a profile", async () => {
    const client = consentHost();
    const dispatch = vi.spyOn(client, "dispatch");
    await open(client);
    await press(row("scope", "everything"));
    expect(ready().sections?.map(({ key }) => key)).toEqual(["scope", "mode"]);
    // The fine print says what the choice allows: below Full access it asks first, at Full access
    // it and its tasks can change settings.
    expect(ready().finePrint).toContain(
      "can’t approve its own requests or open your saved passwords or cards, and it asks you before it changes your settings.",
    );
    await press(row("mode", "full-access"));
    expect(ready().finePrint).toContain(
      "With everything at Full access, it and the tasks it starts can change your settings.",
    );
    expect(ready().finePrint).not.toContain("or change your settings");
    await allow();
    expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual(["connection.authorize"]);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      decision: { grant: { scope: "everything" } },
    });
  });

  it("denies without creating anything", async () => {
    const client = consentHost();
    const dispatch = vi.spyOn(client, "dispatch");
    await open(client);
    await act(async () => ready().onDeny());
    expect(dispatch.mock.calls.map(([command]) => command)).toEqual([
      expect.objectContaining({ type: "connection.authorize", decision: { kind: "deny" } }),
    ]);
  });

  it("says a request expired, and never offers Allow", async () => {
    await open(consentHost(), "x".repeat(43));
    expect(state.form).toMatchObject({
      kind: "failed",
      title: "This request expired",
      detail: "Start connecting again from the agent.",
      onRetry: null,
    });
    // The flow's Cancel is its one way out; the content offers no second one.
    expect(state.form).not.toHaveProperty("onClose");
  });

  it("reads the consent again when its verification changed, keeping the person’s choices", async () => {
    const claude = mockConnectedAgents("seeded").connections.find(
      ({ label }) => label === "Claude",
    )!;
    const client = consentHost();
    const consent = {
      requestId,
      clientName: "Claude",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      resource: "https://home.example/internal/v1/mcp",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const reads = [
      {
        ...consent,
        identity: claude.identity!,
        identityAtConsent: claude.identityAtConsent!,
        verificationSnapshot: "a".repeat(64),
      },
      // Read again: no longer verified.
      {
        ...consent,
        verificationSnapshot: "b".repeat(64),
      },
    ];
    let read = 0;
    Object.defineProperty(client.rpc, "connections.authorization.get", {
      value: vi.fn(async () => ({ ok: true, data: reads[Math.min(read++, 1)] })),
      configurable: true,
    });
    let attempts = 0;
    const dispatch = vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type === "browser.profile.create")
        return {
          type: "browser.profile.create",
          profile: { id: created, name: "Mine", homeRunnerId: macMini },
        } as never;
      if (command.type === "connection.authorize" && ++attempts === 1)
        throw new HostClientRequestError({
          code: "conflict",
          reason: "consent-verification-changed",
          message: "This agent’s verification changed. Review it again.",
          status: 409,
        });
      return { type: "connection.authorize", completionPath: "/oauth/done" } as never;
    });
    await open(client);
    expect(ready()).toMatchObject({
      title: "Claude",
      who: { heading: "Verified", verified: true },
    });
    await act(async () => ready().onLabel("Mine"));
    await turn(row("tasks", "tasks"), true);
    await press(row("mode", "full-access"));
    expect(ready().notice).toBeNull();

    await allow();
    // The agent as the Home now presents it, with one line beside Allow; not "Already answered".
    expect(ready()).toMatchObject({
      title: "An agent wants to connect",
      mark: null,
      who: { heading: "It calls itself: “Claude”", verified: false },
      notice: "This agent’s verification changed. Review it again.",
      error: null,
      label: "Mine",
      busy: null,
    });
    expect(row("mode", "full-access")).toMatchObject({ kind: "choice", selected: true });
    expect(row("tasks", "tasks")).toMatchObject({ kind: "toggle", value: true });

    await allow();
    const authorizations = dispatch.mock.calls
      .map(([command]) => command)
      .filter((command) => command.type === "connection.authorize");
    expect(authorizations[0]).toMatchObject({
      decision: { verificationSnapshot: "a".repeat(64) },
    });
    expect(authorizations[1]).toMatchObject({
      decision: {
        kind: "approve",
        label: "Mine",
        accessMode: "full-access",
        verificationSnapshot: "b".repeat(64),
        grant: {
          scope: "selected",
          tasks: true,
        },
      },
    });
    const { resources } = (authorizations[1] as { decision: { grant: { resources: unknown[] } } })
      .decision.grant;
    expect(resources).toHaveLength(1);
    expect(resources).toEqual(
      expect.arrayContaining([{ kind: "browser-profile", profileId: created }]),
    );
    expect(
      dispatch.mock.calls.filter(([command]) => command.type === "browser.profile.create"),
    ).toHaveLength(1);
    expect(state.openURL).not.toHaveBeenCalled();
  });

  it("offers every choice, none of them ruled out", async () => {
    await open(consentHost());
    for (const key of ["scope", "tasks", "mode"])
      for (const candidate of section(key).rows)
        expect("disabled" in candidate ? candidate.disabled : false).toBe(false);
  });

  it.each(["open", "review"])("shows an answered request as closed on %s", async (when) => {
    const client = consentHost();
    const get = client.rpc["connections.authorization.get"];
    const answered = new HostClientRequestError({
      code: "not_found",
      reason: "consent-answered",
      message: "Already answered",
      status: 404,
    });
    const read = vi.fn(get);
    if (when === "review") {
      read.mockImplementationOnce(get);
      vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
        if (command.type === "browser.profile.create")
          return {
            type: "browser.profile.create",
            profile: { id: created, name: "Grok", homeRunnerId: macMini },
          } as never;
        throw new HostClientRequestError({
          code: "conflict",
          reason: "consent-verification-changed",
          message: "Review again",
          status: 409,
        });
      });
    }
    read.mockRejectedValueOnce(answered);
    Object.defineProperty(client.rpc, "connections.authorization.get", {
      value: read,
      configurable: true,
    });
    await open(client);
    if (when === "review") await allow();
    expect(state.form).toMatchObject({ kind: "failed", title: "Already answered", onRetry: null });
    expect(state.openURL).not.toHaveBeenCalled();
  });

  it("says when the request was already answered on another device", async () => {
    const client = consentHost();
    vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type === "browser.profile.create")
        return {
          type: "browser.profile.create",
          profile: { id: created, name: "Grok", homeRunnerId: macMini },
        } as never;
      throw new HostClientRequestError({ code: "conflict", message: "answered", status: 409 });
    });
    await open(client);
    await allow();
    expect(state.form).toMatchObject({ kind: "failed", title: "Already answered", onRetry: null });
  });

  it("offers Try again when the request could not be read", async () => {
    const client = consentHost();
    const get = client.rpc["connections.authorization.get"];
    Object.defineProperty(client.rpc, "connections.authorization.get", {
      value: vi.fn(get).mockRejectedValueOnce(new Error("offline")),
      configurable: true,
    });
    await open(client);
    expect(state.form).toMatchObject({ kind: "failed", title: "Can’t review this request" });
    if (state.form?.kind !== "failed" || !state.form.onRetry) throw new Error("no retry");
    await act(async () => (state.form as { onRetry: () => void }).onRetry());
    await vi.waitFor(() => expect(state.form?.kind).toBe("ready"));
  });

  it("never opens the completion of a request another request has replaced", async () => {
    const client = consentHost();
    host = client;
    state.host = client;
    Object.defineProperty(client.rpc, "connections.authorization.get", {
      value: vi.fn(async ({ requestId: id }: { requestId: string }) => ({
        ok: true,
        data: {
          requestId: id,
          clientName: id[0] === "a" ? "First agent" : "Second agent",
          redirectUri: "https://agent.example/callback",
          resource: "https://mac.connect.example/internal/v1/mcp",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      })),
      configurable: true,
    });
    let finish:
      ((output: { type: "connection.authorize"; completionPath: string }) => void) | undefined;
    vi.spyOn(client, "dispatch").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    root = createRoot(document.body.appendChild(document.createElement("div")));
    const render = (id: string) =>
      root!.render(
        <AgentAuthorizationScreen
          route={{ params: { deploymentId: "deployment-a", requestId: id } } as never}
        />,
      );
    await act(async () => render("a".repeat(43)));
    await vi.waitFor(() => expect(ready().selectionInvalid).toBe(false));
    // Nothing to make first: the held answer is the approval's own.
    await press(row("scope", "everything"));
    await allow();
    expect(finish).toBeTypeOf("function");
    await act(async () => render("b".repeat(43)));
    await vi.waitFor(() => expect(ready().label).toBe("Second agent"));
    await act(async () =>
      finish!({ type: "connection.authorize", completionPath: "/oauth/mcp/complete?request=a" }),
    );
    expect(state.openURL).not.toHaveBeenCalled();
    expect(state.goBack).not.toHaveBeenCalled();
  });

  it("asks for the code on the number pad, and goes to the agent's page once it has signed in", async () => {
    const client = consentHost({ code: "482913" });
    await open(client);
    expect(ready().code).toMatchObject({
      value: "",
      prompt: "Enter the code shown where you started connecting “Grok”.",
      error: null,
    });
    // Allow needs all six digits; a paste in two groups keeps its digits.
    await act(async () => ready().onAllow());
    expect(ready().busy).toBeNull();
    await act(async () => ready().code.onChange("482 913"));
    expect(ready().code.value).toBe("482913");
    await act(async () => ready().onAllow());
    expect(state.form).toMatchObject({
      kind: "done",
      title: "Done. “Grok” finishes connecting where it started.",
    });
    expect(state.openURL).not.toHaveBeenCalled();
    const listed = await client.rpc["connections.list"]({});
    const connection = (listed.ok ? listed.data.connections : []).find(
      ({ clientName }) => clientName === "Grok",
    )!;
    await vi.waitFor(() =>
      expect(state.navigate).toHaveBeenCalledWith("ConnectedAgent", {
        deploymentId: "deployment-a",
        connectionId: connection.id,
      }),
    );
    expect(state.goBack).toHaveBeenCalledOnce();
  });

  it("says a wrong code doesn't match, and that too many ended the sign-in", async () => {
    const client = consentHost({ code: "482913" });
    await open(client);
    await allow("111111");
    expect(ready().code.error).toBe(
      "That code doesn’t match. Check the page where you started and try again.",
    );
    await act(async () => ready().code.onChange("11111"));
    expect(ready().code.error).toBeNull();
    for (let attempt = 0; attempt < 4; attempt += 1) await allow(`00000${attempt}`);
    expect(state.form).toMatchObject({
      kind: "failed",
      title: "This request expired",
      detail: "Too many wrong codes. Start connecting again from the agent.",
      onRetry: null,
    });
  });

  it("says a sign-in that expired while open expired", async () => {
    const client = consentHost({ code: "482913" });
    const real = client.dispatch.bind(client);
    vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type !== "connection.authorize") return real(command);
      throw new HostClientRequestError({
        code: "not_found",
        reason: "consent-expired",
        message: "expired",
        status: 404,
      });
    });
    await open(client);
    await allow();
    expect(state.form).toMatchObject({
      kind: "failed",
      title: "This request expired",
      detail: "Start connecting again from the agent.",
    });
  });

  it("denies without a code, and says it", async () => {
    const client = consentHost({ code: "482913" });
    const dispatch = vi.spyOn(client, "dispatch");
    await open(client);
    await act(async () => ready().onDeny());
    expect(dispatch.mock.calls.at(-1)![0]).toMatchObject({ decision: { kind: "deny" } });
    expect(JSON.stringify(dispatch.mock.calls.at(-1)![0])).not.toContain("confirmationCode");
    expect(state.form).toMatchObject({
      kind: "done",
      approved: false,
      title: "Denied. “Grok” isn’t connected.",
    });
    expect(state.openURL).not.toHaveBeenCalled();
  });

  it("says when the person just started connecting it, and warns when two say they are it", async () => {
    const claude = mockConnectedAgents("seeded").connections.find(
      ({ label }) => label === "Claude",
    )!;
    const verified = (id: string): AgentConnectionConsent => ({
      requestId: id,
      clientName: "Claude",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      resource: "https://home.example/internal/v1/mcp",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      identity: claude.identity!,
      identityAtConsent: claude.identityAtConsent!,
    });
    const client = new MockHostClient({ latencyMs: 0 });
    await client.dispatch({
      type: "connection.intent.create",
      agent: "claude",
      idempotencyKey: "intent",
    });
    client.arriveSignIn({ consent: verified(requestId), code: "482913" });
    await open(client);
    await vi.waitFor(() =>
      expect(ready().expected).toBe("You started connecting Claude a moment ago."),
    );
    expect(ready().sameAgent).toBeNull();
    await act(async () =>
      client.arriveSignIn({ consent: verified("h".repeat(43)), code: "137904" }),
    );
    await vi.waitFor(() =>
      expect(ready().sameAgent).toBe(
        "2 sign-ins for Claude are waiting. Enter the code shown where you started.",
      ),
    );
    expect(ready().expected).toBeNull();
    expect(ready().who.warning).toBe(
      "You didn’t start connecting Claude from Opensteer. Only allow it if you started it yourself.",
    );
  });
});

it("uses the same two modes and chosen plugin sources when authorizing a sign-in", async () => {
  const client = consentHost();
  const dispatch = vi.spyOn(client, "dispatch");
  await open(client);
  await vi.waitFor(() =>
    expect(row("scope", "selected")).toMatchObject({ selected: true, disabled: false }),
  );
  expect(section("mode").rows.map((r) => r.label)).toEqual(["Ask me", "Don’t ask"]);
  await pickOnMac();
  await turn(row("devices", `device:${macMini}/new`), false);
  // Two accounts: one is chosen, and has only its reading tools.
  await press(row("plugins", "plugin:plg_gmail"));
  await turn(row("plugins", "plugin:plg_gmail:0"), true);
  await press(row("plugins", "plugin:plg_gmail:readOnly"));
  await press(row("mode", "full-access"));
  await allow();
  expect(
    dispatch.mock.calls.find(([command]) => command.type === "connection.authorize")?.[0],
  ).toMatchObject({
    decision: {
      kind: "approve",
      accessMode: "full-access",
      grant: {
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            target: { kind: "installed", pluginId: "plg_gmail" },
            accounts: [{ accountId: "acc_gmail_home", access: "read" }],
          },
        ],
      },
    },
  });
});
