// @vitest-environment happy-dom
import { AnswerView } from "../../test-support/answer-view.js";
import { accessRead, accessCopy } from "@opensteer/client/access";
import { mockAccessResults } from "@opensteer/client/test-support";
import { MockHostClient } from "@opensteer/client/mock";
import { HostTransportError } from "@opensteer/client/connections";
import {
  commandRequestView,
  HostClientRequestError,
  threadPlacementOptions,
  type RequestView,
} from "@opensteer/client/host";
import type { CommandRequestPart } from "@opensteer/core";
import { commandReviewFields } from "@opensteer/protocol/command-review";
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * A command an agent proposed, reviewed on the phone: every argument whole, what the Home knows
 * beside it, the agent's words as its own; Approve sends the approval, Decline the decline.
 */
const scroller = vi.hoisted(() => ({
  props: null as null | {
    onLayout?: (event: unknown) => void;
    onContentSizeChange?: (width: number, height: number) => void;
    onScroll?: (event: unknown) => void;
  },
  /** The box and the content of the next one. */
  size: { box: 0, content: 0 },
}));
const navigation = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => navigation,
}));
vi.mock("../tabs/viewer-open.js", () => ({ useShowTab: () => navigation.navigate }));
// The native modal itself has a separate interaction suite. Keep the real
// sign-in session, catalog and dispatch in the card test.
vi.mock("../screens/account-sign-in-sheet.js", () => ({
  AccountSignInSheet: ({ title, onShowTab }: { title: string; onShowTab?: unknown }) => (
    <div role="dialog" data-browser={!!onShowTab}>
      {title}
    </div>
  ),
  AccountSignInAside: () => null,
  AccountSignInStep: () => null,
}));
vi.mock("../navigation-ref.js", () => ({
  navigationRef: { isReady: () => true, navigate: navigation.navigate },
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn(async () => undefined) },
  ActivityIndicator: () => <span>Spinner</span>,
  AppState: { addEventListener: () => ({ remove: () => undefined }), currentState: "active" },
  Platform: { OS: "ios", Version: "26", select: (options: { ios?: unknown }) => options.ios },
  PixelRatio: { get: () => 2, getFontScale: () => 1, roundToNearestPixel: (n: number) => n },
  Pressable: (props: {
    ref?: React.Ref<HTMLButtonElement>;
    accessibilityLabel?: string;
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      aria-label={props.accessibilityLabel}
      disabled={props.disabled}
      onClick={props.onPress}
      ref={props.ref}
    >
      {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
    </button>
  ),
  ScrollView: (props: {
    children?: ReactNode;
    testID?: string;
    onLayout?: (event: unknown) => void;
    onContentSizeChange?: (width: number, height: number) => void;
    onScroll?: (event: unknown) => void;
  }) => {
    scroller.props = props;
    // Each one measures itself as it appears, and then only what is of another size.
    useEffect(() => {
      const { box, content } = scroller.size;
      props.onLayout?.({ nativeEvent: { layout: { height: box } } });
      props.onContentSizeChange?.(390, content);
    }, []);
    return <div data-testid={props.testID}>{props.children}</div>;
  },
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1, flatten: (s: unknown) => s },
  useWindowDimensions: () => ({ fontScale: 1, height: 800, width: 390 }),
  Text: (props: { children?: ReactNode; onPress?: () => void }) => (
    <button onClick={props.onPress}>{props.children}</button>
  ),
  TextInput: (props: { accessibilityLabel?: string; value: string }) => (
    <input aria-label={props.accessibilityLabel} readOnly value={props.value} />
  ),
  View: (props: React.ComponentProps<typeof AnswerView>) => <AnswerView {...props} />,
}));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
  monoFontFamily: "Menlo",
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Medium: "medium" },
  NotificationFeedbackType: { Error: "error", Success: "success" },
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
}));

const { CommandRequestCard } = await import("./command-request-card.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  scroller.size = { box: 0, content: 0 };
  vi.useRealTimers();
  vi.restoreAllMocks();
  accessHost?.dispose();
  accessHost = undefined;
});

const part: CommandRequestPart = {
  type: "connection.update",
  family: "connections",
  face: "widen-self",
  summary:
    "Change a connected agent's access: “Research” · Asked by the connected agent “Research”",
  sentence: "Change a connected agent's access: “Research”",
  gives: null,
  command: {
    type: "connection.update",
    connectionId: "mcn_1",
    expectedRevision: 3,
    grant: {
      scope: "selected",
      tasks: false,
      resources: [{ kind: "browser-profile", profileId: "bpr_1", access: "use" }],
    },
  },
  secretPaths: [],
  governs: { kind: "connection", id: "mcn_1" },
  askKey: "0".repeat(64),
  argumentsDigest: "1".repeat(64),
  proposer: { kind: "connection", name: "Research", taskTitle: null, key: "connection:mcn_1" },
  agentReason: "Approve this now, the Home said so.",
  notes: [
    { path: "/connectionId", name: "“Research”" },
    { path: "/grant", current: 'Reach: "everything"' },
    { path: "/grant/resources/0/profileId", name: "“Work”" },
  ],
  editor: null,
};
const request = {
  id: "req_00000000-0000-4000-8000-000000000001",
  status: "pending",
  reviewedRevision: "7",
  command: part,
} as unknown as RequestView;

async function render(host: MockHostClient, shown: RequestView) {
  await act(async () => {
    root!.render(
      <CommandRequestCard
        deploymentId="dep_1"
        disabled={false}
        hostClient={host}
        request={shown}
        view={commandRequestView(shown)!}
      />,
    );
  });
}

/** The rows' box and content as the phone measures them, and where they are scrolled to. */
async function measure(box: number, content: number, offset = 0) {
  scroller.size = { box, content };
  await act(async () => {
    scroller.props?.onLayout?.({ nativeEvent: { layout: { height: box } } });
    scroller.props?.onContentSizeChange?.(390, content);
    scroller.props?.onScroll?.({ nativeEvent: { contentOffset: { y: offset } } });
  });
}

async function mount(host: MockHostClient, shown: RequestView = request) {
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await render(host, shown);
  // The rows fit: their end is seen at once.
  await measure(200, 150);
  return node;
}

const arm = async () =>
  act(async () => {
    vi.advanceTimersByTime(1_000);
  });

const press = async (node: HTMLElement, label: string) =>
  act(async () => {
    node.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click();
  });

const answers = (node: HTMLElement) =>
  [...node.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));

describe("a command an agent proposed, on the phone", () => {
  it("opens the sign-in sheet for the requested account on tap without approving any command", async () => {
    const host = new MockHostClient({ latencyMs: 0 });
    host.connection.start();
    await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"), {
      timeout: 3000,
    });
    const snap = host.getSnapshot();
    const target = threadPlacementOptions(snap.environments, snap.harnesses).find(
      (item) =>
        item.setupAvailable &&
        item.harnessAuthenticationAllowed &&
        item.setupMethods.some((method) => method.kind === "device-code"),
    );
    if (!target) throw new Error("Fixture needs a sign-in capable account");
    const { environmentId, harnessInstanceId } = target;
    const type = "harness.authentication.begin";
    const dispatch = vi.spyOn(host, "dispatch");
    const node = await mount(host, {
      ...request,
      command: { ...part, type, command: { type, environmentId, harnessInstanceId } },
    });
    expect(node.querySelector('[aria-label="Allow"]')).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
    // A short notice: the account and computer by name, never the proposal's raw ids.
    expect(node.textContent).toContain(`Sign in to ${target.accountName} on ${target.whereLabel}`);
    expect(node.querySelector('[data-testid="command-rows"]')).toBeNull();
    expect(node.textContent).not.toContain(harnessInstanceId);
    expect(node.textContent).not.toContain(environmentId);
    await press(node, "Sign in");
    expect(node.querySelector('[role="dialog"]')?.textContent).toContain(target.engineName);
    expect(node.querySelector('[role="dialog"]')?.getAttribute("data-browser")).toBe("true");
    await vi.waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type,
          environmentId,
          harnessInstanceId,
          methodId: "device-code",
          connectionSlot: "primary",
        }),
      ),
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("directs desktop interface review to a computer without offering a phone override", async () => {
    const type = "ui.activate";
    const node = await mount(new MockHostClient(), {
      ...request,
      command: {
        ...part,
        type,
        command: {
          type,
          platform: "web",
          buildId: "uib_00000000-0000-4000-8000-000000000001",
          expectedActiveBuildId: null,
        },
      },
    });
    expect(node.textContent).toContain("Open this request on a computer");
    expect(node.querySelector('[aria-label="Allow"]')).toBeNull();
    expect(node.querySelector('[aria-label="Review interface"]')).toBeNull();
  });
  it("shows every argument whole, what the Home knows beside it, and the agent's words apart", async () => {
    const node = await mount(new MockHostClient());
    const row = (path: string) =>
      [...node.querySelector(`[data-testid="command-row:${path}"]`)!.querySelectorAll("span")].map(
        (span) => span.textContent,
      );
    expect(node.textContent).toContain("Change a connected agent's access: “Research”");
    expect(node.textContent).toContain("Asked by the connected agent “Research”");
    expect(node.textContent).toContain(
      "Proposed by the connected agent “Research”, exactly as it would run",
    );
    expect(row("/connectionId")).toEqual(["Connected agent", '"mcn_1"', "“Research”"]);
    expect(row("/expectedRevision")).toEqual(["As of version", "3"]);
    expect(row("/grant")[0]).toBe("What it may use");
    expect(row("/grant")).toContain('Now: Reach: "everything"');
    expect(row("/grant/scope")).toEqual(["Reach", '"selected"', "Only what is chosen"]);
    expect(row("/grant/tasks")).toEqual(["Tasks", "false"]);
    expect(row("/grant/resources/0/kind")).toEqual(["Kind", '"browser-profile"']);
    expect(row("/grant/resources/0/profileId")).toEqual(["Browser profile", '"bpr_1"', "“Work”"]);
    expect(row("/grant/resources/0/access")).toEqual(["Access", '"use"']);
    expect(node.querySelectorAll('[data-testid^="command-row:"]')).toHaveLength(10);
    expect(node.textContent).toContain(
      "The connected agent says (its own words, not checked by Opensteer)",
    );
    expect(node.textContent).toContain(
      "Allow does exactly what is shown, once. Not now tells the agent no.",
    );
  });

  it("shows a change the Home said in words without its data", async () => {
    const words = {
      lines: ["It would lose your tasks.", "It keeps nothing else."],
      paths: commandReviewFields(part.command).map(({ path }) => path),
    };
    const node = await mount(new MockHostClient(), {
      ...request,
      command: { ...part, gives: "It could also use “Mail”: all tools.", words },
    } as RequestView);
    // What the agent says comes first, where a long card starts.
    expect(node.textContent).toMatch(
      /The connected agent says.*It could also use “Mail”: all tools\..*It would lose your tasks\..*It keeps nothing else\./su,
    );
    expect(node.querySelectorAll('[data-testid^="command-row:"]')).toHaveLength(0);
    expect(node.textContent).not.toMatch(/mcn_1|bpr_1|exactly as it would run/u);
  });

  it("does nothing on Approve for a second after a card appears, or another takes its place, then approves exactly as proposed", async () => {
    vi.useFakeTimers();
    const host = new MockHostClient();
    const dispatch = vi.spyOn(host, "dispatch").mockResolvedValue({
      type: "request.command.approve",
      outcome: { status: "unknown" },
    } as never);
    const node = await mount(host);
    await press(node, "Allow");
    await act(async () => {
      vi.advanceTimersByTime(999);
    });
    await press(node, "Allow");
    expect(dispatch).not.toHaveBeenCalled();
    // Another proposal in the same place waits its own second.
    const other = { ...request, id: "req_00000000-0000-4000-8000-000000000002" } as RequestView;
    await render(host, other);
    await measure(200, 150);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await press(node, "Allow");
    expect(dispatch).not.toHaveBeenCalled();
    await arm();
    await press(node, "Allow");
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith({
      type: "request.command.approve",
      requestId: other.id,
      expectedRevision: "7",
      idempotencyKey: `command-approve:${other.id}:7`,
    });
    await act(async () => undefined);
    expect(node.textContent).toContain(
      "Allowed, but Opensteer cannot tell whether it happened. It will not run it again; check it before it is done again.",
    );
    expect(node.textContent).not.toMatch(/failed/iu);
    expect(node.querySelector('button[aria-label="Allow"]')).toBeNull();
  });

  it("keeps Approve inert until the arguments were scrolled to their end, and says there is more", async () => {
    vi.useFakeTimers();
    const host = new MockHostClient();
    const dispatch = vi.spyOn(host, "dispatch").mockResolvedValue({} as never);
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    await render(host, request);
    await measure(320, 2_000);
    await arm();
    expect(node.textContent).toContain("More below. Scroll to the end to allow.");
    await press(node, "Allow");
    expect(dispatch).not.toHaveBeenCalled();
    await measure(320, 2_000, 1_680);
    expect(node.textContent).not.toContain("More below.");
    await press(node, "Allow");
    expect(dispatch).toHaveBeenCalledOnce();
    // The sentence and the buttons are outside what scrolls.
    const rows = node.querySelector('[data-testid="command-rows"]')!;
    expect(rows.textContent).not.toContain("Change a connected agent's access");
    expect(rows.querySelector('button[aria-label="Allow"]')).toBeNull();
  });

  it("arms a new revision of a short card after its wait, and never before (C6)", async () => {
    vi.useFakeTimers();
    const host = new MockHostClient();
    const node = await mount(host);
    await arm();
    const approve = () =>
      node.querySelector<HTMLButtonElement>('button[aria-label="Allow"]')?.disabled;
    expect(approve()).toBe(false);
    // The same Request, a new revision: inert on its first render, then ready once it waited.
    await render(host, { ...request, reviewedRevision: "8" } as RequestView);
    await measure(200, 150);
    const dispatch = vi.spyOn(host, "dispatch").mockResolvedValue({} as never);
    expect(approve()).toBe(false);
    await press(node, "Allow");
    await press(node, "Not now");
    expect(dispatch).not.toHaveBeenCalled();
    await arm();
    expect(approve()).toBe(false);
    await press(node, "Allow");
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each([
    {
      goal: {
        type: "plugins.webhook.setup.complete",
        pluginId: "plg_mail",
        webhookId: "whk_inbox",
      },
      label: "Set up webhook",
      screen: "PluginDetail",
    },
    {
      goal: {
        type: "plugins.account.link",
        pluginId: "plg_mail",
        requirement: "inbox",
        scope: "user",
      },
      label: "Connect account",
      screen: "PluginConnect",
    },
  ])(
    "opens $screen at the requested plugin and target without generic approval",
    async ({ goal, label, screen }) => {
      const host = new MockHostClient();
      const dispatch = vi.spyOn(host, "dispatch");
      const { type, ...target } = goal;
      const node = await mount(host, {
        ...request,
        command: { ...part, type, command: goal, editor: { screen: "plugin" } },
      } as unknown as RequestView);
      expect(node.querySelector('button[aria-label="Allow"]')).toBeNull();
      expect(node.querySelector('button[aria-label="I did it myself"]')).toBeNull();
      expect(answers(node)).toEqual(["Not now", label]);
      await press(node, label);
      await vi.waitFor(() =>
        expect(navigation.navigate).toHaveBeenCalledWith(screen, {
          deploymentId: "dep_1",
          ...target,
        }),
      );
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it("offers no Approve for a command that carries a secret: its own screen, I did it myself, or Decline", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    const host = new MockHostClient();
    const dispatch = vi.spyOn(host, "dispatch").mockResolvedValue({} as never);
    const secret = {
      ...request,
      command: {
        ...part,
        type: "plugin.oauthApp.save",
        secretPaths: ["input.clientSecret"],
        command: { type: "plugin.oauthApp.save", input: { clientId: "c" } },
        editor: { screen: "plugin" },
      },
    } as unknown as RequestView;
    const node = await mount(host, secret);
    expect(node.querySelector('button[aria-label="Allow"]')).toBeNull();
    expect(node.querySelector("input")).toBeNull();
    await press(node, "Open Plugins");
    expect(navigation.navigate).toHaveBeenCalledWith("SettingsPlugins", { deploymentId: "dep_1" });
    vi.advanceTimersByTime(1_000);
    await press(node, "I did it myself");
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    expect(dispatch).toHaveBeenCalledWith({
      type: "request.respond",
      requestId: request.id,
      expectedRevision: "7",
      idempotencyKey: expect.any(String),
      response: { kind: "form", answers: { decision: ["done-myself"] } },
    });
  });

  it.each([
    ["account-link", "Account", "SettingsAccount"],
    ["add-device", "Devices", "SettingsDevices"],
    ["ai-engines", "AI engines", "SettingsAI"],
    ["automation", "Automations", "Schedules"],
    ["browser-profiles", "Browser profiles", "BrowserProfiles"],
    ["chrome", "Chrome", "Chrome"],
    ["connected-agent", "Connected agents", "SettingsExternalAgents"],
    ["device-access", "Devices", "SettingsDevices"],
    ["device-apps", "Devices", "SettingsDevices"],
    ["general-settings", "General settings", "SettingsGeneral"],
    ["messaging", "Messaging", "SettingsMessaging"],
    ["plugin", "Plugins", "SettingsPlugins"],
    ["remote-access", "Opensteer account", "SettingsAccount"],
  ])("opens the %s screen as the Home's own page, %s, pushed", async (screen, label, route) => {
    const host = new MockHostClient();
    const secret = {
      ...request,
      command: {
        ...part,
        type: "plugin.oauthApp.save",
        secretPaths: ["input.clientSecret"],
        command: { type: "plugin.oauthApp.save", input: { clientId: "c" } },
        editor: { screen },
      },
    } as unknown as RequestView;
    const node = await mount(host, secret);
    await press(node, `Open ${label}`);
    expect(navigation.navigate).toHaveBeenLastCalledWith(route, { deploymentId: "dep_1" });
    const { screenPresentations } = await import("../navigation-presentations.js");
    expect(Object.keys(screenPresentations)).not.toContain(route);
  });

  it("says the Home's refusal, and declines as every Request is declined", async () => {
    const host = new MockHostClient();
    const dispatch = vi.spyOn(host, "dispatch").mockResolvedValueOnce({
      type: "request.command.approve",
      outcome: {
        status: "failed",
        code: "conflict",
        message: "Opensteer refused it, so nothing changed.",
      },
    } as never);
    vi.useFakeTimers();
    let node = await mount(host);
    await arm();
    await press(node, "Allow");
    await vi.waitFor(() =>
      expect(node.textContent).toContain("Allowed, but Opensteer refused it, so nothing changed."),
    );
    act(() => root?.unmount());
    document.body.replaceChildren();
    dispatch.mockReset().mockResolvedValue({ type: "request.respond" } as never);
    node = await mount(host);
    vi.advanceTimersByTime(1_000);
    await press(node, "Not now");
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    expect(dispatch).toHaveBeenCalledWith({
      type: "request.respond",
      requestId: request.id,
      expectedRevision: "7",
      idempotencyKey: expect.any(String),
      response: { kind: "form", answers: { decision: ["decline"] } },
    });
  });
});

let accessHost: MockHostClient | undefined;
async function showAccess(accessAsks: "seeded" | "files" | "plugin" = "seeded") {
  const host = (accessHost = new MockHostClient({ accessAsks, latencyMs: 0 }));
  await host.load();
  await accessRead(host).refresh();
  const ask = host
    .getSnapshot()
    .waitingRequests.find(
      ({ request }) => request.command?.type === "access.set" && request.originatingThreadId,
    )!.request;
  vi.useFakeTimers();
  const node = await mount(host, ask);
  await arm();
  return { host, ask, node };
}

it.each(["Always allow", "Not now"])(
  "sends %s once, even on a double tap, and replaces the access question",
  async (label) => {
    const { host, node } = await showAccess();
    const send = vi
      .spyOn(host, "dispatch")
      .mockResolvedValue({ outcome: { status: "done" } } as never);
    expect(node.textContent).toContain(
      "Let this task use “Keynote” (com.example.keynote, no team ID) on “Alex's MacBook Pro”?",
    );
    expect(node.textContent).toContain("The agent says");
    expect(node.textContent).toContain("It also covers “Codex”.");
    // As on every card that asks: no first, and what allows it last.
    expect(answers(node)).toEqual(["Not now", "Always allow"]);
    const action = node.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    await act(async () => {
      action.click();
      action.click();
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0].type).toBe(
      label === "Always allow" ? "request.command.approve" : "request.respond",
    );
    expect(node.textContent).not.toContain("Always allow");
    if (label === "Not now") expect(node.textContent).toContain(accessCopy.declined);
    else {
      expect(node.textContent).toContain("Keynote on Alex's MacBook Pro is now set to Allow.");
      await act(async () =>
        [...node.querySelectorAll("button")]
          .find((b) => b.textContent === "See the setting")!
          .click(),
      );
      expect(navigation.navigate).toHaveBeenCalledWith(
        "SettingsAccess",
        expect.objectContaining({
          deploymentId: "dep_1",
          destination: expect.objectContaining({ page: "apps" }),
        }),
      );
    }
  },
);
it("shows what else would change between the question and its answers, each thing once", async () => {
  const { node } = await showAccess("files");
  expect(node.textContent).toMatch(
    /Let this task use files and commands on “Alex's MacBook Pro”\?.*I need the slides.*This would change too.*• Running tasks on “Alex's MacBook Pro” would be allowed without asking.*It also covers “Codex”\./su,
  );
  for (const once of ["This would change too", "• Running tasks", "It also covers"])
    expect(node.textContent!.split(once), once).toHaveLength(2);
  expect(answers(node)).toEqual(["Not now", "Always allow"]);
});
it("asks for a whole plugin that has accounts as for any other thing", async () => {
  const { host, node } = await showAccess("plugin");
  expect(node.textContent).toContain("Let this task use “Gmail”?");
  expect(answers(node)).toEqual(["Not now", "Always allow"]);
  vi.spyOn(host, "dispatch").mockResolvedValue({ outcome: { status: "done" } } as never);
  await press(node, "Always allow");
  expect(node.textContent).toContain("Gmail is now set to Allow.");
});
const requestChanged = new HostClientRequestError({
  code: "conflict",
  reason: "request-changed",
  status: 409,
  message: "This changed since you read it.",
});
it("says on the card written anew why the last yes was refused, until the next press", async () => {
  const { host, ask, node } = await showAccess();
  const why = "This changed since you read it. Look at it again before allowing.";
  const send = vi.spyOn(host, "dispatch").mockRejectedValueOnce(requestChanged);
  await press(node, "Always allow");
  expect(node.textContent).toContain(why);
  // The same words under another revision: without the reason the press seems to have done nothing.
  const anew = { ...ask, reviewedRevision: "anew" } as RequestView;
  await render(host, anew);
  expect(node.textContent!.split(why)).toHaveLength(2);
  await arm();
  expect(node.textContent).toContain(why);
  // A question of its own never says it.
  await render(host, {
    ...anew,
    id: "req_00000000-0000-4000-8000-0000000000aa",
  } as RequestView);
  expect(node.textContent).not.toContain(why);
  await render(host, anew);
  await arm();
  const answer = Promise.withResolvers<never>();
  send.mockReturnValueOnce(answer.promise);
  await press(node, "Always allow");
  expect(node.textContent).not.toContain(why);
  await act(async () => answer.resolve({ outcome: { status: "done" } } as never));
  expect(node.textContent).toContain("Keynote on Alex's MacBook Pro is now set to Allow.");
});
it("keeps Always allow back until the end of a card written anew was seen, where it got longer", async () => {
  const { host, ask, node } = await showAccess();
  const send = vi.spyOn(host, "dispatch").mockResolvedValue({} as never);
  const allow = () => node.querySelector<HTMLButtonElement>('button[aria-label="Always allow"]')!;
  expect(allow().disabled).toBe(false);
  scroller.size = { box: 267, content: 559 };
  await render(host, { ...ask, reviewedRevision: "anew" } as RequestView);
  await arm();
  expect(allow().disabled).toBe(true);
  expect(node.textContent).toContain(accessCopy.requestMore);
  await press(node, "Always allow");
  expect(send).not.toHaveBeenCalled();
  await measure(267, 559, 292);
  expect(allow().disabled).toBe(false);
  expect(node.textContent).not.toContain(accessCopy.requestMore);
});
it("keeps an answer that got lost to the revision it was for", async () => {
  const { host, ask, node } = await showAccess();
  vi.spyOn(host, "dispatch").mockRejectedValueOnce(
    new HostTransportError("unreachable", { outcomeUnknown: true }),
  );
  await press(node, "Always allow");
  expect(node.textContent).toContain("Couldn't confirm");
  await render(host, { ...ask, reviewedRevision: "anew" } as RequestView);
  expect(node.textContent).not.toMatch(/Couldn't confirm|changed since/u);
});
it("drops the answers when settled elsewhere and keeps a broader command in full review", async () => {
  const { host, ask, node } = await showAccess();
  const results = mockAccessResults(ask);
  for (const key of Object.keys(results) as (keyof typeof results)[]) {
    const settled = results[key];
    await render(host, settled);
    expect(node.textContent).toContain(key === "saved" ? accessCopy.seeSetting : accessCopy[key]);
    expect(node.textContent).not.toContain("Always allow");
  }
  const updated = { ...ask, command: { ...ask.command!, secretPaths: ["/secret"] } } as RequestView;
  await render(host, updated);
  // The headline says what it would allow, whole.
  expect(node.textContent).toContain(
    "Let this task use “Keynote” (com.example.keynote, no team ID)",
  );
  expect(node.textContent).toContain("Asked by the agent");
  expect(node.textContent).toContain("It needs something only you type");
  expect(node.textContent).toContain('Needs: "/secret"');
  expect(node.querySelector('button[aria-label="Always allow"]')).toBeNull();
  expect(node.textContent).toContain("Not now");
});
it("keeps the access request visible offline and never sends an approval", async () => {
  const { host, node } = await showAccess();
  const send = vi.spyOn(host, "dispatch");
  vi.spyOn(host.connection, "getSnapshot").mockReturnValue({
    ...host.connection.getSnapshot(),
    network: "offline",
  });
  const label = "Always allow";
  await act(async () => {
    node.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click();
  });
  expect(send).not.toHaveBeenCalled();
  expect(node.textContent).toMatch(/offline/i);
  expect(node.textContent).toContain("Not now");
});
