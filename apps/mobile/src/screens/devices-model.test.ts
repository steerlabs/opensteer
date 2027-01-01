import type { AuthSessionSummary } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { mockDeviceMachine, mockIphoneScreenDevice } from "@opensteer/client/mock";
import type { HomeKindFact } from "@opensteer/client/computers";
import type { IphoneAppsState } from "../iphone-apps/controller.js";
import type { IphoneStatusLine } from "../iphone-apps/model.js";
import { deviceListSections, phoneHere } from "./devices-model.js";

// Where this phone stands with a Home, as setup decides it: each case names it.
const membership = vi.hoisted(() => ({
  current: { state: "none" } as { state: string; deploymentName?: string },
}));
vi.mock("../phone-setup/phone-membership.js", () => ({
  phoneMembership: () => membership.current,
}));

const macHome: HomeKindFact = { kind: "mac", from: "exposure" };
const common = { home: macHome, offerApps: true, deploymentName: "Opensteer", live: true };
const flat = (sections: ReturnType<typeof deviceListSections>) =>
  sections.map((section) => ({
    title: section.title,
    rows: section.rows.map(({ title, detail }) => `${title} — ${detail}`),
  }));

const home = "rnr_11111111-1111-4111-8111-111111111111";
const phone = "rnr_22222222-2222-4222-8222-222222222222";
const laptop = "rnr_33333333-3333-4333-8333-333333333333";

const machine = (overrides: Partial<MachineSummary>) =>
  ({
    access: null,
    allowedModules: ["browser", "integrations"],
    apps: null,
    computerUse: null,
    device: null,
    expiresAt: null,
    lastSeenAt: null,
    modules: {},
    ownerName: null,
    ownership: "mine",
    status: "online",
    ...overrides,
  }) as MachineSummary;

const machines = [
  machine({
    allowedModules: ["agents", "browser", "shell"],
    id: "rnr_44444444-4444-4444-8444-444444444444",
    kind: "computer",
    name: "Studio Mac",
    ownership: "deployment",
  }),
  machine({
    id: laptop,
    kind: "computer",
    name: "MacBook Pro (2)",
    device: { form: "laptop", platform: "macos" },
  }),
  machine({
    id: phone,
    kind: "phone",
    name: "Alex's iPhone",
    device: { form: "phone", platform: "ios" },
  }),
  machine({
    allowedModules: ["agents", "browser", "shell"],
    device: { form: "compact", platform: "macos" },
    id: home,
    kind: "home",
    name: "Mac mini",
    ownership: "deployment",
  }),
];

const session = (overrides: Partial<Omit<AuthSessionSummary, "id">> & { readonly id?: string }) =>
  ({
    absoluteExpiresAt: "2026-12-12T00:00:00.000Z",
    createdAt: "2026-11-12T00:00:00.000Z",
    current: false,
    deviceId: null,
    deviceLabel: "Chrome on Mac",
    expiresAt: "2026-11-19T00:00:00.000Z",
    form: "computer",
    id: "ses_1",
    lastSeenAt: "2026-11-12T00:00:00.000Z",
    ...overrides,
  }) as AuthSessionSummary;

describe("Devices on the phone", () => {
  it("shows the sleeping main computer with its wakeable status", () => {
    const sections = deviceListSections({
      ...common,
      home: { kind: "cloud", from: "home" },
      here: { state: "none" },
      noun: "iPhone",
      sessions: [],
      machines: machines.map((row) => (row.id === home ? { ...row, status: "offline" } : row)),
      environments: [
        { kind: "main", connected: false, can: { executeTasks: true, wakeWorkspace: true } },
      ],
    });
    expect(sections[0]?.rows[0]).toMatchObject({
      title: "Cloud Computer",
      detail: "Asleep",
      tone: "attention",
    });
  });

  it("lists where your agents run once, the other devices with this phone first, then Also signed in", () => {
    const sections = deviceListSections({
      ...common,
      here: { state: "member", runnerId: phone },
      machines: [
        ...machines,
        machine({
          id: "rnr_55555555-5555-4555-8555-555555555555",
          kind: "phone",
          name: "Pixel 9",
          device: { app: "opensteer", form: "phone", platform: "android" },
        }),
        mockDeviceMachine(
          machine({
            id: "rnr_66666666-6666-4666-8666-666666666666",
            kind: "agent-phone",
            name: "Pixel 7",
            device: { form: "phone", platform: "android" },
          }),
        ),
        mockIphoneScreenDevice("ready"),
      ],
      noun: "iPhone",
      sessions: [
        session({
          current: true,
          deviceId: phone,
          id: "ses_here",
          deviceLabel: "Opensteer for iPhone",
        }),
        session({ id: "ses_web" }),
        session({ id: "ses_old", deviceLabel: "Opensteer for iPhone", form: "mobile" }),
      ],
    });
    expect(flat(sections)).toEqual([
      { title: "Your agents run on", rows: ["Mac mini — Awake"] },
      {
        title: "Other devices",
        rows: [
          "Alex's iPhone — This device · Awake",
          "Pixel 9 — Awake",
          "Pixel 7 — Connecting…",
          "Work iPhone — iPhone Screen · through Alex’s MacBook Pro",
          "Studio Mac — Awake",
          "MacBook Pro (2) — Awake",
        ],
      },
      {
        title: "Also signed in",
        rows: ["Chrome on Mac — Signed in", "Opensteer for iPhone — Update to finish setup"],
      },
    ]);
    expect(sections[0]?.footer).toBe("Where agents can work.");
    expect(sections[2]?.footer).toBe(
      "Signed in to Opensteer in a browser. Agents can’t use these.",
    );
    expect(sections[0]?.rows.map(({ symbol }) => symbol)).toEqual(["macmini"]);
    expect(sections[1]?.rows[0]?.symbol).toBe("smartphone");
  });

  it("keeps No access on the main computer and on this phone beside a warning", () => {
    const sections = deviceListSections({
      ...common,
      here: { state: "member", runnerId: phone },
      hereStatus: { text: "Update Opensteer", tone: "amber" },
      machines: machines.map((m) =>
        machine({
          ...m,
          access: {
            activeSessions: [],
            preset: "ask",
            ownerReachAvailable: true,
            revision: 1,
            policy: { use: false, reach: "owner", commands: true, forwarding: true, shares: [] },
          },
        }),
      ),
      noun: "iPhone",
      sessions: [],
    });
    expect(sections[0]?.rows[0]?.detail).toContain("No access");
    expect(sections[1]?.rows[0]?.detail).toContain("Update Opensteer · No access");
  });

  it("says of this phone what it knows of itself, not what its Home last heard", () => {
    const here = (hereStatus: IphoneStatusLine) =>
      flat(
        deviceListSections({
          ...common,
          here: { state: "member", runnerId: phone },
          hereStatus,
          machines,
          noun: "iPhone",
          sessions: [],
        }),
      )[1]?.rows[0];
    expect(here({ text: "Update Opensteer on this iPhone", tone: "amber" })).toBe(
      "Alex's iPhone — This device · Update Opensteer on this iPhone",
    );
    expect(here({ text: "Online", tone: "green" })).toBe("Alex's iPhone — This device · Online");
  });

  it("says how no device is now while the Home can't be reached, but what this phone knows of itself", () => {
    const sections = deviceListSections({
      ...common,
      live: false,
      here: { state: "member", runnerId: phone },
      hereStatus: { text: "Can’t reach Opensteer on Mac mini", tone: "amber" },
      machines: machines.map((each) =>
        each.id === laptop ? { ...each, status: "offline", asleepSince: each.lastSeenAt } : each,
      ),
      noun: "iPhone",
      sessions: [],
    });
    expect(flat(sections).map(({ rows }) => rows)).toEqual([
      ["Mac mini — "],
      [
        "Alex's iPhone — This device · Can’t reach Opensteer on Mac mini",
        "Studio Mac — ",
        "MacBook Pro (2) — ",
      ],
    ]);
    expect(
      sections.flatMap(({ rows }) => rows.flatMap(({ title, tone }) => (tone ? [title] : []))),
    ).toEqual(["Alex's iPhone"]);
  });

  it("says why the Home lets a device in no more, a computer or a phone", () => {
    const sections = deviceListSections({
      ...common,
      here: { state: "none" },
      machines: machines.map((each) =>
        each.id === laptop || each.id === phone
          ? { ...each, refused: "Not allowed by Acme." }
          : each,
      ),
      noun: "iPhone",
      sessions: [],
    });
    const says = flat(sections).flatMap(({ rows }) => rows);
    expect(says.filter((row) => row.includes("Not allowed"))).toEqual([
      "Alex's iPhone — Not allowed by Acme.",
      "MacBook Pro (2) — Not allowed by Acme.",
    ]);
  });

  it("lists this phone once as This device when its app joined the phone its screen control made", () => {
    const pixelApp = "rnr_77777777-7777-4777-8777-777777777777";
    const helper = {
      role: "screen" as const,
      runnerId: "rnr_66666666-6666-4666-8666-666666666666",
      runnerName: "Pixel 7",
      generation: 1,
      attached: true,
    };
    const ready = { state: "ready", reason: null };
    const pixel = machine({
      id: helper.runnerId,
      kind: "phone",
      name: "Pixel 7",
      device: { app: "opensteer", form: "phone", platform: "android" },
      selfRunnerId: pixelApp,
      drivers: [{ ...helper, role: "self", runnerId: pixelApp }, helper],
      phoneDisplay: {
        definitionId: "android-phone",
        driver: helper,
        control: ready,
        view: ready,
        input: ready,
        setup: { location: "android-usb" },
      },
    } as unknown as Partial<MachineSummary>);
    const sections = deviceListSections({
      ...common,
      here: { state: "member", runnerId: pixelApp },
      machines: [...machines, pixel],
      noun: "phone",
      sessions: [],
    });
    const phones = sections.find(({ key }) => key === "others")!.rows;
    expect(phones.slice(0, 2).map(({ title }) => title)).toEqual(["Pixel 7", "Alex's iPhone"]);
    expect(phones[0]?.detail).toMatch(/^This device/u);
  });

  it("lists no other devices when the main computer is the only computer", () => {
    const sections = deviceListSections({
      ...common,
      here: { state: "none" },
      machines: [machines[3]!],
      noun: "iPhone",
      sessions: [],
    });
    expect(sections.find(({ key }) => key === "main")?.rows.map(({ title }) => title)).toEqual([
      "Mac mini",
    ]);
    expect(sections.find(({ key }) => key === "others")).toBeUndefined();
  });

  it("carries the restored main computer's sign-in warning and attention tone onto its single Main computer row", () => {
    const sections = deviceListSections({
      ...common,
      here: { state: "none" },
      machines: [{ ...machines[3]!, status: "offline", signInRequired: true }],
      noun: "iPhone",
      sessions: [],
    });
    expect(sections.find(({ key }) => key === "main")?.rows[0]).toMatchObject({
      title: "Mac mini",
      detail: "Needs to sign in again",
      tone: "attention",
    });
    expect(sections.find(({ key }) => key === "others")).toBeUndefined();
  });

  it("offers an explicit move for a phone set up with another Opensteer, never a second device row", () => {
    const sections = deviceListSections({
      ...common,
      here: { state: "elsewhere", deploymentId: "dep_home", deploymentName: "Studio" },
      machines: machines.filter(({ id }) => id !== phone),
      noun: "iPhone",
      sessions: [session({ current: true, id: "ses_here", deviceLabel: "Opensteer for iPhone" })],
    });
    const phones = sections.find((section) => section.key === "others");
    expect(phones?.rows[0]).toMatchObject({
      title: "This iPhone",
      detail: "Set up with Studio",
      opens: { kind: "use-here", elsewhere: "dep_home", elsewhereName: "Studio" },
    });
    // Its own session here is the phone, not something else signed in.
    expect(sections.some((section) => section.key === "signed-in")).toBe(false);
  });

  it("leads a phone not yet set up here back into setup", () => {
    const sections = deviceListSections({
      ...common,
      here: { state: "needs-setup", deviceName: "Alex's iPhone" },
      machines: machines.filter(({ id }) => id !== phone),
      noun: "iPhone",
      sessions: [],
    });
    const phones = sections.find((section) => section.key === "others");
    expect(phones?.rows[0]).toMatchObject({
      detail: "This device · Finish setting up",
      opens: { kind: "set-up" },
    });
  });

  it("shows Asleep with seen time for a sleeping Mac and names it for its screen-driven iPhone", () => {
    const now = new Date("2026-04-12T10:35:00.000Z");
    const asleepSince = "2026-04-12T10:15:00.000Z";
    const sleepingMac = {
      ...machines.find(({ name }) => name === "Studio Mac")!,
      asleepSince,
      lastSeenAt: asleepSince,
      status: "offline" as const,
    };
    const iphone = mockIphoneScreenDevice();
    const sleepingPhone = {
      ...iphone,
      phoneDisplay: {
        ...iphone.phoneDisplay!,
        control: { reason: { kind: "driver-asleep" as const }, state: "unavailable" as const },
      },
    };
    const sections = deviceListSections({
      ...common,
      here: { state: "none" },
      machines: [sleepingMac, sleepingPhone],
      noun: "iPhone",
      now,
      sessions: [],
    });
    const others = sections.find(({ key }) => key === "others");
    expect(others?.rows.map(({ title, detail }) => `${title} — ${detail}`)).toEqual([
      "Work iPhone — Asleep on Alex’s MacBook Pro",
      "Studio Mac — Asleep · seen 20m",
    ]);
    expect(others?.rows.map(({ tone }) => tone)).toEqual([undefined, "attention"]);
  });

  it("shows a Mac whose person stopped agents on it as stopped, main or not, and its iPhone too", () => {
    const now = new Date("2026-11-20T11:00:00");
    const agentsStoppedSince = new Date("2026-11-20T10:42:00").toISOString();
    const time = new Date(agentsStoppedSince).toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
    });
    const stoppedHome = {
      ...machines.find(({ name }) => name === "Studio Mac")!,
      kind: "home" as const,
      agentsStoppedSince,
    };
    const iphone = mockIphoneScreenDevice();
    const stoppedPhone = {
      ...iphone,
      phoneDisplay: {
        ...iphone.phoneDisplay!,
        control: { reason: { kind: "driver-stopped" as const }, state: "unavailable" as const },
      },
    };
    const sections = deviceListSections({
      ...common,
      here: { state: "none" },
      machines: [stoppedHome, stoppedPhone],
      noun: "iPhone",
      now,
      sessions: [],
    });
    expect(
      sections.flatMap(({ rows }) => rows.map(({ title, detail }) => `${title} — ${detail}`)),
    ).toEqual([
      `Studio Mac — Stopped on Studio Mac · since ${time}`,
      "Work iPhone — Stopped on Alex’s MacBook Pro",
    ]);
  });

  it("says what kind of main computer it is", () => {
    const now = new Date("2026-11-20T12:00:00.000Z");
    const main = (fact: HomeKindFact) =>
      deviceListSections({
        ...common,
        home: fact,
        here: { state: "none" },
        machines,
        noun: "iPhone",
        sessions: [],
        now,
      })[0];
    expect(main({ kind: "mac", from: "exposure" })?.rows[0]).toMatchObject({
      title: "Mac mini",
      detail: "Awake",
      symbol: "macmini",
      opens: { kind: "device", machineId: "rnr_11111111-1111-4111-8111-111111111111" },
    });
    expect(main({ kind: "server", from: "exposure" })?.rows[0]).toMatchObject({
      detail: "On",
      symbol: "server.rack",
    });
    const cloud = main({ kind: "cloud", from: "account" });
    expect(cloud?.rows[0]).toMatchObject({
      title: "Cloud Computer",
      detail: "On",
      symbol: "cloud",
    });
  });

  it("marks a Device asleep or needing an update in amber, and says which", () => {
    const sections = deviceListSections({
      ...common,
      here: { state: "none" },
      machines: [
        machines[3]!,
        machine({ id: laptop, kind: "computer", name: "Air", status: "needs-update" }),
        machine({ id: phone, kind: "computer", name: "Mini", status: "offline", lastSeenAt: null }),
      ],
      noun: "iPhone",
      sessions: [],
    });
    const computers = sections.find(({ key }) => key === "others");
    expect(computers?.rows.map(({ detail, tone }) => [detail, tone])).toEqual([
      ["Update Opensteer on Air", "attention"],
      ["Asleep", undefined],
    ]);
  });

  it("carries a quiet Temporary marker on temporary computers with no Server badge", () => {
    const sections = deviceListSections({
      ...common,
      here: { state: "none" },
      machines: [
        machines[3]!,
        machine({
          id: laptop,
          kind: "computer",
          lifecycle: "temporary",
          name: "Cloud GPU",
          status: "online",
        }),
        machine({
          id: phone,
          kind: "server",
          lifecycle: "temporary",
          name: "Build box",
          status: "online",
        }),
      ],
      noun: "iPhone",
      sessions: [],
    });
    const computers = sections.find(({ key }) => key === "others");
    expect(computers?.rows.map(({ title, detail }) => `${title} — ${detail}`)).toEqual([
      "Cloud GPU — Temporary · Awake",
      "Build box — Temporary · On",
    ]);
  });
});

/*
 * Whether this phone is itself one of a Home's devices, decided once for the Devices page and the
 * Home's own page. What can go wrong: a phone still being set up, or set up with another Home,
 * is listed as this Home's device; or the other Home is named as it was rather than as this
 * phone lists it now.
 */
describe("this phone, with a Home", () => {
  const iphone = (enrollment: object | null) =>
    ({ snapshot: { deviceName: "Alex's iPhone", enrollment } }) as unknown as IphoneAppsState;
  const enrolled = { state: "enrolled", runnerId: phone, deploymentId: "dep_home" };

  it("is one of its devices only once setup is ready and it is enrolled", () => {
    membership.current = { state: "ready" };
    expect(phoneHere({ deploymentId: "dep_home", iphone: iphone(enrolled) })).toEqual({
      state: "member",
      runnerId: phone,
    });
    membership.current = { state: "finish-setup" };
    expect(phoneHere({ deploymentId: "dep_home", iphone: iphone(enrolled) })).toEqual({
      state: "needs-setup",
      deviceName: "Alex's iPhone",
    });
    membership.current = { state: "none" };
    expect(phoneHere({ deploymentId: "dep_home", iphone: iphone(null) })).toEqual({
      state: "none",
    });
  });

  it("names the other Home it was set up with as this phone lists it, else as it was set up", () => {
    membership.current = { state: "elsewhere", deploymentName: "Old name" };
    const other = { ...enrolled, deploymentId: "dep_other" };
    const input = { deploymentId: "dep_home", iphone: iphone(other) };
    expect(phoneHere({ ...input, deploymentName: () => "Studio" })).toEqual({
      state: "elsewhere",
      deploymentId: "dep_other",
      deploymentName: "Studio",
    });
    expect(phoneHere(input)).toMatchObject({ deploymentName: "Old name" });
  });
});
