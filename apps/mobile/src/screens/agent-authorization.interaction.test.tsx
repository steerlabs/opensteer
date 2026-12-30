// @vitest-environment happy-dom

import { act } from "react";
import * as access from "@opensteer/client/access";
import {
  agentBrowserRoom,
  agentConsentCases,
  unverifiedChatGPT,
} from "@opensteer/client/test-support";
import { readAsDrawn } from "./read-as-drawn.test-support.js";
import { createRoot, type Root } from "react-dom/client";
import { hostApi, type AgentConnectionConsent } from "@opensteer/protocol";
import { mockConnectedAgents } from "@opensteer/client/mock";
import { HostClientRequestError } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentAuthorizationFormProps } from "./agent-authorization-form.types.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";

type Ready = Extract<AgentAuthorizationFormProps, { kind: "ready" }>;
const state = vi.hoisted(() => ({
  host: null as unknown,
  form: null as AgentAuthorizationFormProps | null,
  announce: vi.fn(),
  openURL: vi.fn(async () => undefined),
  goBack: vi.fn(),
  navigate: vi.fn(),
  showing: true,
}));

vi.mock("expo-file-system", () => ({
  File: class {
    exists = false;
  },
  Paths: { cache: "cache" },
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: state.announce },
  Linking: { openURL: state.openURL },
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: state.goBack, navigate: state.navigate }),
}));
vi.mock("../thread/screen-showing.js", () => ({ useScreenShowing: () => state.showing }));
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
const { useAgentEditor } = await import("./agent-access-editor.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
beforeEach(
  () => void vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] }),
);
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  document.body.replaceChildren();
  state.form = null;
  state.showing = true;
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const requestId = "g".repeat(43);
const macMini = "rnr_11111111-1111-4111-8111-111111111111";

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

async function open(client: MockHostClient, id = requestId, edit = true) {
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
  if (edit && state.form?.kind === "ready") {
    await vi.waitFor(() =>
      expect(ready().sections.some((s) => s.key === "access-loading")).toBe(false),
    );
    if (ready().sections.some((s) => s.key === "options") && !ready().editing)
      await press(row("options", "more"));
  }
}
/** Types the code the page that started the sign-in shows, then presses Allow. */
async function allow(code = "482913") {
  await act(async () => ready().code.onChange(code));
  vi.advanceTimersByTime(1_000);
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

it("explains Tasks once for a token with everything allowed", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  host = client;
  let sections: readonly NativeSettingsSection[] = [];
  function TokenForm() {
    sections = readAsDrawn(
      useAgentEditor(client).sections({
        draft: access.draftFromGrant({ scope: "everything" }),
        mode: "approval-required",
        agent: "This agent",
        disabled: false,
        onChange: () => {},
        onMode: () => {},
      }),
    );
    return null;
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<TokenForm />));
  await vi.waitFor(() => expect(sections.some((s) => s.key === "scope")).toBe(true));
  const shown = sections.flatMap((s) => [
    s.footer?.text,
    ...s.rows.map((item) => ("detail" in item ? item.detail : null)),
  ]);
  expect(shown.join(" ").split(access.tasksWithOtherAgents)).toHaveLength(2);
});

describe("agent consent on the phone", () => {
  it("shows each grant’s consequences before opening the detailed choices", async () => {
    const client = new MockHostClient({ latencyMs: 0, accessAsks: "seeded" });
    host = client;
    const { cases, view } = agentConsentCases(client.getSnapshot(), await client.getAccess());
    vi.spyOn(client, "getAccess").mockResolvedValue(view);
    type Proposal = (typeof cases)[number];
    type Review = ReturnType<ReturnType<typeof useAgentEditor>["review"]>;
    let current!: Review;
    function ReviewForm({ draft }: Proposal) {
      const editor = useAgentEditor(client);
      current = readAsDrawn(
        editor.review({
          draft,
          presentation: { appearance: "consent", roster: null },
          mode: "full-access",
          disabled: false,
          agent: "Grok",
          onChange: () => {},
          onMode: () => {},
        }),
      );
      return null;
    }
    root = createRoot(document.body.appendChild(document.createElement("div")));
    for (const proposal of cases) {
      const { kind, facts, includes, warning } = proposal;
      await act(async () => root!.render(<ReviewForm {...proposal} />));
      const switches = () => current.sections.find((section) => section.key === "may-use");
      await vi.waitFor(() => expect(switches(), kind).toBeDefined());
      expect(
        facts.rows.some((row) => row.kind === kind),
        kind,
      ).toBe(true);
      const native = switches()!.rows;
      if (kind === "none") {
        expect(current.sections.some((section) => section.key === "scope")).toBe(true);
        expect(native.some((row) => row.kind === "toggle" && row.value)).toBe(false);
        expect(current.warning).toBeNull();
        continue;
      }
      const shown = current.sections
        .flatMap((section) => [
          ...section.rows.map((row) => row.label + " " + ("detail" in row ? row.detail : "")),
          section.footer?.text,
        ])
        .join(" ");
      for (const phrase of [...includes, "without asking"]) expect(shown, kind).toContain(phrase);
      expect(current.warning, kind).toBe(facts.signInWarning);
      expect(current.warning, kind).toBe(warning);
    }
  });

  it("keeps the full destination warning and no mark for an unverified ChatGPT request", async () => {
    await open(consentHost({ consent: unverifiedChatGPT }), requestId, false);
    expect(ready()).toMatchObject({
      mark: null,
      destination: "Access goes to chatgpt.com. Anyone who runs that service gets it.",
      who: { verified: false },
    });
  });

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
      title: "An agent wants in.",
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
    expect(form.title).toBe("An agent wants in.");
    expect(form.mark).toBeNull();
    // A self-declared name appears only in the claim.
    expect(form.who).toEqual({
      heading: "It calls itself: “Grok”",
      origins: [],
      verified: false,
      warning: "Opensteer couldn’t verify this name. Only allow this if you started it yourself.",
    });
    expect(form.destination).toBe("Access goes to grok.com. Anyone who runs that service gets it.");
    await vi.waitFor(() => expect(row("scope", "selected")).toMatchObject({ selected: true }));
    expect(row("scope", "everything")).toMatchObject({
      kind: "choice",
      label: "Everything I’ve allowed",
      selected: false,
    });
    expect(section("scope").footer?.text).toBe("A browser of its own");
    expect(row("may-use", "new")).toMatchObject({ value: true });
    expect(
      section("devices").rows.every((each) => "value" in each && each.value === "No access"),
    ).toBe(true);
    expect(row("tasks", "tasks")).toMatchObject({ value: false });
    expect(section("mode").rows.map(({ label }) => label)).toEqual(["Ask me", "Don’t ask"]);
    expect(row("mode", "approval-required")).toMatchObject({ selected: true });
    const keys = (ready().sections ?? []).map(({ key }) => key);
    expect(keys.indexOf("mode")).toBe(keys.indexOf("may-use") + 1);
    expect(keys.filter((key) => key === "mode")).toHaveLength(1);
    expect(section("mode").footer?.text).toContain("In its own browser it doesn’t ask.");
    // Saved passwords stay closed to it; a filled one is readable in the page, so never "can't see".
    expect(ready().finePrint).toContain("open your saved passwords or cards");
    expect(ready().finePrint).toContain("You can disconnect it any time in Settings → Agents.");
    await press(row("scope", "everything"));
    expect(section("scope").footer?.text).toBe(
      "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to. On a phone, it sees the whole screen and taps as you, in every app.",
    );
  });

  it("announces an early Allow and only accepts the next press after review", async () => {
    const client = consentHost();
    const dispatch = vi.spyOn(client, "dispatch");
    await open(client, requestId, false);
    await vi.waitFor(() => expect(ready().selectionInvalid).toBe(false));
    await act(async () => ready().onAllow());
    expect(state.announce).not.toHaveBeenCalled();
    await act(async () => ready().code.onChange("482913"));
    await act(async () => ready().onAllow());
    expect(dispatch).not.toHaveBeenCalled();
    expect(ready().allowAgain).toBe(true);
    expect(state.announce).toHaveBeenCalledTimes(1);
    expect(state.announce).toHaveBeenCalledWith("Check the details, then press Allow again.");
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(ready().allowAgain).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => ready().onAllow());
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      type: "connection.authorize",
      decision: { kind: "approve" },
    });
  });

  it("clears the Allow reminder when the screen leaves or Allow becomes unavailable", async () => {
    const client = consentHost();
    await open(client, requestId, false);
    await vi.waitFor(() => expect(ready().selectionInvalid).toBe(false));
    await act(async () => ready().code.onChange("482913"));
    await act(async () => ready().onAllow());
    expect(ready().allowAgain).toBe(true);

    state.showing = false;
    await act(async () =>
      root!.render(
        <AgentAuthorizationScreen
          route={{ params: { deploymentId: "deployment-a", requestId } } as never}
        />,
      ),
    );
    expect(ready().allowAgain).toBe(false);

    state.showing = true;
    await act(async () =>
      root!.render(
        <AgentAuthorizationScreen
          route={{ params: { deploymentId: "deployment-a", requestId } } as never}
        />,
      ),
    );
    await act(async () => ready().onAllow());
    expect(ready().allowAgain).toBe(true);

    await act(async () => ready().code.onChange("48291"));
    expect(ready().allowAgain).toBe(false);

    await act(async () => ready().code.onChange("482913"));
    await act(async () => ready().onAllow());
    expect(ready().allowAgain).toBe(true);

    await act(async () => ready().onLabel("   "));
    expect(ready().allowAgain).toBe(false);
  });

  it("restarts the Allow delay for a changed detail with the same grant", async () => {
    const original = access.agentConsentFacts;
    let changed = false;
    vi.spyOn(access, "agentConsentFacts").mockImplementation((input) => {
      const facts = original(input);
      if (changed) facts.rows[0] = { ...facts.rows[0]!, detail: ["Changed browser access"] };
      return facts;
    });
    host = consentHost();
    const dispatch = vi.spyOn(host, "dispatch");
    await open(host, requestId, false);
    await vi.waitFor(() => expect(ready().selectionInvalid).toBe(false));
    vi.advanceTimersByTime(1_000);
    changed = true;
    await act(async () => ready().code.onChange("482913"));
    await act(async () => ready().onAllow());
    expect(dispatch).not.toHaveBeenCalled();
    await allow();
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
  });

  it("warns when the person chooses everything", async () => {
    await open(consentHost());
    await press(row("scope", "everything"));
    const warning =
      "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to. On a phone, it sees the whole screen and taps as you, in every app.";
    expect(section("scope").footer?.text).toBe(warning);
    await press(row("mode", "full-access"));
    await act(async () => ready().code.onChange("482913"));
    vi.advanceTimersByTime(1_000);
    await press(row("options", "more"));
    await act(async () => ready().onAllow());
    expect(ready().editing).toBe(false);
    expect(ready().warning).toBe("It can use and copy every sign-in in every browser you allow.");
    expect(section("may-use").rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "text", detail: expect.stringContaining(warning) }),
        expect.objectContaining({
          kind: "text",
          detail: access.agentUseWords.tasksWithBrowsers,
        }),
      ]),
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

  it("names a new browser in the selection even before the Home creates it", async () => {
    await open(consentHost());
    await press(row("scope", "selected"));
    await turn(row("may-use", "new"), true);
    expect(section("scope").footer?.text).toBe("A browser of its own");
    expect(row("tasks", "tasks")).toMatchObject({
      detail: access.accessCopy.tasksOffDetail("Mac mini"),
    });
    await turn(row("tasks", "tasks"), true);
    expect(section("scope").footer?.text).toBe("A browser of its own, Tasks");
    const details = ready().sections.flatMap((group) =>
      group.rows.map((item) => ("detail" in item ? item.detail : null)),
    );
    expect(details).toContain(access.agentUseWords.tasksWithBrowsers);
    expect(details.join(" ").split(access.tasksWithOtherAgents)).toHaveLength(2);
  });
  it("chooses things device by device in place, and warns about shared sign-ins", async () => {
    await open(consentHost());
    await pickOnMac();
    const mac = `device:${macMini}`;
    expect(row("devices", mac)).toMatchObject({ label: "Mac mini", expanded: true });
    expect(section("may-use").title).toBe("It may use");
    const profile = section("may-use").rows.find(
      (candidate) => candidate.kind === "toggle" && candidate.key.startsWith("profile:"),
    );
    if (profile?.kind !== "toggle") throw new Error("no browser profile on the Mac");
    expect(profile.value).toBe(false);
    await turn(profile, true);
    await turn(row("may-use", "new"), false);
    expect(section("scope").footer?.text).toBe("1 profile");
    expect(ready().warning).toBe("It can use and copy every sign-in in this browser.");
    expect(row("devices", "more")).toMatchObject({ expanded: false, label: "6 more devices" });
    await press(row("devices", "more"));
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
    await vi.waitFor(() => expect(row("options", "more")).toBeDefined());
    await press(row("options", "more"));
    await vi.waitFor(() => expect(row("scope", "everything").kind).toBe("choice"));
  });

  it("approves with exactly the chosen grant, creating the dedicated profile once across a retry", async () => {
    const client = consentHost();
    let attempts = 0;
    const dispatch = vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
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
      "connection.authorize",
      "connection.authorize",
    ]);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      decision: { newBrowser: { homeRunnerId: macMini } },
    });
    expect(dispatch.mock.calls[1]![0]).toMatchObject({
      decision: {
        kind: "approve",
        label: "Grok",
        accessMode: "full-access",
        confirmationCode: "482913",
        grant: {
          scope: "selected",
          tasks: false,
          resources: [],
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

  it("leaves a new choice in place until the remaining plugins are folded", async () => {
    await open(consentHost());
    await press(row("scope", "selected"));
    await press(row("plugins", "more"));
    const keys = () => section("plugins").rows.map((r) => r.key);
    const before = keys();
    await turn(row("plugins", "plugin:plg_linear"), true);
    expect(keys()).toEqual(before);
    await press(row("plugins", "more"));
    expect(keys()).toEqual(["plugin:plg_linear", "more"]);
    expect(row("plugins", "more")).toMatchObject({
      label: "14 more plugins",
      value: "No access",
      expanded: false,
    });
  });

  it("creates a named browser only on Allow when the Home lacks joint creation", async () => {
    const client = consentHost();
    const get = client.rpc["access.get"];
    Object.defineProperty(client.rpc, "access.get", {
      configurable: true,
      value: async (...args: Parameters<typeof get>) => {
        const result = await get(...args);
        if (result.ok) delete result.data.reach;
        return result;
      },
    });
    const dispatch = vi.spyOn(client, "dispatch");
    await open(client);
    expect(ready().warning).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
    await allow();
    expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual([
      "browser.profile.create",
      "connection.authorize",
    ]);
    expect(dispatch.mock.calls[1]![0]).toMatchObject({
      decision: {
        grant: { resources: [{ kind: "browser-profile", profileId: expect.any(String) }] },
      },
    });
    expect(dispatch.mock.calls[1]![0]).not.toHaveProperty("decision.newBrowser");
  });

  it("lets a Home that doesn't say where profiles can live place the new one", async () => {
    const client = consentHost();
    const { browserProfileHomes: _unsaid, ...older } = client.getSnapshot();
    vi.spyOn(client, "getSnapshot").mockReturnValue(older as ReturnType<typeof client.getSnapshot>);
    const dispatch = vi.spyOn(client, "dispatch");
    await open(client);
    await vi.waitFor(() => expect(newSwitches()).toMatchObject([{ value: true }]));
    await allow();
    const sent = dispatch.mock.calls.map(([command]) => command);
    expect(sent).toHaveLength(1);
    expect(hostApi["commands.dispatch"].payload.safeParse(sent[0]).success).toBe(true);
    expect(sent[0]).toMatchObject({
      type: "connection.authorize",
      decision: {
        accessMode: "approval-required",
        newBrowser: { homeRunnerId: null },
        grant: { scope: "selected", tasks: false, resources: [] },
      },
    });
  });

  /** Every switch for a new profile, wherever it is drawn. */
  const newSwitches = () =>
    ready()
      .sections!.flatMap(({ rows }) => rows)
      .filter((each) => each.kind === "toggle" && each.label.startsWith("A browser of its own"));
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

  it("names the computer in Browsers when the Home says late where one can live", async () => {
    const client = consentHost();
    const tell = telling(client, {});
    await open(client);
    await vi.waitFor(() => expect(section("tasks").rows).toHaveLength(1));
    // An edit keeps the draft made before the Home said it.
    await turn(row("tasks", "tasks"), true);
    tell({ homes: [macMini] });
    await turn(row("tasks", "tasks"), false);
    expect(row("may-use", "new")).toMatchObject({ value: true });
    expect(newSwitches()).toMatchObject([{ value: true }]);
    // Allow makes it where the page says, not wherever the Home would.
    const dispatch = vi.spyOn(client, "dispatch").mockRejectedValueOnce(new Error("offline"));
    await allow();
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      type: "connection.authorize",
      decision: { newBrowser: { homeRunnerId: macMini } },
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
    const own = () => row("may-use", "new");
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
    expect(section("scope").footer?.text).toBe("A browser of its own");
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
    await turn(row("may-use", "new"), false);
    expect(row("plugins", "more")).toMatchObject({ expanded: false, value: "No access" });
    await press(row("plugins", "more"));
    await turn(row("plugins", linear), true);
    expect(row("plugins", "more")).toMatchObject({ expanded: true });
    expect(section("plugins").rows[0]?.key).toBe("more");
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
    expect(ready().sections?.map(({ key }) => key)).toEqual([
      "may-use",
      "mode",
      "options",
      "scope",
    ]);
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
      mark: { providerId: null },
      who: { heading: "Verified", verified: true },
    });
    await act(async () => ready().onLabel("Mine"));
    await turn(row("tasks", "tasks"), true);
    await press(row("mode", "full-access"));
    expect(ready().notice).toBeNull();

    await allow();
    // The agent as the Home now presents it, with one line beside Allow; not "Already answered".
    expect(ready()).toMatchObject({
      title: "An agent wants in.",
      mark: null,
      who: { heading: "It calls itself: “Claude”", verified: false },
      notice: "This agent’s verification changed. Review it again.",
      error: null,
      label: "Mine",
      busy: null,
    });
    expect(row("mode", "full-access")).toMatchObject({ kind: "choice", selected: true });
    expect(row("tasks", "tasks")).toMatchObject({ kind: "toggle", value: true });

    await act(async () => ready().onAllow());
    expect(ready().notice).toBe("This agent’s verification changed. Review it again.");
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
    expect(resources).toHaveLength(0);

    expect(
      dispatch.mock.calls.filter(([command]) => command.type === "browser.profile.create"),
    ).toHaveLength(0);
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
      vi.spyOn(client, "dispatch").mockImplementation(async () => {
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

  it("allows an empty selection when the computer is full", async () => {
    const client = consentHost();
    vi.spyOn(client, "getSnapshot").mockReturnValue({
      ...client.getSnapshot(),
      ...agentBrowserRoom(macMini, 0),
    });
    const dispatch = vi.spyOn(client, "dispatch");
    await open(client);
    expect(row("may-use", "new")).toMatchObject({
      value: false,
      disabled: true,
      detail:
        "No room for another browser on Mac mini. The agent can still connect, or use a browser you choose below.",
    });
    expect(section("mode").footer).toBeUndefined();
    expect(ready().notice).toBe(
      "It can’t use anything yet. Switch something on here, or later in Settings → Agents.",
    );
    expect(ready().selectionInvalid).toBe(false);
    await allow();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      type: "connection.authorize",
      decision: { kind: "approve", grant: { scope: "selected", tasks: false, resources: [] } },
    });
    expect(dispatch.mock.calls[0]![0]).not.toHaveProperty("decision.newBrowser");
    expect(state.form?.kind).toBe("done");
  });

  it("keeps the code, mode and tasks when the last browser place is taken", async () => {
    const client = consentHost();
    vi.spyOn(client, "getSnapshot").mockReturnValue({
      ...client.getSnapshot(),
      ...agentBrowserRoom(macMini, 1),
    });
    const dispatch = vi.spyOn(client, "dispatch").mockRejectedValueOnce(
      new HostClientRequestError({
        code: "conflict",
        message: "This Cloud Computer has room for 3 browser profiles.",
        status: 409,
      }),
    );
    await open(client);
    await turn(row("tasks", "tasks"), true);
    await press(row("mode", "full-access"));
    await allow();
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      decision: { newBrowser: { homeRunnerId: macMini } },
    });
    expect(ready().error).toBeNull();
    expect(ready().notice).toBe(
      "There’s no room for another browser any more. Press Allow again to connect without a browser of its own.",
    );
    expect(row("may-use", "new")).toMatchObject({
      value: false,
      disabled: true,
      detail: expect.stringContaining("No room for another browser on Mac mini."),
    });
    expect(row("tasks", "tasks")).toMatchObject({ value: true });
    expect(ready().code.value).toBe("482913");
    expect(dispatch).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000);
    await act(async () => ready().onAllow());
    expect(dispatch.mock.calls[1]![0]).not.toHaveProperty("decision.newBrowser");
    expect(dispatch.mock.calls[1]![0]).toMatchObject({
      decision: { accessMode: "full-access", grant: { tasks: true }, confirmationCode: "482913" },
    });
    expect(state.form?.kind).toBe("done");
  });

  it.each([
    ["room returns", false, "On Mac mini."],
    [
      "another computer has room",
      true,
      "No room for another browser on Mac mini right now. On Studio Mac.",
    ],
  ] as const)("offers a browser again when %s", async (_when, another, detail) => {
    const client = consentHost();
    const snapshot = client.getSnapshot();
    const studio = snapshot.machines.find(({ name }) => name === "Studio Mac")!;
    const get = vi.spyOn(client, "getSnapshot").mockReturnValue({
      ...snapshot,
      ...agentBrowserRoom(macMini, 1),
      browserProfileHomes: another ? [macMini, studio.selfRunnerId ?? studio.id] : [macMini],
    });
    vi.spyOn(client, "dispatch").mockRejectedValueOnce(
      new HostClientRequestError({
        code: "conflict",
        message: "This cloud browser has one profile.",
        status: 409,
      }),
    );
    await open(client);
    await allow();
    if (!another) {
      expect(row("may-use", "new")).toMatchObject({ disabled: true });
      get.mockReturnValue({ ...snapshot, ...agentBrowserRoom(macMini, 1) });
      await act(async () => client.setBrowserProfileHomes([macMini]));
    }
    expect(row("may-use", "new")).toMatchObject({
      value: false,
      disabled: false,
      detail: expect.stringContaining(detail),
    });
    expect(ready().notice ?? "").not.toContain("There’s no room for another browser any more.");
  });

  it("says when the request was already answered on another device", async () => {
    const client = consentHost();
    vi.spyOn(client, "dispatch").mockImplementation(async () => {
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
    await press(row("options", "more"));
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
    vi.advanceTimersByTime(800);
    await act(async () => ready().onAllow());
    expect(state.form?.kind).toBe("ready");
    vi.advanceTimersByTime(300);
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

  it("removes the service mark and warns when two requests claim the same name", async () => {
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
    await vi.waitFor(() => expect(ready().who.warning).toBeNull());
    expect(ready().destination).toBeNull();
    expect(ready().mark?.providerId).toBe("anthropic");
    expect(ready().sameAgent).toBeNull();
    await act(async () =>
      client.arriveSignIn({ consent: verified("h".repeat(43)), code: "137904" }),
    );
    await vi.waitFor(() =>
      expect(ready().sameAgent).toBe(
        "2 sign-ins for Claude are waiting. Enter the code shown where you started.",
      ),
    );
    expect(ready().mark?.providerId).toBeNull();
    expect(ready().who.warning).toBe(
      "Opensteer couldn’t match this request to one you started. Only allow this if you started it yourself.",
    );
  });
});

it("starts unfolded with nothing chosen if no computer can keep a new browser", async () => {
  const client = consentHost();
  client.setBrowserProfileHomes([]);
  const dispatch = vi.spyOn(client, "dispatch");
  await open(client, requestId, false);
  await vi.waitFor(() => expect(ready().editing).toBe(true));
  expect(row("scope", "selected")).toMatchObject({ selected: true });
  expect(section("may-use").rows.some((row) => row.kind === "toggle" && row.value)).toBe(false);
  expect(row("tasks", "tasks")).toMatchObject({ value: false });
  expect(row("may-use", "new")).toMatchObject({
    kind: "text",
    label: "A browser of its own",
    detail: "No computer can browse right now. The agent can still connect without a browser.",
  });
  await allow();
  expect(dispatch.mock.calls[0]![0]).toMatchObject({
    type: "connection.authorize",
    decision: { grant: { scope: "selected", tasks: false, resources: [] } },
  });
  expect(dispatch.mock.calls[0]![0]).not.toHaveProperty("decision.newBrowser");
});

it("shows the switches and Ask me above the closed details, with the code still required", async () => {
  await open(consentHost(), requestId, false);
  const warning = () => JSON.stringify(ready().sections).match(/sending and buying included/g);
  await vi.waitFor(() =>
    expect(row("may-use", "new")).toMatchObject({
      kind: "toggle",
      label: "A browser of its own",
      value: true,
    }),
  );
  expect(ready().editing).toBe(false);
  expect(ready().warning).toBeNull();
  expect(ready().code.value).toBe("");
  expect(warning()).toHaveLength(1);
  const keys = ready().sections.map((s) => s.key);
  expect(keys.slice(keys.indexOf("may-use"))).toEqual(["may-use", "mode", "options"]);
  expect(row("mode", "approval-required")).toMatchObject({ selected: true });
  expect(row("options", "more")).toMatchObject({
    expanded: false,
    label: "Apps, files, plugins and tasks",
  });
  expect(section("may-use").rows.filter((r) => r.kind === "toggle" && r.value)).toHaveLength(1);
  await turn(row("may-use", "new"), false);
  expect(row("may-use", "new")).toMatchObject({
    detail: expect.stringContaining(
      "Starts signed out. It can work there without asking, sending and buying included.",
    ),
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
  await turn(row("may-use", "new"), false);
  // Two accounts: one is chosen, and has only its reading tools.
  await press(row("plugins", "more"));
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
