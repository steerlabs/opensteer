import { CloudComputerIdSchema, type CloudComputerView } from "@opensteer/control-plane-protocol";
import { DeploymentIdSchema } from "@opensteer/core";
import {
  MachineSummarySchema,
  workspaceReturnLabel,
  type MachineSummary,
} from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import type { ClientIssue } from "../feedback/client-issue.js";
import { mockDeviceMachine } from "../mock/mock-device-machine.js";
import { mockPhone, mockUnifiedPhones } from "../mock/mock-phones.js";
import { mockIphoneScreenDevice } from "../mock/mock-screen-devices.js";
import { cloudSuggestionQuietMs } from "./cloud-computer.js";
import { computerStatus } from "./computers.js";
import { devicesCopy, deviceWords, homeKeptWords, type DevicesCopyId } from "./devices-copy.js";
import {
  agentsRunOn,
  asleepToolFailure,
  cloudSuggestionDismissed,
  cloudSuggestionShown,
  cloudSuggestionVisible,
  computerVersionLine,
  deviceScreenRow,
  devicesScreen,
  cloudComputerDeployments,
  cloudComputerEntryDetail,
  homeKind,
  parseCloudSuggestionMemory,
  serverHomeFacts,
  type HomeKindFact,
} from "./devices-screen.js";

const now = new Date("2026-11-20T12:00:00.000Z");
const deploymentId = DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000001");

function machine(id: string, patch: Partial<MachineSummary> = {}): MachineSummary {
  return mockDeviceMachine(
    MachineSummarySchema.parse({
      id,
      kind: "computer",
      name: id,
      ownership: "mine",
      allowedModules: ["browser", "shell"],
      modules: { browser: { checkedAt: null, detail: null, readiness: "ready" } },
      access: null,
      detail: null,
      enrollmentId: null,
      expiresAt: null,
      lastSeenAt: "2026-11-20T11:00:00.000Z",
      revocable: true,
      status: "online",
      ...patch,
    }),
  );
}
const home = machine("Studio Mac", {
  kind: "home",
  ownership: "deployment",
  allowedModules: ["agents", "browser", "shell"],
  revocable: false,
});
const cloudView = (patch: Partial<CloudComputerView> = {}): CloudComputerView =>
  ({
    id: CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-000000000002"),
    egress: "assigned",
    status: "ready",
    address: "https://k7q2.home.opensteer.com",
    deploymentId,
    ...patch,
  }) as CloudComputerView;
const kindOf = (input: Partial<Parameters<typeof homeKind>[0]>): HomeKindFact =>
  homeKind({ exposure: "loopback", deploymentId, hostedHere: false, account: null, ...input });

describe("what kind of Home this is", () => {
  it("is this Mac, or a Mac elsewhere, for a loopback Home", () => {
    expect(kindOf({ hostedHere: true })).toEqual({
      kind: "this-mac",
      from: "this-device",
    });
    expect(kindOf({})).toEqual({ kind: "mac", from: "exposure" });
  });

  it("is a server for a networked Home the Account doesn't list", () => {
    expect(kindOf({ exposure: "networked" })).toEqual({
      kind: "server",
      from: "exposure",
    });
    expect(
      kindOf({
        exposure: "networked",
        account: { computers: [cloudView({ deploymentId: undefined })] },
      }),
    ).toMatchObject({ kind: "server" });
  });

  it("is a Cloud Computer when the Account's view for this deployment says so", () => {
    expect(kindOf({ exposure: "networked", account: { computers: [cloudView()] } })).toEqual({
      kind: "cloud",
      from: "account",
    });
  });

  it("takes the Home's own word for its kind, before guessing from its exposure", () => {
    expect(kindOf({ exposure: "networked", homeKind: "cloud-computer" })).toEqual({
      kind: "cloud",
      from: "home",
    });
    expect(kindOf({ exposure: "networked", homeKind: "server" })).toMatchObject({
      kind: "server",
      from: "home",
    });
    expect(kindOf({ homeKind: "mac" })).toMatchObject({ kind: "mac", from: "home" });
    expect(kindOf({ homeKind: "mac", hostedHere: true })).toMatchObject({
      kind: "this-mac",
      from: "home",
    });
  });
});

describe("the Devices screen", () => {
  const screen = (
    fact: HomeKindFact,
    machines = [home],
    extra: Partial<Parameters<typeof devicesScreen>[0]> = {},
  ) =>
    devicesScreen({
      machines,
      sessions: [],
      hereId: null,
      home: fact,
      deploymentName: "Opensteer",
      now,
      ...extra,
    });

  it("says where Opensteer runs and what kind of main computer it is", () => {
    const thisMac = screen({ kind: "this-mac", from: "this-device" });
    expect(thisMac.lead).toBe(
      "Opensteer runs on Studio Mac. Agents reach your other devices through it.",
    );
    expect(thisMac.main).toMatchObject({
      title: "Studio Mac",
      detail: "This computer · Awake",
      symbol: "laptop",
    });
    expect(screen({ kind: "mac", from: "exposure" }).main.detail).toBe("Awake");
    expect(screen({ kind: "server", from: "exposure" }).main).toMatchObject({
      detail: "On",
      symbol: "server",
    });
    const cloud = screen({ kind: "cloud", from: "account" });
    expect(cloud.main).toMatchObject({
      title: "Cloud Computer",
      detail: "On",
      symbol: "cloud",
    });
    expect(cloud.lead).toContain("runs on your Cloud Computer.");
  });

  it("uses the real status on the main computer card when it is asleep, offline, or stopped", () => {
    const asleepHome = machine("Studio Mac", {
      kind: "home",
      ownership: "deployment",
      status: "offline",
      asleepSince: "2026-11-20T10:00:00.000Z",
      lastSeenAt: "2026-11-20T10:00:00.000Z",
    });
    expect(screen({ kind: "mac", from: "exposure" }, [asleepHome]).main.detail).toBe(
      "Asleep · seen 2h",
    );
    const offlineHome = machine("Studio Mac", {
      kind: "home",
      ownership: "deployment",
      status: "offline",
      lastSeenAt: null,
    });
    // A server never sleeps: it isn't responding. A Mac that doesn't answer is asleep.
    expect(screen({ kind: "server", from: "exposure" }, [offlineHome]).main).toMatchObject({
      detail: "Not responding",
      tone: "offline",
    });
    expect(screen({ kind: "mac", from: "exposure" }, [offlineHome]).main.detail).toBe("Asleep");
    const stoppedHome = machine("Studio Mac", {
      kind: "home",
      ownership: "deployment",
      status: "online",
      agentsStoppedSince: "2026-11-20T11:30:00.000Z",
    });
    expect(screen({ kind: "this-mac", from: "this-device" }, [stoppedHome]).main.detail).toMatch(
      /^Stopped on Studio Mac · since /u,
    );
    const signInHome = machine("Studio Mac", {
      kind: "home",
      ownership: "deployment",
      status: "offline",
      signInRequired: true,
    });
    expect(screen({ kind: "mac", from: "exposure" }, [signInHome]).main).toMatchObject({
      detail: "Needs to sign in again",
      tone: "attention",
    });
  });

  it("names the main computer in its summary as its row under Computers names it", () => {
    const mac = screen({ kind: "mac", from: "exposure" });
    expect(mac.main).toMatchObject({ name: "Studio Mac", summary: "Awake", tone: "online" });
    expect(mac.computers.find((row) => row.main)?.title).toBe(mac.main.name);

    // A Cloud Computer's machine keeps its own name; the line says what kind of computer it is.
    const cloudHome = machine("k7q2", { kind: "home", ownership: "deployment" });
    const cloud = screen({ kind: "cloud", from: "account" }, [cloudHome]);
    expect(cloud.main.name).toBe("k7q2");
    expect(cloud.computers.find((row) => row.main)?.title).toBe("k7q2");
    expect(cloud.main.summary).toBe("Cloud Computer · On");

    // When the name already says Cloud Computer, the line doesn't say it again.
    const named = machine("Opensteer Cloud Computer", { kind: "home", ownership: "deployment" });
    expect(screen({ kind: "cloud", from: "account" }, [named]).main).toMatchObject({
      name: "Opensteer Cloud Computer",
      summary: "On",
    });

    // Before the Home lists its machine, the summary falls back to the card's title.
    expect(screen({ kind: "cloud", from: "account" }, []).main).toMatchObject({
      name: "Cloud Computer",
      summary: "On",
    });
  });

  it("shows a sleeping Ubuntu on its main card, computer row and Settings footer", () => {
    const cloud = kindOf({ homeKind: "cloud-computer" });
    const machines = [{ ...home, status: "offline" as const, lastSeenAt: null }];
    const environments = [
      { kind: "main", connected: false, can: { executeTasks: true, wakeWorkspace: true } },
    ] as const;
    const view = screen(cloud, machines, { environments });
    const footer = agentsRunOn({
      machines,
      home: cloud,
      hostedHere: false,
      hereId: null,
      environments,
      now,
    });
    expect(view.main).toMatchObject({ summary: "Cloud Computer · Asleep", tone: "asleep" });
    for (const row of [view.computers[0], footer])
      expect(row).toMatchObject({ status: "Asleep", tone: "asleep" });
  });

  it("explains a confirmed traffic rest from Home without Account settings, only while offline", () => {
    const cloud = kindOf({ homeKind: "cloud-computer" });
    const main = {
      kind: "main",
      connected: false,
      managedWorkspace: true,
      can: { executeTasks: true, wakeWorkspace: true },
      trafficRestUntil: "2026-11-21T00:00:00Z",
    } as const;
    const machines = [{ ...home, status: "offline" as const, asleepSince: home.lastSeenAt }];
    const view = screen(cloud, machines, { environments: [main] });
    expect(view.main.detail).toMatch(/traffic.*2026-11-21 00:00 UTC/iu);
    expect(view.computers[0]?.status).toBe(view.main.detail);
    expect(screen(cloud, [home], { environments: [main] }).main.detail).toBe("On");
    for (const trafficRestUntil of [now.toISOString(), "tomorrow"])
      expect(
        screen(cloud, machines, { environments: [{ ...main, trafficRestUntil }] }).main.tone,
      ).toBe("asleep");
  });

  it("uses the main workspace's return notice while it starts or wakes", () => {
    const cloud = kindOf({ homeKind: "cloud-computer" });
    const machines = [{ ...home, status: "offline" as const, asleepSince: home.lastSeenAt }];
    const can = { executeTasks: true, wakeWorkspace: true } as const;
    const main = { kind: "main", connected: false, can } as const;
    for (const reason of ["starting", "waking"] as const) {
      const workspaceReturn = {
        reason,
        expectedAt: "2026-11-20T12:02:00.000Z",
        expiresAt: "2026-11-20T12:05:00.000Z",
      };
      const label = workspaceReturnLabel(workspaceReturn);
      const environments = [{ ...main, workspaceReturn }];
      const view = screen(cloud, machines, { environments });
      expect(view.main).toMatchObject({ detail: label, tone: "waiting" });
      const footer = agentsRunOn({
        machines,
        home: cloud,
        hostedHere: false,
        hereId: null,
        environments,
        now,
      });
      for (const row of [view.computers[0], footer])
        expect(row).toMatchObject({ status: label, tone: "waiting" });
      expect(
        screen(cloud, machines, {
          environments: [{ ...main, workspaceReturn: { ...workspaceReturn, quiet: true } }],
        }).main.detail,
      ).toBe("Connecting…");
      expect(screen(cloud, [home], { environments }).main.detail).toBe("On");
    }
  });

  it.each([
    ["preparing", "Setting up"],
    ["waiting-for-opensteer", "Waiting for Opensteer"],
  ] as const)("marks %s as waiting while the device is offline", (status, detail) => {
    const computer = cloudView({ personalLinux: true, status });
    const cloud = kindOf({ account: { computers: [computer] } });
    expect(screen(cloud, [{ ...home, status: "offline" }]).main).toMatchObject({
      detail,
      tone: "waiting",
    });
  });

  it("distinguishes the Account's sleeping computer from one stopped by hand or expected awake", () => {
    const linux = { revision: 1, alwaysOn: false, keys: [], activeWorkers: 0, workerLimit: 0 };
    const machines = [{ ...home, status: "offline" as const, lastSeenAt: null }];
    const wake = {
      kind: "main",
      connected: false,
      can: { executeTasks: true, wakeWorkspace: true },
    } as const;
    const manualWake = { ...wake, can: { ...wake.can, executeTasks: false } };
    const running = { ...linux, state: "running", device: "offline" } as const;
    for (const [workspace, environments, status, tone] of [
      [{ ...linux, state: "stopped", autoWake: true }, [], "Asleep", "asleep"],
      [
        {
          ...linux,
          state: "stopped",
          autoWake: true,
          trafficToday: { gb: 30.4, limitGb: 30, until: "2027-01-08T00:00:00Z", rest: "person" },
        },
        [wake],
        expect.stringMatching(/traffic.*2027-01-08 00:00 UTC/iu),
        "waiting",
      ],
      [
        {
          ...linux,
          state: "stopped",
          autoWake: true,
          trafficToday: { gb: 30.4, limitGb: 30, until: now.toISOString(), rest: "person" },
        },
        [wake],
        "Asleep",
        "asleep",
      ],
      [{ ...linux, state: "stopped" }, [wake], "Stopped", "offline"],
      [{ ...linux, state: "starting" }, [wake], "Starting your Cloud Computer", "waiting"],
      [running, [manualWake], "Not responding", "offline"],
      [running, [wake], "Asleep", "asleep"],
    ] as const) {
      const computer = cloudView({ personalLinux: true, workspace: { ...workspace, keys: [] } });
      const cloud = kindOf({ account: { computers: [computer] } });
      const view = screen(cloud, machines, { environments });
      expect(view.main).toMatchObject({ detail: status, tone });
      const footer = agentsRunOn({
        machines,
        home: cloud,
        hostedHere: false,
        hereId: null,
        environments,
        now,
      });
      for (const row of [view.computers[0], footer]) expect(row).toMatchObject({ status, tone });
    }
    const cloud = kindOf({ homeKind: "cloud-computer" });
    const outage = { detail: "Not responding", tone: "offline" };
    // A manual wake offer also exists after an unexpected disconnection.
    expect(screen(cloud, machines, { environments: [manualWake] }).main).toMatchObject(outage);
    expect(
      screen(cloud, [{ ...machines[0]!, asleepSince: now.toISOString() }], {
        environments: [manualWake],
      }).main.tone,
    ).toBe("asleep");
    expect(
      screen(cloud, machines, { environments: [{ ...wake, kind: "local" }] }).main,
    ).toMatchObject(outage);
    expect(
      screen(cloud, machines, { environments: [{ ...wake, connected: true }] }).main,
    ).toMatchObject(outage);
    expect(
      screen(cloud, machines, {
        environments: [wake],
        notice: { code: "connection", reason: "unreachable", target: "computer" },
      }).main,
    ).toMatchObject(outage);
    expect(screen(kindOf({}), machines, { environments: [wake] }).main).toMatchObject({
      detail: "Asleep",
      tone: "offline",
    });
  });

  it("gives the main computer's summary the dot its status calls for", () => {
    const asleepHome = machine("Studio Mac", {
      kind: "home",
      ownership: "deployment",
      status: "offline",
      asleepSince: "2026-11-20T10:00:00.000Z",
      lastSeenAt: "2026-11-20T10:00:00.000Z",
    });
    expect(screen({ kind: "mac", from: "exposure" }, [asleepHome]).main).toMatchObject({
      summary: "Asleep · seen 2h",
      tone: "asleep",
    });
    const offlineHome = machine("Studio Mac", {
      kind: "home",
      ownership: "deployment",
      status: "offline",
      lastSeenAt: null,
    });
    expect(screen({ kind: "server", from: "exposure" }, [offlineHome]).main.tone).toBe("offline");
    const stale = machine("Studio Mac", {
      kind: "home",
      ownership: "deployment",
      status: "needs-update",
    });
    expect(screen({ kind: "mac", from: "exposure" }, [stale]).main.tone).toBe("attention");
  });

  it("groups Computers (with Main first) and Phones, including server, unknown, phone, agent-phone and phoneDisplay", () => {
    const iPhone = machine("Alex’s iPhone", { kind: "phone" });
    const agentPhone = machine("Spare Pixel", { kind: "agent-phone" });
    const screenPhone = mockIphoneScreenDevice("ready");
    const linuxBox = machine("Build box", { kind: "server" });
    const mysteryBox = machine("Mystery box", { kind: "unknown" });
    const secondMac = machine("MacBook Air", { kind: "computer" });
    const service: MachineSummary = {
      ...machine("Relay", {
        kind: "computer",
        ownership: "deployment",
        allowedModules: ["browser"],
      }),
      capabilities: undefined,
    };
    const view = screen(
      { kind: "mac", from: "exposure" },
      [linuxBox, secondMac, mysteryBox, home, iPhone, agentPhone, screenPhone, service],
      { hereId: secondMac.id },
    );
    expect(
      view.computers.map(({ title, main, thisDevice }) => ({ title, main, thisDevice })),
    ).toEqual([
      { title: "Studio Mac", main: true, thisDevice: false },
      { title: "MacBook Air", main: false, thisDevice: true },
      { title: "Build box", main: false, thisDevice: false },
      { title: "Mystery box", main: false, thisDevice: false },
    ]);
    expect(view.phones.map(({ title, main, thisDevice }) => ({ title, main, thisDevice }))).toEqual(
      [
        { title: "Alex’s iPhone", main: false, thisDevice: false },
        { title: "Spare Pixel", main: false, thisDevice: false },
        { title: "Work iPhone", main: false, thisDevice: false },
      ],
    );
  });

  it("says of no computer how it is before its Home knows", () => {
    const off = { status: "offline", asleepSince: "2026-12-26T04:00:00.000Z" } as const;
    const mini = machine("Mac mini", { ...off, kind: "home", unconfirmed: true });
    const air = machine("MacBook Air", { ...off, unconfirmed: true });
    const screen = (machines: readonly MachineSummary[]) =>
      devicesScreen({
        machines,
        sessions: [],
        hereId: air.id,
        home: { kind: "mac" } as never,
        deploymentName: "Studio",
      });
    for (const { status, tone } of screen([mini, air]).computers)
      expect({ status, tone }).toEqual({ status: "Connecting…", tone: "waiting" });
    expect(computerStatus(air)).toEqual({ label: "Connecting…", tone: "waiting" });
    // Half a minute later it does.
    const { unconfirmed: _, ...known } = air;
    expect(screen([mini, known]).computers[1]?.status).toMatch(/^Asleep/u);
  });

  it("orders This device first in Phones, and Main then This device in Computers", () => {
    const phoneA = machine("Phone A", { kind: "phone" });
    const phoneHere = machine("Phone B", { kind: "phone" });
    const phoneC = machine("Phone C", { kind: "phone" });
    const view = screen({ kind: "mac", from: "exposure" }, [home, phoneA, phoneHere, phoneC], {
      hereId: phoneHere.id,
    });
    expect(view.phones.map(({ title, thisDevice }) => [title, thisDevice])).toEqual([
      ["Phone B", true],
      ["Phone A", false],
      ["Phone C", false],
    ]);
  });

  it("renders the main card from deploymentName with no Main row when no home machine is listed", () => {
    const other = machine("MacBook Air", { kind: "computer" });
    const view = screen({ kind: "mac", from: "exposure" }, [other], {
      deploymentName: "Alex’s Studio",
    });
    expect(view.main).toMatchObject({
      machineId: null,
      title: "Alex’s Studio",
      detail: "Awake",
      symbol: "laptop",
    });
    expect(view.computers.map(({ title, main }) => [title, main])).toEqual([
      ["MacBook Air", false],
    ]);
    expect(view.phones).toEqual([]);
  });

  it("keeps cut words out of devicesCopy and every produced screen row", () => {
    const cutWords = /\bHome\b|Server|Agent Phone|\bpair|remote access|\blink\b/i;
    const copyViolations: string[] = [];
    for (const [id, value] of Object.entries(devicesCopy) as [DevicesCopyId, string][]) {
      // Strip `{placeholder}` tokens so only user-visible words are scanned.
      if (cutWords.test(value.replace(/\{\w+\}/gu, ""))) copyViolations.push(`${id}: ${value}`);
    }
    expect(copyViolations).toEqual([]);

    const view = screen(
      { kind: "server", from: "exposure" },
      [
        home,
        machine("Build box", { kind: "server" }),
        machine("Spare Pixel", { kind: "agent-phone" }),
        machine("Alex’s iPhone", { kind: "phone" }),
      ],
      { hereId: home.id },
    );
    const produced = [
      view.title,
      view.lead,
      view.main.title,
      view.main.detail,
      view.alsoSignedInCaption,
      ...view.computers.flatMap((row) => [row.title, row.detail]),
      ...view.phones.flatMap((row) => [row.title, row.detail]),
    ];
    for (const text of produced) expect(text).not.toMatch(cutWords);
  });
});

describe("a Device's row", () => {
  const row = (target: MachineSummary) => deviceScreenRow(target, { thisDevice: false, now });

  it("is awake, then the person's one choice for it", () => {
    const access = (preset: "allow" | "ask", use = true): MachineSummary["access"] => ({
      activeSessions: [],
      preset,
      ownerReachAvailable: true,
      revision: 1,
      policy: { use, reach: "owner", commands: true, forwarding: true, shares: [] },
    });
    expect(row(machine("MacBook Air", { access: access("allow") }))).toMatchObject({
      detail: "Awake · Full access",
      tone: "online",
    });
    expect(row(machine("MacBook Air", { access: access("ask") })).detail).toBe("Awake · Ask first");
    expect(row(machine("MacBook Air", { access: access("ask", false) })).detail).toBe(
      "Awake · No access",
    );
    expect(
      row(
        machine("MacBook Air", {
          status: "offline",
          access: access("ask", false),
        }),
      ).detail,
    ).toContain("No access");
    // Where this person may not see the choice, it says only that it is awake.
    expect(
      row({ ...machine("MacBook Air", { access: null }), capabilities: undefined }).detail,
    ).toBe("Awake");
  });

  it("is asleep, with when it was seen", () => {
    expect(
      row(machine("MacBook Air", { status: "offline", asleepSince: "2026-11-20T10:00:00.000Z" })),
    ).toMatchObject({
      detail: expect.stringMatching(/^Asleep · seen /u),
      tone: "asleep",
    });
    expect(
      row(
        machine("MacBook Air", {
          status: "offline",
          asleepSince: "2026-11-20T10:00:00.000Z",
          lastSeenAt: null,
        }),
      ).detail,
    ).toMatch(/^Asleep · seen /u);
  });

  it("is a computer that doesn't answer: asleep, with when it was seen if known", () => {
    expect(row(machine("MacBook Air", { status: "offline" }))).toMatchObject({
      detail: expect.stringMatching(/^Asleep · seen /u),
      tone: "offline",
    });
    expect(row(machine("MacBook Air", { status: "offline", lastSeenAt: null })).detail).toBe(
      "Asleep",
    );
  });

  it("asks for an update by name", () => {
    expect(row(machine("MacBook Air", { status: "needs-update" }))).toEqual(
      expect.objectContaining({ detail: "Update Opensteer on MacBook Air", tone: "attention" }),
    );
  });

  it("names the Mac an iPhone's screen goes through", () => {
    const phone = mockIphoneScreenDevice("ready");
    expect(row(phone).status).toBe(
      `iPhone Screen · through ${phone.phoneDisplay?.setup.location === "driver-mac" ? phone.phoneDisplay.setup.driverRunnerName : ""}`,
    );
    expect(row(mockIphoneScreenDevice("driver-offline")).tone).toBe("offline");
    // Its screen asks first whatever the phone's choice, so the row never says Full access.
    expect(phone.access?.preset).toBe("allow");
    expect(row(phone)).toMatchObject({ choice: null, detail: row(phone).status });
  });

  it("reads a phone with the app as the phone", () => {
    const [pixel, galaxy, lab, alex] = mockUnifiedPhones.map((phone) => row(mockPhone(phone)));
    for (const phone of [pixel, alex])
      expect(phone).toMatchObject({
        detail: "Awake · Full access",
        status: "Awake",
        choice: "Full access",
        tone: "online",
      });
    expect(galaxy?.choice).toBe("Full access");
    // A phone of only its screen is as its screen is.
    expect(lab).toMatchObject({ tone: "online" });
  });

  it("keeps the Mac's own words when agents were stopped on it", () => {
    expect(
      row(machine("MacBook Air", { agentsStoppedSince: "2026-11-20T11:30:00.000Z" })).detail,
    ).toMatch(/^Stopped on MacBook Air · since /u);
  });

  it("shares its status words with computerStatus", () => {
    const asleep = machine("MacBook Air", {
      status: "offline",
      asleepSince: "2026-11-20T10:00:00.000Z",
    });
    expect(computerStatus(asleep, now).label).toBe(row(asleep).detail);
    expect(computerStatus(machine("x", { status: "offline", lastSeenAt: null }), now).label).toBe(
      deviceWords("devices.status.asleepNow"),
    );
  });
});

describe("the asleep moment", () => {
  const day = 86_400_000;
  const at = now.getTime();

  it("appears only for a Mac Home: never a Cloud Computer or a server", () => {
    for (const kind of ["mac", "this-mac"] as const)
      expect(
        cloudSuggestionVisible({ homeKind: kind, memory: null, moment: "gate:1", now: at }),
      ).toBe(true);
    for (const kind of ["cloud", "server", null] as const)
      expect(
        cloudSuggestionVisible({ homeKind: kind, memory: null, moment: "gate:1", now: at }),
      ).toBe(false);
  });

  it("shows at most once in 14 days, staying with the moment it first showed in", () => {
    const shown = cloudSuggestionShown(null, "gate:1", at);
    expect(cloudSuggestionShown(shown, "gate:1", at + day)).toBe(shown);
    expect(
      cloudSuggestionVisible({ homeKind: "mac", memory: shown, moment: "gate:1", now: at + day }),
    ).toBe(true);
    expect(
      cloudSuggestionVisible({
        homeKind: "mac",
        memory: shown,
        moment: "tool:7",
        now: at + 13 * day,
      }),
    ).toBe(false);
    expect(
      cloudSuggestionVisible({
        homeKind: "mac",
        memory: shown,
        moment: "tool:7",
        now: at + cloudSuggestionQuietMs,
      }),
    ).toBe(true);
  });

  it("goes with Not now, and stays quiet for 14 days after", () => {
    const dismissed = cloudSuggestionDismissed("gate:1", at);
    expect(
      cloudSuggestionVisible({
        homeKind: "mac",
        memory: dismissed,
        moment: "gate:1",
        now: at + 20 * day,
      }),
    ).toBe(false);
    expect(
      cloudSuggestionVisible({
        homeKind: "mac",
        memory: dismissed,
        moment: "gate:2",
        now: at + 13 * day,
      }),
    ).toBe(false);
    expect(
      cloudSuggestionVisible({
        homeKind: "mac",
        memory: dismissed,
        moment: "gate:2",
        now: at + 14 * day,
      }),
    ).toBe(true);
  });

  it("reads back only what it stored", () => {
    const memory = cloudSuggestionShown(null, "gate:1", at);
    expect(parseCloudSuggestionMemory(JSON.stringify(memory))).toEqual(memory);
    for (const text of [
      null,
      "",
      "{",
      "[]",
      JSON.stringify({ shownAt: "x", moment: "m", dismissed: false }),
    ])
      expect(parseCloudSuggestionMemory(text)).toBeNull();
  });

  it("reads the Home's computer_asleep code from a failed call, naming the Device it asked for", () => {
    const failed = (code: string, args: unknown = { computerId: "rnr_air" }) => ({
      state: "failed",
      arguments: args,
      output: {
        text: JSON.stringify({ error: { code, message: "MacBook Air is asleep.", next: null } }),
      },
    });
    const machines = [{ id: "rnr_air", name: "MacBook Air" }];
    expect(asleepToolFailure(failed("computer_asleep"), machines)).toEqual({
      device: "MacBook Air",
      line: "Couldn’t reach MacBook Air: asleep",
    });
    expect(asleepToolFailure(failed("computer_asleep", {}), machines)?.line).toBe(
      "Couldn’t reach a device: asleep",
    );
    // The Home named the Device in its refusal: that name, even when the call named none.
    const named = {
      state: "failed",
      arguments: {},
      output: {
        text: JSON.stringify({
          error: {
            code: "computer_asleep",
            message: "Device is asleep.",
            next: null,
            device: { id: "rnr_mini", name: "Studio Mac mini" },
          },
        }),
      },
    };
    expect(asleepToolFailure(named, machines)).toEqual({
      device: "Studio Mac mini",
      line: "Couldn’t reach Studio Mac mini: asleep",
    });
    expect(asleepToolFailure(failed("computer_offline"), machines)).toBeNull();
    expect(asleepToolFailure({ ...failed("computer_asleep"), state: "done" }, machines)).toBeNull();
    expect(
      asleepToolFailure({ state: "failed", arguments: {}, output: { text: "asleep" } }, machines),
    ).toBeNull();
  });
});

describe("a computer's Opensteer version", () => {
  it("shows the build on the main computer and its followers", () => {
    expect(computerVersionLine({ ...home, runtimeVersion: "1.2.3" })).toBe("Version 1.2.3");
    expect(computerVersionLine(machine("Air", { runtimeVersion: "1.2.4-insider" }))).toBe(
      "Version 1.2.4-insider",
    );
  });

  it("omits missing and placeholder builds, including in server facts", () => {
    for (const runtimeVersion of [null, "0.0.0"]) {
      expect(computerVersionLine(machine("Air", { runtimeVersion }))).toBeNull();
      expect(
        serverHomeFacts({
          publicOrigin: null,
          homeMachine: { runtimeVersion },
        }).version,
      ).toBeNull();
    }
  });

  it("keeps phone builds out of computer facts", () => {
    for (const kind of ["phone", "agent-phone"] as const)
      expect(computerVersionLine(machine("Phone", { kind, runtimeVersion: "1.2.3" }))).toBeNull();
  });
});

describe("a server Home's page", () => {
  it("shows its address, version and owner when known, and nothing it doesn't know", () => {
    expect(
      serverHomeFacts({
        publicOrigin: "https://opensteer.example.com",
        homeMachine: { runtimeVersion: "1.42.0" },
        role: "owner",
      }),
    ).toEqual({
      address: { label: "Address", value: "https://opensteer.example.com" },
      version: { label: "Version", value: "1.42.0" },
      owner: "Signed in as owner",
    });
    expect(
      serverHomeFacts({
        publicOrigin: null,
        homeMachine: { runtimeVersion: null },
      }),
    ).toEqual({
      address: null,
      version: null,
      owner: null,
    });
  });

  it("says who is signed in from the Home's session role, and nothing until it is read", () => {
    const facts = (role: "owner" | "member" | undefined) =>
      serverHomeFacts({ publicOrigin: null, homeMachine: null, role }).owner;
    expect(facts("owner")).toBe("Signed in as owner");
    expect(facts("member")).toBeNull();
    expect(facts(undefined)).toBeNull();
  });
});

describe("where the agents run", () => {
  const where = (
    patch: Partial<MachineSummary>,
    input: Partial<Parameters<typeof agentsRunOn>[0]> = {},
  ) =>
    agentsRunOn({
      machines: [machine("MacBook Air"), { ...home, ...patch }],
      home: kindOf({}),
      hereId: null,
      hostedHere: false,
      now,
      ...input,
    });

  it("names the computer, or this one, and says it is awake", () => {
    expect(where({})).toMatchObject({
      name: "Studio Mac",
      line: "Running on Studio Mac",
      status: "Awake",
      tone: "online",
      here: false,
    });
    expect(where({}, { hostedHere: true })).toMatchObject({
      line: "Running on this computer",
      here: true,
    });
    expect(where({}, { hereId: "Studio Mac" })?.line).toBe("Running on this computer");
  });

  it("says when it sleeps, when it was last seen", () => {
    expect(where({ status: "offline", asleepSince: "2026-11-20T11:00:00.000Z" })).toMatchObject({
      status: "Asleep · seen 1h",
      tone: "asleep",
    });
  });

  it("calls a Cloud Computer On or Not responding unless it sleeps", () => {
    const cloud = kindOf({ homeKind: "cloud-computer" });
    expect(where({ name: "Main computer" }, { home: cloud, hostedHere: true })).toMatchObject({
      name: "Cloud Computer",
      line: "Running on your Cloud Computer",
      status: "On",
      symbol: "cloud",
    });
    const away = where({ status: "offline" }, { home: cloud });
    expect(away).toMatchObject({ status: "Not responding", tone: "offline" });
    expect(away?.status).not.toMatch(/asleep/iu);
    // Its own computer sleeps while its Opensteer stays on, and can wake it.
    expect(
      where({ status: "offline", asleepSince: "2026-11-20T11:00:00.000Z" }, { home: cloud }),
    ).toMatchObject({ status: "Asleep · seen 1h", tone: "asleep" });
  });

  it("says what the pill says the moment the computer stops answering, before the list catches up", () => {
    const unreachable = (extra: Partial<ClientIssue> = {}): ClientIssue => ({
      code: "connection",
      reason: "unreachable",
      target: "computer",
      ...extra,
    });
    // The Home's last list still says awake; the connection already knows better.
    expect(where({}, { notice: unreachable() })).toMatchObject({
      status: "Asleep · seen 1h",
      tone: "asleep",
    });
    expect(where({ lastSeenAt: null }, { notice: unreachable() })?.status).toBe("Asleep");
    expect(where({}, { notice: unreachable({ asleep: false }) })).toMatchObject({
      status: "Not responding",
      tone: "offline",
    });
    expect(where({}, { notice: unreachable({ signedOut: true }) })).toMatchObject({
      status: "Needs to sign in again",
      tone: "attention",
    });
    // Opensteer on this computer not answering is not this computer asleep.
    expect(
      where({}, { hostedHere: true, notice: unreachable({ route: "same-computer" }) }),
    ).toMatchObject({ status: "Not responding", tone: "offline" });
    for (const kind of [
      { homeKind: "cloud-computer" as const },
      { exposure: "networked" as const },
    ])
      expect(where({}, { home: kindOf(kind), notice: unreachable() })).toMatchObject({
        status: "Not responding",
        tone: "offline",
      });
    // Reconnecting, offline here, or any other notice leaves the Home's own words.
    for (const notice of [
      { code: "connection", reason: "reconnecting" },
      { code: "connection", reason: "offline" },
      { code: "sign-in" },
      null,
    ] as const)
      expect(where({}, { notice })).toMatchObject({ status: "Awake", tone: "online" });
  });

  it("says nothing until the Home lists its computer", () => {
    expect(
      agentsRunOn({
        machines: [machine("MacBook Air")],
        home: kindOf({}),
        hereId: null,
        hostedHere: false,
      }),
    ).toBeNull();
  });
});

describe("why the main computer can't be removed", () => {
  it("says the agents run on it, for every kind", () => {
    for (const kind of ["this-mac", "mac", "server", "cloud"] as const)
      expect(homeKeptWords(kind)).toBe("Your agents run on this computer, so it can’t be removed.");
  });
});

describe("which listed Homes are Cloud Computers", () => {
  it("takes the Account's own Cloud Computers, and nothing before it answers", () => {
    expect([...cloudComputerDeployments(null)]).toEqual([]);
    expect([
      ...cloudComputerDeployments({
        computers: [{ deploymentId: "dep_mine" }, { deploymentId: undefined }] as never,
      }),
    ]).toEqual(["dep_mine"]);
  });
});

describe("the Cloud Computer row in Settings", () => {
  it("offers to keep agents working while a Mac sleeps only on a Mac", () => {
    expect(cloudComputerEntryDetail("cloud")).toBe("Its status and address");
    for (const kind of ["this-mac", "mac"] as const)
      expect(cloudComputerEntryDetail(kind)).toBe("Keep agents working while your computer sleeps");
    // A server doesn't sleep as a Mac does.
    expect(cloudComputerEntryDetail("server")).toBe("Your Opensteer, always on in the cloud.");
  });
});

describe("temporary computers on the Devices screen", () => {
  it("lists temporary computers with temporary: true and leaves permanent ones false", () => {
    const temp = machine("Cloud box", {
      allowedModules: ["agents", "shell"],
      lifecycle: "temporary",
      status: "online",
    });
    const perm = machine("Work Mac", {
      allowedModules: ["agents", "shell"],
      status: "online",
    });
    const view = devicesScreen({
      machines: [home, perm, temp],
      sessions: [],
      hereId: null,
      home: kindOf({}),
      deploymentName: "Opensteer",
      now,
    });
    expect(
      view.computers.map(({ title, main, temporary }) => ({ title, main, temporary })),
    ).toEqual([
      { title: "Studio Mac", main: true, temporary: false },
      { title: "Work Mac", main: false, temporary: false },
      { title: "Cloud box", main: false, temporary: true },
    ]);
    expect(deviceScreenRow(temp, { thisDevice: false, now }).temporary).toBe(true);
  });
});

describe("a device a restore keeps out", () => {
  it("says it needs to sign in again rather than that it is offline", () => {
    const now = new Date("2026-12-07T12:00:00.000Z");
    const refused = machine("Work Mac", {
      allowedModules: ["agents", "shell"],
      signInRequired: true,
      status: "offline",
    });
    expect(deviceScreenRow(refused, { thisDevice: false, now })).toEqual(
      expect.objectContaining({ detail: "Needs to sign in again", tone: "attention" }),
    );
  });
});
