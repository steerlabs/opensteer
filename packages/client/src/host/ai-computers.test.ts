import { describe, expect, it } from "vitest";
import {
  MachineSummarySchema,
  machineAccessPolicyDefault,
  type MachineSummary,
} from "@opensteer/protocol";
import { aiComputers } from "./ai-computers.js";
import type { EnvironmentSummary } from "./client.js";

/*
 * How Settings → AI could show the wrong computer's accounts:
 * - it opens on whichever computer the Home sent first instead of the main one;
 * - it offers a computer that runs no tasks, or can't open one a link named;
 * - it calls a computer ready while its tasks are off, or loses which one it is showing.
 */

interface Computer {
  readonly id: string;
  readonly name: string;
  readonly main?: boolean;
  readonly connected?: boolean;
  readonly tasks?: boolean;
  readonly platform?: "macos" | "windows" | "linux";
  /** A Home names a device by its own id; an older one by its Runner's. */
  readonly deviceId?: string;
  readonly machine?: Partial<MachineSummary>;
  readonly environment?: Partial<EnvironmentSummary>;
}

const runnerOf = (id: string) => `rnr_${id}`;

function environment(computer: Computer): EnvironmentSummary {
  const connected = computer.connected ?? true;
  return {
    can: { executeTasks: connected && computer.tasks !== false },
    capabilities: ["filesystem"],
    connected,
    harnessAuthenticationAllowed: true,
    harnessCatalogs: [],
    harnessDrivers: [],
    id: computer.id,
    kind: computer.main ? "main" : "local",
    name: `${computer.name} place`,
    runnerId: runnerOf(computer.id),
    status: connected ? "connected" : "disconnected",
    ...computer.environment,
  };
}

function machine(computer: Computer): MachineSummary {
  const parsed = MachineSummarySchema.parse({
    access: {
      activeSessions: [],
      preset: "allow",
      ownerReachAvailable: true,
      policy: { ...machineAccessPolicyDefault, use: true, agents: computer.tasks !== false },
      revision: 1,
    },
    allowedModules: ["agents"],
    detail: null,
    device: { form: "laptop", platform: computer.platform ?? "macos" },
    enrollmentId: null,
    expiresAt: null,
    id: computer.deviceId ?? runnerOf(computer.id),
    kind: computer.main ? "home" : "computer",
    lastSeenAt: null,
    modules: {},
    name: computer.name,
    ownership: computer.main ? "deployment" : "mine",
    revocable: !computer.main,
    status: computer.connected === false ? "offline" : "online",
  });
  return {
    ...parsed,
    ...(computer.deviceId ? { selfRunnerId: runnerOf(computer.id) as never } : {}),
    ...computer.machine,
  };
}

function read(
  computers: readonly Computer[],
  options: { readonly here?: string | null; readonly requested?: string | null } = {},
) {
  return aiComputers({
    environments: computers.map(environment),
    hereId: options.here ?? null,
    machines: computers.map(machine),
    now: new Date("2026-12-01T10:00:00.000Z"),
    requestedEnvironmentId: options.requested ?? null,
  });
}

const labels = (computers: readonly Computer[], options?: Parameters<typeof read>[1]) =>
  read(computers, options).options.map(({ label }) => label);

// Sent in the order of their random ids, which puts a second computer first.
const second: Computer = { id: "1", name: "MacBook Pro 2" };
const main: Computer = { id: "9", name: "MacBook Pro", main: true };

describe("which computer Settings → AI opens on", () => {
  it("is the main one, not the one the Home sent first", () => {
    // Neither its id nor its name would put the main computer first.
    const { options, selected } = read([{ id: "1", name: "Attic" }, main]);
    expect(selected).toMatchObject({ id: "9", main: true, name: "MacBook Pro" });
    expect(options.map(({ id }) => id)).toEqual(["9", "1"]);
  });

  it("opens on an offline Cloud Computer main computer even when a laptop sorts first", () => {
    const cloud: Computer = {
      id: "9",
      name: "Cloud Computer",
      main: true,
      connected: false,
      environment: { managedWorkspace: true },
    };
    const shown = read([second, cloud]);
    expect(shown.selected).toMatchObject({ id: "9", main: true, name: "Cloud Computer" });
    expect(shown.options.map(({ label }) => label)).toEqual([
      "Cloud Computer (Main) · Not responding",
      "MacBook Pro 2",
    ]);
    expect(shown.accountsDetail).toBe("Main computer · Not responding");
    // One its Opensteer can wake only sleeps.
    const can = { executeTasks: true, wakeWorkspace: true } as const;
    const asleep = read([second, { ...cloud, environment: { managedWorkspace: true, can } }]);
    expect(asleep.accountsDetail).toBe("Main computer · Asleep");
  });

  it("is the one asked for while it exists, and the main one once it is gone", () => {
    expect(read([second, main], { requested: "1" }).selected?.id).toBe("1");
    expect(read([second, main], { requested: "removed" }).selected?.id).toBe("9");
  });

  it("is the first in order where no computer is the main one", () => {
    const studio: Computer = { id: "0", name: "Studio" };
    expect(read([studio, second]).selected?.id).toBe("1");
  });

  it("is none while computers are still loading", () => {
    expect(read([])).toEqual({
      accountsDetail: null,
      backgroundNote: "Ask your agent to change these.",
      options: [],
      selected: null,
      serversDetail: null,
      shortcut: null,
    });
  });
});

describe("the computers it offers", () => {
  it("lists the main one, then the one you are at, then the rest by name whatever their state", () => {
    const others: Computer[] = [
      { id: "2", name: "studio 10" },
      { id: "3", name: "Studio 2", connected: false },
      { id: "4", name: "Attic" },
      { id: "6", name: "Attic" },
      { id: "8", name: "Work laptop" },
    ];
    const order = (here: string | null) =>
      read([...others, main].toReversed(), { here }).options.map(({ id }) => id);
    expect(order("rnr_8")).toEqual(["9", "8", "4", "6", "3", "2"]);
    expect(order("rnr_9")).toEqual(["9", "4", "6", "3", "2", "8"]);
    expect(order(null)).toEqual(["9", "4", "6", "3", "2", "8"]);
  });

  it("leaves out one that runs no tasks unless it was asked for by name", () => {
    const off: Computer = { ...second, tasks: false };
    expect(labels([off, main])).toEqual(["MacBook Pro (Main)"]);

    const asked = read([off, main], { requested: "1" });
    expect(asked.options.map(({ label }) => label)).toEqual([
      "MacBook Pro (Main)",
      "MacBook Pro 2 · Tasks turned off",
    ]);
    expect(asked.selected?.id).toBe("1");
    expect(asked.accountsDetail).toBe("Tasks turned off");
  });

  it("keeps one that runs tasks while it is asleep or away", () => {
    expect(
      labels([
        { id: "2", name: "Travel", connected: false, machine: { asleepSince: "2026-12-01" } },
        { id: "3", name: "Office", connected: false },
        main,
      ]),
    ).toEqual(["MacBook Pro (Main)", "Office · Asleep", "Travel · Asleep"]);
  });

  it("offers every computer where none is known to run tasks", () => {
    const off = [
      { id: "2", name: "Studio", tasks: false },
      { id: "1", name: "Attic", tasks: false },
    ];
    expect(read(off).options.map(({ id }) => id)).toEqual(["1", "2"]);
    expect(read(off, { requested: "2" }).options.map(({ id }) => id)).toEqual(["1", "2"]);
  });

  it("reads a Home's devices, which carry their own ids beside their Runner's", () => {
    const off: Computer = { ...second, deviceId: "dev_second", tasks: false };
    const home: Computer = { ...main, deviceId: "dev_main" };
    const studio: Computer = { id: "5", name: "Studio", deviceId: "dev_studio" };
    expect(labels([off, studio, home])).toEqual(["MacBook Pro (Main)", "Studio"]);
    // The window knows this computer by its Runner, and either id means the same computer.
    for (const here of ["rnr_5", "dev_studio"])
      expect(labels([off, studio, home], { here })).toEqual([
        "MacBook Pro (Main)",
        "Studio (This Mac)",
      ]);
  });

  it("keeps each computer's own name and says its state only when it isn't ready", () => {
    const stopped = { agentsStoppedSince: "2026-12-01T09:00:00.000Z" };
    expect(
      labels(
        [
          { id: "2", name: "Attic", environment: stopped },
          { id: "3", name: "Desk", platform: "windows" },
          { ...main, connected: false },
        ],
        { here: "rnr_3" },
      ),
    ).toEqual(["MacBook Pro (Main) · Asleep", "Desk (This computer)", "Attic · Stopped"]);
    // A computer whose device hasn't loaded still has a name.
    expect(
      aiComputers({
        environments: [environment(main)],
        hereId: null,
        machines: [],
        requestedEnvironmentId: null,
      }).selected?.name,
    ).toBe("MacBook Pro place");
  });
});

describe("what the page says about the computer it shows", () => {
  it("names its part and its state where there is a choice", () => {
    const studio: Computer = { id: "5", name: "Studio", connected: false };
    const all = [second, studio, main];
    const detail = (requested: string, here: string | null = null) =>
      read(all, { here, requested }).accountsDetail;
    expect(detail("9")).toBe("Main computer · Awake");
    expect(detail("1")).toBe("Awake");
    expect(detail("1", "rnr_1")).toBe("This Mac · Awake");
    expect(detail("5")).toBe("Asleep");
    expect(read([second, { ...main, connected: false }]).accountsDetail).toBe(
      "Main computer · Asleep",
    );
  });

  it("says nothing about the only computer while you are at it or can't say where you are", () => {
    for (const here of ["rnr_9", null]) {
      const shown = read([main], { here });
      expect(shown.accountsDetail).toBeNull();
      expect(shown.serversDetail).toBeNull();
      expect(shown.backgroundNote).toBe("Ask your agent to change these.");
      expect(read([{ ...main, connected: false }], { here }).accountsDetail).toBe("Asleep");
    }
  });

  it("says whose accounts these are from a computer that runs no tasks", () => {
    const companion: Computer = { ...second, tasks: false };
    const shown = read([companion, main], { here: "rnr_1" });
    expect(shown.options).toHaveLength(1);
    expect(shown.accountsDetail).toBe("On MacBook Pro (Main)");
    expect(shown.serversDetail).toBe("On MacBook Pro");
    expect(shown.backgroundNote).toBe(
      "Runs on MacBook Pro (Main). Ask your agent to change these.",
    );
    expect(shown.shortcut).toBeNull();
    expect(read([companion, { ...main, connected: false }], { here: "rnr_1" }).accountsDetail).toBe(
      "On MacBook Pro (Main) · Asleep",
    );
  });

  it("keeps background models on the main computer whichever one is shown", () => {
    const shown = read([second, main], { requested: "1" });
    expect(shown.serversDetail).toBe("On MacBook Pro 2");
    expect(shown.backgroundNote).toBe(
      "Runs on MacBook Pro (Main). Ask your agent to change these.",
    );
  });
});

describe("the shortcut between this computer and the main one", () => {
  const studio: Computer = { id: "5", name: "Studio" };
  const shortcut = (
    here: string | null,
    requested: string | null,
    computers: readonly Computer[] = [second, studio, main],
  ) => read(computers, { here, requested }).shortcut;

  it("goes to this computer from any other, and back to the main one from it", () => {
    const toHere = { id: "1", label: "Switch to this Mac" };
    expect(shortcut("rnr_1", null)).toEqual(toHere);
    expect(shortcut("rnr_1", "5")).toEqual(toHere);
    expect(shortcut("rnr_1", "1")).toEqual({ id: "9", label: "Back to Main" });
  });

  it("calls a Windows or Linux computer a computer", () => {
    for (const platform of ["windows", "linux"] as const) {
      const here: Computer = { ...second, platform };
      expect(shortcut("rnr_1", null, [here, main])?.label).toBe("Switch to this computer");
      expect(read([here, main], { here: "rnr_1", requested: "1" }).accountsDetail).toBe(
        "This computer · Awake",
      );
    }
  });

  it("is absent on the main computer, where this computer is unknown, and where it runs no tasks", () => {
    const off: Computer = { ...second, tasks: false };
    for (const requested of [null, "1", "5"]) {
      expect(shortcut("rnr_9", requested)).toBeNull();
      expect(shortcut(null, requested)).toBeNull();
      expect(shortcut("rnr_1", requested, [off, studio, main])).toBeNull();
    }
  });
});
