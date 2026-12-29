import { createId, idleTaskWork } from "@opensteer/core";
import { MachineSummarySchema, type MachineSummary } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { activityIdle, DesktopActivity, type HomeHost } from "./desktop-activity.js";
import type { MenuBarInput } from "@opensteer/client/computers";
import {
  DesktopMenuBarService,
  switchConflictSentence,
  type MenuBarDeviceHome,
  type MenuBarHostedHome,
} from "./menu-bar-service.js";
import { EventEmitter } from "node:events";
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from "electron";
import {
  lockMenuBarNavigation,
  menuBarGlyph,
  menuBarPopoverBounds,
  menuBarPopoverSize,
  menuBarPopoverUrl,
  menuBarSenderAllowed,
} from "./menu-bar.js";

const runnerId = createId("runner");
const unreported = { checkedAt: null, detail: null, readiness: "unavailable" as const };

function machine(id: string, revision: number, selfRunnerId?: string): MachineSummary {
  return MachineSummarySchema.parse({
    id,
    ...(selfRunnerId ? { selfRunnerId } : {}),
    kind: "computer",
    name: "Studio",
    ownership: "mine",
    allowedModules: ["browser", "integrations", "shell"],
    modules: { browser: unreported, integrations: unreported, shell: unreported },
    capabilities: [
      ["browser", "Browser"],
      ["apps", "Screen & apps"],
      ["files", "Files"],
    ].map(([id, name]) => ({
      id,
      name,
      allowed: id !== "apps",
      revocable: id !== "apps",
      state: id !== "apps" ? "ready" : "disabled",
      reason: id !== "apps" ? null : { kind: "access-off" },
    })),
    access: {
      activeSessions: [],
      ownerReachAvailable: true,
      preset: "allow",
      revision,
      policy: { apps: false, reach: "owner", commands: true, forwarding: true, shares: [] },
    },
    detail: null,
    device: { form: "laptop", platform: "macos" },
    enrollmentId: null,
    expiresAt: null,
    lastSeenAt: null,
    revocable: true,
    status: "online",
  });
}

const hostedHome: MenuBarHostedHome = {
  deploymentId: "dep_home",
  name: "MacBook Pro",
  state: "ready",
  runnerId,
};
const office = (runner: MenuBarDeviceHome["runner"] = "running"): MenuBarDeviceHome => ({
  deploymentId: "dep_office",
  name: "Office",
  runner,
  signedOut: false,
  runnerId,
});

function fakeHost(
  input: {
    revision?: number;
    conflict?: boolean;
    fail?: boolean;
    /** The computer each Home says its agents run on. */
    homeNames?: Readonly<Record<string, string>>;
    holdAttention?: boolean | string;
  } = {},
) {
  const state = {
    revision: input.revision ?? 4,
    fail: input.fail ?? false,
    /** The row this Mac's Runner has in the Home; another Device can take its place. */
    thisMacId: runnerId as string,
    listsThisMac: true,
  };
  const dispatched: unknown[] = [];
  const reads: { resolve: () => void }[] = [];
  let holdReads = false;
  const attention = (deploymentId: string) =>
    vi.fn(async () => {
      if (input.holdAttention === true || input.holdAttention === deploymentId)
        await new Promise<void>(() => undefined);
      const homeName = input.homeNames?.[deploymentId];
      return {
        ok: true as const,
        data: homeName ? { homeName } : {},
      };
    }) as unknown as HomeHost["attention.get"];
  const hosts = new Map<string, HomeHost["attention.get"]>();
  const attentionFor = (deploymentId: string) => {
    const existing = hosts.get(deploymentId);
    if (existing) return existing;
    const created = attention(deploymentId);
    hosts.set(deploymentId, created);
    return created;
  };
  const host: Omit<HomeHost, "attention.get"> = {
    "machines.list": vi.fn(async () => {
      // A read answers with what the Host held when it began.
      const revision = state.revision;
      if (holdReads) await new Promise<void>((resolve) => reads.push({ resolve }));
      if (state.fail) throw new Error("Host unreachable");
      const thisMac =
        state.thisMacId === runnerId
          ? machine(runnerId, revision)
          : machine(state.thisMacId, revision, runnerId);
      return {
        ok: true as const,
        data: {
          machines: [machine(createId("runner"), 1), ...(state.listsThisMac ? [thisMac] : [])],
        },
      };
    }) as unknown as HomeHost["machines.list"],
    "personal.shell.get": vi.fn(async () => {
      if (state.fail) throw new Error("Host unreachable");
      return {
        ok: true as const,
        data: {
          tasks: [
            { id: "thr_flights", status: "running", title: "Book flights" },
            { id: "thr_done", status: "idle", title: "Done thing" },
          ],
        },
      };
    }) as unknown as HomeHost["personal.shell.get"],
    "commands.dispatch": vi.fn(async (command: unknown) => {
      dispatched.push(command);
      if (input.conflict)
        return { ok: true as const, data: { type: "access.set", outcome: "conflict" } };
      state.revision += 1;
      return {
        ok: true as const,
        data: { type: "access.set", outcome: "saved", revision: String(state.revision) },
      };
    }) as unknown as HomeHost["commands.dispatch"],
  };
  return {
    host: host as HomeHost,
    hostFor: (deploymentId: string): HomeHost => ({
      ...host,
      "attention.get": attentionFor(deploymentId),
    }),
    dispatched,
    state,
    hold: () => {
      holdReads = true;
    },
    release: () => {
      holdReads = false;
      for (const read of reads.splice(0)) read.resolve();
    },
  };
}

type Local = MenuBarInput["local"];

function service(
  host: HomeHost | ((deploymentId: string) => HomeHost),
  input: {
    hosted?: MenuBarHostedHome | null;
    devices?: MenuBarDeviceHome[];
    selected?: string;
    local?: Local;
    phase?: MenuBarInput["stop"]["phase"];
    keepAwake?: (on: boolean) => void;
    hostedRead?: (change: unknown) => void;
  } = {},
) {
  const local: Local = input.local ?? { apps: [], tabs: [] };
  return new DesktopMenuBarService({
    hostedHome: async () => (input.hosted === undefined ? hostedHome : input.hosted),
    deviceHomes: async () => input.devices ?? [],
    selected: () => ({ deploymentId: input.selected ?? "dep_home" }),
    host: typeof host === "function" ? host : () => host,
    local: () => local,
    stop: () => ({ phase: input.phase ?? "running", stoppedAt: null, problem: null }),
    openAtLogin: async () => ({ on: true, available: true }),
    onPowerStateObserved: (state) => input.keepAwake?.(state.keepAwakeWhilePluggedIn),
    onHostedRead: (read) => input.hostedRead?.(read && read.mainComputer?.change),
    log: vi.fn(),
  });
}

describe("menu bar state from this Mac alone", () => {
  it("draws the header, Right now and Stop with no Home read, and never waits for one", async () => {
    const fake = fakeHost({ holdAttention: true });
    fake.hold();
    const menu = service(fake.hostFor, {
      devices: [office("failed")],
      local: {
        apps: [{ sessionId: "cus_1", threadTitle: "Book flights", app: "Notes" }],
        tabs: [{ sessionId: "bsn_1", profile: true }],
      },
    });
    const header = Promise.withResolvers<void>();
    const unsubscribe = menu.subscribe(() => {
      void menu.status().then((status) => {
        if (status.homes.length === 2) header.resolve();
      });
    });
    const reading = menu.refresh();
    await header.promise;
    unsubscribe();
    const status = await menu.status();
    expect(status.homes.map((home) => home.status)).toEqual(["Awake", "Asleep"]);
    expect(status.rightNow.map((row) => [row.actor.label, row.using])).toEqual([
      ["Book flights", "Notes"],
      ["An agent", "A browser profile"],
    ]);
    expect(status.stop.offline).toBe("Works even while Office is asleep.");
    fake.release();
    void reading;
  });

  it("names the computer each Home's agents run on once it answers, as the app does", async () => {
    const named = fakeHost({ homeNames: { dep_office: "Alex’s Mac mini" } });
    const menu = service(named.hostFor, { devices: [office()] });
    await menu.refresh();
    expect((await menu.status()).homes.map((home) => [home.line, home.status])).toEqual([
      ["Running on this Mac", "Awake"],
      ["Running on Alex’s Mac mini", "Awake"],
    ]);
    // A server or a Cloud Computer keeps the name it is listed by, and is On rather than awake.
    for (const kind of ["server", "cloud"] as const) {
      const alwaysOn = service(named.hostFor, { devices: [{ ...office(), kind }] });
      await alwaysOn.refresh();
      expect((await alwaysOn.status()).homes[1]).toMatchObject({
        line: "Running on Office",
        status: "On",
      });
    }
  });

  it("never says a Cloud Computer or a server is asleep when it stops answering", async () => {
    const cases = [
      ["computer", "Asleep", "Works even while Office is asleep."],
      ["server", "Not responding", "Works even while Office can’t be reached."],
      ["cloud", "Not responding", "Works even while Office can’t be reached."],
    ] as const;
    for (const [kind, line, offline] of cases) {
      const menu = service(fakeHost().hostFor, { devices: [{ ...office("failed"), kind }] });
      await menu.refresh();
      const status = await menu.status();
      expect([status.homes[1]?.status, status.stop.offline]).toEqual([line, offline]);
    }
  });

  it("draws the status item from what main holds, without reading a Home", async () => {
    let phase: MenuBarInput["stop"]["phase"] = "running";
    const fake = fakeHost({ holdAttention: true });
    const menu = new DesktopMenuBarService({
      hostedHome: () => new Promise(() => undefined),
      deviceHomes: () => new Promise(() => undefined),
      selected: () => null,
      host: fake.hostFor,
      local: () => ({ apps: [], tabs: [] }),
      stop: () => ({ phase, stoppedAt: null, problem: null }),
      openAtLogin: () => new Promise(() => undefined),
      log: vi.fn(),
    });
    expect(menu.icon()).toEqual({ unreachable: false, stopped: false });
    phase = "stopping";
    expect(menu.icon()).toEqual({ unreachable: false, stopped: true });
  });
});

describe("menu bar service", () => {
  it("shows this Mac's one switch with the revision it was read at", async () => {
    const { host } = fakeHost();
    const menu = service(host);
    await menu.refresh();
    const status = await menu.status();
    expect(status.thisMac).toMatchObject({
      deploymentId: "dep_home",
      editable: true,
      revision: 4,
      switches: [
        {
          capability: "use",
          label: "Let agents use this Mac",
          on: true,
          detail: "Full access",
        },
      ],
    });
    expect(status.rightNow.map((row) => row.actor.label)).toEqual(["Book flights"]);
  });

  it("writes a switch against the revision the person saw", async () => {
    const { host, dispatched } = fakeHost();
    const menu = service(host);
    await menu.refresh();
    await menu.setSwitch({
      deploymentId: "dep_home",
      machineId: runnerId,
      capability: "use",
      on: false,
      revision: 4,
    });
    expect(dispatched).toEqual([
      expect.objectContaining({
        type: "access.set",
        change: { kind: "device", deviceId: runnerId, access: "none" },
        expectedRevision: "4",
      }),
    ]);
    expect((await menu.status()).thisMac?.revision).toBe(5);
  });

  it("refuses a click on switches older than what main has since read", async () => {
    const { host, dispatched, state } = fakeHost();
    const menu = service(host);
    await menu.refresh();
    state.revision = 5;
    await menu.refresh();
    await expect(
      menu.setSwitch({
        deploymentId: "dep_home",
        machineId: runnerId,
        capability: "use",
        on: true,
        revision: 4,
      }),
    ).rejects.toThrow(switchConflictSentence);
    expect(dispatched).toEqual([]);
  });

  it("shows the result of a write from a read that began after it, not one already under way", async () => {
    const fake = fakeHost();
    const menu = service(fake.host);
    await menu.refresh();
    fake.hold();
    const stale = menu.refresh();
    await vi.waitFor(() => expect(fake.host["machines.list"]).toHaveBeenCalledTimes(2));
    const writing = menu.setSwitch({
      deploymentId: "dep_home",
      machineId: runnerId,
      capability: "use",
      on: true,
      revision: 4,
    });
    await vi.waitFor(() => expect(fake.dispatched).toHaveLength(1));
    fake.release();
    await stale;
    await writing;
    expect((await menu.status()).thisMac?.revision).toBe(5);
  });

  it("refuses a click on one Device's switch once another Device took its place at the same revision", async () => {
    const { host, dispatched, state } = fakeHost();
    const menu = service(host);
    await menu.refresh();
    const shown = (await menu.status()).thisMac;
    expect(shown?.machineId).toBe(runnerId);
    state.thisMacId = "rnr_replacement";
    await menu.refresh();
    expect((await menu.status()).thisMac).toMatchObject({
      machineId: "rnr_replacement",
      revision: 4,
    });
    await expect(
      menu.setSwitch({
        deploymentId: "dep_home",
        machineId: shown!.machineId,
        capability: "use",
        on: true,
        revision: shown!.revision!,
      }),
    ).rejects.toThrow(switchConflictSentence);
    expect(dispatched).toEqual([]);
  });

  it("says when another device changed the switch first", async () => {
    const { host } = fakeHost({ conflict: true });
    const menu = service(host);
    await menu.refresh();
    await expect(
      menu.setSwitch({
        deploymentId: "dep_home",
        machineId: runnerId,
        capability: "use",
        on: false,
        revision: 4,
      }),
    ).rejects.toThrow(switchConflictSentence);
  });

  it("refuses a switch before the Host answered, or for a Home it did not read", async () => {
    const { host, dispatched } = fakeHost({ fail: true });
    const menu = service(host);
    await menu.refresh();
    await expect(
      menu.setSwitch({
        deploymentId: "dep_home",
        machineId: runnerId,
        capability: "use",
        on: true,
        revision: 4,
      }),
    ).rejects.toThrow(/can’t be changed/);
    await expect(
      menu.setSwitch({
        deploymentId: "dep_other",
        machineId: runnerId,
        capability: "use",
        on: true,
        revision: 4,
      }),
    ).rejects.toThrow(/can’t be changed/);
    expect(dispatched).toEqual([]);
  });

  it("shares a single machines.list read when the shown Home is this Mac's hosted Home", async () => {
    const { host } = fakeHost();
    const menu = service(host);
    await menu.refresh();
    expect(host["machines.list"]).toHaveBeenCalledTimes(1);
    expect(host["personal.shell.get"]).toHaveBeenCalledTimes(1);
    const status = await menu.status();
    expect(status.thisMac?.machineId).toBe(runnerId);
    expect(status.rightNow.length).toBeGreaterThan(0);
  });

  it("stays awake while any Home wants it to, whichever one is shown or answers", async () => {
    const wishes: Record<string, boolean | "silent" | "without this Mac"> = {
      dep_office: "silent",
      dep_lab: "silent",
    };
    const { host } = fakeHost();
    const asked: string[] = [];
    const wanting = (row: MachineSummary, wish: boolean) => ({
      ...row,
      access: {
        ...row.access!,
        policy: { ...row.access!.policy, keepAwakeWhilePluggedIn: wish },
      },
    });
    // An iPhone whose screen this Mac drives has a wish of its own, and never this Mac's.
    const driven = {
      ...wanting(machine(createId("runner"), 1), true),
      drivers: [{ role: "screen", runnerId }],
    };
    const hostFor = (deploymentId: string): HomeHost => ({
      ...host,
      "machines.list": vi.fn(async () => {
        asked.push(deploymentId);
        const wish = wishes[deploymentId];
        if (wish === "silent") throw new Error("Host unreachable");
        return {
          ok: true as const,
          data: {
            machines: [
              driven,
              ...(typeof wish === "boolean" ? [wanting(machine(runnerId, 1), wish)] : []),
            ],
          },
        };
      }) as unknown as HomeHost["machines.list"],
    });
    const lab = { ...office(), deploymentId: "dep_lab", name: "Lab" };
    const devices: MenuBarDeviceHome[] = [office(), lab];
    const observed: boolean[] = [];
    const menu = service(hostFor, {
      hosted: null,
      devices,
      selected: "dep_lab",
      keepAwake: (on) => observed.push(on),
    });
    const says = async () => {
      observed.length = 0;
      await menu.refresh();
      return observed;
    };
    expect(await says()).toEqual([]);
    // A Home that has not said anything yet, perhaps gone for good, holds up nobody's change.
    wishes.dep_lab = false;
    expect(await says()).toEqual([false]);
    wishes.dep_office = true;
    expect(await says()).toEqual([true]);
    wishes.dep_office = "silent";
    expect(await says()).toEqual([true]);
    // One that answers without this Mac wants nothing of it any more.
    wishes.dep_office = "without this Mac";
    expect(await says()).toEqual([false]);
    // Nor has one a say that was signed out, and it is not asked for this alone.
    wishes.dep_office = true;
    expect(await says()).toEqual([true]);
    devices[0] = { ...office(), signedOut: true };
    asked.length = 0;
    expect(await says()).toEqual([false]);
    expect(asked).toEqual(["dep_lab"]);
    // Nor has one that was left, though the Home that remains never said anything.
    wishes.dep_lab = "silent";
    devices.splice(0, 2, { ...lab, deploymentId: "dep_new" }, lab);
    wishes.dep_new = true;
    expect(await says()).toEqual([true]);
    devices.splice(0, 2, { ...lab, deploymentId: "dep_quiet" });
    wishes.dep_quiet = "silent";
    expect(await says()).toEqual([false]);
    devices.splice(0, 1, lab);
    // After the last Home this Mac may sleep.
    wishes.dep_lab = true;
    expect(await says()).toEqual([true]);
    devices.length = 0;
    expect(await says()).toEqual([false]);
  });

  it("keeps shown Home switches populated when personal.shell.get fails while machines.list succeeds", async () => {
    const { host } = fakeHost();
    const partialHost: HomeHost = {
      ...host,
      "personal.shell.get": vi.fn(async () => ({
        ok: false as const,
        error: { code: "internal" as const, message: "shell unavailable", retryable: true },
      })),
    };
    const menu = service(partialHost);
    await menu.refresh();
    expect(partialHost["machines.list"]).toHaveBeenCalledTimes(1);
    expect(partialHost["personal.shell.get"]).toHaveBeenCalledTimes(1);
    const status = await menu.status();
    expect(status.thisMac?.machineId).toBe(runnerId);
  });

  it("says Working on this Mac only for hosted tasks on this Mac's environment", async () => {
    const { host } = fakeHost();
    const envHere = createId("environment");
    const envOther = createId("environment");
    const mixedHost: HomeHost = {
      ...host,
      "personal.shell.get": vi.fn(async () => ({
        ok: true as const,
        data: {
          tasks: [
            {
              id: "thr_here",
              status: "running",
              title: "Clean up downloads",
              environmentId: envHere,
            },
            { id: "thr_away", status: "running", title: "Deploy site", environmentId: envOther },
          ],
        },
      })) as unknown as HomeHost["personal.shell.get"],
    };
    const menu = service(mixedHost, { hosted: { ...hostedHome, environmentId: envHere } });
    await menu.refresh();
    expect((await menu.status()).rightNow.map((row) => [row.actor.label, row.using])).toEqual([
      ["Clean up downloads", "Working on this Mac"],
      ["Deploy site", "Working"],
    ]);
  });
});

describe("activity for quitting and updating", () => {
  const activity = (
    host: HomeHost,
    input: {
      hosted?: { deploymentId: string; runnerId: string } | null;
      devices?: MenuBarDeviceHome[];
      local?: { appSessions: number; browserTabs: number; runs?: number };
    },
  ) =>
    new DesktopActivity({
      hostedHome: async () => (input.hosted === undefined ? hostedHome : input.hosted),
      deviceHomes: async () => input.devices ?? [],
      host: () => host,
      local: () => input.local ?? { appSessions: 0, browserTabs: 0 },
    });

  it("reads the hosted Home's running tasks and what this Mac's apps and tabs are doing", async () => {
    const { host } = fakeHost();
    const snapshot = await activity(host, { local: { appSessions: 1, browserTabs: 0 } }).snapshot();
    expect(snapshot).toEqual({
      known: true,
      hostsHome: true,
      deviceHomes: [],
      lines: ["Running: Book flights", "An agent is using apps on this Mac"],
    });
    expect(activityIdle(snapshot)).toBe(false);
  });

  it.each([
    { child: "working", lines: ["Running: Plan the launch"] },
    { child: "stalled", lines: [] },
  ] as const)(
    "uses live desktop activity when an idle parent has a $child child",
    async ({ child, lines }) => {
      const { host } = fakeHost();
      const withWork: HomeHost = {
        ...host,
        "personal.shell.get": async (...args) => {
          const result = await host["personal.shell.get"](...args);
          if (!result.ok) return result;
          return {
            ...result,
            data: {
              ...result.data,
              tasks: result.data.tasks
                .filter(({ status }) => status === "idle")
                .map((task) => ({
                  ...task,
                  title: "Plan the launch",
                  work: { ...idleTaskWork, tasks: { ...idleTaskWork.tasks, [child]: 1 } },
                })),
            },
          };
        },
      };
      const snapshot = await activity(withWork, {}).snapshot();
      expect(snapshot.lines).toEqual(lines);
      expect(activityIdle(snapshot)).toBe(lines.length === 0);
    },
  );

  it("is idle only when everything was read and nothing is running", async () => {
    const { host } = fakeHost();
    const idle = await activity(host, { hosted: null, devices: [office()] }).snapshot();
    expect(idle).toMatchObject({ known: true, lines: [] });
    expect(activityIdle(idle)).toBe(true);
  });

  it("reads every Home this Mac works for, whichever one the window shows", async () => {
    const { host } = fakeHost();
    const read = vi.fn((_deploymentId: string) => host);
    const snapshot = await new DesktopActivity({
      hostedHome: async () => hostedHome,
      deviceHomes: async () => [office(), { ...office(), deploymentId: "dep_lab", name: "Lab" }],
      host: read,
      local: () => ({ appSessions: 0, browserTabs: 0, runs: 1 }),
    }).snapshot();
    expect(read.mock.calls.map(([deploymentId]) => deploymentId)).toEqual([
      "dep_home",
      "dep_office",
      "dep_lab",
    ]);
    expect(snapshot).toMatchObject({
      known: true,
      deviceHomes: ["Office", "Lab"],
      lines: ["Running: Book flights", "A Device on this Mac is running a task"],
    });
  });

  it("is unknown when a Home does not list this Mac's Runner", async () => {
    const fake = fakeHost();
    fake.state.listsThisMac = false;
    const snapshot = await activity(fake.host, { hosted: null, devices: [office()] }).snapshot();
    expect(snapshot.known).toBe(false);
    expect(activityIdle(snapshot)).toBe(false);
  });

  it("is unknown when the Home cannot be read", async () => {
    const { host } = fakeHost({ fail: true });
    const snapshot = await activity(host, {}).snapshot();
    expect(snapshot.known).toBe(false);
  });
});

describe("menu bar popover", () => {
  const mainFrame = { url: menuBarPopoverUrl };
  const webContents = { mainFrame };
  const popover = {
    isDestroyed: () => false,
    webContents,
  } as unknown as Pick<BrowserWindow, "isDestroyed" | "webContents">;
  const event = (sender: unknown, senderFrame: { url: string } | null) =>
    ({ sender, senderFrame }) as unknown as Pick<IpcMainInvokeEvent, "sender" | "senderFrame">;

  it("answers only its own top frame showing its own document", () => {
    expect(menuBarSenderAllowed(event(webContents, mainFrame), popover)).toBe(true);
    expect(menuBarSenderAllowed(event(webContents, { url: menuBarPopoverUrl }), popover)).toBe(
      false,
    );
    expect(menuBarSenderAllowed(event({}, mainFrame), popover)).toBe(false);
    expect(menuBarSenderAllowed(event(webContents, mainFrame), null)).toBe(false);
    mainFrame.url = "app://opensteer/index.html";
    expect(menuBarSenderAllowed(event(webContents, mainFrame), popover)).toBe(false);
    mainFrame.url = menuBarPopoverUrl;
  });

  it("never leaves its document", () => {
    const contents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
    lockMenuBarNavigation(contents as unknown as Pick<WebContents, "on" | "setWindowOpenHandler">);
    const navigate = (name: string, fields: object) => {
      const preventDefault = vi.fn();
      contents.emit(name, { preventDefault, ...fields });
      return preventDefault;
    };
    expect(navigate("will-navigate", { url: "app://opensteer/index.html" })).toHaveBeenCalled();
    expect(navigate("will-navigate", { url: menuBarPopoverUrl })).not.toHaveBeenCalled();
    expect(navigate("will-redirect", { url: menuBarPopoverUrl })).toHaveBeenCalled();
    expect(
      navigate("will-frame-navigate", { url: "https://example.com/", isMainFrame: false }),
    ).toHaveBeenCalled();
    expect(navigate("will-attach-webview", {})).toHaveBeenCalled();
    expect(contents.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: "deny" });
  });
});

describe("menu bar item", () => {
  const plain = { unreachable: false, stopped: false };
  const alpha = (bitmap: Buffer, x: number, y: number) => bitmap[(y * 32 + x) * 4 + 3];

  it("draws a disc, and a ring once stopped", () => {
    const running = menuBarGlyph(32, plain);
    const stopped = menuBarGlyph(32, { ...plain, stopped: true });
    expect(alpha(running, 16, 16)).toBe(255);
    expect(alpha(stopped, 16, 16)).toBe(0);
    expect(alpha(stopped, 16, 5)).toBe(255);
    expect(alpha(running, 0, 0)).toBe(0);
  });

  it("adds a slash, set apart from the disc, when no Home can be reached", () => {
    const slashed = menuBarGlyph(32, { ...plain, unreachable: true });
    expect(alpha(slashed, 16, 15)).toBe(255);
    expect(alpha(menuBarGlyph(32, plain), 18, 16)).toBe(255);
    expect(alpha(slashed, 18, 16)).toBe(0);
  });

  it("anchors the popover under the item and keeps it on the display", () => {
    const workArea = { x: 0, y: 25, width: 1440, height: 875 };
    expect(menuBarPopoverBounds({ x: 1000, y: 0, width: 24, height: 24 }, workArea)).toEqual({
      x: 1012 - menuBarPopoverSize.width / 2,
      y: 28,
      ...menuBarPopoverSize,
    });
    expect(menuBarPopoverBounds({ x: 1430, y: 0, width: 24, height: 24 }, workArea).x).toBe(
      1440 - menuBarPopoverSize.width - 8,
    );
  });
});

it("hands on what this Mac's own Opensteer says of a switch, each time it is read", async () => {
  const { host } = fakeHost();
  let change: object | null = { step: "backing-up", fraction: 0.4, whileWorking: true };
  const shell = vi.fn(async () => ({
    ok: true as const,
    data: { mainComputer: { state: "ok", change }, tasks: [] },
  }));
  const hostedRead = vi.fn();
  const menuBar = service(
    { ...host, "personal.shell.get": shell as unknown as HomeHost["personal.shell.get"] },
    { hostedRead },
  );
  await menuBar.refresh();
  expect(hostedRead).toHaveBeenLastCalledWith(change);
  change = null;
  await menuBar.refresh();
  expect(hostedRead).toHaveBeenLastCalledWith(null);
  shell.mockRejectedValueOnce(new Error("Host unreachable"));
  hostedRead.mockClear();
  await menuBar.refresh();
  expect(hostedRead).toHaveBeenLastCalledWith(null);
});
