// @vitest-environment happy-dom

import { act } from "react";
import { readAsDrawn } from "./read-as-drawn.test-support.js";
import { createRoot, type Root } from "react-dom/client";
import { createId } from "@opensteer/core";
import type { AgentConnectionConsent } from "@opensteer/protocol";
import { mockConnectedAgents } from "@opensteer/client/mock";
import { HostClientRequestError, type HostSnapshot } from "@opensteer/client/host";
import { MockHostClient, mockDeviceMachine } from "@opensteer/client/mock";
import { MachineSummarySchema, type MachineSummary } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentAuthorizationFormProps } from "./agent-authorization-form.types.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";

type Ready = Extract<AgentAuthorizationFormProps, { kind: "ready" }>;
interface SheetProps {
  readonly sheet: string;
  readonly draft: unknown;
  readonly onChange: (draft: unknown) => void;
  readonly onClose: () => void;
}

const state = vi.hoisted(() => ({
  host: null as unknown,
  form: null as AgentAuthorizationFormProps | null,
  sheet: null as SheetProps | null,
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
vi.mock("./agent-grant-sheet.js", async () => {
  const sections = await import("./agent-grant-sections.js");
  const { useEffect } = await import("react");
  return {
    AgentGrantSheetPage: (
      props: SheetProps & { context: never; onOpenDevices: (() => void) | null },
    ) => {
      useEffect(
        () => () => {
          state.sheet = null;
        },
        [],
      );
      state.sheet = {
        ...props,
        sections: sections.agentGrantSheetSections(
          props.sheet as never,
          {
            ...(props.context as object),
            draft: props.draft,
            onChange: props.onChange,
            onOpenDevices: props.onOpenDevices,
          } as never,
        ),
      } as SheetProps;
      return null;
    },
  };
});

const { AgentAuthorizationScreen } = await import("./agent-authorization.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  document.body.replaceChildren();
  state.form = null;
  state.sheet = null;
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const requestId = "g".repeat(43);
const cloudRunner = "rnr_00000000-0000-4000-8000-0000000000c1";
const macRunner = "rnr_00000000-0000-4000-8000-0000000000c2";
const shopping = "bpr_00000000-0000-4000-8000-000000000003";
const created = "bpr_00000000-0000-4000-8000-0000000000aa";
const macDevice = "dev_00000000-0000-4000-8000-0000000000d2";
const cloudDevice = "dev_00000000-0000-4000-8000-0000000000d1";

/** One of the person's devices, as the snapshot lists it. */
function machine(input: {
  readonly id: string;
  readonly name: string;
  readonly kind: "home" | "computer";
  readonly selfRunnerId: string;
  readonly online: boolean;
}): MachineSummary {
  return mockDeviceMachine({
    ...MachineSummarySchema.parse({
      id: input.id,
      kind: input.kind,
      name: input.name,
      ownership: input.kind === "home" ? "deployment" : "mine",
      allowedModules: input.kind === "home" ? ["agents", "browser", "shell"] : ["browser", "shell"],
      modules: {
        browser: { checkedAt: null, detail: null, readiness: "ready" },
        integrations: { checkedAt: null, detail: null, readiness: "ready" },
      },
      access: null,
      detail: null,
      enrollmentId: null,
      expiresAt: null,
      lastSeenAt: "2026-11-20T11:00:00.000Z",
      revocable: input.kind !== "home",
      status: input.online ? "online" : "offline",
    }),
    selfRunnerId: input.selfRunnerId,
  } as MachineSummary);
}

function consentHost(
  options: {
    readonly homes?: readonly string[];
    readonly macOnline?: boolean;
    readonly consent?: Partial<AgentConnectionConsent>;
    readonly grants?: boolean;
    /** The code its starting page shows; without one the preview takes any. */
    readonly code?: string;
  } = {},
) {
  const client = new MockHostClient({
    latencyMs: 0,
    grantsAvailable: options.grants ?? true,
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
  const machines = [
    machine({
      id: cloudDevice,
      name: "Cloud Computer",
      kind: "home",
      selfRunnerId: cloudRunner,
      online: true,
    }),
    machine({
      id: macDevice,
      name: "MacBook Pro",
      kind: "computer",
      selfRunnerId: macRunner,
      online: options.macOnline !== false,
    }),
  ];
  const real = client.getSnapshot.bind(client);
  type Snapshot = ReturnType<typeof real>;
  const patched = new WeakMap<HostSnapshot, Snapshot>();
  vi.spyOn(client, "getSnapshot").mockImplementation(() => {
    const base = real();
    let next = patched.get(base);
    if (!next) {
      next = {
        ...base,
        machines,
        browserProfiles: [{ id: shopping, name: "Shopping", homeRunnerId: macRunner }],
        browserProfileHomes: [...(options.homes ?? [cloudRunner, macRunner])],
      } as Snapshot;
      patched.set(base, next);
    }
    return next;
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
function section(key: string, sections = ready().sections): NativeSettingsSection {
  const found = sections?.find((candidate) => candidate.key === key);
  if (!found) throw new Error(`no section ${key}`);
  return found;
}
function row(sectionKey: string, key: string, sections?: readonly NativeSettingsSection[]) {
  const found = section(sectionKey, sections).rows.find((candidate) => candidate.key === key);
  if (!found) throw new Error(`no row ${key}`);
  return found;
}
function press(target: NativeSettingsRow) {
  if (target.kind === "button" || target.kind === "choice")
    return act(async () => target.onPress());
  throw new Error(`${target.kind} can't be pressed`);
}
const detail = (target: NativeSettingsRow) => ("detail" in target ? target.detail : undefined);
const sheetSections = () =>
  (state.sheet as unknown as { sections: readonly NativeSettingsSection[] }).sections;
function turn(target: NativeSettingsRow, on: boolean) {
  if (target.kind !== "toggle") throw new Error(`${target.kind} is not a switch`);
  return act(async () => target.onChange(on));
}

describe("agent consent on the phone", () => {
  it.each([390, 1440])(
    "keeps the name as a claim and grants a paired Chrome at %d px",
    async (width) => {
      const sourceId = createId("browserSource");
      vi.spyOn(window, "innerWidth", "get").mockReturnValue(width);
      const client = consentHost({
        homes: [],
        consent: {
          // The preview, as the Home, cleans the name where the client registers it.
          clientName: "Grok\u202e\nVerified",
          chromeTabs: [{ sourceId, computerName: "Work Mac", paired: true }],
          chromeTabsNeedPairing: true,
          chromeTabsRepairNames: ["Home Mac"],
        },
      });
      const dispatch = vi.spyOn(client, "dispatch");
      await open(client);
      expect(ready()).toMatchObject({
        title: "An agent wants to connect",
        mark: null,
        label: "Grok Verified",
        who: { heading: "It calls itself: “Grok Verified”" },
      });
      const choice = row("chrome", sourceId);
      expect(choice).toMatchObject({
        label: "Tabs you share from Chrome on Work Mac",
        detail: expect.stringContaining("only while you share it from Chrome’s toolbar"),
      });
      expect(section("chrome").footer?.text).toBe(
        "To share tabs from Chrome on Home Mac, pair it again.",
      );
      expect(
        section("chrome").rows.some(
          ({ label }) => label === "Tabs you share from Chrome on Home Mac",
        ),
      ).toBe(false);
      if (choice.kind !== "toggle") throw new Error("Expected a Chrome toggle");
      await act(async () => choice.onChange(true));
      await allow();
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          decision: expect.objectContaining({
            grant: {
              scope: "selected",
              resources: [{ kind: "chrome-tabs", sourceId }],
              tasks: false,
            },
          }),
        }),
      );
    },
  );

  it.each([390, 1440])(
    "renders both verified origins and a pairing hint at %d px",
    async (width) => {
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
            chromeTabs: [],
            chromeTabsNeedPairing: true,
          },
        }),
      );
      expect(ready()).toMatchObject({
        title: "AgentPay",
        who: {
          origins: ["Holds the access: “AgentPay” · https://agentpay.example"],
        },
      });
      expect(section("chrome").footer?.text).toBe(
        "To share tabs with a connected agent, pair Chrome again.",
      );
    },
  );

  it("opens on Choose what it can use, with a new dedicated profile on the Home", async () => {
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
    expect(form.sections?.map(({ key }) => key)).toEqual([
      "scope",
      "devices",
      "unplaced",
      "accounts",
      "tasks",
      "mode",
    ]);
    // A local server is a plugin now, granted as one: none is offered here as device data.
    expect(section("unplaced").rows.map(({ label }) => label)).not.toContain("Notes search");
    expect(row("scope", "selected")).toMatchObject({ kind: "choice", selected: true });
    expect(section("scope").footer?.text).toBe("Shared: New dedicated profile");
    // Each device opens as a sheet of what is on it, the Home's computer first.
    expect(section("devices").rows.map(({ key, label }) => [key, label])).toEqual([
      [cloudDevice, "Cloud Computer"],
      [macDevice, "MacBook Pro"],
    ]);
    expect(row("devices", cloudDevice)).toMatchObject({
      kind: "button",
      opens: true,
      symbol: "desktopcomputer",
    });
    expect(row("tasks", "tasks")).toMatchObject({ kind: "toggle", value: false });
    expect(section("tasks").footer).toBeUndefined();
    expect(row("mode", "approval-required")).toMatchObject({
      selected: true,
      detail: "Asks you before anything that changes something.",
    });
    // Supervised, Auto or Full access: a connected agent is never offered Auto-accept edits.
    expect(section("mode").rows.map(({ key }) => key)).toEqual([
      "approval-required",
      "auto",
      "full-access",
    ]);
    // Saved passwords stay closed to it; a filled one is readable in the page, so never "can't see".
    expect(form.finePrint).toBe(
      "This connected agent can’t approve its own requests, open your saved passwords or cards, or change your settings, except to turn off something you shared with it. It stays connected while it keeps working, and ends after 90 days unused. Disconnect it any time in Settings → Connected agents.",
    );
  });

  it("keeps the simple consent on a Home without grants", async () => {
    const client = consentHost({ grants: false });
    const dispatch = vi.spyOn(client, "dispatch");
    await open(client);
    expect(ready()).toMatchObject({
      sections: null,
      mark: null,
      title: "An agent wants to connect",
    });
    // Each mode reads as it does for a connection: its work never runs with
    // the person's own engine settings.
    const modes = ready().modes;
    expect(modes.find(({ mode }) => mode === "approval-required")?.description).toBe(
      "Asks you before anything that changes something.",
    );
    expect(modes.map(({ mode }) => mode)).toEqual(["approval-required", "auto", "full-access"]);
    expect(JSON.stringify(modes)).not.toContain("a rule you set in the engine");
    expect(ready().finePrint).toBe(
      "It can’t approve requests, open your saved passwords or give anyone access. It stays connected while it keeps working, ends after 90 days unused, and you can remove it any time in Settings → Connected agents.",
    );
    await allow();
    expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual(["connection.authorize"]);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      decision: { kind: "approve", label: "Grok", accessMode: "approval-required" },
    });
    expect(dispatch.mock.calls[0]![0]).not.toHaveProperty("decision.grant");
  });

  it("lists each profile in the sheet of the device it lives on, and warns about shared sign-ins", async () => {
    await open(consentHost());
    await press(row("devices", macDevice));
    expect(state.sheet?.sheet).toBe(`device:${macDevice}`);
    expect(sheetSections().map(({ key }) => key)).toEqual(["master", "profiles", "apps"]);
    expect(row("master", `device:${macDevice}`, sheetSections())).toMatchObject({
      kind: "toggle",
      label: "Everything on this computer",
      value: false,
    });
    expect(row("profiles", shopping, sheetSections())).toMatchObject({
      kind: "toggle",
      label: "Shopping",
      value: false,
    });
    // The new profile is kept on one device: turned on here, it moves from the Home's computer.
    expect(row("profiles", `new-profile:${macDevice}`, sheetSections())).toMatchObject({
      label: "New dedicated profile · Recommended",
      value: false,
    });
    expect(section("profiles", sheetSections()).footer?.text).toBe(
      "This connected agent gets full control of each profile you pick, including every site signed in there. It can’t open your saved passwords or cards. When it needs one, it asks you and Opensteer fills it in; once filled, the page and the agent can read it. A page it works in can replace what is on the clipboard.",
    );
    await turn(row("profiles", shopping, sheetSections()), true);
    expect(section("scope").footer?.text).toBe("Shared: New dedicated profile · Shopping profile");
    expect(detail(row("devices", macDevice))).toContain("1 thing chosen");
    expect(section("grant-note").footer?.text).toBe(
      "This connected agent can use every site you’re signed in to in Shopping, as you. A new profile starts signed out.",
    );
    await act(async () => state.sheet!.onClose());
    expect(state.sheet).toBeNull();
  });

  it("reads approved apps once, and says in a computer's sheet when none are approved", async () => {
    const client = consentHost();
    const approved = vi.fn(async () => ({ ok: true as const, data: { apps: [] } }));
    Object.defineProperty(client.rpc, "integration.computer.apps.approved", {
      value: approved,
      configurable: true,
    });
    await open(client);
    await press(row("devices", cloudDevice));
    await vi.waitFor(() =>
      expect(row("apps", "none", sheetSections())).toMatchObject({
        label: "No apps are approved for agents on this computer yet.",
      }),
    );
    expect(approved).toHaveBeenCalledOnce();
    // The flow opens no page over itself: All apps, and the line, are all it says.
    expect(section("apps", sheetSections()).rows.map(({ key }) => key)).toEqual([
      `device-apps:${cloudDevice}`,
      "none",
    ]);
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it("says when a list could not be read, with Try again", async () => {
    const client = consentHost();
    const approved = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ ok: true, data: { apps: [] } });
    Object.defineProperty(client.rpc, "integration.computer.apps.approved", {
      value: approved,
      configurable: true,
    });
    await open(client);
    await press(row("devices", cloudDevice));
    await vi.waitFor(() => expect(section("apps", sheetSections()).footer?.tone).toBe("danger"));
    await act(async () => section("apps", sheetSections()).footer!.link!.onPress());
    await vi.waitFor(() => expect(row("apps", "none", sheetSections()).kind).toBe("text"));
  });

  it("turns Tasks on with its plain warning", async () => {
    await open(consentHost());
    const tasks = row("tasks", "tasks");
    if (tasks.kind !== "toggle") throw new Error("Tasks is a switch");
    await act(async () => tasks.onChange(true));
    expect(section("tasks").footer).toEqual({
      text: "This is the most powerful choice. Work it starts can change anything on Cloud Computer that Opensteer can, inside the safety mode below. Opensteer can stop what happens next, but can’t undo what an agent already did.",
      tone: "danger",
    });
  });

  it("approves with exactly the chosen grant, creating the dedicated profile once across a retry", async () => {
    const client = consentHost();
    let attempts = 0;
    const dispatch = vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type === "browser.profile.create")
        return {
          type: "browser.profile.create",
          profile: { id: created, name: "Grok", homeRunnerId: cloudRunner },
        } as never;
      if (command.type === "connection.authorize" && ++attempts === 1)
        throw new HostClientRequestError({ code: "bad_request", message: "no", status: 400 });
      return {
        type: "connection.authorize",
        completionPath: `/oauth/mcp/complete?request=${requestId}`,
      } as never;
    });
    await open(client);
    await press(row("mode", "auto"));
    await allow();
    expect(ready().error).toBe("The connection couldn’t be approved. Try again.");
    await allow();
    expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual([
      "browser.profile.create",
      "connection.authorize",
      "connection.authorize",
    ]);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      input: { name: "Grok", homeRunnerId: cloudRunner },
    });
    expect(dispatch.mock.calls[2]![0]).toMatchObject({
      decision: {
        kind: "approve",
        label: "Grok",
        accessMode: "auto",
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

  it("gives everything without creating a profile, and says what settings also need", async () => {
    const client = consentHost();
    const dispatch = vi.spyOn(client, "dispatch");
    await open(client);
    await press(row("scope", "everything"));
    expect(ready().sections?.map(({ key }) => key)).toEqual(["scope", "mode"]);
    expect(section("scope").footer?.text).toBe("Changing your settings also needs Full access.");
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

  it("says when nothing is chosen, without blocking Allow", async () => {
    await open(consentHost());
    await press(row("devices", cloudDevice));
    await turn(row("profiles", `new-profile:${cloudDevice}`, sheetSections()), false);
    expect(section("scope").footer?.text).toBe("Nothing is shared yet.");
    expect(section("grant-note").footer?.text).toBe(
      "This connected agent can connect, but can’t use anything until you choose something.",
    );
  });

  it("asks for Browser on a Device first when no Device can keep a profile", async () => {
    await open(consentHost({ homes: [] }));
    expect(section("scope").footer?.text).toBe("Nothing is shared yet.");
    // Leaving for Devices would leave the consent: the line is all it says.
    expect(section("devices").footer?.text).toMatch(/^Turn on Browser on a device first\. /u);
    await press(row("devices", cloudDevice));
    expect(sheetSections().map(({ key }) => key)).not.toContain("profiles");
  });

  it("says the new profile waits for its Device when that Device is offline", async () => {
    await open(consentHost({ homes: [macRunner], macOnline: false }));
    expect(section("grant-note").footer?.text).toBe(
      "None of your devices are online. This connected agent can use its profile once MacBook Pro is back.",
    );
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

  it("reads the consent again when its verification changed, keeping the choices still offered", async () => {
    const [workMac, homeMac] = [createId("browserSource"), createId("browserSource")];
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
      grantsAvailable: true as const,
    };
    const reads = [
      {
        ...consent,
        identity: claude.identity!,
        identityAtConsent: claude.identityAtConsent!,
        verificationSnapshot: "a".repeat(64),
        chromeTabs: [
          { sourceId: workMac, computerName: "Work Mac", paired: true },
          { sourceId: homeMac, computerName: "Home Mac", paired: true },
        ],
      },
      // Read again: no longer verified, and one Chrome is no longer paired.
      {
        ...consent,
        verificationSnapshot: "b".repeat(64),
        chromeTabs: [{ sourceId: workMac, computerName: "Work Mac", paired: true }],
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
          profile: { id: created, name: "Mine", homeRunnerId: cloudRunner },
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
    for (const source of [workMac, homeMac]) {
      const toggle = row("chrome", source);
      if (toggle.kind !== "toggle") throw new Error("Expected a Chrome toggle");
      await act(async () => toggle.onChange(true));
    }
    const tasks = row("tasks", "tasks");
    if (tasks.kind !== "toggle") throw new Error("Tasks is a switch");
    await act(async () => tasks.onChange(true));
    await press(row("mode", "auto"));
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
      mode: "auto",
      busy: null,
    });
    expect(row("chrome", workMac)).toMatchObject({ kind: "toggle", value: true });
    expect(() => row("chrome", homeMac)).toThrow();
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
        accessMode: "auto",
        verificationSnapshot: "b".repeat(64),
        grant: {
          scope: "selected",
          tasks: true,
        },
      },
    });
    const { resources } = (authorizations[1] as { decision: { grant: { resources: unknown[] } } })
      .decision.grant;
    expect(resources).toHaveLength(2);
    expect(resources).toEqual(
      expect.arrayContaining([
        { kind: "chrome-tabs", sourceId: workMac },
        { kind: "browser-profile", profileId: created },
      ]),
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

  it("says when the request was already answered on another device", async () => {
    const client = consentHost();
    vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type === "browser.profile.create")
        return {
          type: "browser.profile.create",
          profile: { id: created, name: "Grok", homeRunnerId: cloudRunner },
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
    const client = consentHost({ grants: false });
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
    await vi.waitFor(() => expect(state.form?.kind).toBe("ready"));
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
    // Everything needs no new profile made first: the code is all this is about.
    await press(row("scope", "everything"));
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
    // Everything needs no new profile made first: the code is all this is about.
    await press(row("scope", "everything"));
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
    // Everything needs no new profile made first: the code is all this is about.
    await press(row("scope", "everything"));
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
