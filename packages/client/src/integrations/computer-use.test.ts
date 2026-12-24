import { DeviceIdSchema } from "@opensteer/core";
import { RunIdSchema, ThreadIdSchema } from "@opensteer/core";
import { mockAgentWorkAgents } from "../mock/mock-agent-work.js";
import { groupTranscriptEntries } from "../host/agent-activity-model.js";
import type { ToolEntry, TranscriptEntry } from "../host/client.js";
import type { ComputerUseSessionSummary, MachineSummary } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import {
  computerReadiness,
  newOwnerViewReadiness,
  ownerViewComputerReadiness,
} from "./computer-reasons.js";
import {
  DeviceMachineSummarySchema,
  MachineSummarySchema,
  computerUseSessionAppKey,
} from "@opensteer/protocol";
import { mockDeviceMachine } from "../mock/mock-device-machine.js";
import {
  canWatchComputer,
  computerUseNow,
  computerUseNowSummary,
  threadComputerUseNow,
  computerUseSessionTitle,
  ownerComputerSessions,
  phoneScreenUse,
} from "./computer-use.js";
import { hasAndroidScreen } from "./phone-screen.js";
import { withToolStep } from "../mock/mock-tool-step.js";

const mac = "rnr_11111111-1111-4111-8111-111111111111";
const pixel = "rnr_22222222-2222-4222-8222-222222222222";
const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: "APPLECOMP1" };
const calendar = { bundleId: "com.apple.iCal", displayName: "Calendar", teamId: "APPLECOMP1" };

describe("Host-projected phone displays", () => {
  const ready = { state: "ready", reason: null };
  function screen() {
    return DeviceMachineSummarySchema.parse({
      ...machine({}),
      id: "dev_33333333-3333-4333-8333-333333333333",
      name: "iPhone screen",
      kind: "phone",
      device: { platform: "ios", form: "phone" },
      access: null,
      detail: null,
      enrollmentId: null,
      expiresAt: null,
      lastSeenAt: null,
      allowedModules: [],
      modules: {},
      ownership: "mine",
      revocable: true,
      selfRunnerId: null,
      drivers: [],
      capabilities: [{ ...ready, id: "apps", name: "Screen", allowed: true, revocable: true }],
      phoneDisplay: {
        definitionId: "iphone-screen",
        driver: {
          role: "screen",
          runnerId: mac,
          runnerName: "Studio",
          generation: 3,
          attached: true,
        },
        control: ready,
        view: ready,
        input: ready,
        navigationButtons: [{ id: "home", label: "Home" }],
        actions: ["tap", "navigate"],
        wake: false,
        lock: null,
        setup: { location: "driver-mac", driverRunnerId: mac, driverRunnerName: "Studio" },
      },
    });
  }
  it("says who uses the screen and what the person can do with it", () => {
    const device = {
      ...screen(),
      computerUse: report("ready", { sessions: [displaySession()] }),
    };
    expect(phoneScreenUse(device, true)).toMatchObject({
      session: { threadTitle: "Plan the week" },
      canView: true,
      canInput: true,
    });
    expect(phoneScreenUse(device, false)).toEqual({
      session: null,
      canView: false,
      canInput: false,
    });
    // Agents may be kept off a screen its owner can still open.
    expect(
      phoneScreenUse(
        {
          ...device,
          phoneDisplay: {
            ...device.phoneDisplay!,
            control: { state: "disabled", reason: { kind: "access-off" } },
          },
        },
        true,
      ),
    ).toEqual({ session: null, canView: true, canInput: true });
  });
  it("does not infer a picture from a future Host kind or reason", () => {
    const device = screen();
    const unknownKind = MachineSummarySchema.parse({ ...device, kind: "future-phone" });
    expect(canWatchComputer(unknownKind)).toBe(false);
    const unknownReason = MachineSummarySchema.parse({
      ...device,
      phoneDisplay: {
        ...device.phoneDisplay!,
        view: { state: "ready", reason: { kind: "future-reason" } },
      },
    });
    expect(canWatchComputer(unknownReason)).toBe(false);
    expect(
      canWatchComputer({
        ...device,
        phoneDisplay: {
          ...device.phoneDisplay!,
          view: { state: "unavailable", reason: { kind: "locked" } },
        },
        computerUse: report("ready", { displayStreamSupported: true }),
      }),
    ).toBe(false);
  });
});

describe("Host-projected Macs", () => {
  const ready = { state: "ready", reason: null };
  const on = { ...ready, supported: true, enabled: true, configurable: true };
  /**
   * A Mac added to a Home, as the Home projects it. A Mac running the Opensteer app reports it
   * and is a "computer"; one whose Runner was connected without the app is classed by its form:
   * "server" when it reports that form (a managed Runner), else "unknown". The Home says itself
   * whether it can stream the Mac's windows.
   */
  function addedMac(kind: "computer" | "server" | "unknown", form: "server" | "laptop" | null) {
    return DeviceMachineSummarySchema.parse({
      ...machine({}),
      kind,
      device: { platform: "macos", form },
      access: null,
      detail: null,
      enrollmentId: null,
      expiresAt: null,
      lastSeenAt: null,
      allowedModules: ["browser", "integrations"],
      modules: {},
      ownership: "mine",
      revocable: true,
      selfRunnerId: mac,
      drivers: [],
      capabilities: (["browser", "files", "apps", "agents"] as const).map((id) => ({
        ...on,
        id,
        name: id,
        allowed: true,
        revocable: true,
      })),
      phoneDisplay: null,
      computerUse: report("ready", { displayStreamSupported: true }),
    });
  }

  it.each([
    ["a Mac running the Opensteer app", "computer", null],
    ["a Mac connected without the app in a server form", "server", "server"],
    ["a MacBook connected without the app", "unknown", "laptop"],
  ] as const)("gives %s added to the Home its live picture", (_, kind, form) => {
    const added = addedMac(kind, form);
    expect(canWatchComputer(added)).toBe(true);
    // The Home's word decides: a Mac it cannot stream has no live picture.
    expect(
      canWatchComputer({
        ...added,
        computerUse: report("ready", { displayStreamSupported: false }),
      }),
    ).toBe(false);
  });

  it("never reads a phone without its screen, or a Linux server, as a Mac", () => {
    const linux = {
      ...addedMac("server", "server"),
      device: { platform: "linux", form: "server" },
    };
    expect(canWatchComputer(linux as MachineSummary)).toBe(false);
    const iphone = {
      ...addedMac("unknown", "laptop"),
      kind: "phone",
      device: { platform: "ios", form: "phone" },
    };
    expect(canWatchComputer(iphone as MachineSummary)).toBe(false);
  });
});

describe("Android screen control", () => {
  it.each(["online", "offline", "needs-update"] as const)(
    "does not offer whole-phone use for an Opensteer phone that is %s",
    (status) => {
      const browserPhone = phone({
        device: { form: "phone", platform: "android", app: "opensteer" },
        status,
        modules: {},
        computerUse: null,
      });
      expect(hasAndroidScreen(browserPhone)).toBe(false);
      expect(phoneScreenUse(browserPhone, true).canView).toBe(false);
    },
  );

  it("tells an Android phone's screen control from iPhones and Macs, online or not", () => {
    expect(hasAndroidScreen(phone({}))).toBe(true);
    expect(hasAndroidScreen(phone({ modules: {}, status: "offline" }))).toBe(true);
    expect(hasAndroidScreen(machine({ device: { form: "phone", platform: "ios" } }))).toBe(false);
    expect(hasAndroidScreen(machine({ device: { form: "laptop", platform: "macos" } }))).toBe(
      false,
    );
  });
});

describe("a live Computer use line", () => {
  function step(
    kind: "app" | "phone",
    overrides: Partial<Omit<ToolEntry, "step">> = {},
  ): ToolEntry {
    return withToolStep({
      arguments: { arguments: { actions: [{ type: kind === "phone" ? "tap" : "type" }] } },
      callId: "call-now",
      completedAt: null,
      createdAt: "2026-09-21T00:00:00.000Z",
      id: "tool-now",
      integration: {
        account: "This computer",
        computerApp:
          kind === "app"
            ? {
                app: "Notes",
                bundleId: notes.bundleId,
                computer: "Studio",
                runnerId: DeviceIdSchema.parse(mac),
              }
            : null,
        effect: "write",
        integration: "Computer use",
        operation: { name: "act", title: "Act" },
        ...(kind === "phone"
          ? { phone: { computer: "Pixel", runnerId: DeviceIdSchema.parse(pixel) } }
          : {}),
      },
      isError: false,
      kind: "tool",
      output: undefined,
      runId: session([notes]).runId,
      state: "running",
      streamText: "",
      tool: { name: "plugin_call", namespace: "opensteer.integrations" },
      ...overrides,
    });
  }
  function groups(steps: ToolEntry[]) {
    const entries: TranscriptEntry[] = [
      {
        createdAt: "2026-09-21T00:00:00.000Z",
        error: null,
        id: "run-now",
        kind: "run",
        replyMessageId: null,
        runId: session([notes]).runId,
        status: "running",
      },
      ...steps,
    ];
    return groupTranscriptEntries(entries);
  }
  function now(steps: ToolEntry[], machines: MachineSummary[]) {
    const turn = groups(steps).find((group) => group.kind === "turn");
    if (turn?.kind !== "turn") throw new Error("Expected a live turn");
    return computerUseNow(turn.turn, machines);
  }

  it("shows a whole display session with the Run and session that Stop ends", () => {
    const held = displaySession();
    const device = phone({ computerUse: report("ready", { sessions: [held] }) });
    const current = now([step("phone")], [device]);
    expect(current).toMatchObject({
      action: "Tapping",
      kind: "phone",
      machine: device,
      place: "On Pixel",
      session: held,
    });
    if (!current) throw new Error("Expected the phone line");
    expect(computerUseNowSummary(current)).toBe("Using Pixel");
    expect(threadComputerUseNow(groups([step("phone")]), [device])).toEqual(current);
    expect(
      now([step("phone", { output: { text: "Looked at Pixel" }, state: "done" })], [device]),
    ).toMatchObject({ action: "Using", place: "On Pixel" });
    const observing = step("phone");
    if (!observing.integration) throw new Error("Expected a phone subject");
    expect(
      now([{ ...observing, integration: { ...observing.integration, effect: "read" } }], [device]),
    ).toMatchObject({ action: "Looking", place: "On Pixel" });
    expect(
      now([step("phone")], [phone({ status: "offline", computerUse: device.computerUse })]),
    ).toBeNull();
    expect(
      now(
        [step("phone")],
        [
          phone({
            computerUse: report("ready", {
              sessions: [
                { ...held, runId: RunIdSchema.parse("run_00000000-0000-4000-8000-000000000002") },
              ],
            }),
          }),
        ],
      ),
    ).toBeNull();
    expect(now([step("phone")], [phone({ computerUse: report("ready") })])).toBeNull();
  });

  it("keeps Mac action, place and summary wording unchanged and follows the latest device", () => {
    const desktop = machine({
      computerUse: report("ready", { sessions: [session([notes, calendar])] }),
    });
    const device = phone({ computerUse: report("ready", { sessions: [displaySession()] }) });
    const current = now([step("app")], [desktop, device]);
    expect(current).toMatchObject({
      action: "Typing in Notes",
      app: "Notes",
      kind: "app",
      place: "On Studio · also using Calendar",
    });
    if (!current) throw new Error("Expected the Mac line");
    expect(computerUseNowSummary(current)).toBe("Using Notes on Studio");
    expect(now([step("app"), step("phone", { id: "phone-now" })], [desktop, device])).toMatchObject(
      { kind: "phone", machine: device, session: displaySession() },
    );
    expect(now([step("phone"), step("app", { id: "app-now" })], [desktop, device])).toMatchObject({
      kind: "app",
      machine: desktop,
    });
  });

  it("shows secondary Windows/Linux portable apps in the live transcript, including long executable paths", () => {
    const longPaint = {
      platform: "windows" as const,
      kind: "desktop" as const,
      appUserModelId: null,
      packageFamily: null,
      executableIdentity: `c:\\program files\\${"verylongvendordirectory\\".repeat(12)}mspaint.exe`,
      publisherIdentity: null,
      displayName: "Paint",
    };
    const notepad = {
      platform: "windows" as const,
      kind: "packaged" as const,
      appUserModelId: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
      packageFamily: null,
      executableIdentity: "notepad.exe",
      publisherIdentity: null,
      displayName: "Notepad",
    };
    const winPc = machine({
      name: "Work PC",
      computerUse: report("ready", {
        permissions: null,
        sessions: [
          {
            ...session([]),
            apps: [],
            desktopApps: [longPaint, notepad],
            display: false,
          } as unknown as ComputerUseSessionSummary,
        ],
      }),
    });
    const paintStep = step("app");
    if (!paintStep.integration?.computerApp) throw new Error("Expected app subject");
    const boundedPaintKey = computerUseSessionAppKey(longPaint);
    expect(boundedPaintKey.length).toBeLessThanOrEqual(255);
    const portableStep: ToolEntry = {
      ...paintStep,
      integration: {
        ...paintStep.integration,
        computerApp: {
          ...paintStep.integration.computerApp,
          app: "Paint",
          bundleId: boundedPaintKey,
          computer: "Work PC",
        },
      },
    };
    const current = now([portableStep], [winPc]);
    expect(current).toMatchObject({
      app: "Paint",
      kind: "app",
      machine: winPc,
      place: "On Work PC · also using Notepad",
    });
  });
});

describe("a list of Macs", () => {
  it("distinguishes task readiness from opening or watching a personal window", () => {
    const target = machine({
      computerUse: report("ready", { macSession: "locked-available", ownerViewVersion: 3 }),
    });
    expect(computerReadiness({ machine: target, phone: false, supported: true })).toBeNull();
    expect(newOwnerViewReadiness(target, false)).toBe("locked");
    expect(ownerViewComputerReadiness(target, false)).toBe("locked");
    expect(newOwnerViewReadiness({ ...target, status: "offline" }, false)).toBe("offline");
    expect(
      newOwnerViewReadiness(
        machine({
          computerUse: report("ready", {
            macSession: "interactive",
            ownerViewVersion: 3,
          }),
        }),
        false,
      ),
    ).toBeNull();
  });

  it("says what a Mac needs allowed before that it needs an update", () => {
    // Its Computer Use helper was never installed, so nothing there says what it supports.
    const never = (permissions: {
      accessibility: "denied";
      screenRecording: "granted" | "denied";
    }) =>
      newOwnerViewReadiness(
        machine({ computerUse: report("permission-required", { permissions }) }),
        false,
      );
    expect(never({ accessibility: "denied", screenRecording: "denied" })).toBe(
      "screen-recording-required",
    );
    expect(never({ accessibility: "denied", screenRecording: "granted" })).toBe(
      "accessibility-required",
    );
    // With both allowed, one that still shows no windows is too old to.
    expect(newOwnerViewReadiness(machine({ computerUse: report("ready") }), false)).toBe(
      "unsupported",
    );
  });

  it.each([
    ["locked", "locked"],
    ["inactive", "paused"],
    ["unknown", "connecting"],
  ] as const)(
    "reports a %s session without suggesting setup or disabling phone access",
    (macSession, reason) => {
      const target = machine({ computerUse: report("unavailable", { macSession }) });
      expect(computerReadiness({ machine: target, phone: false, supported: true })).toBe(reason);
      expect(computerReadiness({ machine: target, phone: true, supported: true })).toBeNull();
      expect(
        computerReadiness({
          machine: { ...target, status: "offline" },
          phone: false,
          supported: true,
        }),
      ).toBe("offline");
    },
  );
});

/*
 * An Android phone is a computer agents use whole, through the Agent Phone
 * app on it. The ways its presentation can fail, each held by a test below:
 * - it is described as a Mac: the desktop app, app approvals, the policy;
 * - it claims access from a connection that is revoked, blocked or another
 *   computer's;
 * - it shows a task holding it while it is offline or the Host is unreachable;
 * - a session holding its whole screen reads as holding no app ("Using ");
 * - its status hides what stands in the way: a pause on the phone, setup that
 *   never finished, an approval waiting there;
 * - an access Request about it names a Mac, or this Mac, as where to approve.
 */
describe("an Android phone", () => {
  it("offers Watch for online phones with a live display and holds their whole display", () => {
    const held = phone({
      computerUse: report("ready", {
        displayStreamSupported: true,
        sessions: [displaySession()],
      }),
    });
    expect(canWatchComputer(held)).toBe(true);
    expect(canWatchComputer(phone({ computerUse: held.computerUse, status: "offline" }))).toBe(
      false,
    );
    expect(
      canWatchComputer(phone({ computerUse: report("ready", { displayStreamSupported: false }) })),
    ).toBe(false);
    expect(
      ownerComputerSessions({
        hostConnected: true,
        machines: [held],
        owner: {
          kind: "task",
          threadId: ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000001"),
        },
      }),
    ).toEqual([{ machine: held, session: displaySession() }]);
    expect(
      ownerComputerSessions({
        hostConnected: false,
        machines: [held],
        owner: displaySession().owner,
      }),
    ).toEqual([]);
    // An agent's session is the agent's: a task's Watch never opens it, nor the reverse.
    const agentSession = {
      ...displaySession(),
      owner: { kind: "agent" as const, connectionId: mockAgentWorkAgents.working },
      actor: { kind: "agent" as const, connectionId: mockAgentWorkAgents.working },
      runId: null,
      threadTitle: null,
    };
    const agentHeld = { ...held, computerUse: { ...held.computerUse!, sessions: [agentSession] } };
    expect(
      ownerComputerSessions({
        hostConnected: true,
        machines: [agentHeld],
        owner: { kind: "agent", connectionId: mockAgentWorkAgents.working },
      }),
    ).toEqual([{ machine: agentHeld, session: agentSession }]);
    expect(
      ownerComputerSessions({
        hostConnected: true,
        machines: [agentHeld],
        owner: displaySession().owner,
      }),
    ).toEqual([]);
    expect(ownerComputerSessions({ hostConnected: true, machines: [held], owner: null })).toEqual(
      [],
    );
    expect(
      canWatchComputer(machine({ computerUse: report("ready", { displayStreamSupported: true }) })),
    ).toBe(true);
  });

  it("calls a session that holds the whole screen what it is", () => {
    expect(computerUseSessionTitle(displaySession())).toBe("Using the whole screen");
    expect(computerUseSessionTitle(session([notes]))).toBe("Using Notes");
  });
});

function phone(overrides: Partial<MachineSummary>): MachineSummary {
  return mockDeviceMachine(
    machine({
      kind: overrides.device?.app === "opensteer" ? "phone" : "agent-phone",
      device: { form: "phone", platform: "android" },
      allowedModules: ["integrations"],
      id: pixel,
      name: "Pixel",
      ...overrides,
    }),
  );
}

function displaySession(): ComputerUseSessionSummary {
  return { ...session([]), display: true };
}

function session(apps: (typeof notes)[]): ComputerUseSessionSummary {
  return {
    actionCount: 3,
    apps,
    display: false,
    openedAt: "2026-09-21T00:00:00.000Z",
    runId: "run_00000000-0000-4000-8000-000000000001",
    sessionId: "cus_00000000-0000-4000-8000-000000000001",
    owner: { kind: "task", threadId: "thr_00000000-0000-4000-8000-000000000001" },
    actor: { kind: "task", threadId: "thr_00000000-0000-4000-8000-000000000001" },
    threadTitle: "Plan the week",
  } as unknown as ComputerUseSessionSummary;
}

function report(
  state: "ready" | "permission-required" | "unavailable",
  extra: Partial<NonNullable<MachineSummary["computerUse"]>> = {},
): NonNullable<MachineSummary["computerUse"]> {
  return {
    displayStreamSupported: false,

    appApproval: "ask",
    detail: null,
    permissions: { accessibility: "granted", screenRecording: "granted" },
    sessions: [],
    state,
    ...extra,
  };
}

function machine(overrides: Partial<MachineSummary>): MachineSummary {
  return {
    apps: null,
    id: mac,
    name: "Studio",
    status: "online",
    ...overrides,
  } as unknown as MachineSummary;
}
