import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ComputerUseDataGrants } from "@opensteer/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { computerUseHelperAppPath, computerUseHelperRoot } from "../computer-use/helper-paths.js";
import type { SignedHelperProcess } from "../signed-helpers/signed-helper.js";
import {
  earlierDataGrantsPath,
  earlierDataGrantsToNotice,
  markEarlierDataGrantsNoticed,
  parseProcessTable,
  readEarlierDataGrants,
  systemHelperProcesses,
  upgradeEarlierComputerUseHelper,
  type EarlierHelperProcesses,
  type EarlierHelperUpgradeOptions,
} from "./earlier-helper.js";

const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { force: true, recursive: true })));
});

const allServices = ["AppleEvents", "Calendar", "AddressBook", "SystemPolicyAllFiles", "Reminders"];

const oldHelperGrants: ComputerUseDataGrants = {
  automation: "unknown",
  calendars: "granted",
  contacts: "granted",
  "full-disk-access": "granted",
  reminders: "requestable",
};

/**
 * One Mac: its home folder, the Opensteer Computer Use installed there, the
 * processes running from it, and every step the upgrade took, in order.
 */
class FakeMac {
  readonly events: string[] = [];
  readonly running = new Map<number, { inode: string; stubborn: boolean }>();
  installedInode: string | null = null;
  refusedServices = new Set<string>();
  now = 0;
  readonly home: string;

  constructor(home: string) {
    this.home = home;
  }

  static async create(): Promise<FakeMac> {
    const home = await mkdtemp(path.join(tmpdir(), "opensteer-earlier-helper-"));
    homes.push(home);
    return new FakeMac(home);
  }

  async install(protocolVersion: number, inode: string): Promise<void> {
    const contents = path.join(computerUseHelperAppPath(this.home), "Contents");
    await mkdir(contents, { mode: 0o700, recursive: true });
    await writeFile(
      path.join(contents, "Info.plist"),
      JSON.stringify({ CFBundleVersion: "1", OpensteerProtocolVersion: protocolVersion }),
    );
    this.installedInode = inode;
  }

  /** The old helper launched by an Opensteer that has not updated, or an updated one's new helper. */
  start(pid: number, inode: string, stubborn = false): void {
    this.running.set(pid, { inode, stubborn });
  }

  readonly run: SignedHelperProcess = async (file, arguments_) => {
    if (file === "/usr/bin/plutil") return await readFile(arguments_.at(-1) ?? "", "utf8");
    if (file === "/usr/bin/tccutil") {
      const service = arguments_[1] ?? "";
      this.events.push(`tccutil ${service} ${arguments_[2] ?? ""}`);
      if (this.refusedServices.has(service)) throw new Error("Operation not permitted");
      return "";
    }
    throw new Error(`unexpected ${file}`);
  };

  readonly processes: EarlierHelperProcesses = {
    alive: (pid) => this.running.has(pid),
    list: async () => [...this.running].map(([pid, { inode }]) => ({ inode, pid })),
    signal: (pid, signal) => {
      this.events.push(`${signal} ${String(pid)}`);
      const process = this.running.get(pid);
      if (process && (signal === "SIGKILL" || !process.stubborn)) this.running.delete(pid);
    },
  };

  /** One Opensteer build updating on this Mac: Stable, Beta, or a second launch of either. */
  upgrade(
    app: string,
    options: {
      readonly enabled?: boolean;
      readonly grants?: ComputerUseDataGrants | null;
    } = {},
  ): Promise<void> {
    const grants = options.grants === undefined ? oldHelperGrants : options.grants;
    const upgradeOptions: EarlierHelperUpgradeOptions = {
      askGrants: async () => {
        this.events.push(`ask ${app}`);
        if (grants === null) throw new Error("The earlier helper did not answer in time.");
        return grants;
      },
      enabled: options.enabled ?? true,
      homeDirectory: this.home,
      install: async () => {
        this.events.push(`install ${app}`);
        await this.install(13, `screen-only-${app}`);
      },
      installedInode: async () => this.installedInode,
      processes: this.processes,
      run: this.run,
      sleep: async (ms) => {
        this.now += ms;
      },
      withLock: async (operation) => await operation(),
    };
    return upgradeEarlierComputerUseHelper(upgradeOptions);
  }
}

describe("upgradeEarlierComputerUseHelper", () => {
  it("records the old helper's grants, quits it, clears its data grants, then replaces it", async () => {
    const mac = await FakeMac.create();
    await mac.install(11, "old");
    mac.start(501, "old");

    await mac.upgrade("stable");

    expect(mac.events).toEqual([
      "ask stable",
      "SIGTERM 501",
      ...allServices.map((service) => `tccutil ${service} com.opensteer.computer-use`),
      "install stable",
    ]);
    // Only what it held: Automation that macOS would not state is not a grant.
    expect(await readEarlierDataGrants(mac.home)).toEqual([
      "calendars",
      "contacts",
      "full-disk-access",
    ]);
    expect(mac.running.size).toBe(0);
  });

  it("forces a process that does not quit when asked, after a short bound", async () => {
    const mac = await FakeMac.create();
    await mac.install(11, "old");
    mac.start(501, "old", true);

    await mac.upgrade("stable");

    expect(mac.events.filter((event) => event.startsWith("SIG"))).toEqual([
      "SIGTERM 501",
      "SIGKILL 501",
    ]);
    expect(mac.now).toBeGreaterThanOrEqual(2_000);
    expect(mac.now).toBeLessThan(5_000);
    expect(mac.running.size).toBe(0);
  });

  it("quits an older process whose bundle was already replaced, and leaves the current one", async () => {
    const mac = await FakeMac.create();
    await mac.install(13, "new");
    mac.start(501, "old");
    mac.start(502, "new");

    await mac.upgrade("beta");

    // Nothing to ask, record or clear: the old helper is already gone.
    expect(mac.events).toEqual(["SIGTERM 501"]);
    expect([...mac.running.keys()]).toEqual([502]);
    expect(await readEarlierDataGrants(mac.home)).toBeNull();
  });

  it("does nothing on a Mac that never had the old helper", async () => {
    const mac = await FakeMac.create();

    await mac.upgrade("stable");

    expect(mac.events).toEqual([]);
    expect(await readEarlierDataGrants(mac.home)).toBeNull();
    let asked = false;
    expect(
      await earlierDataGrantsToNotice({
        dataGrants: async () => {
          asked = true;
          throw new Error("Opensteer Apple Data is not needed here");
        },
        homeDirectory: mac.home,
      }),
    ).toEqual([]);
    expect(asked).toBe(false);
  });

  it("does nothing in a trial", async () => {
    const mac = await FakeMac.create();
    await mac.install(11, "old");
    mac.start(501, "old");

    await mac.upgrade("trial", { enabled: false });

    expect(mac.events).toEqual([]);
    expect(mac.running.size).toBe(1);
  });

  it("is idempotent when run twice", async () => {
    const mac = await FakeMac.create();
    await mac.install(11, "old");
    mac.start(501, "old");

    await mac.upgrade("stable");
    const first = [...mac.events];
    // The new helper is running now; the second launch leaves it alone.
    mac.start(601, "screen-only-stable");
    await mac.upgrade("stable");

    expect(mac.events).toEqual(first);
    expect([...mac.running.keys()]).toEqual([601]);
  });

  for (const [first, second] of [
    ["stable", "beta"],
    ["beta", "stable"],
  ] as const) {
    it(`holds when ${first} updates before ${second}`, async () => {
      const mac = await FakeMac.create();
      await mac.install(11, "old");
      // The app not yet updated keeps the old helper running until the first one updates.
      mac.start(501, "old");

      await mac.upgrade(first);
      mac.start(601, `screen-only-${first}`);
      await mac.upgrade(second, { grants: { ...oldHelperGrants, reminders: "granted" } });

      expect(mac.events).toEqual([
        `ask ${first}`,
        "SIGTERM 501",
        ...allServices.map((service) => `tccutil ${service} com.opensteer.computer-use`),
        `install ${first}`,
      ]);
      expect(await readEarlierDataGrants(mac.home)).toEqual([
        "calendars",
        "contacts",
        "full-disk-access",
      ]);

      // The notice opens in whichever app reads it first; closed there, neither shows it again.
      const appleData = async (): Promise<ComputerUseDataGrants> => ({
        ...oldHelperGrants,
        contacts: "granted",
        calendars: "requestable",
        "full-disk-access": "denied",
      });
      expect(
        await earlierDataGrantsToNotice({ dataGrants: appleData, homeDirectory: mac.home }),
      ).toEqual(["calendars", "full-disk-access"]);
      await markEarlierDataGrantsNoticed(mac.home);
      expect(
        await earlierDataGrantsToNotice({ dataGrants: appleData, homeDirectory: mac.home }),
      ).toEqual([]);
    });
  }

  it("records nothing when the old helper cannot be asked, and clears nothing it could not record", async () => {
    const mac = await FakeMac.create();
    await mac.install(11, "old");
    mac.start(501, "old");

    await mac.upgrade("stable", { grants: null });
    await mac.upgrade("beta");

    expect(mac.events).toEqual(["ask stable", "SIGTERM 501", "install stable"]);
    expect(await readEarlierDataGrants(mac.home)).toBeNull();
  });

  it("skips a service macOS will not reset and still clears the rest", async () => {
    const mac = await FakeMac.create();
    await mac.install(11, "old");
    mac.refusedServices.add("SystemPolicyAllFiles");

    await mac.upgrade("stable");

    expect(mac.events.filter((event) => event.startsWith("tccutil"))).toHaveLength(5);
    const removed = JSON.parse(
      await readFile(
        path.join(computerUseHelperRoot(mac.home), "earlier-data-grants-removed.json"),
        "utf8",
      ),
    ) as Record<string, string>;
    expect(removed).toMatchObject({ AddressBook: "removed", SystemPolicyAllFiles: "refused" });
    // Recorded once and never again, so the next launch asks nothing.
    await mac.upgrade("stable");
    expect(mac.events.filter((event) => event.startsWith("tccutil"))).toHaveLength(5);
    expect(earlierDataGrantsPath(mac.home)).toContain("Computer Use");
  });
});

describe("earlierDataGrantsToNotice", () => {
  it("settles by itself when Opensteer Apple Data already holds every recorded grant", async () => {
    const mac = await FakeMac.create();
    await mac.install(11, "old");
    await mac.upgrade("stable");
    const everything: ComputerUseDataGrants = {
      automation: "granted",
      calendars: "granted",
      contacts: "granted",
      "full-disk-access": "granted",
      reminders: "granted",
    };
    let reads = 0;
    const dataGrants = async () => {
      reads += 1;
      return everything;
    };

    expect(await earlierDataGrantsToNotice({ dataGrants, homeDirectory: mac.home })).toEqual([]);
    expect(await earlierDataGrantsToNotice({ dataGrants, homeDirectory: mac.home })).toEqual([]);
    expect(reads).toBe(1);
  });

  it("shows nothing for a Mac whose old helper held no data grant", async () => {
    const mac = await FakeMac.create();
    await mac.install(11, "old");
    await mac.upgrade("stable", {
      grants: {
        automation: "requestable",
        calendars: "requestable",
        contacts: "denied",
        "full-disk-access": "denied",
        reminders: "requestable",
      },
    });

    expect(await readEarlierDataGrants(mac.home)).toEqual([]);
    expect(
      await earlierDataGrantsToNotice({
        dataGrants: async () => {
          throw new Error("not asked");
        },
        homeDirectory: mac.home,
      }),
    ).toEqual([]);
  });
});

describe("systemHelperProcesses", () => {
  it("finds the copies started from the helper's folder by the executable each maps", async () => {
    const home = "/Users/person";
    const helper = `${computerUseHelperAppPath(home)}/Contents/MacOS/Opensteer Computer Use`;
    const calls: string[] = [];
    const run: SignedHelperProcess = async (file, arguments_) => {
      calls.push([file, ...arguments_].join(" "));
      if (file === "/bin/ps") {
        return [
          `  501 ${helper}`,
          "  502 /Applications/Opensteer.app/Contents/Resources/computer-use/Opensteer Computer Use.app/Contents/MacOS/Opensteer Computer Use",
          "  503 /usr/sbin/cfprefsd",
          `  504 ${helper}`,
          "",
        ].join("\n");
      }
      if (arguments_.includes("501"))
        return "p501\nftxt\ni1726253062\nftxt\ni1152921500312609216\n";
      throw new Error("lsof: no process");
    };

    expect(await systemHelperProcesses(home, run).list()).toEqual([
      { inode: "1726253062", pid: 501 },
    ]);
    expect(calls.filter((call) => call.startsWith("/usr/sbin/lsof"))).toHaveLength(2);
  });

  it("reads the process table with spaces in paths", () => {
    expect(parseProcessTable("  12 /a b/c d\nbad\n 7 x\n")).toEqual([
      { command: "/a b/c d", pid: 12 },
      { command: "x", pid: 7 },
    ]);
  });
});
