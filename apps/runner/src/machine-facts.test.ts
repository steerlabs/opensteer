import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerMachinePower } from "@opensteer/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  linuxPower,
  MachineFactsSampler,
  parsePmsetBattery,
  parseVmStatAvailable,
  type MachineFactsProbe,
} from "./machine-facts.js";

const gib = 1024 ** 3;

const probe = (overrides: Partial<MachineFactsProbe> = {}): MachineFactsProbe => ({
  availableMemory: () => 6 * gib,
  constrainedMemory: () => 0,
  cpuCount: () => 10,
  loadAverage1m: () => 2.3456,
  totalMemory: () => 16 * gib,
  ...overrides,
});

describe("pmset -g batt", () => {
  it("reads a MacBook on its charger", () => {
    expect(
      parsePmsetBattery(
        "Now drawing from 'AC Power'\n -InternalBattery-0 (id=24051811)\t100%; charged; 0:00 remaining present: true\n",
      ),
    ).toEqual({ batteryPercent: 100, source: "ac" });
  });

  it("reads a MacBook on battery", () => {
    expect(
      parsePmsetBattery(
        "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=4653155)\t85%; discharging; 5:12 remaining present: true\n",
      ),
    ).toEqual({ batteryPercent: 85, source: "battery" });
  });

  it("reads a Mac without a battery as mains power with no percent", () => {
    expect(parsePmsetBattery("Now drawing from 'AC Power'\n")).toEqual({ source: "ac" });
    expect(
      parsePmsetBattery(
        "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t0%; AC attached; not charging present: false\n",
      ),
    ).toEqual({ source: "ac" });
  });

  it("reads a Mac on a UPS as on battery, and anything else as unknown", () => {
    expect(
      parsePmsetBattery(
        "Now drawing from 'UPS Power'\n -CP1500PFCLCD (id=1)\t72%; discharging; 0:20 remaining present: true\n",
      ),
    ).toEqual({ batteryPercent: 72, source: "battery" });
    expect(parsePmsetBattery("")).toBeUndefined();
    expect(parsePmsetBattery("Now drawing from 'Solar Power'\n")).toBeUndefined();
  });
});

describe("/sys/class/power_supply", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
  });
  const layout = async (supplies: Record<string, Record<string, string>>): Promise<string> => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-power-supply-"));
    roots.push(root);
    for (const [name, files] of Object.entries(supplies)) {
      await mkdir(join(root, name));
      for (const [file, value] of Object.entries(files))
        await writeFile(join(root, name, file), `${value}\n`);
    }
    return root;
  };

  it("reads a laptop on its charger and on battery", async () => {
    const charging = await layout({
      AC: { online: "1", type: "Mains" },
      BAT0: { capacity: "64", status: "Charging", type: "Battery" },
      "ucsi-source-psy-USBC000:001": { online: "0", type: "USB" },
    });
    await expect(linuxPower(charging)).resolves.toEqual({ batteryPercent: 64, source: "ac" });
    const unplugged = await layout({
      AC: { online: "0", type: "Mains" },
      BAT0: { capacity: "63", status: "Discharging", type: "Battery" },
    });
    await expect(linuxPower(unplugged)).resolves.toEqual({ batteryPercent: 63, source: "battery" });
  });

  it("averages two system batteries and ignores a peripheral's", async () => {
    const root = await layout({
      BAT0: { capacity: "80", status: "Discharging", type: "Battery" },
      BAT1: { capacity: "41", status: "Discharging", type: "Battery" },
      hidpp_battery_0: { capacity: "5", scope: "Device", status: "Discharging", type: "Battery" },
    });
    await expect(linuxPower(root)).resolves.toEqual({ batteryPercent: 61, source: "battery" });
  });

  it("reads a battery that is full with no adapter listed as mains power", async () => {
    const root = await layout({ BAT0: { capacity: "100", status: "Full", type: "Battery" } });
    await expect(linuxPower(root)).resolves.toEqual({ batteryPercent: 100, source: "ac" });
  });

  it("reads a server, a VM or a container without a battery as mains power", async () => {
    await expect(linuxPower(await layout({}))).resolves.toEqual({ source: "ac" });
    await expect(
      linuxPower(await layout({ hidpp_battery_0: { scope: "Device", type: "Battery" } })),
    ).resolves.toEqual({ source: "ac" });
    await expect(linuxPower(join(tmpdir(), "opensteer-no-power-supply-here"))).resolves.toEqual({
      source: "ac",
    });
  });
});

/** `vm_stat` on an Apple silicon Mac with 128 GB, taken from a real run. */
const appleSiliconVmStat = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                  2221231.
Pages active:                                2686024.
Pages inactive:                              2646402.
Pages speculative:                            192901.
Pages throttled:                                   0.
Pages wired down:                             508767.
Pages purgeable:                              108200.
"Translation faults":                     4903057092.
Pages copy-on-write:                       191743602.
Pages zero filled:                        5585108355.
Pages reactivated:                          11891494.
Pages purged:                                4600783.
File-backed pages:                           2015355.
Anonymous pages:                             3509972.
Pages stored in compressor:                   173956.
Pages occupied by compressor:                  74412.
Decompressions:                             50607629.
Compressions:                              130777401.
Pageins:                                    54398264.
Pageouts:                                       3421.
Swapins:                                      699704.
Swapouts:                                    1161757.
`;

/** `vm_stat` on an Intel Mac with 16 GB, almost all of it idle in inactive pages. */
const intelVmStat = `Mach Virtual Memory Statistics: (page size of 4096 bytes)
Pages free:                                 41290.
Pages active:                             1203117.
Pages inactive:                           1650421.
Pages speculative:                          12086.
Pages throttled:                                0.
Pages wired down:                          801233.
Pages purgeable:                            30113.
"Translation faults":                   912312377.
Pages copy-on-write:                     21932181.
Pages zero filled:                      508121341.
Pages reactivated:                        2312412.
Pages purged:                              934121.
File-backed pages:                         903212.
Anonymous pages:                          1962412.
Pages stored in compressor:                231238.
Pages occupied by compressor:              101231.
`;

describe("vm_stat", () => {
  it("counts free, inactive, speculative and purgeable pages at an Apple silicon page size", () => {
    expect(parseVmStatAvailable(appleSiliconVmStat)).toBe(
      (2_221_231 + 2_646_402 + 192_901 + 108_200) * 16_384,
    );
  });

  it("counts them at an Intel page size", () => {
    expect(parseVmStatAvailable(intelVmStat)).toBe((41_290 + 1_650_421 + 12_086 + 30_113) * 4_096);
  });

  it("guesses nothing from output it does not recognise", () => {
    for (const malformed of [
      "",
      "vm_stat: command not found",
      intelVmStat.replace("(page size of 4096 bytes)", "(page size unknown)"),
      intelVmStat.replace("(page size of 4096 bytes)", "(page size of 0 bytes)"),
      intelVmStat.replace(/^Pages inactive:.*$/m, ""),
      intelVmStat.replace(/^Pages purgeable:.*$/m, "Pages purgeable:                     lots."),
    ]) {
      expect(parseVmStatAvailable(malformed), malformed.slice(0, 80)).toBeUndefined();
    }
  });
});

describe("the machine facts sampler", () => {
  it("reports the computer's memory, CPUs and load", () => {
    expect(new MachineFactsSampler({ platform: "darwin", probe: probe() }).sample()).toEqual({
      cpuCount: 10,
      loadAverage1m: 2.35,
      memoryAvailableBytes: 6 * gib,
      memoryTotalBytes: 16 * gib,
    });
  });

  it("reports a container's memory limit instead of the computer's", () => {
    const limited = new MachineFactsSampler({
      platform: "linux",
      probe: probe({
        availableMemory: () => 900 * 1024 ** 2,
        constrainedMemory: () => 2_450 * 1024 ** 2,
        totalMemory: () => 4 * gib,
      }),
    });
    expect(limited.sample()).toMatchObject({
      memoryAvailableBytes: 900 * 1024 ** 2,
      memoryTotalBytes: 2_450 * 1024 ** 2,
    });
    // No limit: Node reports 0, or a number above the computer's memory.
    for (const constrained of [0, 2 ** 62]) {
      expect(
        new MachineFactsSampler({
          platform: "linux",
          probe: probe({ constrainedMemory: () => constrained }),
        }).sample(),
      ).toMatchObject({ memoryTotalBytes: 16 * gib });
    }
  });

  it("never says more memory is available than the Runner has", () => {
    expect(
      new MachineFactsSampler({
        platform: "linux",
        probe: probe({ availableMemory: () => 3 * gib, constrainedMemory: () => 2 * gib }),
      }).sample(),
    ).toMatchObject({ memoryAvailableBytes: 2 * gib, memoryTotalBytes: 2 * gib });
  });

  it("leaves out the load average on Windows, where there is none", () => {
    expect(
      new MachineFactsSampler({ platform: "win32", probe: probe() }).sample(),
    ).not.toHaveProperty("loadAverage1m");
  });

  it("states nothing rather than facts the Home would refuse", () => {
    for (const broken of [
      probe({ totalMemory: () => 0 }),
      probe({ loadAverage1m: () => Number.NaN }),
      probe({
        cpuCount: () => {
          throw new Error("no CPUs");
        },
      }),
    ]) {
      expect(
        new MachineFactsSampler({ platform: "linux", probe: broken }).sample(),
      ).toBeUndefined();
    }
  });

  it("reads power off the heartbeat's path, at most once a minute, and keeps the last answer", async () => {
    let now = 0;
    let reads = 0;
    let answer: Promise<RunnerMachinePower | undefined> = Promise.resolve({
      batteryPercent: 90,
      source: "battery",
    });
    const sampler = new MachineFactsSampler({
      now: () => now,
      platform: "darwin",
      probe: probe({
        power: () => {
          reads += 1;
          return answer;
        },
      }),
    });
    // The first sample starts the probe and does not wait for it.
    expect(sampler.sample()).not.toHaveProperty("power");
    await sampler.settled();
    expect(sampler.sample()?.power).toEqual({ batteryPercent: 90, source: "battery" });
    now = 59_999;
    sampler.sample();
    expect(reads).toBe(1);

    // A slow probe neither holds a sample nor starts a second probe.
    let finish: (power: RunnerMachinePower) => void = () => undefined;
    answer = new Promise((resolve) => (finish = resolve));
    now = 60_000;
    expect(sampler.sample()?.power).toEqual({ batteryPercent: 90, source: "battery" });
    now = 200_000;
    expect(sampler.sample()?.power).toEqual({ batteryPercent: 90, source: "battery" });
    finish({ source: "ac" });
    await sampler.settled();
    expect(reads).toBe(2);
    expect(sampler.sample()?.power).toEqual({ source: "ac" });
  });

  it("leaves power out after a probe fails, without failing the sample", async () => {
    let now = 0;
    let fail = false;
    const sampler = new MachineFactsSampler({
      now: () => now,
      platform: "linux",
      probe: probe({
        power: async () => {
          if (fail) throw new Error("pmset timed out");
          return { source: "ac" };
        },
      }),
    });
    sampler.sample();
    await sampler.settled();
    expect(sampler.sample()?.power).toEqual({ source: "ac" });
    fail = true;
    now = 60_000;
    expect(sampler.sample()).toMatchObject({ cpuCount: 10, power: { source: "ac" } });
    await sampler.settled();
    expect(sampler.sample()).toEqual({
      cpuCount: 10,
      loadAverage1m: 2.35,
      memoryAvailableBytes: 6 * gib,
      memoryTotalBytes: 16 * gib,
    });
  });

  it("reads a Mac's available memory from vm_stat off the heartbeat's path, after process.availableMemory() until it lands", async () => {
    let now = 0;
    let reads = 0;
    let answer: () => Promise<number | undefined> = async () => 11 * gib;
    const sampler = new MachineFactsSampler({
      now: () => now,
      platform: "darwin",
      // An idle Mac: free pages alone are a few hundred megabytes.
      probe: probe({
        availableMemory: () => 300 * 1024 ** 2,
        reclaimableMemory: () => {
          reads += 1;
          return answer();
        },
      }),
    });
    // Before the first read lands, the free pages are all there is to say.
    expect(sampler.sample()?.memoryAvailableBytes).toBe(300 * 1024 ** 2);
    await sampler.settled();
    expect(sampler.sample()?.memoryAvailableBytes).toBe(11 * gib);
    now = 14_999;
    sampler.sample();
    expect(reads).toBe(1);

    // Never more than the computer has.
    answer = async () => 20 * gib;
    now = 15_000;
    sampler.sample();
    await sampler.settled();
    expect(sampler.sample()?.memoryAvailableBytes).toBe(16 * gib);
    expect(reads).toBe(2);
  });

  it("keeps sending the last memory reading while vm_stat is slow, and falls back when it fails", async () => {
    let now = 0;
    let answer: () => Promise<number | undefined> = async () => 11 * gib;
    const sampler = new MachineFactsSampler({
      now: () => now,
      platform: "darwin",
      probe: probe({
        availableMemory: () => 300 * 1024 ** 2,
        reclaimableMemory: () => answer(),
      }),
    });
    sampler.sample();
    await sampler.settled();

    const slow = Promise.withResolvers<number>();
    answer = () => slow.promise;
    now = 15_000;
    expect(sampler.sample()?.memoryAvailableBytes).toBe(11 * gib);
    now = 60_000;
    expect(sampler.sample()?.memoryAvailableBytes).toBe(11 * gib);
    slow.resolve(9 * gib);
    await sampler.settled();
    expect(sampler.sample()?.memoryAvailableBytes).toBe(9 * gib);

    // A read that fails, or output vm_stat no longer prints the same way, drops to the fallback.
    for (const failing of [
      () => Promise.reject(new Error("vm_stat timed out")),
      async () => undefined,
    ]) {
      answer = failing;
      now += 15_000;
      sampler.sample();
      await sampler.settled();
      expect(sampler.sample()).toMatchObject({
        cpuCount: 10,
        memoryAvailableBytes: 300 * 1024 ** 2,
      });
    }
  });

  it("leaves Linux and container memory to process.availableMemory()", () => {
    expect(
      new MachineFactsSampler({
        platform: "linux",
        probe: probe({ availableMemory: () => 900 * 1024 ** 2, constrainedMemory: () => 2 * gib }),
      }).sample(),
    ).toMatchObject({ memoryAvailableBytes: 900 * 1024 ** 2, memoryTotalBytes: 2 * gib });
  });

  it("reports cached reclaimable memory for availableMemoryBytes() on darwin and availableMemory() elsewhere", async () => {
    let reclaimable: number | undefined = 5 * gib;
    let now = 0;
    const mac = new MachineFactsSampler({
      now: () => now,
      platform: "darwin",
      probe: probe({
        availableMemory: () => 128 * 1024 ** 2,
        reclaimableMemory: async () => reclaimable,
        totalMemory: () => 16 * gib,
      }),
    });
    expect(mac.availableMemoryBytes()).toBeUndefined();
    await mac.settled();
    expect(mac.availableMemoryBytes()).toBe(5 * gib);

    reclaimable = undefined;
    now = 15_000;
    mac.availableMemoryBytes();
    await mac.settled();
    expect(mac.availableMemoryBytes()).toBeUndefined();

    const linux = new MachineFactsSampler({
      platform: "linux",
      probe: probe({ availableMemory: () => 900 * 1024 ** 2, constrainedMemory: () => 2 * gib }),
    });
    expect(linux.availableMemoryBytes()).toBe(900 * 1024 ** 2);
  });
});
