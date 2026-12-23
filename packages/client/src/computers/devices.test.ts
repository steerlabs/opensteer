import { mockDeviceMachine } from "../mock/mock-device-machine.js";
import { deviceAccessCommand } from "../host/device-commands.js";
import { mockIphoneScreenDevice } from "../mock/mock-screen-devices.js";
import { describe, expect, it } from "vitest";
import { createId, type AuthSessionSummary } from "@opensteer/core";
import { MachineSummarySchema, deviceAccess } from "@opensteer/protocol";
import { withDeviceSwitch } from "./device-access-request.js";
import {
  deviceCapabilitiesView,
  deviceMembership,
  deviceSwitchOn,
  devicesView,
  type DeviceMembershipInput,
} from "./devices.js";
const base: DeviceMembershipInput = {
  applicable: true,
  hosting: false,
  authenticated: true,
  membership: null,
};
describe("device membership", () => {
  it("keeps removal ahead of session recovery and setup", () => {
    for (const state of ["removed", "leaving"] as const)
      expect(
        deviceMembership({
          ...base,
          authenticated: false,
          settingUp: true,
          membership: { state, runnerId: createId("runner"), generation: 2 },
        }),
      ).toEqual({ state: "removed" });
    expect(
      deviceMembership({
        ...base,
        authenticated: false,
        membership: { state: "active", runnerId: createId("runner"), generation: 2 },
      }),
    ).toEqual({ state: "sign-in-again" });
  });
  it("requires enrollment after a prepared attempt survives restart", () => {
    expect(
      deviceMembership({
        ...base,
        membership: { state: "active", runnerId: null, generation: 3, enrolled: false },
      }),
    ).toEqual({ state: "needs-setup" });
    expect(
      deviceMembership({
        ...base,
        membership: {
          state: "active",
          runnerId: createId("runner"),
          generation: 2,
          enrolled: false,
        },
      }),
    ).toEqual({ state: "finish-setup", reason: "This device didn’t finish joining" });
  });
  it("derives setup, blockers and applicability without storing state", () => {
    expect(deviceMembership(base)).toEqual({ state: "needs-setup" });
    expect(deviceMembership({ ...base, settingUp: true })).toEqual({ state: "setting-up" });
    expect(deviceMembership({ ...base, finishSetupReason: "Turn on Remote access" })).toEqual({
      state: "finish-setup",
      reason: "Turn on Remote access",
    });
    expect(
      deviceMembership({
        ...base,
        membership: { state: "active", runnerId: createId("runner"), generation: 1 },
      }),
    ).toEqual({ state: "ready" });
    expect(deviceMembership({ ...base, hosting: true })).toEqual({ state: "hosting" });
    expect(deviceMembership({ ...base, applicable: false })).toEqual({ state: "not-applicable" });
  });
});
const machine = (id: string, kind: "home" | "computer") =>
  MachineSummarySchema.parse({
    id,
    kind,
    name: id,
    ownership: kind === "home" ? "deployment" : "mine",
    allowedModules: ["agents"],
    modules: {},
    access: null,
    detail: null,
    enrollmentId: null,
    expiresAt: null,
    lastSeenAt: null,
    revocable: kind !== "home",
    status: "online",
  });
const session = (
  id: string,
  deviceId?: string | null,
  deviceLabel = "Chrome on Mac",
): AuthSessionSummary =>
  ({
    id,
    deviceId,
    current: false,
    deviceLabel,
    form: "computer",
    absoluteExpiresAt: "2026-11-12T12:00:00Z",
    createdAt: "2026-11-12T12:00:00Z",
    expiresAt: "2026-11-12T12:00:00Z",
    lastSeenAt: "2026-11-12T12:00:00Z",
  }) as AuthSessionSummary;
it("groups bound sessions without losing legacy sessions or plugin equipment", () => {
  const plugin = {
    pluginId: "lights",
    name: "Lamp",
    kind: "light" as const,
    computer: null,
    issue: null,
    setupThreadId: null,
  };
  const view = devicesView({
    machines: [machine("other", "computer"), machine("home", "home"), machine("here", "computer")],
    sessions: [
      session("a", "here"),
      session("b", "here"),
      session("web", null),
      session("legacy"),
      session("phone", null, "Opensteer for iPhone"),
      session("gone", "removed-device"),
    ],
    hereId: "here",
    otherDevices: [plugin],
  });
  // A session is never a device row: only machines are, and every session lands once.
  expect(view.devices.map((row) => row.label)).toEqual(["here", "home", "other"]);
  expect(view.devices[1]?.status).toBe("Runs your agents");
  expect(view.alsoSignedInCaption).toBe(
    "Signed in to Opensteer in a browser. Agents can’t use these.",
  );
  expect(view.devices[0]?.sessions.map((row) => row.id)).toEqual(["a", "b"]);
  expect(view.alsoSignedIn.map((row) => [row.session.id, row.status])).toEqual([
    ["web", "Signed in"],
    ["legacy", "Signed in"],
    ["phone", "Update to finish setup"],
    ["gone", "Signed in"],
  ]);
  expect(view.otherDevices).toEqual([plugin]);
});
it("reads legacy switches without widening files access", () => {
  expect(deviceAccess({ reach: "nobody" })).toEqual({
    use: true,
    browser: true,
    apps: true,
    files: false,
    commands: false,
    agents: true,
  });
  expect(
    deviceAccess({ reach: "owner", commands: true, browser: false, apps: false, agents: false }),
  ).toEqual({
    use: true,
    browser: false,
    apps: false,
    files: true,
    commands: true,
    agents: false,
  });
});
it("lets agents use nothing while the device's master switch is off", () => {
  expect(
    deviceAccess({ use: false, reach: "owner", commands: true, browser: true, apps: true }),
  ).toEqual({
    use: false,
    browser: false,
    apps: false,
    files: false,
    commands: false,
    agents: false,
  });
});
it("turns a switch off and on again without widening what was saved underneath", () => {
  const saved = {
    browser: true,
    apps: true,
    reach: "owner" as const,
    commands: false,
    forwarding: false,
    shares: [{ path: "/Users/person/Projects", mode: "read" as const }],
  };
  const off = withDeviceSwitch(saved, "files", false);
  expect(off).toEqual({
    reach: "nobody",
    commands: false,
    forwarding: false,
    shares: saved.shares,
  });
  expect(withDeviceSwitch(off, "files", true)).toEqual({
    reach: "owner",
    commands: false,
    forwarding: false,
    shares: saved.shares,
  });
  // The other optional switch stays out, so the Host keeps whatever it is now.
  expect(withDeviceSwitch(saved, "browser", false)).toEqual({
    reach: "owner",
    commands: false,
    forwarding: false,
    shares: saved.shares,
    browser: false,
  });
  expect(withDeviceSwitch(saved, "agents", false)).toEqual({
    reach: "owner",
    commands: false,
    forwarding: false,
    shares: saved.shares,
    agents: false,
  });
});

describe("device capabilities view", () => {
  const unreported = { checkedAt: null, detail: null, readiness: "unavailable" as const };
  const device = (input: {
    readonly allowedModules: readonly string[];
    readonly modules: readonly string[];
    readonly device: { readonly form: string; readonly platform: string; readonly app?: string };
    readonly status?: "online" | "offline";
    readonly use?: boolean;
  }) =>
    mockDeviceMachine(
      MachineSummarySchema.parse({
        ...machine("rnr_device", "computer"),
        access: {
          activeSessions: [],
          ownerReachAvailable: true,
          revision: 1,
          policy: {
            ...(input.use === undefined ? {} : { use: input.use }),
            apps: false,
            reach: "owner",
            commands: false,
            forwarding: true,
            shares: [],
          },
        },
        allowedModules: input.allowedModules,
        device: input.device,
        modules: Object.fromEntries(input.modules.map((name) => [name, unreported])),
        status: input.status ?? "online",
      }),
    );
  const mac = { form: "laptop", platform: "macos" };

  it("lists what the person allowed, with Revoke, and what agents still ask for", () => {
    const view = deviceCapabilitiesView(
      device({
        allowedModules: ["agents", "browser", "integrations", "shell"],
        modules: ["agents", "browser", "integrations", "shell"],
        device: mac,
      }),
    );
    expect(view.use).toEqual({ label: "Let agents use this Mac", on: true });
    expect(view.allowed.map(({ name, revoke }) => [name, revoke])).toEqual([
      ["Browser", { kind: "policy", capability: "browser" }],
      ["Files", { kind: "policy", capability: "files" }],
      ["Run tasks", { kind: "policy", capability: "agents" }],
    ]);
    expect(view.notYet).toBe("Not yet: Screen & apps, Run commands (agents ask first)");
    expect(view.protectedLine).toBeNull();
    expect(view.summary).toBe("Agents can use Browser, Files, Run tasks");
  });

  it("says agents can't use a device whose switch is off, keeping what was allowed", () => {
    const view = deviceCapabilitiesView(
      device({
        allowedModules: ["browser", "shell"],
        modules: ["browser", "shell"],
        device: mac,
        use: false,
      }),
    );
    expect(view.use).toEqual({ label: "Let agents use this Mac", on: false });
    expect(view.allowed.map(({ id }) => id)).toEqual(["browser", "files"]);
    expect(view.summary).toBe("Agents can't use this Mac");
  });

  it("has no entry for what a device does not report", () => {
    const phone = device({
      allowedModules: ["browser", "integrations"],
      modules: ["browser"],
      device: { form: "phone", platform: "android", app: "opensteer" },
    });
    expect(phone.capabilities?.map(({ id }) => id)).toEqual(["browser"]);
    expect(deviceCapabilitiesView(phone).use?.label).toBe("Let agents use this phone");
  });

  it("leaves a phone's Screen to its own section, set up or still to set up", () => {
    const iphone = device({
      allowedModules: ["browser", "integrations"],
      modules: ["browser"],
      device: { form: "phone", platform: "ios" },
    });
    const view = deviceCapabilitiesView({
      ...iphone,
      capabilities: [
        ...(iphone.capabilities ?? []),
        {
          id: "iphone-screen",
          name: "Screen",
          allowed: false,
          revocable: false,
          detail: "Not yet: plug this iPhone into Studio Mac",
          state: "unavailable",
          reason: { kind: "setup-required" },
        },
      ],
    });
    expect(view.setUp).toEqual([]);
    expect(view.allowed.map(({ id }) => id)).toEqual(["browser"]);
    expect(view.notYet ?? "").not.toContain("Screen");
  });

  it("renders a capability the client has never heard of by the name it arrives with", () => {
    const laptop = device({ allowedModules: ["browser"], modules: ["browser"], device: mac });
    const view = deviceCapabilitiesView({
      ...laptop,
      capabilities: [
        ...(laptop.capabilities ?? []),
        {
          id: "apple-calendar",
          name: "Calendar",
          allowed: true,
          level: "read",
          detail: "Write-only",
          revocable: true,
          approvalId: "icn_calendar",
          state: "ready",
          reason: null,
        },
        {
          id: "acme-sensor",
          name: "Acme sensor",
          allowed: false,
          revocable: false,
          state: "ready",
          reason: null,
        },
      ],
    });
    expect(view.allowed.at(-1)).toEqual({
      id: "apple-calendar",
      name: "Calendar",
      detail: "Read only · Write-only",
      revoke: { kind: "approval", approvalId: "icn_calendar" },
      protected: false,
    });
    expect(view.notYet).toBe("Not yet: Acme sensor (agents ask first)");
  });

  it("gives the main computer no switch, fixed rows, and its one protection line", () => {
    const home = mockDeviceMachine(
      MachineSummarySchema.parse({
        ...machine("rnr_home", "home"),
        allowedModules: ["agents", "browser", "integrations", "shell"],
        modules: {
          agents: unreported,
          browser: unreported,
          integrations: unreported,
          shell: unreported,
        },
        ownership: "deployment",
        revocable: false,
      }),
    );
    const view = deviceCapabilitiesView(home);
    expect(view.use).toBeNull();
    expect(view.allowed.find(({ id }) => id === "files")).toMatchObject({
      revoke: null,
      protected: true,
    });
    expect(view.protectedLine).toBe(
      "Files and Run commands on the computer your agents run on are only for agents with full access.",
    );
  });
});

it("uses Host Device capabilities even when a screen Device has no modules", () => {
  const phone = mockIphoneScreenDevice();
  const canonical = { ...phone, ownership: "deployment" as const };
  expect(
    devicesView({ machines: [canonical], sessions: [], hereId: null }).devices.map(
      ({ machine }) => machine.id,
    ),
  ).toEqual([phone.id]);
  // Its Screen has a section of its own on its page, and still counts in what agents can use.
  expect(deviceCapabilitiesView(phone)).toMatchObject({
    allowed: [],
    summary: "Agents can use Screen",
  });
  expect(deviceCapabilitiesView({ ...phone, capabilities: [] }).summary).toBe("Agents ask first");
});

it("takes the Apps switch from the policy and respects whether the device supports it", () => {
  const ready = mockIphoneScreenDevice();
  const off = mockIphoneScreenDevice("apps-off");
  expect(deviceSwitchOn({ ...ready, access: off.access }, "apps")).toBe(false);
  expect(deviceSwitchOn({ ...off, access: ready.access }, "apps")).toBe(true);
  expect(deviceSwitchOn({ ...ready, access: null }, "apps")).toBeNull();
  expect(deviceSwitchOn(ready, "browser")).toBe(false);
});

it("addresses self and attached screen access by their Device ids", () => {
  const phone = mockIphoneScreenDevice();
  const input = {
    deviceId: "rnr_11111111-1111-4111-8111-111111111111",
    expectedRevision: 1,
    policy: phone.access!.policy,
  };
  expect(deviceAccessCommand(input, "self")).toHaveProperty("deviceId", input.deviceId);
  expect(deviceAccessCommand({ ...input, deviceId: phone.id }, "screen")).toHaveProperty(
    "deviceId",
    phone.id,
  );
});

it("projects asleep devices with calm status and explanation in devicesView and computerStatus", async () => {
  const { computerStatus, deviceAsleepDetail, deviceAsleepExplanation, isDeviceAsleep } =
    await import("./index.js");
  const { phoneScreenStatus } = await import("../integrations/phone-screen.js");
  const now = new Date("2026-04-12T10:35:00.000Z");
  const asleepSince = "2026-04-12T10:15:00.000Z";
  const sleeping = MachineSummarySchema.parse({
    ...machine("rnr_mac", "computer"),
    asleepSince,
    lastSeenAt: asleepSince,
    name: "Studio iMac",
    status: "offline",
  });
  expect(isDeviceAsleep(sleeping)).toBe(true);
  expect(deviceAsleepDetail(sleeping)).toBe(deviceAsleepExplanation);
  expect(computerStatus(sleeping, now)).toEqual({
    label: "Asleep · seen 20m",
    tone: "waiting",
  });

  const view = devicesView({ machines: [sleeping], sessions: [], hereId: null });
  expect(view.devices[0]).toMatchObject({
    asleep: true,
    asleepDetail: deviceAsleepExplanation,
    label: "Studio iMac",
  });
  expect(view.devices[0]?.status).toMatch(/^Asleep/u);

  // A Cloud Computer sleeps too, and its Home wakes it for work.
  expect(deviceAsleepDetail({ ...sleeping, device: { form: "server", platform: "linux" } })).toBe(
    "A task or an agent’s SSH connection wakes it.",
  );

  // Online device ignores stale asleepSince.
  const awake = { ...sleeping, status: "online" as const };
  expect(isDeviceAsleep(awake)).toBe(false);
  expect(deviceAsleepDetail(awake)).toBeNull();

  // iPhone driven by a sleeping Mac reports the Mac as asleep.
  const phone = mockIphoneScreenDevice();
  const sleepingPhone: typeof phone = {
    ...phone,
    phoneDisplay: {
      ...phone.phoneDisplay!,
      control: { reason: { kind: "driver-asleep" }, state: "unavailable" },
    },
  };
  expect(phoneScreenStatus(sleepingPhone)).toEqual({
    fix: "Screen control comes back when Alex’s MacBook Pro wakes.",
    label: "Asleep on Alex’s MacBook Pro",
    needsSetup: false,
    tone: "waiting",
  });
});

it("says a Device whose person stopped agents on it is stopped, with the time, online or not", async () => {
  const { computerStatus, deviceStoppedLabel, isDeviceStopped } = await import("./index.js");
  const now = new Date("2026-11-20T11:00:00");
  const agentsStoppedSince = new Date("2026-11-20T10:42:00").toISOString();
  const time = new Date(agentsStoppedSince).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
  for (const status of ["online", "offline"] as const) {
    const stopped = MachineSummarySchema.parse({
      ...machine("rnr_mac", "computer"),
      agentsStoppedSince,
      name: "Studio iMac",
      status,
    });
    expect(isDeviceStopped(stopped)).toBe(true);
    expect(deviceStoppedLabel(stopped, now, "en-US")).toBe(
      `Stopped on Studio iMac · since ${time}`,
    );
    expect(computerStatus(stopped, now)).toEqual({
      label: deviceStoppedLabel(stopped, now),
      tone: "waiting",
    });
    expect(
      devicesView({ machines: [stopped], sessions: [], hereId: null }).devices[0]?.status,
    ).toBe(deviceStoppedLabel(stopped));
  }
  const running = MachineSummarySchema.parse({
    ...machine("rnr_mac", "computer"),
    status: "online",
  });
  expect(isDeviceStopped(running)).toBe(false);
  expect(computerStatus(running, now).label).toBe("Awake");
});

it("marks temporary computers in devicesView with their one-sentence explanation and never hides them", async () => {
  const { deviceTemporaryDetail, deviceWords, isTemporaryComputer } = await import("./index.js");
  const temporary = MachineSummarySchema.parse({
    ...machine("rnr_temp", "computer"),
    lifecycle: "temporary",
    name: "Cloud worker",
    status: "online",
  });
  const permanent = MachineSummarySchema.parse({
    ...machine("rnr_perm", "computer"),
    name: "Studio Mac",
    status: "online",
  });

  expect(isTemporaryComputer(temporary)).toBe(true);
  expect(deviceTemporaryDetail(temporary)).toBe(deviceWords("devices.temporary.explain"));
  expect(isTemporaryComputer(permanent)).toBe(false);
  expect(deviceTemporaryDetail(permanent)).toBeNull();

  const view = devicesView({ machines: [permanent, temporary], sessions: [], hereId: null });
  expect(
    view.devices.map(({ label, temporary: isTemp, temporaryDetail }) => ({
      label,
      temporary: isTemp,
      temporaryDetail,
    })),
  ).toEqual([
    { label: "Studio Mac", temporary: false, temporaryDetail: null },
    {
      label: "Cloud worker",
      temporary: true,
      temporaryDetail: deviceWords("devices.temporary.explain"),
    },
  ]);
});
