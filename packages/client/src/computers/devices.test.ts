import { mockIphoneScreenDevice } from "../mock/mock-screen-devices.js";
import { describe, expect, it } from "vitest";
import { createId, type AuthSessionSummary } from "@opensteer/core";
import { MachineSummarySchema, deviceAccess } from "@opensteer/protocol";
import { phoneScreenStatus } from "../integrations/phone-screen.js";
import {
  computerStatus,
  deviceAsleepDetail,
  deviceAsleepExplanation,
  deviceChoice,
  deviceMembership,
  devicesView,
  deviceStoppedLabel,
  deviceTemporaryDetail,
  deviceWords,
  isDeviceAsleep,
  isDeviceStopped,
  isTemporaryComputer,
  type DeviceMembershipInput,
} from "./index.js";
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
it("groups bound sessions without losing legacy sessions", () => {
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
});
it("lists no sign-in of a window that stayed behind when Opensteer switched computers", () => {
  const view = devicesView({
    machines: [machine("here", "computer")],
    sessions: [
      { ...session("before", null), leftBehind: true },
      session("now", null),
      { ...session("app before", "here"), leftBehind: true },
      session("app now", "here"),
    ],
    hereId: "here",
  });
  expect(view.alsoSignedIn.map((row) => row.session.id)).toEqual(["now"]);
  expect(view.devices[0]?.sessions.map((row) => row.id)).toEqual(["app now"]);
});
it("lists no Cloud Computer that Opensteer left, which rests until it is deleted", () => {
  const view = devicesView({
    machines: [machine("here", "computer"), { ...machine("left", "computer"), leftBehind: true }],
    sessions: [],
    hereId: "here",
  });
  expect(view.devices.map(({ machine: { id } }) => id)).toEqual(["here"]);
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
it("lists a screen Device that has no modules of its own", () => {
  const phone = mockIphoneScreenDevice();
  const canonical = { ...phone, ownership: "deployment" as const };
  expect(
    devicesView({ machines: [canonical], sessions: [], hereId: null }).devices.map(
      ({ machine }) => machine.id,
    ),
  ).toEqual([phone.id]);
});

it("reads the person's one choice for a device from its row", () => {
  const phone = mockIphoneScreenDevice();
  const access = phone.access!;
  expect(deviceChoice(phone)).toBe("allow");
  expect(deviceChoice({ access: { ...access, preset: "ask" } })).toBe("ask");
  // Off keeps what it goes back to when it is turned on again.
  const off = { ...access, preset: "ask" as const, policy: { ...access.policy, use: false } };
  expect(deviceChoice({ access: off })).toBe("none");
  expect(deviceChoice({ access: null })).toBeNull();
});

it("projects asleep devices with calm status and explanation in devicesView and computerStatus", () => {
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

it("says a Device whose person stopped agents on it is stopped, with the time, online or not", () => {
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
