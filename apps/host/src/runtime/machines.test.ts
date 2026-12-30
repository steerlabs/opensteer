import { createId, DeviceIdSchema, RunnerIdSchema, type DeviceId } from "@opensteer/core";
import {
  MachineListSummarySchema,
  DeviceMachineSummarySchema,
  iphoneIntegrationsProtocolVersion,
  machineAccessPolicyDefault,
  mintComputerUseSessionId,
  type ComputerUseSessionSummary,
  type MachineAppStatus,
  type MachineModuleSummary,
} from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import {
  deviceRefused,
  projectDeviceDrivers,
  projectMachines,
  type MachinePendingRunnerInput,
  type MachineRunnerInput,
} from "./machines.js";

const offlineRunners = {
  identityForRunner: () => undefined,
  asleepSince: () => null,
  agentsStoppedSince: () => null,
};
const detachedScreen = {
  activeScreenRunnerId: () => undefined,
  screenDriverLiveState: (): never => {
    throw new Error("Unexpected Mac for a direct screen");
  },
  screenAttachment: () => null,
  deviceStatus: () => null,
  displayStream: () => null,
  status: () => null,
};

const ready: MachineModuleSummary = { checkedAt: null, detail: null, readiness: "ready" };

function runner(overrides: Partial<MachineRunnerInput> = {}): MachineRunnerInput {
  return {
    deviceProfile: null,
    allowedModules: ["agents", "browser", "shell"],
    connected: true,
    device: null,
    enrollmentId: "ren_local",
    id: createId("runner"),
    kind: "local",
    lastSeenAt: new Date("2026-08-12T19:04:00.000Z"),
    modules: {
      agents: {
        environmentIds: [createId("environment")],
        harnessDrivers: [],
      },
    },
    name: "Laptop",
    ownerKind: "user",
    ownerName: null,
    readiness: new Map([["agents", ready]]),
    revokedAt: null,
    runtimeVersion: "0.1.117",
    ...overrides,
  };
}

const refusal = "Not allowed by Acme.";
const driver = (runnerId: string, role: "self" | "screen", attached = true) => ({
  runnerId: RunnerIdSchema.parse(runnerId),
  role,
  attached,
  generation: 1,
  runnerName: "Computer",
});

it("says why a device may not come in by what lets it in: its Runner, its app or its Mac", () => {
  const [own, mac, main] = [createId("runner"), createId("runner"), createId("runner")];
  const refused = (login: string | null) => ({
    login,
    runner: (id: string) => (id === main ? null : refusal),
  });
  const [desktop, hosted] = [refused(refusal), refused(null)];
  for (const home of [desktop, hosted]) {
    expect(deviceRefused("computer", [driver(own, "self")], home)).toBe(refusal);
    expect(deviceRefused("home", [driver(main, "self")], home)).toBeNull();
    // A phone known only by its screen comes through a Mac, or through the helper on it.
    expect(deviceRefused("phone", [driver(mac, "screen")], home)).toBe(refusal);
    expect(deviceRefused("phone", [driver(main, "screen")], home)).toBeNull();
    expect(deviceRefused("agent-phone", [driver(own, "self"), driver(own, "screen")], home)).toBe(
      refusal,
    );
    expect(deviceRefused("computer", [driver(own, "self", false)], home)).toBeNull();
  }
  // With the Opensteer app it is let in where that may sign in, whatever drives its screen.
  const phone = [driver(own, "self"), driver(main, "screen")];
  expect(deviceRefused("phone", phone, desktop)).toBe(refusal);
  expect(deviceRefused("phone", phone, hosted)).toBeNull();
});

function agentsModule(): NonNullable<MachineRunnerInput["modules"]["agents"]> {
  const agents = runner().modules.agents;
  if (!agents) throw new Error("The test Runner advertises an agents module.");
  return agents;
}

/** An Android phone's on-device screen helper: a Runner that is never a device of its own. */
function androidHelper(overrides: Partial<MachineRunnerInput> = {}): MachineRunnerInput {
  return runner({
    name: "Opensteer Screen Control",
    deviceProfile: "android-screen",
    device: { form: "phone", platform: "android" },
    allowedModules: ["integrations"],
    modules: { integrations: { platform: "android", protocolVersion: 4 } },
    readiness: new Map([["integrations", ready]]),
    ...overrides,
  });
}

function androidPhone(id: DeviceId, kind: "phone" | "agent-phone" = "phone") {
  return {
    id,
    kind,
    platform: "android" as const,
    form: "phone" as const,
    name: "Pixel",
    ownerKind: "user" as const,
    removedAt: null,
    accessPolicy: { ...machineAccessPolicyDefault, use: true, apps: true },
  };
}

/** What a screen helper reports for its phone. */
function androidScreenApp(
  state: MachineAppStatus["operations"][number]["state"],
  detail: string | null = null,
): MachineAppStatus {
  return {
    definitionId: "android-phone",
    operations: ["observe", "act", "close"].map((operation) => ({
      operation,
      state,
      detail,
      remedy: state === "permission-required" ? "accessibility" : null,
    })),
  };
}

describe("Machines projection", () => {
  it.each([undefined, true] as const)(
    "projects authenticated display encoder availability (%s)",
    (displayStream) => {
      const phone = runner({
        modules: {
          integrations: {
            platform: "android",
            protocolVersion: 4,
          },
        },
      });
      const [machine] = projectMachines({
        access: new Map(),
        apps: new Map([[phone.id, []]]),
        computerUseDisplayStreamSupported: new Map([[phone.id, displayStream === true]]),
        deploymentOwnsMainComputer: true,
        pendingRunners: [],
        runners: [phone],
        threadsByEnvironment: new Map(),
      });
      expect(machine?.computerUse?.displayStreamSupported).toBe(displayStream === true);
    },
  );
  it("explains how to update a connected Mac with an incompatible approvals protocol", () => {
    const [machine] = projectMachines({
      apps: new Map(),
      access: new Map(),
      deploymentOwnsMainComputer: false,
      pendingRunners: [],
      threadsByEnvironment: new Map(),
      runners: [
        runner({
          modules: { integrations: { platform: "darwin" } },
          readiness: new Map([["integrations", ready]]),
        }),
      ],
    });
    expect(machine?.modules.integrations).toMatchObject({
      readiness: "unavailable",
      detail: expect.stringContaining("Update Opensteer"),
    });
  });

  it("projects Full Disk Access as the Mac last said it, and null where nothing has", () => {
    const machines = projectMachines({
      apps: new Map(),
      access: new Map(),
      deploymentOwnsMainComputer: false,
      threadsByEnvironment: new Map(),
      runners: [
        runner({ facts: { permissions: { "full-disk-access": "denied" } } }),
        runner({ facts: { permissions: { "full-disk-access": "granted" } } }),
        runner({ modules: { shell: { platform: "linux", hostPublicKey: "ssh-ed25519 AAAA" } } }),
        runner(),
      ],
      pendingRunners: [
        {
          deviceProfile: null,
          allowedModules: ["shell"],
          expiresAt: new Date(),
          id: "pending",
          name: "Pending Mac",
          ownerKind: "user",
        },
      ],
    });
    expect(machines.map((machine) => machine.fullDiskAccess)).toEqual([
      false,
      true,
      null,
      null,
      null,
    ]);
  });

  it("reports a module the computer offers but has not vouched for as unavailable", () => {
    const [machine] = projectMachines({
      apps: new Map(),
      access: new Map(),
      deploymentOwnsMainComputer: false,
      pendingRunners: [],
      threadsByEnvironment: new Map(),
      runners: [
        runner({
          modules: {
            agents: runner().modules.agents,
            browser: { wireVersion: 2, runtimeId: "chromium" },
          },
          // The browser is advertised but has reported nothing: a person should
          // see that it exists and is not working, not that it was never there.
          readiness: new Map([["agents", ready]]),
        }),
      ],
    });

    expect(machine?.modules.browser).toEqual({
      checkedAt: null,
      detail: null,
      readiness: "unavailable",
    });
  });

  it("never shows a module as ready on a computer that is away", () => {
    const [machine] = projectMachines({
      apps: new Map(),
      access: new Map(),
      deploymentOwnsMainComputer: false,
      pendingRunners: [],
      threadsByEnvironment: new Map(),
      runners: [runner({ connected: false, readiness: new Map([["agents", ready]]) })],
    });

    expect(machine?.status).toBe("offline");
    expect(machine?.modules.agents?.readiness).toBe("unavailable");
  });

  it("refuses to let a Personal Deployment retire the computer it runs on", () => {
    const machines = projectMachines({
      apps: new Map(),
      access: new Map(),
      deploymentOwnsMainComputer: true,
      pendingRunners: [],
      threadsByEnvironment: new Map(),
      runners: [runner({ kind: "main", ownerKind: "deployment" })],
    });

    expect(machines[0]).toMatchObject({
      detail: "Your agents run here.",
      revocable: false,
    });
  });

  it("doesn't offer to remove the Home's own browser, which nobody could add again", () => {
    const revocable = (allowedModules: MachineRunnerInput["allowedModules"]) =>
      projectMachines({
        apps: new Map(),
        access: new Map(),
        deploymentOwnsMainComputer: true,
        pendingRunners: [],
        threadsByEnvironment: new Map(),
        runners: [runner({ allowedModules })],
      })[0]?.revocable;
    expect(revocable(["browser"])).toBe(false);
    expect(revocable(["agents", "browser"])).toBe(true);
  });

  it("keeps a revoked computer out of the list entirely", () => {
    expect(
      projectMachines({
        apps: new Map(),
        access: new Map(),
        deploymentOwnsMainComputer: false,
        pendingRunners: [],
        threadsByEnvironment: new Map(),
        runners: [runner({ revokedAt: new Date() })],
      }),
    ).toEqual([]);
  });

  it("says a temporary computer is temporary, and nothing on any other", () => {
    const [temporary, permanent] = projectMachines({
      apps: new Map(),
      access: new Map(),
      deploymentOwnsMainComputer: false,
      pendingRunners: [],
      threadsByEnvironment: new Map(),
      runners: [runner({ ephemeral: true }), runner({ ephemeral: false })],
    });
    expect(temporary?.lifecycle).toBe("temporary");
    expect(permanent).not.toHaveProperty("lifecycle");
    expect(MachineListSummarySchema.parse(temporary)).toEqual(temporary);
  });

  it("says a device refused after a restore needs to sign in again, until it is back", () => {
    const [refused, back, other] = projectMachines({
      apps: new Map(),
      access: new Map(),
      deploymentOwnsMainComputer: false,
      pendingRunners: [],
      threadsByEnvironment: new Map(),
      runners: [
        runner({ connected: false, signInRequired: true }),
        runner({ connected: true, signInRequired: true }),
        runner({ connected: false }),
      ],
    });
    expect(refused?.signInRequired).toBe(true);
    expect(back).not.toHaveProperty("signInRequired");
    expect(other).not.toHaveProperty("signInRequired");
    expect(MachineListSummarySchema.parse(refused)).toEqual(refused);
  });

  it("doesn't claim to know how a device is that had no time to come back since the Home started", () => {
    const [soon, back, long] = projectMachines({
      apps: new Map(),
      access: new Map(),
      deploymentOwnsMainComputer: false,
      pendingRunners: [],
      threadsByEnvironment: new Map(),
      runners: [
        runner({ connected: false, unconfirmed: true }),
        runner({ connected: true, unconfirmed: true }),
        runner({ connected: false }),
      ],
    });
    // Apps from before this read it as they did.
    expect(soon).toMatchObject({ status: "offline", unconfirmed: true });
    expect(back).not.toHaveProperty("unconfirmed");
    expect(long).not.toHaveProperty("unconfirmed");
    expect(MachineListSummarySchema.parse(soon)).toEqual(soon);
  });

  it("says that Opensteer left a Cloud Computer behind, unless it is there after all", () => {
    const [left, back, other] = projectMachines({
      apps: new Map(),
      access: new Map(),
      deploymentOwnsMainComputer: false,
      pendingRunners: [],
      threadsByEnvironment: new Map(),
      runners: [
        runner({ connected: false, leftBehind: true }),
        runner({ connected: true, leftBehind: true }),
        runner({ connected: false }),
      ],
    });
    expect(left?.leftBehind).toBe(true);
    expect(back).not.toHaveProperty("leftBehind");
    expect(other).not.toHaveProperty("leftBehind");
    expect(MachineListSummarySchema.parse(left)).toEqual(left);
  });

  it("shows an unredeemed enrollment as the modules it will be allowed", () => {
    const pending: MachinePendingRunnerInput = {
      deviceProfile: null,
      allowedModules: ["agents", "browser"],
      expiresAt: new Date("2026-08-12T19:14:00.000Z"),
      id: "ren_pending",
      name: "New computer",
      ownerKind: "user",
    };

    const [machine] = projectMachines({
      apps: new Map(),
      access: new Map(),
      deploymentOwnsMainComputer: false,
      pendingRunners: [pending],
      threadsByEnvironment: new Map(),
      runners: [],
    });

    expect(machine).toMatchObject({
      enrollmentId: "ren_pending",
      expiresAt: "2026-08-12T19:14:00.000Z",
      id: "ren_pending",
      revocable: false,
      status: "pending",
    });
    expect(Object.keys(machine?.modules ?? {})).toEqual(["agents", "browser"]);
  });

  it("lists a computer still being added, but no service of the Home's, nor its main computer twice", () => {
    const pending = (name: string, fields: Partial<MachinePendingRunnerInput>) => ({
      deviceProfile: null,
      allowedModules: ["agents", "browser"] as const,
      expiresAt: new Date("2026-08-12T19:14:00.000Z"),
      id: `ren_${name}`,
      name,
      ownerKind: "user" as const,
      ...fields,
    });
    const id = createId("runner");
    const listed = (main?: { readonly removedAt: Date | null }) =>
      projectMachines({
        apps: new Map(),
        access: new Map(),
        deploymentOwnsMainComputer: true,
        devices: main
          ? [
              {
                device: {
                  id: DeviceIdSchema.parse(id),
                  kind: "home",
                  platform: "linux",
                  form: "server",
                  name: "Cloud Computer",
                  ownerKind: "deployment",
                  removedAt: main.removedAt,
                  accessPolicy: machineAccessPolicyDefault,
                },
                drivers: [],
                selfRunnerId: null,
                screenStatus: null,
                screenConnected: false,
                displayStreamSupported: false,
                phoneAccess: null,
              },
            ]
          : [],
        pendingRunners: [
          pending("Laptop", {}),
          pending("Main", { ownerKind: "deployment" }),
          pending("Messaging service", {
            allowedModules: ["integrations", "messaging"],
            ownerKind: "deployment",
          }),
        ],
        threadsByEnvironment: new Map(),
        runners: [],
      }).map(({ name }) => name);
    expect(listed()).toEqual(["Laptop", "Main"]);
    // Its cloud gives it a new way in, as after a restore, and it connects as the one it was.
    expect(listed({ removedAt: null })).toEqual(["Cloud Computer", "Laptop"]);
    expect(listed({ removedAt: new Date("2026-08-12T19:00:00.000Z") })).toEqual(["Laptop", "Main"]);
  });

  it("exposes the grant on every row shape, whatever the computer advertises", () => {
    // The grant is what a computer may ever advertise, so it is not read off
    // the modules: a connected one advertising less than it was granted still
    // reports the whole grant, which is what the page's switches are about.
    const machines = projectMachines({
      apps: new Map(),
      access: new Map(),
      deploymentOwnsMainComputer: true,
      pendingRunners: [
        {
          deviceProfile: null,
          allowedModules: ["shell"],
          expiresAt: new Date("2026-08-12T19:14:00.000Z"),
          id: "ren_pending",
          name: "Reachable laptop",
          ownerKind: "user",
        },
      ],
      threadsByEnvironment: new Map(),
      runners: [
        runner({
          deviceProfile: null,
          allowedModules: ["agents", "browser", "shell"],
          id: createId("runner"),
          kind: "main",
          ownerKind: "deployment",
        }),
        runner({ allowedModules: ["shell"], connected: false, id: createId("runner") }),
      ],
    });

    expect(machines.map((machine) => [machine.status, machine.allowedModules])).toEqual([
      ["online", ["agents", "browser", "shell"]],
      ["offline", ["shell"]],
      ["pending", ["shell"]],
    ]);
  });

  it("counts what removing a computer would take away", () => {
    const environmentId = createId("environment");
    const otherEnvironmentId = createId("environment");
    const [machine] = projectMachines({
      apps: new Map(),
      access: new Map(),
      deploymentOwnsMainComputer: false,
      pendingRunners: [],
      threadsByEnvironment: new Map([
        [environmentId, 4],
        [otherEnvironmentId, 9],
      ]),
      runners: [
        runner({ modules: { agents: { ...agentsModule(), environmentIds: [environmentId] } } }),
      ],
    });

    expect(machine).toMatchObject({ pinnedThreads: 4 });
  });

  it("shows the access section only to a viewer who manages that computer", () => {
    const managed = runner({ name: "Alex's Mac" });
    const someoneElses = runner({ name: "Build box" });
    const access = new Map([
      [
        managed.id,
        {
          activeSessions: [],
          ownerReachAvailable: true,
          preset: "ask" as const,
          policy: { commands: true, forwarding: false, reach: "owner" as const, shares: [] },
          revision: 7,
        },
      ],
    ]);

    const machines = projectMachines({
      access,
      apps: new Map(),
      deploymentOwnsMainComputer: false,
      pendingRunners: [
        {
          deviceProfile: null,
          allowedModules: ["shell"],
          expiresAt: new Date(),
          id: "ren_pending",
          name: "New computer",
          ownerKind: "user",
        },
      ],
      threadsByEnvironment: new Map(),
      runners: [managed, someoneElses],
    });

    expect(machines.find((machine) => machine.id === managed.id)?.access).toEqual({
      activeSessions: [],
      ownerReachAvailable: true,
      policy: { commands: true, forwarding: false, reach: "owner", shares: [] },
      preset: "ask",
      revision: 7,
    });
    // Reach is never disclosed beyond a person's own ability to connect, and a
    // computer that has not connected yet has no settings to show at all.
    expect(machines.find((machine) => machine.id === someoneElses.id)?.access).toBeNull();
    expect(machines.find((machine) => machine.status === "pending")?.access).toBeNull();
  });

  it("lists apps only for the computers whose apps this viewer may see", () => {
    const managed = runner({
      modules: { integrations: { platform: "darwin" } },
      name: "Alex's Mac",
    });
    const someoneElses = runner({
      modules: { integrations: { platform: "darwin" } },
      name: "Someone else's Mac",
    });
    const apps = [
      {
        definitionId: "apple-messages",
        operations: [
          { operation: "query_messages", detail: null, remedy: null, state: "ready" as const },
          { operation: "export_attachment", detail: null, remedy: null, state: "ready" as const },
          { operation: "send_message", detail: null, remedy: null, state: "ready" as const },
        ],
      },
    ];

    const machines = projectMachines({
      access: new Map(),
      // The caller populates this only for the computers it resolved as
      // managed, so an unmanaged one is absent exactly as it is from `access`.
      apps: new Map([[managed.id, apps]]),
      deploymentOwnsMainComputer: false,
      pendingRunners: [
        {
          deviceProfile: null,
          allowedModules: ["integrations", "shell"],
          expiresAt: new Date(),
          id: "ren_pending",
          name: "New computer",
          ownerKind: "user",
        },
      ],
      threadsByEnvironment: new Map(),
      runners: [managed, someoneElses],
    });

    expect(machines.find((machine) => machine.id === managed.id)?.apps).toEqual(apps);
    expect(machines.find((machine) => machine.id === someoneElses.id)?.apps).toBeNull();
    expect(machines.find((machine) => machine.id === "ren_pending")?.apps).toBeNull();
    expect(machines.find((machine) => machine.id === managed.id)?.modules.integrations).toEqual({
      checkedAt: null,
      detail: "Update Opensteer on this computer to use app approvals and local MCP servers.",
      readiness: "unavailable",
    });
  });

  /*
   * A phone's row must say whether agents can use it and why not, in the
   * phone's own words, and never as a Mac missing its desktop app or its
   * macOS grants. It must carry its approval key and its whole-display session.
   */
  describe("computer use on a phone", () => {
    const phone = runner({
      device: { form: "phone", platform: "android" },
      modules: {
        integrations: { platform: "android", protocolVersion: 4 },
      },
    });

    function projectPhone(apps: readonly MachineAppStatus[] | null) {
      const session: ComputerUseSessionSummary = {
        actionCount: 2,
        actingAppKeys: [],
        apps: [],
        display: true,
        openedAt: "2026-10-11T10:00:00.000Z",
        runId: createId("run"),
        sessionId: mintComputerUseSessionId(),
        owner: { kind: "task", threadId: createId("thread") },
        threadTitle: "Text the driver",
      };
      const [machine] = projectMachines({
        access: new Map(),
        apps: apps === null ? new Map() : new Map([[phone.id, apps]]),
        computerUsePolicies: new Map([[phone.id, { appApproval: "ask" }]]),
        computerUseSessions: new Map([[phone.id, [session]]]),
        deploymentOwnsMainComputer: false,
        pendingRunners: [],
        runners: [phone],
        threadsByEnvironment: new Map(),
      });
      return { computerUse: machine?.computerUse, session };
    }

    function phoneStatus(
      state: "ready" | "unavailable",
      detail: string | null = null,
    ): MachineAppStatus {
      return {
        definitionId: "android-phone",
        operations: ["observe", "act", "release"].map((operation) => ({
          detail,
          operation,
          remedy: null,
          state,
        })),
      };
    }

    it("carries the build its connection runs, which the phone's page offers to update", () => {
      const [machine] = projectMachines({
        access: new Map(),
        apps: new Map(),
        deploymentOwnsMainComputer: false,
        pendingRunners: [],
        runners: [phone, runner({ connected: false, runtimeVersion: null })],
        threadsByEnvironment: new Map(),
      });
      expect(machine?.runtimeVersion).toBe("0.1.117");
    });

    it("keeps Android update consent visible while the old phone app is connected", () => {
      const [machine] = projectMachines({
        access: new Map(),
        apps: new Map(),
        deploymentOwnsMainComputer: false,
        pendingRunners: [],
        runners: [{ ...phone, phoneUpdate: "awaiting-user" }],
        threadsByEnvironment: new Map(),
      });
      expect(machine?.status).toBe("update-pending");
      expect(machine?.detail).toBe(`Tap Update on ${phone.name}.`);
    });

    it("is ready without approval policy or key and carries its whole-display session", () => {
      const { computerUse, session } = projectPhone([phoneStatus("ready")]);
      expect(computerUse).toEqual({
        appApproval: null,
        displayStreamSupported: false,
        detail: null,
        permissions: null,
        sessions: [session],
        state: "ready",
      });
    });

    it("says it is paused in the phone's words", () => {
      expect(
        projectPhone([phoneStatus("unavailable", "Paused on the phone")]).computerUse,
      ).toMatchObject({ detail: "Paused on the phone", permissions: null, state: "unavailable" });
    });

    it("says the phone app is not running rather than that a Mac needs its desktop app", () => {
      expect(projectPhone(null).computerUse).toMatchObject({
        detail: "Opensteer Screen Control is not running on this phone.",
        state: "unavailable",
      });
    });
  });

  describe("computer use", () => {
    const mac = runner({
      ownerKind: "deployment",
      modules: { integrations: { platform: "darwin" } },
    });

    function project(
      apps: readonly MachineAppStatus[] | null,
      session?: ComputerUseSessionSummary,
      appApproval?: "ask" | "automatic",
    ) {
      const [machine] = projectMachines({
        apps: apps === null ? new Map() : new Map([[mac.id, apps]]),
        access: new Map(),
        ...(session ? { computerUseSessions: new Map([[mac.id, [session]]]) } : {}),
        ...(appApproval
          ? {
              computerUsePolicies: new Map([[mac.id, { appApproval }]]),
            }
          : {}),
        deploymentOwnsMainComputer: true,
        pendingRunners: [],
        threadsByEnvironment: new Map(),
        runners: [mac],
      });
      if (!machine) throw new Error("The projection returned no row.");
      return machine;
    }

    it("is null for a viewer this Host reports no apps to", () => {
      expect(project(null).computerUse).toBeNull();
    });

    it("keeps the owner's policy visible without a live app report", () => {
      expect(project(null, undefined, "automatic").computerUse).toEqual({
        displayStreamSupported: false,
        detail: "Computer use needs the Opensteer desktop app on this Mac.",
        permissions: null,
        sessions: [],
        appApproval: "automatic",
        state: "unavailable",
      });
    });

    it("says the desktop app is missing when the Mac reports no macos-app entry", () => {
      expect(project([]).computerUse).toEqual({
        displayStreamSupported: false,
        detail: "Computer use needs the Opensteer desktop app on this Mac.",
        permissions: null,
        sessions: [],
        appApproval: "ask",
        state: "unavailable",
      });
    });

    function macosApp(
      operations: readonly {
        readonly detail?: string | null;
        readonly operation: string;
        readonly remedy: MachineAppStatus["operations"][number]["remedy"];
        readonly state: MachineAppStatus["operations"][number]["state"];
      }[],
    ): MachineAppStatus {
      return {
        definitionId: "macos-app",
        operations: operations.map(({ detail, operation, remedy, state }) => ({
          detail: detail ?? null,
          operation,
          remedy,
          state,
        })),
      };
    }

    it.each([
      [
        "both granted",
        [
          { operation: "observe", remedy: null, state: "ready" as const },
          { operation: "act", remedy: null, state: "ready" as const },
        ],
        "ready" as const,
        { accessibility: "granted" as const, screenRecording: "granted" as const },
      ],
      [
        "only Screen Recording denied",
        [
          {
            operation: "observe",
            remedy: "screen-recording" as const,
            state: "permission-required" as const,
          },
          {
            operation: "act",
            remedy: "screen-recording" as const,
            state: "permission-required" as const,
          },
        ],
        "permission-required" as const,
        { accessibility: "granted" as const, screenRecording: "denied" as const },
      ],
      [
        "only Accessibility denied",
        [
          {
            operation: "observe",
            remedy: "accessibility" as const,
            state: "permission-required" as const,
          },
          {
            operation: "act",
            remedy: "accessibility" as const,
            state: "permission-required" as const,
          },
        ],
        "permission-required" as const,
        { accessibility: "denied" as const, screenRecording: "granted" as const },
      ],
      [
        // Each operation names the grant it is missing first, so both denied
        // shows up as two different remedies rather than one.
        "both denied",
        [
          {
            operation: "observe",
            remedy: "screen-recording" as const,
            state: "permission-required" as const,
          },
          {
            operation: "act",
            remedy: "accessibility" as const,
            state: "permission-required" as const,
          },
        ],
        "permission-required" as const,
        { accessibility: "denied" as const, screenRecording: "denied" as const },
      ],
    ])("reads %s from what the Mac reports", (_name, operations, state, permissions) => {
      const projected = project([macosApp(operations)]).computerUse;

      expect(projected).toMatchObject({ permissions, state });
    });

    it.each(["interactive", "locked-available", "locked", "inactive", "unknown"] as const)(
      "projects %s independently of permissions",
      (macSession) => {
        const status = macosApp([{ operation: "observe", remedy: null, state: "ready" }]);
        const result = project([{ ...status, macSession }]);
        const taskReady = macSession === "interactive" || macSession === "locked-available";
        expect(result.computerUse).toMatchObject({
          permissions: { accessibility: "granted", screenRecording: "granted" },
          state: taskReady ? "ready" : "unavailable",
          detail: taskReady ? null : expect.any(String),
          macSession,
        });
        expect(result.apps?.[0]?.operations).toEqual(status.operations);
      },
    );

    it("says nothing about the grants when the helper is unavailable for another reason", () => {
      expect(
        project([
          macosApp([
            {
              detail: "Update Opensteer on this Mac.",
              operation: "observe",
              remedy: null,
              state: "unavailable",
            },
            { operation: "act", remedy: null, state: "unavailable" },
          ]),
        ]).computerUse,
      ).toEqual({
        displayStreamSupported: false,
        detail: "Update Opensteer on this Mac.",
        permissions: null,
        sessions: [],
        appApproval: "ask",
        state: "unavailable",
      });
    });

    it("derives the missing grant from the remedies on the operations", () => {
      expect(
        project([
          {
            definitionId: "macos-app",
            operations: [
              {
                detail: "Allow Screen Recording for Opensteer Computer Use",
                operation: "observe",
                remedy: "screen-recording",
                state: "permission-required",
              },
              {
                detail: "Allow Screen Recording for Opensteer Computer Use",
                operation: "act",
                remedy: "screen-recording",
                state: "permission-required",
              },
            ],
          },
        ]).computerUse,
      ).toEqual({
        displayStreamSupported: false,
        detail: "Allow Screen Recording for Opensteer Computer Use",
        permissions: { accessibility: "granted", screenRecording: "denied" },
        sessions: [],
        appApproval: "ask",
        state: "permission-required",
      });
    });

    it("marks both grants denied when both remedies are reported", () => {
      expect(
        project([
          {
            definitionId: "macos-app",
            operations: [
              {
                detail: null,
                operation: "observe",
                remedy: "screen-recording",
                state: "permission-required",
              },
              {
                detail: null,
                operation: "act",
                remedy: "accessibility",
                state: "permission-required",
              },
            ],
          },
        ]).computerUse?.permissions,
      ).toEqual({ accessibility: "denied", screenRecording: "denied" });
    });

    it("is ready with both grants and carries the live session", () => {
      const session: ComputerUseSessionSummary = {
        actionCount: 4,
        actingAppKeys: ["com.apple.notes"],
        apps: [{ bundleId: "com.apple.Notes", displayName: "Notes", teamId: null }],
        display: false,
        openedAt: "2026-09-21T10:00:00.000Z",
        runId: createId("run"),
        sessionId: mintComputerUseSessionId(),
        owner: { kind: "task", threadId: createId("thread") },
        threadTitle: "Tidy the notes",
      };
      const projected = project(
        [
          {
            definitionId: "macos-app",
            operations: [
              { detail: null, operation: "observe", remedy: null, state: "ready" },
              { detail: null, operation: "act", remedy: null, state: "ready" },
            ],
          },
        ],
        session,
      );

      expect(projected.computerUse).toEqual({
        displayStreamSupported: false,
        detail: null,
        permissions: { accessibility: "granted", screenRecording: "granted" },
        sessions: [session],
        appApproval: "ask",
        state: "ready",
      });
      expect(projected.ownership).toBe("deployment");
      expect(project(null, session).computerUse).toBeNull();
      expect(MachineListSummarySchema.parse(projected)).toEqual(projected);
    });
  });

  describe("computer use on Windows and Linux", () => {
    function projectDesktop(
      platform: "win32" | "linux",
      apps: readonly MachineAppStatus[] | null,
      connected = true,
    ) {
      const pc = runner({
        connected,
        modules: {
          integrations: {
            platform,
            protocolVersion: 6,
            computerUseVersion: 2,
            computerUseDriver: {
              protocolVersion: 12,
              backend: platform === "win32" ? "windows" : "linux-x11",
              inputScope: "shared-desktop",
              backgroundControl: false,
              sharedDesktopInput: true,
            },
          },
        },
      });
      const [machine] = projectMachines({
        apps: apps === null ? new Map() : new Map([[pc.id, apps]]),
        access: new Map(),
        deploymentOwnsMainComputer: false,
        pendingRunners: [],
        threadsByEnvironment: new Map(),
        runners: [pc],
      });
      if (!machine) throw new Error("The projection returned no row.");
      expect(MachineListSummarySchema.parse(machine)).toEqual(machine);
      return machine.computerUse;
    }

    it("keeps viewing ready when acting is blocked, and never names a Mac grant", () => {
      const computerUse = projectDesktop("win32", [
        {
          definitionId: "macos-app",
          operations: [
            { detail: null, operation: "observe", remedy: null, state: "ready" },
            {
              detail: "That window runs as administrator.",
              operation: "act",
              remedy: null,
              remedyCode: "windows-elevated-target",
              state: "permission-required",
            },
          ],
          desktopSession: "interactive",
        },
      ]);
      expect(computerUse).toMatchObject({
        permissions: null,
        state: "ready",
        detail: "That window runs as administrator.",
        desktop: {
          view: "ready",
          act: "permission-required",
          remedyCodes: ["windows-elevated-target"],
          session: "interactive",
          sharedDesktopInput: true,
        },
      });
      expect(computerUse).not.toHaveProperty("macSession");
    });

    it("reports tree access, screenshots and video as the driver offers them, and no owner views", () => {
      const status = (video: boolean): MachineAppStatus[] => [
        {
          definitionId: "macos-app",
          operations: [
            { detail: null, operation: "observe", remedy: null, state: "ready" },
            { detail: null, operation: "act", remedy: null, state: "ready" },
          ],
          desktopSession: "interactive",
          desktopCapabilities: { tree: false, screenshots: true, video, ownerViews: true },
        },
      ];
      // No window video promised in the signed descriptor: none is reported, whatever the
      // driver captures; and this Host opens no owner view of a Windows or Linux app.
      expect(projectDesktop("linux", status(true))?.desktop?.capabilities).toEqual({
        tree: false,
        screenshots: true,
        video: false,
        ownerViews: false,
      });
      expect(projectDesktop("win32", status(false))?.desktop?.capabilities).toMatchObject({
        video: false,
      });
      // Before the driver has described itself, nothing is claimed.
      expect(
        projectDesktop("win32", [{ ...status(false)[0]!, desktopCapabilities: undefined }])
          ?.desktop,
      ).not.toHaveProperty("capabilities");
      expect(projectDesktop("win32", status(true), false)?.desktop).not.toHaveProperty(
        "capabilities",
      );
    });

    it("says the desktop app is missing without saying Mac, and nothing is ready offline", () => {
      expect(projectDesktop("linux", [])).toMatchObject({
        permissions: null,
        state: "unavailable",
        detail: "Computer use needs the Opensteer desktop app on this computer.",
        desktop: { view: "unavailable", act: "unavailable", remedyCodes: [] },
      });
      const offline = projectDesktop(
        "linux",
        [
          {
            definitionId: "macos-app",
            operations: [
              { detail: null, operation: "observe", remedy: null, state: "ready" },
              { detail: null, operation: "act", remedy: null, state: "ready" },
            ],
            desktopSession: "interactive",
          },
        ],
        false,
      );
      expect(offline).toMatchObject({ state: "unavailable", desktop: { act: "unavailable" } });
      expect(offline?.desktop).not.toHaveProperty("session");
    });
  });

  it("emits rows the protocol schema accepts", () => {
    for (const machine of projectMachines({
      apps: new Map(),
      access: new Map(),
      deploymentOwnsMainComputer: false,
      pendingRunners: [
        {
          deviceProfile: null,
          allowedModules: ["messaging"],
          expiresAt: new Date(),
          id: "ren_pending",
          name: "Messaging service",
          ownerKind: "deployment",
        },
      ],
      threadsByEnvironment: new Map(),
      runners: [runner()],
    })) {
      expect(MachineListSummarySchema.parse(machine)).toEqual(machine);
    }
  });
});

it("projects a detached screen Device without borrowing its Mac's modules or readiness", async () => {
  const { DeviceIdSchema } = await import("@opensteer/core");
  const { machineAccessPolicyDefault, DeviceMachineSummarySchema } =
    await import("@opensteer/protocol");
  const mac = createId("runner");
  const id = DeviceIdSchema.parse(createId("device"));
  const [phone] = projectMachines({
    access: new Map(),
    apps: new Map(),
    deploymentOwnsMainComputer: false,
    pendingRunners: [],
    runners: [runner({ id: mac })],
    threadsByEnvironment: new Map(),
    devices: [
      {
        device: {
          id,
          name: "iPhone",
          kind: "phone",
          platform: "ios",
          form: "phone",
          ownerKind: "user",
          removedAt: null,
          accessPolicy: { ...machineAccessPolicyDefault, use: true, apps: true, browser: false },
        },
        selfRunnerId: null,
        drivers: [
          { role: "screen", runnerId: mac, runnerName: "Mac", generation: 2, attached: false },
        ],
        screenStatus: null,
        screenConnected: false,
        displayStreamSupported: false,
        phoneAccess: "read-write",
      },
    ],
  });
  expect(DeviceMachineSummarySchema.parse(phone)).toMatchObject({
    id,
    kind: "phone",
    selfRunnerId: null,
    allowedModules: [],
    modules: {},
    capabilities: [{ id: "apps", name: "Screen" }],
    phoneDisplay: {
      definitionId: "iphone-screen",
      control: { state: "unavailable", reason: { kind: "not-connected" } },
    },
  });
});

it("preserves the self Device descriptor when adding stored Device identity", () => {
  const id = createId("runner");
  const ownDevice = runner({ id, device: { platform: "ios", form: "phone", app: "opensteer" } });
  const summary = projectMachines({
    access: new Map(),
    apps: new Map(),
    deploymentOwnsMainComputer: true,
    pendingRunners: [],
    runners: [ownDevice],
    threadsByEnvironment: new Map(),
    devices: [
      {
        device: {
          id: DeviceIdSchema.parse(id),
          kind: "phone",
          platform: "ios",
          form: "phone",
          name: ownDevice.name,
          ownerKind: "user",
          removedAt: null,
          accessPolicy: machineAccessPolicyDefault,
        },
        drivers: [
          { role: "self", runnerId: id, runnerName: ownDevice.name, generation: 1, attached: true },
        ],
        selfRunnerId: id,
        screenStatus: null,
        screenConnected: false,
        displayStreamSupported: false,
        phoneAccess: null,
      },
    ],
  })[0];
  expect(summary?.device).toEqual(ownDevice.device);
});

it.each([false, true])(
  "projects an asleep Mac and its iPhone even with stale screen readiness (%s)",
  (screenConnected) => {
    const macId = createId("runner");
    const phoneId = DeviceIdSchema.parse(createId("device"));
    const asleepAt = new Date("2026-04-12T10:15:00.000Z");
    const sleepingMac = runner({
      id: macId,
      connected: false,
      asleepSince: asleepAt,
      lastSeenAt: asleepAt,
      name: "Studio MacBook",
      device: { app: "opensteer", form: "laptop", platform: "macos" },
      allowedModules: ["browser", "integrations", "shell"],
      modules: {
        browser: { runtimeId: "rt-1", wireVersion: 2 },
        integrations: { platform: "darwin", protocolVersion: 4 },
        shell: {
          hostPublicKey:
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
          platform: "darwin",
        },
      },
    });
    const projected = projectMachines({
      access: new Map(),
      apps: new Map(),
      deploymentOwnsMainComputer: true,
      pendingRunners: [],
      runners: [sleepingMac],
      threadsByEnvironment: new Map(),
      devices: [
        {
          device: {
            id: DeviceIdSchema.parse(macId),
            kind: "computer",
            platform: "macos",
            form: "laptop",
            name: sleepingMac.name,
            ownerKind: "user",
            removedAt: null,
            accessPolicy: {
              ...machineAccessPolicyDefault,
              use: true,
              apps: true,
              browser: true,
              reach: "owner",
            },
          },
          drivers: [
            {
              role: "self",
              runnerId: macId,
              runnerName: sleepingMac.name,
              generation: 1,
              attached: true,
            },
          ],
          selfRunnerId: macId,
          screenStatus: null,
          screenConnected: false,
          displayStreamSupported: false,
          phoneAccess: null,
        },
        {
          device: {
            id: phoneId,
            kind: "phone",
            platform: "ios",
            form: "phone",
            name: "Work iPhone",
            ownerKind: "user",
            removedAt: null,
            accessPolicy: { ...machineAccessPolicyDefault, use: true, apps: true, browser: false },
          },
          drivers: [
            {
              role: "screen",
              runnerId: macId,
              runnerName: sleepingMac.name,
              generation: 1,
              attached: true,
            },
          ],
          selfRunnerId: null,
          screenStatus: null,
          screenConnected,
          displayStreamSupported: false,
          screenAsleep: true,
          phoneAccess: "read-write",
        },
      ],
    });
    const mac = DeviceMachineSummarySchema.parse(projected[0]);
    expect(mac.status).toBe("offline");
    expect(mac.asleepSince).toBe(asleepAt.toISOString());
    expect(mac.capabilities?.find(({ id }) => id === "browser")?.reason).toEqual({
      kind: "driver-asleep",
    });
    expect(mac.capabilities?.find(({ id }) => id === "apps")?.reason).toEqual({
      kind: "driver-asleep",
    });
    expect(mac.capabilities?.find(({ id }) => id === "files")?.reason).toEqual({
      kind: "driver-asleep",
    });

    const phone = DeviceMachineSummarySchema.parse(projected[1]);
    expect(phone.asleepSince).toBeUndefined();
    for (const availability of [
      phone.phoneDisplay?.control,
      phone.phoneDisplay?.input,
      phone.phoneDisplay?.view,
    ]) {
      expect(availability).toEqual({ state: "unavailable", reason: { kind: "driver-asleep" } });
    }
  },
);

it.each([
  ["ready", null, true, "ready", null, "ready", null],
  [
    "permission-required",
    "Enable Accessibility",
    false,
    "unavailable",
    "permission-required",
    "unavailable",
    "permission-required",
  ],
  ["unavailable", "Paused on the phone", false, "unavailable", "paused", "unavailable", "paused"],
  ["ready", null, false, "ready", null, "unsupported", "unsupported"],
] as const)(
  "projects an Android screen helper's operation %s (%s), display support %s truthfully",
  (state, detail, displaySupported, controlState, controlReason, viewState, viewReason) => {
    // A phone migrated from its helper keeps the helper's id; the helper is its screen driver.
    const id = createId("runner");
    const helper = androidHelper({ id });
    const [machine] = projectMachines({
      access: new Map(),
      apps: new Map(),
      deploymentOwnsMainComputer: false,
      pendingRunners: [],
      runners: [helper],
      threadsByEnvironment: new Map(),
      devices: [
        {
          device: androidPhone(DeviceIdSchema.parse(id)),
          selfRunnerId: null,
          drivers: [
            {
              role: "screen",
              runnerId: id,
              runnerName: helper.name,
              generation: 1,
              attached: true,
            },
          ],
          screenStatus: null,
          screenConnected: true,
          displayStreamSupported: displaySupported,
          androidInputSupported: displaySupported,
          screenApps: [androidScreenApp(state, detail)],
          phoneAccess: "read-write",
        },
      ],
    });
    const control = { state: controlState, reason: controlReason ? { kind: controlReason } : null };
    const view = { state: viewState, reason: viewReason ? { kind: viewReason } : null };
    expect(DeviceMachineSummarySchema.parse(machine)).toMatchObject({
      computerUse: { state },
      capabilities: [{ id: "apps", ...control }],
      phoneDisplay: { control, view, input: view },
    });
  },
);

describe("an Android phone, one device whose screen helper drives it directly", () => {
  const appId = createId("runner");
  const helperId = createId("runner");
  const phoneId = DeviceIdSchema.parse(createId("device"));
  const project = (input: {
    readonly app?: Partial<MachineRunnerInput> | null;
    readonly helper?: Partial<MachineRunnerInput>;
    readonly helperAttached?: boolean;
    readonly screenConnected?: boolean;
    readonly screenApps?: readonly MachineAppStatus[] | null;
    readonly pendingRunners?: readonly MachinePendingRunnerInput[];
  }) => {
    const app =
      input.app === null
        ? null
        : runner({
            id: appId,
            name: "Pixel",
            device: { app: "opensteer", form: "phone", platform: "android" },
            allowedModules: ["browser"],
            modules: {},
            readiness: new Map(),
            ...input.app,
          });
    const helper = androidHelper({ id: helperId, ...input.helper });
    const helperAttached = input.helperAttached ?? true;
    const screenConnected = input.screenConnected ?? (helperAttached && helper.connected);
    return projectMachines({
      access: new Map(),
      apps: new Map(),
      deploymentOwnsMainComputer: true,
      pendingRunners: input.pendingRunners ?? [],
      runners: [...(app ? [app] : []), helper],
      threadsByEnvironment: new Map(),
      devices: [
        {
          device: androidPhone(phoneId),
          selfRunnerId: app ? appId : null,
          drivers: [
            ...(app
              ? [
                  {
                    role: "self" as const,
                    runnerId: appId,
                    runnerName: app.name,
                    generation: 1,
                    attached: true,
                  },
                ]
              : []),
            {
              role: "screen" as const,
              runnerId: helperId,
              runnerName: helper.name,
              generation: 3,
              attached: helperAttached,
            },
          ],
          screenStatus: null,
          screenConnected,
          displayStreamSupported: true,
          androidInputSupported: true,
          screenApps:
            input.screenApps !== undefined
              ? input.screenApps
              : screenConnected
                ? [androidScreenApp("ready")]
                : null,
          phoneAccess: "read-write",
        },
      ],
    });
  };

  it("lists the phone once, under its app, with its Screen through its helper", () => {
    const machines = project({});
    expect(machines).toHaveLength(1);
    const phone = DeviceMachineSummarySchema.parse(machines[0]);
    expect(phone).toMatchObject({
      id: phoneId,
      kind: "phone",
      selfRunnerId: appId,
      status: "online",
      allowedModules: ["browser"],
      apps: [{ definitionId: "android-phone" }],
      computerUse: { state: "ready" },
      phoneDisplay: {
        definitionId: "android-phone",
        driver: { role: "screen", runnerId: helperId, generation: 3, attached: true },
        setup: { location: "android-usb" },
        control: { state: "ready", reason: null },
        view: { state: "ready", reason: null },
        input: { state: "ready", reason: null },
        wake: true,
      },
    });
    // No Mac relays it: nothing of a Mac's is said of it.
    expect(phone.phoneDisplay).not.toHaveProperty("drivers");
    expect(phone).not.toHaveProperty("screenDrivers");
    expect(phone.capabilities?.find(({ name }) => name === "Screen")).toMatchObject({
      id: "apps",
      state: "ready",
    });
  });

  it.each([
    [true, true, "online"],
    [true, false, "online"],
    [false, true, "online"],
    [false, false, "offline"],
  ] as const)("is online when any of its drivers is (app %s, helper %s)", (app, helper, status) => {
    const [phone] = project({ app: { connected: app }, helper: { connected: helper } });
    expect(phone?.status).toBe(status);
  });

  it("says its helper is offline, or asleep, when the phone's Screen cannot be used", () => {
    const [offline] = project({ helper: { connected: false } });
    expect(offline?.phoneDisplay?.control).toEqual({
      state: "unavailable",
      reason: { kind: "driver-offline" },
    });
    const [asleep] = project({
      helper: { connected: false, asleepSince: new Date("2026-11-20T10:42:00.000Z") },
    });
    expect(asleep?.phoneDisplay?.control).toEqual({
      state: "unavailable",
      reason: { kind: "driver-asleep" },
    });
    // Connected, but its stream has not attached yet.
    const [connecting] = project({ screenConnected: false });
    expect(connecting?.phoneDisplay?.control).toEqual({
      state: "unavailable",
      reason: { kind: "connecting" },
    });
    const stopped = project({ helper: { agentsStoppedSince: new Date() } });
    expect(stopped[0]?.phoneDisplay?.control).toEqual({
      state: "unavailable",
      reason: { kind: "driver-stopped" },
    });
  });

  it.each([
    [
      { updateRequired: "agent-phone-outdated", connected: false },
      "needs-update",
      "Update screen control on Pixel.",
    ],
    [{ phoneUpdate: "awaiting-user" }, "update-pending", "Tap Update on Pixel."],
    [
      { phoneUpdate: "installing", connected: false },
      "updating",
      "Updating screen control on Pixel…",
    ],
  ] as const)("shows its helper's update on the phone (%o)", (helper, status, detail) => {
    const [alone] = project({ app: { connected: false }, helper });
    expect(alone).toMatchObject({ status, detail });
    // Its app online keeps the phone online (an update waiting on the person aside); the
    // helper's update is still what the phone says.
    const [withApp] = project({ helper });
    expect(withApp).toMatchObject({
      status: status === "update-pending" ? status : "online",
      detail,
    });
  });

  it("lists a phone with only its helper as a phone with nothing of an app's", () => {
    const [phone] = project({ app: null });
    expect(DeviceMachineSummarySchema.parse(phone)).toMatchObject({
      id: phoneId,
      kind: "phone",
      selfRunnerId: null,
      status: "online",
      allowedModules: [],
      modules: {},
      runtimeVersion: null,
      fullDiskAccess: null,
      phoneDisplay: { driver: { runnerId: helperId }, setup: { location: "android-usb" } },
    });
  });

  it("gives a phone whose helper is detached no Screen and no phone display", () => {
    const [phone] = project({ helperAttached: false });
    expect(phone?.phoneDisplay).toBeNull();
    expect(phone?.capabilities?.some(({ name }) => name === "Screen")).toBe(false);
    expect(phone?.status).toBe("online");
    expect(phone).not.toHaveProperty("computerUse.state");
  });

  it("never lists a helper's enrollment as a device of its own", () => {
    const pending = (id: string, deviceProfile: MachinePendingRunnerInput["deviceProfile"]) => ({
      deviceProfile,
      allowedModules: ["integrations" as const],
      expiresAt: new Date("2026-08-12T19:14:00.000Z"),
      id,
      name: "Pixel",
      ownerKind: "user" as const,
    });
    const machines = project({
      pendingRunners: [pending("ren_screen", "android-screen"), pending("ren_iphone", "iphone")],
    });
    expect(machines.map(({ id }) => id)).toEqual([phoneId, "ren_iphone"]);
  });

  it.each([
    ["read-write", {}, "ready", "ready"],
    ["read", {}, "ready", "unavailable"],
    [null, {}, "unavailable", "unavailable"],
    ["read-write", { sharedInput: undefined }, "ready", "unavailable"],
    ["read-write", { phoneOwnerControl: undefined }, "ready", "unavailable"],
    ["read-write", { connection: 2 }, "unavailable", "unavailable"],
    ["read-write", { generation: 4 }, "unavailable", "unavailable"],
    ["read-write", { runnerId: appId }, "unavailable", "unavailable"],
    ["read-write", { video: false, generation: 4 }, "unavailable", "unavailable"],
    ["read-write", { video: false }, "unsupported", "unsupported"],
  ] as const)(
    "reads only the current helper's view and input with %s access and %o",
    (phoneAccess, changes, viewState, inputState) => {
      const { sharedInput, phoneOwnerControl, connection, generation, runnerId, video } = {
        video: true,
        sharedInput: 1 as const,
        phoneOwnerControl: 1 as const,
        connection: 1,
        generation: 3,
        runnerId: helperId,
        ...changes,
      };
      const helper = androidHelper({ id: helperId });
      const device = androidPhone(phoneId);
      const hub = {
        ...detachedScreen,
        status: () => [androidScreenApp("ready")],
        screenAttachment: () => ({ runnerId, generation, connectionGeneration: connection }),
        displayStream: (target: string) =>
          !video
            ? ("unsupported" as const)
            : target === phoneId
              ? {
                  fence: { runnerId, connectionGeneration: connection } as never,
                  route: { deviceId: phoneId, runnerId, generation } as never,
                  ...(sharedInput ? { sharedInput } : {}),
                  ...(phoneOwnerControl ? { phoneOwnerControl } : {}),
                }
              : null,
      };
      const view = projectDeviceDrivers(
        device,
        [
          {
            deviceId: phoneId,
            role: "screen",
            runnerId: helperId,
            generation: 3,
            detachedAt: null,
          },
        ],
        hub,
        new Map([[helperId, { name: helper.name, connectionGeneration: 1, revokedAt: null }]]),
        { ...offlineRunners, identityForRunner: () => ({ connectionGeneration: 1 }) as never },
      );
      const [phone] = projectMachines({
        access: new Map(),
        apps: new Map(),
        deploymentOwnsMainComputer: false,
        pendingRunners: [],
        runners: [helper],
        threadsByEnvironment: new Map(),
        devices: [
          {
            device,
            ...view,
            phoneAccess,
          },
        ],
      });
      expect(DeviceMachineSummarySchema.parse(phone).phoneDisplay).toMatchObject({
        view: { state: viewState },
        input: { state: inputState },
      });
      if (!video)
        expect(phone?.phoneDisplay?.control.state).toBe(generation === 3 ? "ready" : "unavailable");
      if (!view.screenConnected) expect(phone?.computerUse?.state).toBe("unavailable");
      expect(view.drivers).toMatchObject([{ role: "screen", runnerId: helperId, attached: true }]);
      expect(view.screenDrivers).toBeUndefined();
    },
  );
});

it("projects a Mac whose person stopped agents on it as stopped, and the iPhone it drives too", () => {
  const macId = createId("runner");
  const phoneId = DeviceIdSchema.parse(createId("device"));
  const stoppedAt = new Date("2026-11-20T10:42:00.000Z");
  const stoppedMac = runner({
    id: macId,
    connected: true,
    agentsStoppedSince: stoppedAt,
    name: "Studio MacBook",
    device: { app: "opensteer", form: "laptop", platform: "macos" },
    allowedModules: ["browser", "integrations", "shell"],
    modules: {
      browser: { runtimeId: "rt-1", wireVersion: 2 },
      integrations: { platform: "darwin", protocolVersion: 4 },
      shell: {
        hostPublicKey:
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
        platform: "darwin",
      },
    },
  });
  const projected = projectMachines({
    access: new Map(),
    apps: new Map(),
    deploymentOwnsMainComputer: true,
    pendingRunners: [],
    runners: [stoppedMac],
    threadsByEnvironment: new Map(),
    devices: [
      {
        device: {
          id: DeviceIdSchema.parse(macId),
          kind: "computer",
          platform: "macos",
          form: "laptop",
          name: stoppedMac.name,
          ownerKind: "user",
          removedAt: null,
          accessPolicy: {
            ...machineAccessPolicyDefault,
            use: true,
            apps: true,
            browser: true,
            reach: "owner",
          },
        },
        drivers: [
          {
            role: "self",
            runnerId: macId,
            runnerName: stoppedMac.name,
            generation: 1,
            attached: true,
          },
        ],
        selfRunnerId: macId,
        screenStatus: null,
        screenConnected: false,
        displayStreamSupported: false,
        phoneAccess: null,
      },
      {
        device: {
          id: phoneId,
          kind: "phone",
          platform: "ios",
          form: "phone",
          name: "Work iPhone",
          ownerKind: "user",
          removedAt: null,
          accessPolicy: { ...machineAccessPolicyDefault, use: true, apps: true, browser: false },
        },
        drivers: [
          {
            role: "screen",
            runnerId: macId,
            runnerName: stoppedMac.name,
            generation: 1,
            attached: true,
          },
        ],
        selfRunnerId: null,
        screenStatus: null,
        screenConnected: true,
        displayStreamSupported: false,
        screenStopped: true,
        phoneAccess: "read-write",
      },
    ],
  });
  const mac = projected.find((machine) => machine.id === macId);
  expect(mac).toMatchObject({
    status: "online",
    agentsStoppedSince: stoppedAt.toISOString(),
    capabilities: expect.arrayContaining([
      expect.objectContaining({
        id: "browser",
        state: "unavailable",
        reason: { kind: "driver-stopped" },
      }),
      expect.objectContaining({
        id: "files",
        state: "unavailable",
        reason: { kind: "driver-stopped" },
      }),
    ]),
  });
  const phone = projected.find((machine) => machine.id === phoneId);
  expect(phone?.phoneDisplay?.control).toEqual({
    state: "unavailable",
    reason: { kind: "driver-stopped" },
  });
  expect(
    projectMachines({
      access: new Map(),
      apps: new Map(),
      deploymentOwnsMainComputer: true,
      pendingRunners: [],
      runners: [runner({ id: createId("runner"), connected: true })],
      threadsByEnvironment: new Map(),
    })[0],
  ).not.toHaveProperty("agentsStoppedSince");
});

it("keeps iPhone Live View openable on demand after a failed link probe while preserving honest control status", () => {
  const macId = createId("runner");
  const phoneId = DeviceIdSchema.parse(createId("device"));
  const mac = runner({ id: macId, connected: true });
  const projected = projectMachines({
    access: new Map(),
    apps: new Map(),
    deploymentOwnsMainComputer: true,
    pendingRunners: [],
    runners: [mac],
    threadsByEnvironment: new Map(),
    devices: [
      {
        device: {
          id: phoneId,
          kind: "phone",
          platform: "ios",
          form: "phone",
          name: "Work iPhone",
          ownerKind: "user",
          removedAt: null,
          accessPolicy: { ...machineAccessPolicyDefault, use: true, apps: true, browser: false },
        },
        drivers: [
          {
            role: "screen",
            runnerId: macId,
            runnerName: mac.name,
            generation: 1,
            attached: true,
          },
        ],
        selfRunnerId: null,
        screenStatus: {
          bootId: "boot_test" as import("@opensteer/protocol").RunnerBootId,
          connectionGeneration: 1,
          connectionId: "rcn_test" as import("@opensteer/protocol").RunnerConnectionId,
          connectionLeaseId: "rcl_test" as import("@opensteer/protocol").RunnerConnectionLeaseId,
          module: "integrations",
          runnerId: macId,
          auxiliaryStreamId: "aux_test" as import("@opensteer/protocol").RunnerAuxiliaryStreamId,
          type: "runner.integrations.device-status",
          deviceId: phoneId,
          driverGeneration: 1,
          definitionId: "iphone-screen",
          availability: { state: "unavailable", reason: { kind: "runtime-failed" } },
          operations: [
            { operation: "observe", state: "unavailable", detail: "tunnel-failed", remedy: null },
            { operation: "act", state: "unavailable", detail: "tunnel-failed", remedy: null },
            { operation: "close", state: "ready", detail: null, remedy: null },
            {
              operation: "installed_apps",
              state: "unavailable",
              detail: "tunnel-failed",
              remedy: null,
            },
          ],
          navigationButtons: [],
          actions: ["wake"],
          wake: true,
          lock: true,
          displayVersion: 1,
          ownerViewVersion: 1,
          inputVersion: 1,
          powerVersion: 1,
        },
        screenConnected: true,
        displayStreamSupported: false,
        phoneAccess: "read-write",
      },
    ],
  });
  const phone = DeviceMachineSummarySchema.parse(projected[0]);
  expect(phone.phoneDisplay?.control).toEqual({
    state: "unavailable",
    reason: { kind: "runtime-failed" },
  });
  expect(phone.phoneDisplay?.view).toEqual({ state: "ready", reason: null });
  expect(phone.phoneDisplay?.input).toEqual({ state: "ready", reason: null });

  // When a USB-only iPhone is unplugged (no candidate -> ownerViewVersion: null, not-connected),
  // view and input report not-connected rather than unsupported.
  const unplugged = projectMachines({
    access: new Map(),
    apps: new Map(),
    deploymentOwnsMainComputer: true,
    pendingRunners: [],
    runners: [mac],
    threadsByEnvironment: new Map(),
    devices: [
      {
        device: {
          id: phoneId,
          kind: "phone",
          platform: "ios",
          form: "phone",
          name: "Work iPhone",
          ownerKind: "user",
          removedAt: null,
          accessPolicy: { ...machineAccessPolicyDefault, use: true, apps: true, browser: false },
        },
        drivers: [
          {
            role: "screen",
            runnerId: macId,
            runnerName: mac.name,
            generation: 1,
            attached: true,
          },
        ],
        selfRunnerId: null,
        screenStatus: {
          bootId: "boot_test" as import("@opensteer/protocol").RunnerBootId,
          connectionGeneration: 1,
          connectionId: "rcn_test" as import("@opensteer/protocol").RunnerConnectionId,
          connectionLeaseId: "rcl_test" as import("@opensteer/protocol").RunnerConnectionLeaseId,
          module: "integrations",
          runnerId: macId,
          auxiliaryStreamId: "aux_test" as import("@opensteer/protocol").RunnerAuxiliaryStreamId,
          type: "runner.integrations.device-status",
          deviceId: phoneId,
          driverGeneration: 1,
          definitionId: "iphone-screen",
          availability: { state: "unavailable", reason: { kind: "not-connected" } },
          operations: [
            {
              operation: "observe",
              state: "unavailable",
              detail: "phone-disconnected",
              remedy: null,
            },
            { operation: "act", state: "unavailable", detail: "phone-disconnected", remedy: null },
            { operation: "close", state: "ready", detail: null, remedy: null },
            {
              operation: "installed_apps",
              state: "unavailable",
              detail: "phone-disconnected",
              remedy: null,
            },
          ],
          navigationButtons: [],
          actions: [],
          wake: false,
          lock: null,
          displayVersion: null,
          ownerViewVersion: null,
          inputVersion: null,
          powerVersion: null,
        },
        screenConnected: true,
        displayStreamSupported: false,
        phoneAccess: "read-write",
      },
    ],
  });
  const unpluggedPhone = DeviceMachineSummarySchema.parse(unplugged[0]);
  expect(unpluggedPhone.phoneDisplay?.view).toEqual({
    state: "unavailable",
    reason: { kind: "not-connected" },
  });
  expect(unpluggedPhone.phoneDisplay?.input).toEqual({
    state: "unavailable",
    reason: { kind: "not-connected" },
  });
});

it("keeps an iPhone's recovery report only for its current Mac and connection", () => {
  const deviceId = createId("device");
  const runnerId = createId("runner");
  const current = { runnerId, connectionGeneration: 2, driverGeneration: 3 };
  const read = (change: Partial<typeof current>) => {
    const hub = {
      ...detachedScreen,
      activeScreenRunnerId: () => runnerId,
      screenDriverLiveState: () => ({
        active: true,
        online: true,
        transport: null,
        availability: undefined,
      }),
      screenAttachment: () => ({ runnerId, generation: 3, connectionGeneration: 2 }),
      deviceStatus: () => ({ ...current, deviceId, wake: true, ...change }) as never,
      displayStream: () => "unsupported" as const,
    };
    return projectDeviceDrivers(
      { id: deviceId, platform: "ios" },
      [{ deviceId, role: "screen", runnerId, generation: 3, detachedAt: null }],
      hub,
      new Map([[runnerId, { name: "Mac", connectionGeneration: 2, revokedAt: null }]]),
      { ...offlineRunners, identityForRunner: () => ({ connectionGeneration: 2 }) as never },
    ).screenStatus;
  };
  expect(read({})?.wake).toBe(true);
  expect(read({ runnerId: createId("runner") })).toBeNull();
  expect(read({ connectionGeneration: 1 })).toBeNull();
  expect(read({ driverGeneration: 1 })).toBeNull();
});

it("keeps each paired Mac’s own presence separate from the active screen", () => {
  const deviceId = createId("device");
  const active = createId("runner");
  const second = createId("runner");
  const binding = { deviceId, role: "screen" as const, detachedAt: null };
  const view = projectDeviceDrivers(
    { id: deviceId, platform: "ios" },
    [
      { ...binding, runnerId: second, generation: 1 },
      { ...binding, runnerId: active, generation: 2 },
      { ...binding, runnerId: createId("runner"), generation: 3, detachedAt: new Date() },
    ],
    {
      ...detachedScreen,
      activeScreenRunnerId: () => active,
      screenDriverLiveState: (id, runner, generation) => {
        expect(id).toEqual(deviceId);
        expect(generation).toBe(runner === active ? 2 : 1);
        return runner === active
          ? {
              active: true,
              online: true,
              transport: "usb",
              availability: { state: "ready", reason: null },
            }
          : {
              active: false,
              online: true,
              transport: null,
              availability: undefined,
              standbyPresent: false,
            };
      },
    },
    new Map([
      [active, { name: "Studio", connectionGeneration: 2, revokedAt: null }],
      [second, { name: "Laptop", connectionGeneration: 1, revokedAt: null }],
    ]),
    offlineRunners,
  );
  expect(view.drivers).toMatchObject([{ runnerId: active }]);
  expect(view.screenDrivers).toMatchObject([
    { runnerId: active, attached: true, active: true, availability: { state: "ready" } },
    { runnerId: second, attached: true, active: false, standbyPresent: false },
  ]);
  expect(view.screenDrivers?.[1]).not.toHaveProperty("availability");
});

it("lists one iPhone: the app's own row, under Phones, with its Screen through the Mac", () => {
  const macId = createId("runner");
  const phoneRunnerId = createId("runner");
  const phoneId = DeviceIdSchema.parse(phoneRunnerId);
  const mac = runner({
    id: macId,
    name: "Studio Mac",
    device: { app: "opensteer", form: "laptop", platform: "macos" },
  });
  const iphone = runner({
    id: phoneRunnerId,
    name: "Tim’s iPhone",
    deviceProfile: "iphone",
    device: { form: "phone", platform: "ios" },
    allowedModules: ["browser", "integrations"],
    modules: {
      integrations: { platform: "ios", protocolVersion: iphoneIntegrationsProtocolVersion },
    },
    readiness: new Map([["integrations", ready]]),
  });
  const calendar = {
    definitionId: "apple-calendar",
    operations: [{ operation: "list_events", state: "ready" as const, detail: null, remedy: null }],
  };
  const screenStatus = {
    type: "runner.integrations.device-status" as const,
    module: "integrations" as const,
    deviceId: phoneId,
    driverGeneration: 1,
    definitionId: "iphone-screen" as const,
    operations: [{ operation: "observe", state: "ready" as const, detail: null, remedy: null }],
    availability: { state: "ready" as const, reason: null },
    navigationButtons: [],
    actions: [],
    wake: false,
    lock: null,
    displayVersion: 1 as const,
    ownerViewVersion: 1 as const,
    inputVersion: 1 as const,
    powerVersion: null,
    runnerId: macId,
    bootId: "boot_test" as import("@opensteer/protocol").RunnerBootId,
    connectionId: "rcn_test" as import("@opensteer/protocol").RunnerConnectionId,
    connectionLeaseId: "rcl_test" as import("@opensteer/protocol").RunnerConnectionLeaseId,
    connectionGeneration: 1,
    auxiliaryStreamId: "aux_test" as import("@opensteer/protocol").RunnerAuxiliaryStreamId,
  };
  const phoneDevice = (attached: boolean) => ({
    device: {
      id: phoneId,
      kind: "phone" as const,
      platform: "ios" as const,
      form: "phone" as const,
      name: iphone.name,
      ownerKind: "user" as const,
      removedAt: null,
      accessPolicy: { ...machineAccessPolicyDefault, use: true, apps: true, browser: false },
    },
    drivers: [
      {
        role: "self" as const,
        runnerId: phoneRunnerId,
        runnerName: iphone.name,
        generation: 1,
        attached: true,
      },
      ...(attached
        ? [
            {
              role: "screen" as const,
              runnerId: macId,
              runnerName: mac.name,
              generation: 1,
              attached: true,
            },
          ]
        : []),
    ],
    selfRunnerId: phoneRunnerId,
    screenStatus: attached ? screenStatus : null,
    screenConnected: attached,
    displayStreamSupported: false,
    phoneAccess: attached ? ("read" as const) : null,
  });
  const project = (attached: boolean) =>
    projectMachines({
      access: new Map(),
      apps: new Map([[phoneRunnerId, [calendar]]]),
      deploymentOwnsMainComputer: true,
      pendingRunners: [],
      runners: [mac, iphone],
      threadsByEnvironment: new Map(),
      devices: [
        {
          device: {
            id: DeviceIdSchema.parse(macId),
            kind: "home",
            platform: "macos",
            form: "laptop",
            name: mac.name,
            ownerKind: "deployment",
            removedAt: null,
            accessPolicy: { ...machineAccessPolicyDefault, use: true },
          },
          drivers: [
            { role: "self", runnerId: macId, runnerName: mac.name, generation: 1, attached: true },
          ],
          selfRunnerId: macId,
          screenStatus: null,
          screenConnected: false,
          displayStreamSupported: false,
          phoneAccess: null,
        },
        phoneDevice(attached),
      ],
    });
  // Before its device row reads as a phone, the app's own Runner already does.
  expect(
    projectMachines({
      access: new Map(),
      apps: new Map(),
      deploymentOwnsMainComputer: true,
      pendingRunners: [],
      runners: [iphone],
      threadsByEnvironment: new Map(),
    })[0]?.kind,
  ).toBe("phone");
  const before = project(false).filter((machine) => machine.id === phoneId);
  expect(before).toHaveLength(1);
  expect(before[0]?.capabilities?.find(({ name }) => name === "Screen")).toMatchObject({
    detail: "Not yet: plug this iPhone into Studio Mac",
  });
  const after = project(true).filter((machine) => machine.id === phoneId);
  expect(after).toHaveLength(1);
  expect(after[0]).toMatchObject({ kind: "phone", selfRunnerId: phoneRunnerId });
  expect(after[0]?.capabilities?.find(({ name }) => name === "Screen")).toMatchObject({
    id: "apps",
    detail: "Through Studio Mac, with a cable",
  });
  expect(after[0]?.apps?.map(({ definitionId }) => definitionId)).toEqual([
    "apple-calendar",
    "iphone-screen",
  ]);
});
