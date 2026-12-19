import { DeviceIdSchema } from "@opensteer/core";
import { RunIdSchema, ThreadIdSchema } from "@opensteer/core";
import { mockAgentWorkAgents } from "../mock/mock-agent-work.js";
import { groupTranscriptEntries } from "../host/agent-activity-model.js";
import type { ToolEntry, TranscriptEntry } from "../host/client.js";
import type { ComputerAppSetupRequest } from "@opensteer/integration-core/computer-app-setup";
import type { IntegrationConnectionSummary } from "@opensteer/integration-core/models";
import type { IntegrationDefinitionSummary } from "@opensteer/integration-core/adapter";
import type { ComputerUseSessionSummary, MachineSummary } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  computerReadiness,
  newOwnerViewReadiness,
  ownerViewComputerReadiness,
} from "./computer-reasons.js";
import { computerAppRows } from "./computer-apps.js";
import {
  DeviceMachineSummarySchema,
  MachineSummarySchema,
  computerUseSessionAppKey,
} from "@opensteer/protocol";
import { mockDeviceMachine } from "../mock/mock-device-machine.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { mockIphoneScreenDeviceId } from "../mock/mock-screen-devices.js";
import { withDeviceSwitch } from "../computers/device-access-request.js";
import { deviceAllowed } from "@opensteer/protocol";
import {
  canWatchComputer,
  computerAppAccessNote,
  computerUseDesktopAbilities,
  computerUseDesktopRemedies,
  computerUseNow,
  computerUseNowSummary,
  threadComputerUseNow,
  computerUseFirstRun,
  computerUseMachineLine,
  computerUseSessionTitle,
  computerUseState,
  computerUseStatusLine,
  computerUseTone,
  computerUseView,
  phoneUseStatusLine,
  phoneUseTone,
  phoneUseView,
  setPhoneScreenAccess,
  takeBackComputerUseApp,
  ownerComputerSessions,
  type ComputerUseView,
  type PhoneUseView,
} from "./computer-use.js";
import { hasAndroidScreen } from "./phone-screen.js";
import { withToolStep } from "../mock/mock-tool-step.js";

const mac = "rnr_11111111-1111-4111-8111-111111111111";
const pixel = "rnr_22222222-2222-4222-8222-222222222222";
const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: "APPLECOMP1" };
const calendar = { bundleId: "com.apple.iCal", displayName: "Calendar", teamId: "APPLECOMP1" };
/** Studio, seen from somewhere other than Studio. */
const studio = { here: false, machineName: "Studio" };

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
  it("selects the actual screen definition and driver without borrowing Mac modules", () => {
    const device = screen();
    const view = phoneUseView({
      hostConnected: true,
      connections: [],
      definitions: [display(), { ...display(), id: "iphone-screen" }],
      machine: device,
    });
    expect(view).toMatchObject({
      definition: { id: "iphone-screen" },
      driver: { runnerId: mac, runnerName: "Studio", generation: 3 },
      navigationButtons: [{ id: "home", label: "Home" }],
      wake: false,
    });
    expect(
      computerUseView({
        hostConnected: true,
        connections: [],
        definitions: [gui()],
        machine: device,
      }),
    ).toBeNull();
  });
  it("does not infer display authority from the iOS platform or a future Host kind", () => {
    const device = screen();
    expect(
      phoneUseView({
        hostConnected: true,
        connections: [],
        definitions: [display()],
        machine: { ...device, phoneDisplay: null },
      }),
    ).toBeNull();
    const unknownKind = MachineSummarySchema.parse({ ...device, kind: "future-phone" });
    expect(
      phoneUseView({
        hostConnected: true,
        connections: [],
        definitions: [{ ...display(), id: "iphone-screen" }],
        machine: unknownKind,
      }),
    ).toBeNull();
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
  ] as const)("gives %s added to the Home its live picture and its apps", (_, kind, form) => {
    const added = addedMac(kind, form);
    expect(canWatchComputer(added)).toBe(true);
    expect(
      computerUseView({
        hostConnected: true,
        connections: [],
        definitions: [gui()],
        machine: added,
      }),
    ).not.toBeNull();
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
      expect(
        phoneUseView({
          hostConnected: true,
          connections: [],
          definitions: [display()],
          machine: browserPhone,
        }),
      ).toBeNull();
    },
  );

  it("does not infer an Android browser-only phone display from its platform", () => {
    const browser = machine({
      device: { platform: "android", form: "phone" },
      allowedModules: ["browser"],
      modules: { browser: { readiness: "ready", checkedAt: null, detail: null } },
    });
    expect(
      phoneUseView({
        machine: browser,
        connections: [],
        definitions: [display()],
        hostConnected: true,
      }),
    ).toBeNull();
  });

  it("tells an Android phone's screen control from iPhones and Macs, online or not", () => {
    expect(hasAndroidScreen(phone({}))).toBe(true);
    expect(hasAndroidScreen(phone({ modules: {}, status: "offline" }))).toBe(true);
    expect(hasAndroidScreen(machine({ device: { form: "phone", platform: "ios" } }))).toBe(false);
    expect(hasAndroidScreen(machine({ device: { form: "laptop", platform: "macos" } }))).toBe(
      false,
    );
  });
});

describe("a phone's screen access", () => {
  /** The iPhone with its apps switched off, so allowing its screen must turn them on. */
  async function appsOff(unifiedPhonesAvailable: boolean) {
    const host = new MockHostClient({
      latencyMs: 0,
      iphoneScreen: "ready",
      unifiedPhonesAvailable,
    });
    const access = host
      .getSnapshot()
      .machines.find(({ id }) => id === mockIphoneScreenDeviceId)!.access!;
    await host.updateMachineAccess({
      deviceId: mockIphoneScreenDeviceId,
      expectedRevision: access.revision,
      policy: withDeviceSwitch(access.policy, "apps", false),
    });
    const phone = () =>
      host.getSnapshot().machines.find(({ id }) => id === mockIphoneScreenDeviceId)!;
    return { host, phone, update: vi.spyOn(host, "updateMachineAccess") };
  }

  it("leaves turning the phone's apps on to a Home that serves phones whole", async () => {
    const { host, phone, update } = await appsOff(true);
    try {
      await setPhoneScreenAccess(host, phone(), null, "read");
      expect(update).not.toHaveBeenCalled();
      expect(deviceAllowed(phone().access!.policy).apps).toBe(true);
    } finally {
      host.dispose();
    }
  });

  it("turns the phone's apps on first on an older Home", async () => {
    const { host, phone, update } = await appsOff(false);
    try {
      await setPhoneScreenAccess(host, phone(), null, "read");
      expect(update).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ policy: expect.objectContaining({ apps: true }) }),
      );
    } finally {
      host.dispose();
    }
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

describe("computerUseView", () => {
  it("is null for a computer that never described computer use and has no apps", () => {
    expect(
      computerUseView({
        connections: [],
        definitions: [gui()],
        hostConnected: true,
        machine: machine({}),
      }),
    ).toBeNull();
  });

  it("lists one row per approved app, sorted by name, with in-use from any session", () => {
    const view = computerUseView({
      connections: [
        connection("con_1", notes, "read-write"),
        connection("con_2", calendar, "read"),
        // A revoked connection is not an approved app.
        { ...connection("con_3", notes, "read"), status: "revoked" },
        // Another Mac's approval is not this Mac's.
        {
          ...connection("con_4", calendar, "read"),
          computer: { access: "read", app: calendar, runnerId: "rnr_2" },
        } as unknown as IntegrationConnectionSummary,
      ],
      definitions: [gui()],
      hostConnected: true,
      machine: machine({
        computerUse: report("ready", { sessions: [session([notes])] }),
      }),
    });
    expect(view?.apps.map((row) => [row.identity.displayName, row.access, row.inUse])).toEqual([
      ["Calendar", "read", false],
      ["Notes", "read-write", true],
    ]);
    expect(view?.sessions).toHaveLength(1);
  });

  it("keeps approvals but clears reported activity when the Mac goes offline", () => {
    const view = computerUseView({
      connections: [connection("con_1", notes, "read-write")],
      definitions: [gui()],
      hostConnected: true,
      machine: machine({
        computerUse: report("ready", { sessions: [session([notes])] }),
        status: "offline",
      }),
    });
    expect(view?.apps.map((row) => [row.identity.displayName, row.inUse])).toEqual([
      ["Notes", false],
    ]);
    expect(view?.sessions).toEqual([]);
    expect(view && computerUseStatusLine(view, studio)).toBe("Studio is offline.");
  });

  it("does not show cached activity when the Host is disconnected", () => {
    const view = computerUseView({
      connections: [connection("con_1", notes, "read-write")],
      definitions: [gui()],
      hostConnected: false,
      machine: machine({ computerUse: report("ready", { sessions: [session([notes])] }) }),
    });
    expect(view?.apps[0]?.inUse).toBe(false);
    expect(view?.sessions).toEqual([]);
  });

  it("marks a blocked app and lists it after the apps agents can use", () => {
    const view = computerUseView({
      connections: [
        {
          ...connection("con_1", calendar, "read-write"),
          computer: {
            access: "read-write",
            app: calendar,
            blockedAt: "2026-09-21T00:00:00.000Z",
            policyRevision: 1,
            runnerId: mac,
          },
          status: "paused",
        } as unknown as IntegrationConnectionSummary,
        connection("con_2", notes, "read"),
      ],
      definitions: [gui()],
      hostConnected: true,
      machine: machine({ computerUse: report("ready", { appApproval: "automatic" }) }),
    });
    expect(view?.appApproval).toBe("automatic");
    expect(view?.apps.map((row) => [row.identity.displayName, row.blocked])).toEqual([
      ["Notes", false],
      ["Calendar", true],
    ]);
    expect(view && computerUseStatusLine(view, studio)).toBe("1 app approved.");
  });

  it("shows pending approvals for this Mac and this definition only", () => {
    const view = computerUseView({
      connections: [],
      definitions: [gui()],
      hostConnected: true,
      machine: machine({ computerUse: report("ready") }),
      setupRequests: [
        setupRequest({ app: calendar }),
        setupRequest({ app: notes, runnerId: "rnr_2" as ComputerAppSetupRequest["runnerId"] }),
        setupRequest({ app: null, definitionId: "apple-messages" }),
        // Turning automatic approval on is a question about the Mac, not an app.
        setupRequest({
          access: "read-write",
          app: null,
          id: "00000000-0000-4000-8000-000000000002",
          kind: "policy",
          policyAppApproval: "automatic",
        }),
      ],
    });
    expect(view?.pending.map((entry) => entry.identity.displayName)).toEqual(["Calendar"]);
  });

  it("leaves the GUI definition out of the generic app rows", () => {
    expect(
      computerAppRows({
        connections: [connection("con_1", notes, "read")],
        definitions: [gui()],
        machine: machine({ apps: [{ definitionId: "macos-app", operations: [] }] }),
      }),
    ).toEqual([]);
  });
});

describe("computerUseState", () => {
  it("orders missing grants as the page and System Settings do", () => {
    expect(
      computerUseState(
        machine({
          computerUse: report("permission-required", {
            permissions: { accessibility: "denied", screenRecording: "denied" },
          }),
        }),
      ),
    ).toEqual({
      kind: "permission-required",
      missing: ["screen-recording", "accessibility"],
      permissions: { accessibility: "denied", screenRecording: "denied" },
    });
  });
});

it("says where to turn on what macOS keeps off, except at that Mac, where the page has Turn on", () => {
  const view = computerUseView({
    connections: [],
    definitions: [gui()],
    hostConnected: true,
    machine: machine({
      computerUse: report("permission-required", {
        permissions: { accessibility: "denied", screenRecording: "granted" },
      }),
    }),
  })!;
  expect(computerUseStatusLine(view, studio)).toBe("Off in macOS. Turn it on from Studio.");
  expect(computerUseStatusLine(view, { ...studio, here: true })).toBe("Off in macOS.");
});

describe("a Windows or Linux computer", () => {
  const paint = {
    platform: "windows" as const,
    kind: "desktop" as const,
    appUserModelId: null,
    packageFamily: null,
    executableIdentity: "c:\\windows\\system32\\mspaint.exe",
    publisherIdentity: "CN=Microsoft Corporation",
    displayName: "Paint",
  };
  const desktop = (
    overrides: Partial<NonNullable<NonNullable<MachineSummary["computerUse"]>["desktop"]>> = {},
  ) => ({
    view: "ready" as const,
    act: "ready" as const,
    remedyCodes: [],
    sharedDesktopInput: true,
    ...overrides,
  });

  it("lists its apps by name beside the Mac-only slot", () => {
    const view = computerUseView({
      connections: [
        {
          ...connection("con_1", notes, "read-write"),
          computer: {
            access: "read-write",
            app: null,
            desktopApp: paint,
            blockedAt: null,
            policyRevision: null,
            runnerId: mac,
          },
        } as unknown as IntegrationConnectionSummary,
      ],
      definitions: [gui()],
      hostConnected: true,
      machine: machine({ computerUse: report("ready", { permissions: null, desktop: desktop() }) }),
    });
    expect(view?.apps.map((row) => row.identity.displayName)).toEqual(["Paint"]);
    expect(view?.desktop?.sharedDesktopInput).toBe(true);
  });

  it("never asks for a macOS grant, and says when apps can be seen but not operated", () => {
    const blocked = machine({
      computerUse: report("permission-required", {
        detail: "The screen-sharing prompt was declined.",
        permissions: null,
        desktop: desktop({ view: "permission-required", act: "permission-required" }),
      }),
    });
    expect(computerUseState(blocked)).toEqual({
      detail: "The screen-sharing prompt was declined.",
      kind: "permission-required",
      missing: [],
      permissions: null,
    });
    const view = computerUseView({
      connections: [],
      definitions: [gui()],
      hostConnected: true,
      machine: blocked,
    })!;
    expect(computerUseStatusLine(view, studio)).toBe("The screen-sharing prompt was declined.");
    expect(computerUseStatusLine(view, studio)).not.toContain("macOS");

    const seeOnly = computerUseView({
      connections: [],
      definitions: [gui()],
      hostConnected: true,
      machine: machine({
        computerUse: report("ready", {
          permissions: null,
          desktop: desktop({ act: "permission-required" }),
        }),
      }),
    })!;
    expect(computerUseStatusLine(seeOnly, studio)).toBe(
      "Ready. No apps approved yet. Agents can see apps but not operate them yet.",
    );
  });
});

describe("what a Windows or Linux computer needs, and what agents get there", () => {
  const paint = {
    platform: "windows" as const,
    kind: "desktop" as const,
    appUserModelId: null,
    packageFamily: null,
    executableIdentity: "c:\\windows\\system32\\mspaint.exe",
    publisherIdentity: "CN=Microsoft Corporation",
    displayName: "Paint",
  };
  const textEditor = {
    platform: "linux" as const,
    desktopId: "org.gnome.TextEditor.desktop",
    packageIdentity: "flatpak:org.gnome.TextEditor",
    executableIdentity: "/app/bin/gnome-text-editor",
    displayName: "Text Editor",
  };
  const desktop = (
    overrides: Partial<NonNullable<NonNullable<MachineSummary["computerUse"]>["desktop"]>> = {},
  ) => ({
    view: "ready" as const,
    act: "ready" as const,
    remedyCodes: [],
    sharedDesktopInput: true,
    ...overrides,
  });

  it("lists each remedy its driver names as a step, never behind an empty macOS list", () => {
    const wayland = desktop({
      act: "permission-required",
      remedyCodes: ["linux-portal-remote-desktop", "linux-atspi-disabled"],
    });
    expect(computerUseDesktopRemedies(wayland).map(({ code }) => code)).toEqual([
      "linux-portal-remote-desktop",
      "linux-atspi-disabled",
    ]);
    // Only the desktop's own sharing question can be asked for; Wayland has none for control.
    expect(
      computerUseDesktopRemedies(
        desktop({ remedyCodes: ["linux-portal-remote-desktop", "linux-portal-screencast"] }),
      ).map(({ code, turnOn }) => [code, turnOn]),
    ).toEqual([
      ["linux-portal-screencast", ["screen-recording"]],
      ["linux-portal-remote-desktop", undefined],
    ]);
    expect(
      computerUseDesktopRemedies(desktop({ remedyCodes: ["linux-x11-xtest-unavailable"] }))[0]
        ?.steps,
    ).toContain("XTEST");
    expect(
      computerUseDesktopRemedies(
        desktop({ remedyCodes: ["windows-elevated-target", "windows-secure-desktop"] }),
      ).map(({ code }) => code),
    ).toEqual(["windows-secure-desktop", "windows-elevated-target"]);
    // A Mac's grants are its own steps; they are never listed again here.
    expect(computerUseDesktopRemedies(desktop({ remedyCodes: ["macos-accessibility"] }))).toEqual(
      [],
    );
    // The state still carries no macOS grant, while the remedy is right beside it.
    const blocked = machine({
      computerUse: report("permission-required", {
        detail: "Allow remote control in the desktop's sharing prompt.",
        permissions: null,
        desktop: wayland,
      }),
    });
    expect(computerUseState(blocked)).toMatchObject({ kind: "permission-required", missing: [] });
  });

  it("says what agents get there only once the driver has described itself", () => {
    expect(computerUseDesktopAbilities(desktop())).toBeNull();
    const abilities = computerUseDesktopAbilities(
      desktop({ capabilities: { tree: false, screenshots: true, video: true, ownerViews: false } }),
    );
    expect(abilities?.map(({ key, available }) => [key, available])).toEqual([
      ["tree", false],
      ["screenshots", true],
      ["video", true],
      ["ownerViews", false],
    ]);
    expect(abilities?.[0]?.detail).toContain("screenshots only");
  });

  it("says a Windows or Linux computer's state and what is live there in its own words", () => {
    const portable = {
      ...session([]),
      apps: [],
      desktopApps: [paint, textEditor],
    } as unknown as ComputerUseSessionSummary;
    expect(
      computerUseMachineLine(
        machine({
          computerUse: report("ready", { permissions: null, sessions: [portable] }),
        }),
        true,
      ),
    ).toBe("Using Paint and Text Editor now");
    // Never a macOS grant on Windows or Linux; a Mac keeps its own words.
    expect(
      computerUseMachineLine(
        machine({
          computerUse: report("permission-required", { permissions: null, desktop: desktop() }),
        }),
        true,
      ),
    ).toBe("Needs permissions");
    expect(
      computerUseMachineLine(
        machine({
          computerUse: report("permission-required", { permissions: null }),
          device: { form: null, platform: "linux" },
        }),
        true,
      ),
    ).toBe("Needs permissions");
    expect(
      computerUseMachineLine(
        machine({
          computerUse: report("permission-required"),
          device: { form: null, platform: "macos" },
        }),
        true,
      ),
    ).toBe("Off in macOS");
  });

  it("names a Windows or Linux session's apps from desktopApps", () => {
    const portable = {
      ...session([]),
      apps: [],
      desktopApps: [paint, textEditor],
    } as unknown as ComputerUseSessionSummary;
    expect(computerUseSessionTitle(portable)).toBe("Using Paint and Text Editor");
    const view = computerUseView({
      connections: [],
      definitions: [gui()],
      hostConnected: true,
      machine: machine({
        computerUse: report("ready", {
          permissions: null,
          sessions: [portable],
          desktop: desktop(),
        }),
      }),
    })!;
    expect(computerUseStatusLine(view, studio)).toBe("Using Paint and Text Editor now.");
  });
});

describe("where the viewer is", () => {
  const unavailable = (detail: string | null) =>
    computerUseView({
      connections: [],
      definitions: [gui()],
      hostConnected: true,
      machine: machine({ computerUse: report("unavailable", { detail, permissions: null }) }),
    })!;

  it("keeps the Host's reason on the Mac and names the Mac everywhere else", () => {
    const detail = "Computer use needs the Opensteer desktop app on this Mac.";
    expect(computerUseStatusLine(unavailable(detail), { here: true, machineName: "Studio" })).toBe(
      detail,
    );
    expect(computerUseStatusLine(unavailable(detail), studio)).toBe(
      "Computer use needs the Opensteer desktop app on Studio.",
    );
    expect(
      computerUseStatusLine(
        unavailable("The Opensteer desktop app is not running on this Mac."),
        studio,
      ),
    ).toBe("The Opensteer desktop app is not running on Studio.");
  });
});

describe("the block's presentation", () => {
  const base: ComputerUseView = {
    appApproval: "ask",

    apps: [],
    definition: gui(),
    pending: [],
    sessions: [],
    state: { kind: "ready" },
  };
  const row = (blocked: boolean) => ({
    access: "read" as const,
    blocked,
    connectionId: "con_1",
    identity: notes,
    inUse: false,
  });

  it("gives the agent at work its own tone and everything else a quieter one", () => {
    expect(computerUseTone({ ...base, sessions: [session([notes])] })).toBe("live");
    expect(computerUseTone(base)).toBe("ready");
    expect(
      computerUseTone({
        ...base,
        state: { kind: "permission-required", missing: ["accessibility"], permissions: null },
      }),
    ).toBe("attention");
    expect(computerUseTone({ ...base, state: { kind: "offline" } })).toBe("idle");
  });

  it("asks the policy as a question only on a Mac with nothing in it yet", () => {
    expect(computerUseFirstRun(base)).toBe(true);
    expect(computerUseFirstRun({ ...base, appApproval: "automatic" })).toBe(false);
    expect(computerUseFirstRun({ ...base, apps: [row(false)] })).toBe(false);
    expect(computerUseFirstRun({ ...base, state: { kind: "offline" } })).toBe(false);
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

  it.each([
    ["locked", "locked", "Locked"],
    ["inactive", "paused", "Inactive"],
    ["unknown", "connecting", "Connecting…"],
  ] as const)(
    "reports a %s session without suggesting setup or disabling phone access",
    (macSession, reason, label) => {
      const target = machine({ computerUse: report("unavailable", { macSession }) });
      expect(computerUseMachineLine(target, true)).toBe(label);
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

  it("says each Mac's state, what is live, and otherwise its policy", () => {
    expect(computerUseMachineLine(machine({ computerUse: report("ready") }), true)).toBe(
      "Ask for each app",
    );
    expect(
      computerUseMachineLine(
        machine({ computerUse: report("ready", { appApproval: "automatic" }) }),
        true,
      ),
    ).toBe("Allow any app automatically");
    expect(
      computerUseMachineLine(
        machine({
          computerUse: report("ready", {
            sessions: [session([notes]), session([notes, calendar])],
          }),
        }),
        true,
      ),
    ).toBe("Using Notes and Calendar now");
    expect(
      computerUseMachineLine(
        machine({ computerUse: report("permission-required"), status: "online" }),
        true,
      ),
    ).toBe("Off in macOS");
    expect(computerUseMachineLine(machine({ computerUse: report("unavailable") }), true)).toBe(
      "Not set up",
    );
    expect(
      computerUseMachineLine(machine({ computerUse: report("ready"), status: "offline" }), true),
    ).toBe("Offline");
    expect(
      computerUseMachineLine(
        machine({ computerUse: report("ready", { sessions: [session([notes])] }) }),
        false,
      ),
    ).toBe("Status unavailable");
  });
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
  const ready = () => report("ready", { permissions: null });

  it("is never described as a Mac, and a Mac never as a phone", () => {
    expect(
      computerUseView({
        connections: [],
        definitions: [gui(), display()],
        hostConnected: true,
        machine: phone({ computerUse: ready() }),
      }),
    ).toBeNull();
    expect(
      phoneUseView({
        connections: [],
        definitions: [gui(), display()],
        hostConnected: true,
        machine: machine({ computerUse: report("ready") }),
      }),
    ).toBeNull();
  });

  it("takes its access only from its own live connection", () => {
    const view = (connections: IntegrationConnectionSummary[]) =>
      phoneUseView({
        connections,
        definitions: [gui(), display()],
        hostConnected: true,
        machine: phone({ computerUse: ready() }),
      });
    expect(view([phoneConnection("read-write")])).toMatchObject({
      access: "read-write",
      connectionId: "con_phone",
    });
    expect(
      view([
        { ...phoneConnection("read-write"), status: "revoked" },
        phoneConnection("read-write", { runnerId: mac }),
        phoneConnection("read-write", { blockedAt: "2026-09-21T00:00:00.000Z" }),
      ]),
    ).toMatchObject({ access: null, connectionId: null });
  });

  it("shows the task holding it only while it is online and the Host answers", () => {
    const held = phone({
      computerUse: report("ready", {
        displayStreamSupported: true,
        sessions: [displaySession()],
      }),
    });
    const view = (machine: MachineSummary, hostConnected: boolean) =>
      phoneUseView({
        connections: [phoneConnection("read-write")],
        definitions: [display()],
        hostConnected,
        machine,
      });
    expect(view(held, true)?.session?.threadTitle).toBe("Plan the week");
    expect(view(held, false)?.session).toBeNull();
    const away = view(phone({ computerUse: held.computerUse, status: "offline" }), true);
    expect(away?.session).toBeNull();
    expect(away && phoneUseStatusLine(away, "Pixel")).toBe("Pixel is offline.");
  });

  it("says what stands between agents and the phone", () => {
    const base: PhoneUseView = {
      access: "read-write",
      connectionId: "con_phone",
      definition: display(),
      session: null,
      state: { kind: "ready" },
    };
    expect(phoneUseStatusLine(base, "Pixel")).toBe("Agents can see and control it.");
    expect(phoneUseStatusLine({ ...base, access: "read" }, "Pixel")).toBe("Agents can see it.");
    expect(phoneUseStatusLine({ ...base, access: null }, "Pixel")).toBe("Access is off.");
    expect(phoneUseStatusLine({ ...base, session: displaySession() }, "Pixel")).toBe("In use now.");
    expect(
      phoneUseStatusLine(
        { ...base, state: { detail: "Paused on the phone", kind: "unavailable" } },
        "Pixel",
      ),
    ).toBe("Paused on the phone");

    expect(phoneUseTone({ ...base, session: displaySession() })).toBe("live");
    expect(phoneUseTone(base)).toBe("ready");
    expect(phoneUseTone({ ...base, access: null })).toBe("idle");
    expect(phoneUseTone({ ...base, state: { kind: "offline" } })).toBe("idle");
  });

  it("reads the phone's own pause and an unreported phone from the Host's summary", () => {
    const state = (machine: MachineSummary) =>
      phoneUseView({ connections: [], definitions: [display()], hostConnected: true, machine })
        ?.state;
    expect(
      state(phone({ computerUse: report("unavailable", { detail: "Paused on the phone" }) })),
    ).toEqual({ detail: "Paused on the phone", kind: "unavailable" });
    expect(state(phone({ computerUse: null }))).toEqual({
      detail: "Waiting for the phone to report.",
      kind: "unavailable",
    });
    expect(state(phone({ computerUse: report("permission-required", { detail: null }) }))).toEqual({
      detail: "Turn on Opensteer Screen Control in the phone’s Accessibility settings.",
      kind: "permission-required",
    });
  });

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

  it("says each phone's state in a list of computers", () => {
    const line = (overrides: Partial<MachineSummary>, hostConnected = true) =>
      computerUseMachineLine(phone(overrides), hostConnected);
    expect(line({ computerUse: ready() })).toBe("Ready");
    expect(line({ computerUse: report("ready", { sessions: [displaySession()] }) })).toBe(
      "In use now",
    );
    expect(line({ computerUse: report("unavailable", { detail: "Paused on the phone" }) })).toBe(
      "Paused on the phone",
    );
    expect(line({ computerUse: report("permission-required") })).toBe("Needs Accessibility");
    expect(line({ computerUse: ready(), status: "offline" })).toBe("Offline");
    expect(line({ computerUse: ready() }, false)).toBe("Status unavailable");
  });
});

describe("what allowing an app access Request lets it do", () => {
  const note = (
    access: "read" | "read-write",
    desktop: NonNullable<MachineSummary["computerUse"]>["desktop"] = undefined,
    definitionId: "android-phone" | "macos-app" = "macos-app",
  ) =>
    computerAppAccessNote({
      access,
      definitionId,
      deviceId: mac,
      machines: [machine({ computerUse: report("ready", desktop ? { desktop } : {}) })],
    });
  const desktop = {
    act: "ready" as const,
    remedyCodes: [],
    sharedDesktopInput: true,
    view: "ready" as const,
  };

  it("says that operating a Windows or Linux computer takes the person's own mouse", () => {
    expect(note("read-write", desktop)).toBe("It will use your mouse and keyboard.");
    expect(note("read", desktop)).toBe("Can see.");
  });

  it("says nothing of a mouse for a Mac, a phone, or a computer this viewer can't see", () => {
    expect(note("read-write")).toBe("Can see and control.");
    expect(note("read-write", desktop, "android-phone")).toBe("Can see and control.");
    expect(
      computerAppAccessNote({
        access: "read-write",
        definitionId: "macos-app",
        deviceId: mac,
        machines: [],
      }),
    ).toBe("Can see and control.");
  });
});

describe("commands", () => {
  it("removes under ask and blocks under automatic", async () => {
    const dispatch = vi.fn(async (command: { type: string }) => ({ type: command.type }));
    await takeBackComputerUseApp({ dispatch } as never, {
      appApproval: "ask",
      connectionId: "con_1",
    });
    await takeBackComputerUseApp({ dispatch } as never, {
      appApproval: "automatic",
      connectionId: "con_1",
    });
    expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual([
      "integration.disconnect",
      "integration.computer.app.block",
    ]);
  });

  it("refuses to report a change the Host did not make", async () => {
    const dispatch = vi.fn(async () => ({ type: "something.else" }));
    await expect(
      takeBackComputerUseApp({ dispatch } as never, { appApproval: "ask", connectionId: "c" }),
    ).rejects.toThrow("The app was not changed.");
  });
});

function gui(): IntegrationDefinitionSummary {
  return {
    adapter: "computer",
    computerApp: {
      accessLabels: { read: "Can see", readWrite: "Can see and control" },
      accessLevels: ["read", "read-write"],
      accessSummaries: { read: "See.", readWrite: "See and control." },
      kind: "gui",
      operations: [
        { effect: "read", name: "observe" },
        { effect: "write", name: "act" },
      ],
      platforms: ["darwin"],
    },
    id: "macos-app",
    name: "Computer use",
  } as unknown as IntegrationDefinitionSummary;
}

/** The Android phone's catalog definition: its whole display, named by no app. */
function display(): IntegrationDefinitionSummary {
  return {
    adapter: "computer",
    computerApp: {
      accessLabels: { read: "Can see", readWrite: "Can see and control" },
      accessLevels: ["read", "read-write"],
      accessSummaries: { read: "See.", readWrite: "See and operate." },
      kind: "display",
      operations: [
        { effect: "read", name: "observe" },
        { effect: "write", name: "act" },
        { effect: "read", name: "release" },
      ],
      platforms: ["android"],
    },
    id: "android-phone",
    name: "Android phone",
  } as unknown as IntegrationDefinitionSummary;
}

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

function phoneConnection(
  access: "read" | "read-write",
  computer: { readonly blockedAt?: string; readonly runnerId?: string } = {},
): IntegrationConnectionSummary {
  return {
    computer: {
      access,
      app: null,
      blockedAt: null,
      policyRevision: null,
      runnerId: pixel,
      ...computer,
    },
    definitionId: "android-phone",
    id: "con_phone",
    status: "connected",
  } as unknown as IntegrationConnectionSummary;
}

function displaySession(): ComputerUseSessionSummary {
  return { ...session([]), display: true };
}

function connection(
  id: string,
  app: typeof notes,
  access: "read" | "read-write",
): IntegrationConnectionSummary {
  return {
    computer: { access, app, blockedAt: null, policyRevision: null, runnerId: mac },
    definitionId: "macos-app",
    id,
    status: "connected",
  } as unknown as IntegrationConnectionSummary;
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

function setupRequest(overrides: Partial<ComputerAppSetupRequest>): ComputerAppSetupRequest {
  return {
    access: "read-write",
    app: notes,
    createdAt: "2026-09-21T00:00:00.000Z",
    definitionDigest: "d".repeat(43),
    definitionId: "macos-app",
    deploymentId: "dep_00000000-0000-4000-8000-000000000001",
    expiresAt: "2026-09-22T00:00:00.000Z",
    id: "00000000-0000-4000-8000-000000000001",
    kind: "app",
    ownerUserId: "usr_00000000-0000-4000-8000-000000000001",
    policyAppApproval: null,
    reason: null,
    runnerId: mac,
    threadId: null,
    threadTitle: null,

    ...overrides,
  } as ComputerAppSetupRequest;
}
