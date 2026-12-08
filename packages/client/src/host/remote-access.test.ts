import { describe, expect, it, vi } from "vitest";
import type {
  PersonalRemoteAdministrationIntent,
  PersonalRemoteAdministrationOperation,
  PersonalRemoteAdministrationStatus,
} from "@opensteer/protocol";
import { HostClientRequestError } from "./client.js";
import {
  RemoteAccessPortError,
  RemoteAccessRunner,
  remoteAccessActionGoal,
  remoteAccessStallMs,
  remoteAccessView,
  type RemoteAccessActionId,
  type RemoteAccessFacts,
  type RemoteAccessGoal,
  type RemoteAccessPort,
  type RemoteAccessRunState,
} from "./remote-access.js";

type Access = PersonalRemoteAdministrationStatus["access"];
const route = (origin: string) =>
  ({ document: { route: { origin } } }) as unknown as NonNullable<Access["route"]>;
const active = { state: "active" } as Access["accountLink"];
const activating = { state: "activating" } as Access["accountLink"];

function status(
  access: Partial<Access> = {},
  overrides: Partial<PersonalRemoteAdministrationStatus> = {},
): PersonalRemoteAdministrationStatus {
  return {
    access: {
      accountLink: active,
      generation: 1,
      mode: "off",
      route: null,
      schemaVersion: 2,
      ...access,
    },
    accountIssuer: "https://accounts.opensteer.test",
    executorConnected: true,
    operation: null,
    revision: 1,
    ...overrides,
  } as PersonalRemoteAdministrationStatus;
}

function operation(
  intent: PersonalRemoteAdministrationIntent,
  state: PersonalRemoteAdministrationOperation["state"],
  detail: string | null = null,
): PersonalRemoteAdministrationOperation {
  const id = crypto.randomUUID();
  return { detail, executionId: id, id, intent, state } as PersonalRemoteAdministrationOperation;
}

const connect = { action: "configure", mode: "connect", privateOrigin: null } as const;
const off = { action: "configure", mode: "off", privateOrigin: null } as const;

function facts(overrides: Partial<RemoteAccessFacts> = {}): RemoteAccessFacts {
  return {
    computerName: "Studio Mac",
    link: null,
    signedIn: null,
    status: status(),
    statusUnreadable: false,
    ...overrides,
  };
}

const live = { since: "2026-12-01T00:00:00.000Z", state: "live" } as const;
const on = status(
  { mode: "connect", route: route("https://studio.connect.test") },
  { reach: live },
);
const running = (goal: "turn-on", step: "sign-in" | "link"): RemoteAccessRunState => ({
  goal,
  kind: "running",
  step,
});

describe("remoteAccessView", () => {
  it.each<{
    readonly name: string;
    readonly facts: RemoteAccessFacts;
    readonly run?: RemoteAccessRunState;
    readonly expected: Record<string, unknown>;
  }>([
    {
      name: "loading",
      facts: facts({ status: null }),
      expected: { state: "loading", title: "Checking…", primary: null },
    },
    {
      name: "status unreadable",
      facts: facts({ status: null, statusUnreadable: true }),
      expected: { state: "unreadable", tone: "attention", primary: null },
    },
    {
      name: "Connect unavailable in this build",
      facts: facts({ status: status({ accountLink: null }, { accountIssuer: null }) }),
      expected: {
        state: "connect-unavailable",
        primary: null,
        advanced: [],
        sentence: "Opening Opensteer from anywhere isn’t available in this version.",
      },
    },
    {
      // The Mac app turns it on by itself: there is no switch to press.
      name: "signed in and not reachable yet",
      facts: facts(),
      expected: {
        state: "connecting",
        tone: "busy",
        title: "Connecting…",
        sentence: "Your other devices will be able to reach Studio Mac in a moment.",
        primary: null,
        advanced: [],
      },
    },
    {
      name: "signed in on the computer's own app, not yet in the account",
      facts: facts({ link: "unlinked", signedIn: true, status: status({ accountLink: null }) }),
      expected: { state: "connecting", primary: null },
    },
    {
      // "Connecting…" never stands forever: its own app knows when it is offline.
      name: "signed in on the computer's own app, offline",
      facts: facts({
        link: "unlinked",
        online: false,
        signedIn: true,
        status: status({ accountLink: null }),
      }),
      expected: {
        state: "offline",
        tone: "attention",
        title: "Offline",
        sentence:
          "Studio Mac isn’t connected to the internet. Your other devices can reach it once it’s back online.",
        primary: null,
      },
    },
    {
      // Nor when it has been connecting too long: Try again runs the missing step and its
      // refusal (another computer is main, say) is what the screen says next.
      name: "signed in on the computer's own app, connecting too long",
      facts: facts({
        connectingStalled: true,
        link: "unlinked",
        signedIn: true,
        status: status({ accountLink: null }),
      }),
      expected: {
        state: "connect-stalled",
        tone: "attention",
        title: "Couldn’t connect",
        sentence: "Your other devices can’t reach Studio Mac yet. Try again to see why.",
        primary: { id: "try-again", label: "Try again" },
      },
    },
    {
      // A phone can't know why: it keeps the calm line.
      name: "connecting too long, seen from another device",
      facts: facts({ connectingStalled: true }),
      expected: { state: "connecting", primary: null },
    },
    {
      // A phone signed in says nothing about the computer Opensteer runs on.
      name: "signed in on another device only",
      facts: facts({ signedIn: true, status: status({ accountLink: null }) }),
      expected: { state: "off-signed-out", primary: { id: "sign-in" } },
    },
    {
      name: "signed out: Sign in",
      facts: facts({ signedIn: false, status: status({ accountLink: null }) }),
      expected: {
        state: "off-signed-out",
        title: "Signed out",
        sentence: "Sign in to reach Studio Mac from your other devices.",
        primary: { id: "sign-in", label: "Sign in", confirm: null },
        advanced: [],
      },
    },
    {
      name: "signed out, where only the Host is known",
      facts: facts({ computerName: null, status: status({ accountLink: null }) }),
      expected: {
        state: "off-signed-out",
        sentence: "Sign in to reach this computer from your other devices.",
      },
    },
    {
      name: "signing in, on this device",
      facts: facts({ signedIn: false, status: status({ accountLink: null }) }),
      run: running("turn-on", "sign-in"),
      expected: {
        state: "connecting",
        tone: "busy",
        sentence: "Finish signing in in your browser.",
        primary: null,
      },
    },
    {
      name: "connecting, started on another device",
      facts: facts({
        status: status(
          {},
          { operation: operation(connect, "running", "Setting up the connection…") },
        ),
      }),
      expected: { state: "connecting", title: "Connecting…", primary: null },
    },
    {
      name: "waiting for the computer's app while a change is outstanding",
      facts: facts({
        status: status({}, { executorConnected: false, operation: operation(connect, "pending") }),
      }),
      expected: {
        state: "waiting-for-app",
        sentence: "Open Opensteer on Studio Mac to finish.",
        primary: null,
      },
    },
    {
      name: "connected",
      facts: facts({ status: on }),
      expected: {
        state: "on-connect",
        tone: "on",
        title: "Connected",
        on: true,
        address: "https://studio.connect.test",
        sentence: "Your phone and signed-in computers can open Studio Mac from anywhere.",
        primary: null,
        advanced: [{ id: "reset-key" }],
      },
    },
    {
      // An earlier app's private address: the Mac app moves it to the account by itself.
      name: "an earlier private address, signed in",
      facts: facts({
        status: status({ mode: "private", route: route("https://studio.tailnet.test") }),
      }),
      expected: { state: "connecting", primary: null, advanced: [] },
    },
    {
      name: "an earlier private address, signed out",
      facts: facts({
        status: status({
          accountLink: null,
          mode: "private",
          route: route("https://studio.tailnet.test"),
        }),
      }),
      expected: { state: "off-signed-out", primary: { id: "sign-in" } },
    },
    {
      name: "failed to connect",
      facts: facts({
        status: status(
          {},
          { operation: operation(connect, "failed", "Couldn’t reach Opensteer.") },
        ),
      }),
      expected: {
        state: "turn-on-failed",
        title: "Couldn’t connect",
        sentence: "Couldn’t reach Opensteer.",
        primary: { id: "try-again", label: "Try again" },
      },
    },
    {
      name: "failed key reset while connected",
      facts: facts({ status: { ...on, operation: operation({ action: "rotate" }, "failed") } }),
      expected: { state: "change-failed", title: "Couldn’t reset", primary: { id: "try-again" } },
    },
    {
      name: "failed removal while connected",
      facts: facts({ status: { ...on, operation: operation({ action: "unlink" }, "failed") } }),
      expected: { state: "change-failed", title: "Couldn’t sign out" },
    },
    {
      // Connecting commits the route before the Account publishes it.
      name: "a connect that failed after the mode changed still stands",
      facts: facts({
        status: { ...on, operation: operation(connect, "failed", "Couldn’t reach Opensteer.") },
      }),
      expected: {
        state: "change-failed",
        title: "Couldn’t connect",
        on: true,
        sentence: "Couldn’t reach Opensteer.",
        primary: { id: "try-again" },
      },
    },
    {
      name: "a disconnect that failed",
      facts: facts({ status: status({}, { operation: operation(off, "failed", "No cleanup.") }) }),
      expected: {
        state: "change-failed",
        title: "Couldn’t disconnect",
        on: false,
        sentence: "No cleanup.",
        primary: { id: "try-again" },
      },
    },
    {
      name: "an account entry still being added",
      facts: facts({ status: status({ accountLink: activating }) }),
      expected: { state: "connecting", primary: null },
    },
    {
      name: "needs repair",
      facts: facts({ link: "needs-repair" }),
      expected: {
        state: "link-needs-repair",
        sentence: "Opensteer on Studio Mac needs repair before your other devices can reach it.",
        primary: { id: "repair-link" },
      },
    },
    {
      name: "in another account",
      facts: facts({ link: "linked-elsewhere" }),
      expected: {
        state: "linked-elsewhere",
        primary: { id: "remove-link", label: "Sign out of that account" },
      },
    },
    {
      name: "removing from the account",
      facts: facts({
        status: status({}, { operation: operation({ action: "unlink" }, "running") }),
      }),
      expected: { state: "removing-link", tone: "busy", primary: null, advanced: [] },
    },
    {
      name: "disconnecting keeps no action",
      facts: facts({ status: { ...on, operation: operation(off, "running") } }),
      expected: { state: "turning-off", title: "Disconnecting…", primary: null },
    },
    {
      name: "a local failure before anything was sent",
      facts: facts({ signedIn: false, status: status({ accountLink: null }) }),
      run: { goal: "turn-on", kind: "failed", message: "Signing in didn’t finish. Try again." },
      expected: { state: "turn-on-failed", sentence: "Signing in didn’t finish. Try again." },
    },
  ])("$name", ({ expected, facts: input, run }) => {
    expect(remoteAccessView(input, run)).toMatchObject(expected);
  });

  it("never says a word a person shouldn't see", () => {
    const words = /remote access|\blink|private network|\bturn (on|off)\b/iu;
    for (const input of [
      facts(),
      facts({ signedIn: false, status: status({ accountLink: null }) }),
      facts({ status: on }),
      facts({ link: "needs-repair" }),
      facts({ link: "linked-elsewhere" }),
      facts({ status: status({ mode: "private", route: route("https://a.test") }) }),
    ]) {
      const shown = remoteAccessView(input);
      const text = [shown.title, shown.sentence, shown.primary?.label, shown.primary?.detail]
        .concat(shown.advanced.flatMap((each) => [each.label, each.detail]))
        .join(" ");
      expect(text).not.toMatch(words);
    }
  });

  it("asks before every action that signs devices out, and only those", () => {
    const view = remoteAccessView(facts({ status: on }));
    expect(view.advanced.map((action) => action.confirm !== null)).toEqual([true]);
    expect(
      remoteAccessView(facts({ signedIn: false, status: status({ accountLink: null }) })).primary
        ?.confirm,
    ).toBeNull();
  });

  it("says Connected only once the Host says other devices can reach it", () => {
    const now = Date.parse("2026-12-01T00:10:00.000Z");
    const reach = (state: "connecting" | "down" | "live", ago: number) => ({
      since: new Date(now - ago).toISOString(),
      state,
    });
    const at = (report: ReturnType<typeof reach> | null, more: Partial<RemoteAccessFacts> = {}) =>
      facts({
        now,
        status: status(
          { mode: "connect", route: route("https://studio.connect.test") },
          { reach: report },
        ),
        ...more,
      });
    // On, but the Host has no report yet or is still connecting: nothing says Connected.
    expect(remoteAccessView(at(null))).toMatchObject({ state: "connecting", primary: null });
    expect(remoteAccessView(at(reach("connecting", 5_000)))).toMatchObject({
      state: "connecting",
      title: "Connecting…",
    });
    // The Host says it is down, or it has been connecting too long: every device says so.
    for (const report of [reach("down", 1_000), reach("connecting", remoteAccessStallMs)])
      expect(remoteAccessView(at(report))).toMatchObject({
        state: "connect-stalled",
        tone: "attention",
        title: "Couldn’t connect",
        primary: { id: "try-again" },
      });
    // A Mac that lost its internet says that, not a green Connected.
    expect(remoteAccessView(at(reach("down", 1_000), { online: false }))).toMatchObject({
      state: "offline",
      title: "Offline",
    });
    expect(remoteAccessView(at(reach("live", 1_000)))).toMatchObject({
      state: "on-connect",
      title: "Connected",
    });
  });

  it("tries a failed change again as the change that failed", () => {
    const failedOff = facts({ status: { ...on, operation: operation(off, "failed") } });
    expect(remoteAccessActionGoal("try-again", failedOff, { kind: "idle" })).toBe("turn-off");
    expect(
      remoteAccessActionGoal("try-again", facts(), {
        goal: "remove-link",
        kind: "failed",
        message: "x",
      }),
    ).toBe("remove-link");
    expect(remoteAccessActionGoal("sign-in", facts(), { kind: "idle" })).toBe("turn-on");
    const stalled = facts({ connectingStalled: true, link: "unlinked", signedIn: true });
    expect(remoteAccessActionGoal("try-again", stalled, { kind: "idle" })).toBe("turn-on");
  });
});

/** A Host whose status changes only when the test says so. */
function harness(
  initial: RemoteAccessFacts,
  port: Partial<RemoteAccessPort> = {},
  settleMilliseconds = 1_000,
) {
  let current = initial;
  const requests: PersonalRemoteAdministrationIntent[] = [];
  const request = vi.fn(async (intent: PersonalRemoteAdministrationIntent) => {
    requests.push(intent);
    const sent = operation(intent, "pending");
    queueMicrotask(() =>
      runner.update(
        (current = {
          ...current,
          status: current.status && { ...current.status, operation: sent },
        }),
      ),
    );
    return sent;
  });
  const fullPort: RemoteAccessPort = {
    link: vi.fn(async () => {}),
    ...port,
  };
  const runner = new RemoteAccessRunner({
    facts: initial,
    port: fullPort,
    request,
    settleMilliseconds,
  });
  const states: RemoteAccessRunState[] = [];
  runner.subscribe(() => states.push(runner.getSnapshot()));
  const settled = () =>
    vi.waitFor(
      () => {
        const state = runner.getSnapshot();
        if (state.kind === "running") throw new Error(`The runner is still at ${state.step}`);
        return state;
      },
      { timeout: 2_000 },
    );
  const set = (next: Partial<RemoteAccessFacts>) =>
    runner.update((current = { ...current, ...next }));
  return { port: fullPort, request, requests, runner, set, settled, states };
}

describe("RemoteAccessRunner", () => {
  it("finishes an activating link through resume, never a fresh link, then turns on", async () => {
    const test = harness(facts({ status: status({ accountLink: activating }) }));
    vi.mocked(test.port.link).mockImplementation(async () => {
      test.set({ status: status() });
    });
    test.runner.start("turn-on");
    await expect(test.settled()).resolves.toEqual({ kind: "idle" });
    expect(test.port.link).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ activating: true }),
    );
    expect(test.requests).toEqual([connect]);
  });

  it("skips Account sign-in and linking for an already active link", async () => {
    const signIn = vi.fn(async () => {});
    const test = harness(facts({ signedIn: false }), { signIn });
    test.runner.start("turn-on");
    await test.settled();
    expect(signIn).not.toHaveBeenCalled();
    expect(test.port.link).not.toHaveBeenCalled();
    expect(test.requests).toEqual([connect]);
  });

  it("signs in, links, then turns on, each only once", async () => {
    const test = harness(facts({ signedIn: false, status: status({ accountLink: null }) }), {
      signIn: async () => test.set({ signedIn: true }),
    });
    vi.mocked(test.port.link).mockImplementation(async () => test.set({ status: status() }));
    test.runner.start("turn-on");
    await expect(test.settled()).resolves.toEqual({ kind: "idle" });
    expect(test.states.flatMap((state) => (state.kind === "running" ? [state.step] : []))).toEqual([
      "sign-in",
      "link",
      "request",
    ]);
  });

  it("joins a turn-on another device already started instead of sending a second", async () => {
    const test = harness(
      facts({ status: status({}, { operation: operation(connect, "running") }) }),
    );
    test.runner.start("turn-on");
    await expect(test.settled()).resolves.toEqual({ kind: "idle" });
    expect(test.request).not.toHaveBeenCalled();
  });

  it("sends a failed change again as recover of that operation, so it keeps its identity", async () => {
    const failed = operation(connect, "failed");
    const test = harness(facts({ status: status({}, { operation: failed }) }));
    test.runner.start("turn-on");
    await test.settled();
    expect(test.requests).toEqual([{ action: "recover", operationId: failed.id }]);
  });

  it("stops, and shows what replaced it, when another device replaced the failure it tried again", async () => {
    const failed = operation(connect, "failed");
    const test = harness(facts({ status: status({}, { operation: failed }) }));
    test.request.mockImplementationOnce(async (intent) => {
      test.requests.push(intent);
      // Another device's Off failed after this one saw the failed turn-on.
      queueMicrotask(() =>
        test.set({ status: status({}, { operation: operation(off, "failed") }) }),
      );
      throw new HostClientRequestError({
        code: "conflict",
        message: "This changed on another device. Check it and try again.",
        reason: "remote-access-changed",
        status: 409,
      });
    });
    test.runner.start("turn-on");
    await expect(test.settled()).resolves.toEqual({ kind: "idle" });
    expect(test.requests).toEqual([{ action: "recover", operationId: failed.id }]);
  });

  it("tries an earlier release's failed private address again by turning on through the account", () => {
    const failed = operation(
      { action: "configure", mode: "private", privateOrigin: "https://a.example" },
      "failed",
    );
    const seen = facts({ status: status({}, { operation: failed }) });
    expect(remoteAccessActionGoal("try-again", seen, { kind: "idle" })).toBe("turn-on");
    expect(remoteAccessView(seen)).toMatchObject({
      state: "turn-on-failed",
      primary: { id: "try-again" },
    });
  });

  it("lets Off supersede a pending turn-on rather than failing", async () => {
    const test = harness(
      facts({
        status: status({}, { executorConnected: false, operation: operation(connect, "pending") }),
      }),
    );
    test.runner.start("turn-off");
    await expect(test.settled()).resolves.toEqual({ kind: "idle" });
    expect(test.requests).toEqual([off]);
  });

  it("stops undispatched steps when stopped mid-flow, and never sends the change", async () => {
    let signal: AbortSignal | undefined;
    const test = harness(facts({ status: status({ accountLink: null }) }));
    vi.mocked(test.port.link).mockImplementation(
      (input) =>
        new Promise((resolve) => {
          signal = input.signal;
          // The link answers after the person left; nothing must follow it.
          input.signal.addEventListener("abort", () => {
            test.set({ status: status() });
            resolve();
          });
        }),
    );
    test.runner.start("turn-on");
    await vi.waitFor(() => expect(signal).toBeDefined(), { timeout: 1_000 });
    test.runner.stop();
    await expect(test.settled()).resolves.toEqual({ kind: "idle" });
    expect(signal?.aborted).toBe(true);
    expect(test.request).not.toHaveBeenCalled();
  });

  it("sends nothing once stopped, even when the status it waited for arrives first", async () => {
    const test = harness(facts({ status: null }));
    test.runner.start("turn-on");
    await vi.waitFor(() => expect(test.runner.getSnapshot()).toMatchObject({ step: "checking" }), {
      timeout: 1_000,
    });
    test.set({ status: status() });
    test.runner.stop();
    // The resolved wait's continuation was queued first, so it has run after this.
    await Promise.resolve();
    expect(test.request).not.toHaveBeenCalled();
    expect(test.runner.getSnapshot()).toEqual({ kind: "idle" });
  });

  it("turns off a turn-on the Host admits after Cancel, from status that doesn't show it yet", async () => {
    const test = harness(facts());
    let admit!: (operation: PersonalRemoteAdministrationOperation) => void;
    test.request.mockImplementationOnce(
      (intent) =>
        new Promise((resolve) => {
          test.requests.push(intent);
          admit = resolve;
        }),
    );
    test.runner.start("turn-on");
    await vi.waitFor(() => expect(admit).toBeDefined(), { timeout: 1_000 });
    // Cancel while the Host still decides; the status still says Off.
    test.runner.start("turn-off");
    expect(test.runner.getSnapshot()).toMatchObject({ goal: "turn-off", kind: "running" });
    admit(operation(connect, "pending"));
    await expect(test.settled()).resolves.toEqual({ kind: "idle" });
    expect(test.requests).toEqual([connect, off]);
  });

  it("turns off a turn-on whose admission answer was lost, though the status still says Off", async () => {
    const test = harness(facts());
    let lose!: () => void;
    test.request.mockImplementationOnce(
      (intent) =>
        new Promise((_, reject) => {
          test.requests.push(intent);
          lose = () => reject(new TypeError("Failed to fetch"));
        }),
    );
    test.runner.start("turn-on");
    await vi.waitFor(() => expect(lose).toBeDefined(), { timeout: 1_000 });
    test.runner.start("turn-off");
    // The Host may have admitted Connect; only Off settles it.
    lose();
    await expect(test.settled()).resolves.toEqual({ kind: "idle" });
    expect(test.requests).toEqual([connect, off]);
  });

  it("tries a change that failed after the mode changed again, as recover", async () => {
    const failedOn = operation(connect, "failed");
    const unpublished = facts({ status: { ...on, operation: failedOn } });
    const published = harness(unpublished);
    published.runner.start(remoteAccessActionGoal("try-again", unpublished, { kind: "idle" })!);
    await published.settled();
    expect(published.requests).toEqual([{ action: "recover", operationId: failedOn.id }]);

    const failedOff = operation(off, "failed");
    const cleaned = harness(facts({ status: status({}, { operation: failedOff }) }));
    cleaned.runner.start("turn-off");
    await cleaned.settled();
    expect(cleaned.requests).toEqual([{ action: "recover", operationId: failedOff.id }]);
  });

  it("reports a step that never shows up instead of repeating it", async () => {
    const test = harness(facts({ status: status({ accountLink: activating }) }), {}, 20);
    test.runner.start("turn-on");
    await expect(test.settled()).resolves.toEqual({
      goal: "turn-on",
      kind: "failed",
      message: "Couldn’t add Studio Mac to your account. Try again.",
    });
    expect(test.port.link).toHaveBeenCalledOnce();
  });

  it("shows the Host's refusal and the port's own sentence, never a raw fault", async () => {
    const refused = harness(facts());
    refused.request.mockRejectedValueOnce(
      new HostClientRequestError({
        code: "conflict",
        message: "Already in progress.",
        status: 409,
      }),
    );
    refused.runner.start("turn-on");
    await expect(refused.settled()).resolves.toMatchObject({ message: "Already in progress." });

    const cancelled = harness(facts({ status: status({ accountLink: null }) }));
    vi.mocked(cancelled.port.link).mockRejectedValueOnce(
      new RemoteAccessPortError("Signing in was cancelled."),
    );
    cancelled.runner.start("turn-on");
    await expect(cancelled.settled()).resolves.toMatchObject({
      message: "Signing in was cancelled.",
    });

    const raw = harness(facts({ status: status({ accountLink: null }) }));
    vi.mocked(raw.port.link).mockRejectedValueOnce(new Error("ECONNRESET /Users/person/secret"));
    raw.runner.start("turn-on");
    await expect(raw.settled()).resolves.toMatchObject({
      message: "Couldn’t add Studio Mac to your account. Try again.",
    });
  });

  it("offers the link's own fix, not Try again, once a failed step reveals the link is elsewhere or broken", async () => {
    for (const [link, primary] of [
      ["linked-elsewhere", "remove-link"],
      ["needs-repair", "repair-link"],
    ] as const) {
      const test = harness(facts({ status: status({ accountLink: null }) }));
      vi.mocked(test.port.link).mockRejectedValueOnce(new RemoteAccessPortError("No."));
      test.runner.start("turn-on");
      const failed = await test.settled();
      expect(failed).toMatchObject({ kind: "failed" });
      const now = facts({ link, status: status() });
      test.set(now);
      expect(remoteAccessView(now, test.runner.getSnapshot()).primary?.id).toBe(primary);
      // A Host failure the link blocks gives way the same way.
      const standing = facts({
        link,
        status: status({}, { operation: operation(connect, "failed") }),
      });
      expect(remoteAccessView(standing).primary?.id).toBe(primary);
    }
  });

  it("drops a failure once what it tried is true anyway", async () => {
    const test = harness(facts({ status: status({ accountLink: null }) }));
    vi.mocked(test.port.link).mockRejectedValueOnce(new RemoteAccessPortError("No."));
    test.runner.start("turn-on");
    await expect(test.settled()).resolves.toMatchObject({ kind: "failed" });
    test.set({ status: on });
    expect(test.runner.getSnapshot()).toEqual({ kind: "idle" });
  });

  it("repairs a route the Host says is down, and shows it working until the Host settles it", async () => {
    const down = facts({
      status: { ...on, reach: { since: "2026-12-01T00:00:00.000Z", state: "down" } },
    });
    expect(remoteAccessView(down).state).toBe("connect-stalled");
    const goal = remoteAccessActionGoal("try-again", down, { kind: "idle" });
    expect(goal).toBe("repair-route");
    const test = harness(down);
    test.runner.start(goal!);
    await expect(test.settled()).resolves.toEqual({ kind: "idle" });
    expect(test.requests).toEqual([{ action: "repair" }]);
    // The Host holds the repair now: the screen says it is connecting, with nothing to press.
    const sent = test.request.mock.results[0]!
      .value as Promise<PersonalRemoteAdministrationOperation>;
    const holding = { ...down, status: { ...down.status!, operation: await sent } };
    expect(remoteAccessView(holding)).toMatchObject({ state: "connecting", primary: null });
  });

  it("tries a failed repair again as recover of the operation the person saw", async () => {
    const failed = operation({ action: "repair" }, "failed", "Couldn’t reach Opensteer.");
    const seen = facts({
      status: {
        ...on,
        operation: failed,
        reach: { since: "2026-12-01T00:00:00.000Z", state: "down" },
      },
    });
    expect(remoteAccessView(seen)).toMatchObject({
      title: "Couldn’t connect",
      sentence: "Couldn’t reach Opensteer.",
      primary: { id: "try-again" },
    });
    const test = harness(seen);
    test.runner.start(remoteAccessActionGoal("try-again", seen, { kind: "idle" })!);
    await test.settled();
    expect(test.requests).toEqual([{ action: "recover", operationId: failed.id }]);
  });

  it("shows no failure whose Try again could do nothing, and says what is true instead", () => {
    // An earlier release's bare recover can't be tried again.
    const bare = facts({
      status: { ...on, operation: operation({ action: "recover" } as never, "failed") },
    });
    expect(remoteAccessView(bare).state).toBe("on-connect");
    expect(remoteAccessActionGoal("try-again", bare, { kind: "idle" })).toBeNull();
    // An earlier private address that failed, once Opensteer is on through the account anyway.
    const privateFailed = facts({
      status: {
        ...on,
        operation: operation(
          { action: "configure", mode: "private", privateOrigin: "https://a.example" },
          "failed",
        ),
      },
    });
    expect(remoteAccessView(privateFailed).state).toBe("on-connect");
  });

  /**
   * Every state that shows Try again: pressing it shows the run working and ends in a request
   * to the Host, a step on this device, or a sentence saying what is wrong; never nothing.
   */
  describe("every Try again does something", () => {
    const downReach = { since: "2026-12-01T00:00:00.000Z", state: "down" } as const;
    const onDown = { ...on, reach: downReach };
    const failedRun = (goal: RemoteAccessGoal): RemoteAccessRunState => ({
      goal,
      kind: "failed",
      message: "That didn’t work. Try again.",
    });
    it.each<{
      readonly name: string;
      readonly facts: RemoteAccessFacts;
      readonly run?: RemoteAccessRunState;
    }>([
      {
        name: "failed to connect, still off",
        facts: facts({ status: status({}, { operation: operation(connect, "failed") }) }),
      },
      {
        name: "failed to connect after the mode changed",
        facts: facts({ status: { ...on, operation: operation(connect, "failed") } }),
      },
      {
        name: "failed to disconnect",
        facts: facts({ status: status({}, { operation: operation(off, "failed") }) }),
      },
      {
        name: "failed key reset",
        facts: facts({ status: { ...on, operation: operation({ action: "rotate" }, "failed") } }),
      },
      {
        name: "failed sign out",
        facts: facts({ status: { ...on, operation: operation({ action: "unlink" }, "failed") } }),
      },
      {
        name: "failed repair",
        facts: facts({
          status: { ...onDown, operation: operation({ action: "repair" }, "failed") },
        }),
      },
      {
        name: "stalled while turning on, on the computer's own app",
        facts: facts({
          connectingStalled: true,
          link: "unlinked",
          signedIn: true,
          status: status({ accountLink: null }),
        }),
      },
      {
        name: "on, and the Host says it is down",
        facts: facts({ status: onDown }),
      },
      {
        name: "signing in didn't finish",
        facts: facts({ signedIn: false, status: status({ accountLink: null }) }),
        run: failedRun("turn-on"),
      },
      {
        name: "a key reset this device sent was refused",
        facts: facts({ status: on }),
        run: failedRun("reset-key"),
      },
      {
        name: "a sign out this device sent was refused",
        facts: facts({ status: on }),
        run: failedRun("remove-link"),
      },
      {
        name: "a repair this device sent was refused",
        facts: facts({ status: onDown }),
        run: failedRun("repair-route"),
      },
      {
        name: "this computer's repair didn't finish",
        facts: facts({ link: "needs-repair", status: status() }),
        run: failedRun("repair-link"),
      },
    ])("$name", async ({ facts: seen, run = { kind: "idle" } }) => {
      const shown = remoteAccessView(seen, run);
      expect(shown.primary?.id).toBe("try-again" satisfies RemoteAccessActionId);
      const goal = remoteAccessActionGoal("try-again", seen, run);
      expect(goal).not.toBeNull();
      const signIn = vi.fn(async () => {});
      const repair = vi.fn(async () => {});
      const test = harness(seen, { repair, signIn }, 20);
      test.runner.start(goal!);
      const ended = await test.settled();
      const acted =
        test.requests.length > 0 ||
        vi.mocked(test.port.link).mock.calls.length > 0 ||
        signIn.mock.calls.length > 0 ||
        repair.mock.calls.length > 0;
      // It did something and showed that it was working, or it says what is wrong.
      if (acted) expect(test.states[0]).toMatchObject({ kind: "running" });
      else expect(ended).toMatchObject({ kind: "failed", message: expect.any(String) });
    });
  });
});
