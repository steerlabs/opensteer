import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const parse = (text: string) => parseYaml(text, { merge: true }) as unknown;
const composeAvailable = spawnSync("docker", ["compose", "version"]).status === 0;

const home = join(import.meta.dirname, "../deploy/home");
const read = (name: string) => readFileSync(join(home, name), "utf8");

it("packs the managed override and leaves the default recipe independent", () => {
  expect(read("common.sh")).toMatch(/release_files=\([^)]*compose\.managed\.yaml/u);
  expect(read("compose.yaml")).not.toContain("compose.managed.yaml");
  // The installer's boot copy and the packager take that one list.
  expect(read("install.sh")).toContain('for file in "${release_files[@]}"; do');
  expect(read("package-installer.sh")).toContain("s/^release_files=(\\(.*\\))$/\\1/p");
});

/** The compose files `common.sh` names for a Home directory holding these markers. */
function composeFiles(
  markers: readonly string[],
  { bbr = false, command = "config" }: { bbr?: boolean; command?: string } = {},
): string[] {
  const directory = mkdtempSync(join(tmpdir(), "opensteer-home-shape-"));
  try {
    writeFileSync(join(directory, "config.env"), "COMPOSE_PROJECT_NAME='shape'\n");
    for (const marker of markers) {
      mkdirSync(dirname(join(directory, marker)), { recursive: true });
      writeFileSync(join(directory, marker), marker.endsWith("egress_url") ? "http://e\n" : "");
    }
    const printed = execFileSync(
      "bash",
      [
        "-c",
        // compose() runs `env -i ... docker compose <args>`: print the args instead.
        `source "$1"; machine_size() { echo 4096 2; }; kernel_has_bbr() { ${bbr}; }; env() { printf '%s\\n' "$@"; }; compose ${command}`,
        "shape",
        join(home, "common.sh"),
      ],
      { env: { ...process.env, OPENSTEER_HOME_DIR: directory }, encoding: "utf8" },
    );
    const lines = printed.split("\n");
    return lines.flatMap((line, index) =>
      line === "-f" ? [lines[index + 1]!.slice(home.length + 1)] : [],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it("uses managed limits without running a browser and keeps self-hosted egress optional", () => {
  for (const markers of [["managed"], ["managed", "secrets/egress_url"]])
    expect(composeFiles(markers)).toEqual([
      "compose.yaml",
      "compose.managed.yaml",
      "compose.local-runner.yaml",
    ]);
  expect(composeFiles(["managed", "personal-linux"])).toEqual([
    "compose.yaml",
    "compose.managed.yaml",
    "compose.personal-linux.yaml",
  ]);
  expect(composeFiles(["managed", "personal-linux", "own-browser"])).toEqual([
    "compose.yaml",
    "compose.managed.yaml",
    "compose.personal-linux.yaml",
    "compose.own-browser.yaml",
  ]);
  // Only a whole answer of the Account's makes one: never the marker on another kind of Home.
  for (const markers of [["managed"], ["personal-linux"], []])
    expect(composeFiles([...markers, "own-browser"])).toEqual(composeFiles(markers));
  const selfHosted = ["compose.yaml", "compose.local-browser.yaml", "compose.local-runner.yaml"];
  expect(composeFiles([])).toEqual(selfHosted);
  expect(composeFiles(["secrets/egress_url"])).toEqual([...selfHosted, "compose.egress.yaml"]);
});

it("asks for BBR where a container is made and the kernel has it, and starts without it elsewhere", () => {
  const files = (options: { bbr: boolean; command: string }) => composeFiles([], options);
  for (const command of ["up", "create", "run"])
    expect(files({ bbr: true, command })).toContain("compose.bbr.yaml");
  expect(files({ bbr: false, command: "up" })).not.toContain("compose.bbr.yaml");
  expect(files({ bbr: true, command: "logs" })).not.toContain("compose.bbr.yaml");
});

/** `home_limits` from `common.sh`: a Cloud Computer's limits for a machine of this size. */
function homeLimits(
  memoryMib: number,
  cpus: number,
  runs: "here" | "elsewhere" = "here",
  browser: "none" | "own" = "none",
): Record<string, string> {
  const printed = execFileSync(
    "bash",
    [
      "-c",
      'source "$1"; home_limits "$2" "$3" "$4" "$5"',
      "limits",
      join(home, "common.sh"),
      `${memoryMib}`,
      `${cpus}`,
      runs,
      browser,
    ],
    { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: tmpdir() } },
  );
  return Object.fromEntries(
    printed
      .trim()
      .split("\n")
      .map((line) => line.split("=") as [string, string]),
  );
}

const managedServices = {
  postgres: "POSTGRES",
  host: "HOST",
  gateway: "GATEWAY",
  runner: "RUNNER",
  "channel-runtime": "CHANNEL",
} as const;

const mebibytes = (value: string) => {
  const match = /^(\d+)m$/u.exec(value);
  if (!match) throw new Error(`Not a size in MiB: ${value}`);
  return Number(match[1]);
};

/**
 * Ordinary peaks (MiB) measured on a scratch e2-medium Cloud Computer, as home_limits names them:
 * the Host serving connected agents, its plugin engine and workerd, PostgreSQL, Channel Runtime,
 * the gateway, the Runner's own process, and one Run's allowance.
 */
const peak = { host: 460, plugin: 680, postgres: 110, channel: 100, gateway: 20, runner: 192 };
const runAllowance = 1536;
const ordinary = Object.values(peak).reduce((sum, value) => sum + value, 0);
const kept = (memory: number) => Math.max(768, Math.floor(memory / 8));

it("sizes a Cloud Computer's Home from its machine: every ordinary peak fits beside the kernel's room, under ceilings above it", () => {
  // 3908 and 3916 MiB are what Linux reports as MemTotal on a 4 GiB e2-medium.
  for (const [memory, cpus] of [
    [4096, 2],
    [3916, 2],
    [3908, 2],
    [8192, 2],
    [16384, 4],
  ] as const) {
    const limits = homeLimits(memory, cpus);
    const limit = (name: string) => mebibytes(limits[`OPENSTEER_HOME_LIMIT_${name}_MEMORY`]!);
    expect(Object.keys(limits).sort()).toEqual(
      Object.values(managedServices)
        .flatMap((name) => [
          `OPENSTEER_HOME_LIMIT_${name}_CPUS`,
          `OPENSTEER_HOME_LIMIT_${name}_MEMORY`,
        ])
        .concat(
          "OPENSTEER_HOME_HEAP_HOST",
          "OPENSTEER_HOME_HEAP_PLUGIN_ENGINE",
          "OPENSTEER_HOME_HEAP_RUNNER",
          "OPENSTEER_HOME_HEAP_CHANNEL",
          "OPENSTEER_HOME_PG_SHARED_BUFFERS",
          "OPENSTEER_HOME_PG_MAINTENANCE_MEMORY",
          "OPENSTEER_HOME_PG_MAINTENANCE_HELPERS",
        )
        .sort(),
    );
    // Every ordinary peak (the plugin engine's included) and one Run's allowance (a measured
    // OpenCode Run's peak and half again) fit beside the kernel's room. No Run count is derived.
    expect(kept(memory) + ordinary + runAllowance).toBeLessThanOrEqual(memory);
    // Each limit is a ceiling well above its part's ordinary peak. The Host's holds the Host and
    // its plugin engine at their peaks together; the Runner's holds a Run and, while no plugin
    // runs, the plugin engine's share too.
    expect(limit("HOST")).toBeGreaterThanOrEqual(peak.host + peak.plugin + 256);
    expect(limit("POSTGRES")).toBeGreaterThanOrEqual(2 * peak.postgres);
    expect(limit("CHANNEL")).toBeGreaterThanOrEqual(2.5 * peak.channel);
    expect(limit("GATEWAY")).toBeGreaterThanOrEqual(3 * peak.gateway);
    // All the machine has for it while the others are at their ordinary peaks.
    expect(limit("RUNNER")).toBe(
      memory - kept(memory) - peak.host - peak.postgres - peak.channel - peak.gateway,
    );
    expect(limit("RUNNER")).toBeGreaterThanOrEqual(peak.runner + runAllowance + peak.plugin);
    for (const name of Object.values(managedServices)) {
      const share = Number(limits[`OPENSTEER_HOME_LIMIT_${name}_CPUS`]);
      expect(share).toBeGreaterThan(0);
      // Docker refuses a container more CPUs than the machine has.
      expect(share).toBeLessThanOrEqual(cpus);
    }
    // The Runner may use every CPU the machine has, whatever their number.
    expect(limits.OPENSTEER_HOME_LIMIT_RUNNER_CPUS).toBe(`${cpus}`);
  }
  // The default machine, 4 GiB with two CPUs: the scratch e2-medium (3,908 MiB). No browser runs
  // here, so nothing is kept for one. Room for one Run at its peak; a second starts too.
  expect(homeLimits(soldMachine.memTotalMib, 2)).toEqual({
    OPENSTEER_HOME_LIMIT_POSTGRES_CPUS: "2",
    OPENSTEER_HOME_LIMIT_POSTGRES_MEMORY: "392m",
    OPENSTEER_HOME_LIMIT_HOST_CPUS: "2",
    OPENSTEER_HOME_LIMIT_HOST_MEMORY: "1536m",
    OPENSTEER_HOME_LIMIT_GATEWAY_CPUS: "1",
    OPENSTEER_HOME_LIMIT_GATEWAY_MEMORY: "64m",
    OPENSTEER_HOME_LIMIT_RUNNER_CPUS: "2",
    OPENSTEER_HOME_LIMIT_RUNNER_MEMORY: "2450m",
    OPENSTEER_HOME_LIMIT_CHANNEL_CPUS: "1",
    OPENSTEER_HOME_LIMIT_CHANNEL_MEMORY: "256m",
    OPENSTEER_HOME_HEAP_HOST: "642",
    OPENSTEER_HOME_HEAP_PLUGIN_ENGINE: "711",
    OPENSTEER_HOME_HEAP_RUNNER: "768",
    OPENSTEER_HOME_HEAP_CHANNEL: "192",
    OPENSTEER_HOME_PG_SHARED_BUFFERS: "98MB",
    OPENSTEER_HOME_PG_MAINTENANCE_MEMORY: "64MB",
    OPENSTEER_HOME_PG_MAINTENANCE_HELPERS: "0",
  });
  expect(homeLimits(16384, 4).OPENSTEER_HOME_LIMIT_RUNNER_MEMORY).toBe("13646m");
  expect(homeLimits(8192, 2).OPENSTEER_HOME_LIMIT_RUNNER_MEMORY).toBe("6478m");
});

it("gives each Home service an old space of three quarters of its room, and the Runner a constant one, so V8 collects before the kernel kills", () => {
  for (const memory of [3908, 4096, 8192, 16384]) {
    const limits = homeLimits(memory, 2);
    const limit = (name: string) => mebibytes(limits[`OPENSTEER_HOME_LIMIT_${name}_MEMORY`]!);
    const heap = (name: string) => Number(limits[`OPENSTEER_HOME_HEAP_${name}`]);
    // Its room: the container's ceiling less its other processes at their ordinary peaks.
    const room = {
      HOST: limit("HOST") - peak.plugin,
      PLUGIN_ENGINE: limit("HOST") - peak.host - 128,
      CHANNEL: limit("CHANNEL"),
    };
    for (const [name, mib] of Object.entries(room)) {
      expect(heap(name), `${memory} ${name}`).toBe(Math.floor((mib * 3) / 4));
      // Above what each was measured using at its peak.
      expect(heap(name)).toBeGreaterThan(name === "CHANNEL" ? peak.channel : 300);
    }
    // The Runner's container is its Runs' too: its own process gets a constant, whatever the
    // machine, above its measured peak and with a Run's allowance beside it.
    expect(heap("RUNNER")).toBe(768);
    expect(heap("RUNNER") + runAllowance).toBeLessThanOrEqual(limit("RUNNER"));
    // The Host and its engine at their old spaces together stay within the Host's ceiling only
    // with the engine's workerd and young generations beside them; the engine goes first if not.
    expect(heap("HOST") + heap("PLUGIN_ENGINE")).toBeLessThan(limit("HOST"));
    // PostgreSQL's shared buffers: a quarter of its ceiling.
    expect(limits.OPENSTEER_HOME_PG_SHARED_BUFFERS).toBe(`${Math.floor(limit("POSTGRES") / 4)}MB`);
  }
});

it("hands each Home service and the plugin engine their old space, and PostgreSQL its buffers and connections", () => {
  const override = parse(read("compose.managed.yaml")) as {
    services: Record<string, { environment?: Record<string, string> }>;
  };
  expect(override.services.host?.environment).toMatchObject({
    OPENSTEER_NODE_OLD_SPACE_MB: "${OPENSTEER_HOME_HEAP_HOST:?Machine limits required}",
    OPENSTEER_PLUGIN_ENGINE_OLD_SPACE_MB:
      "${OPENSTEER_HOME_HEAP_PLUGIN_ENGINE:?Machine limits required}",
  });
  expect(override.services.runner?.environment?.OPENSTEER_NODE_OLD_SPACE_MB).toBe(
    "${OPENSTEER_HOME_HEAP_RUNNER:?Machine limits required}",
  );
  expect(override.services["channel-runtime"]?.environment?.OPENSTEER_NODE_OLD_SPACE_MB).toBe(
    "${OPENSTEER_HOME_HEAP_CHANNEL:?Machine limits required}",
  );
  const base = parse(read("compose.yaml")) as { services: { postgres: { command: string[] } } };
  expect(base.services.postgres.command).toEqual([
    "postgres",
    "-c",
    "listen_addresses=",
    "-c",
    "unix_socket_directories=/var/run/postgresql",
    "-c",
    "max_connections=24",
    "-c",
    "shared_buffers=${OPENSTEER_HOME_PG_SHARED_BUFFERS:-128MB}",
    "-c",
    "maintenance_work_mem=${OPENSTEER_HOME_PG_MAINTENANCE_MEMORY:-64MB}",
    "-c",
    "max_parallel_maintenance_workers=${OPENSTEER_HOME_PG_MAINTENANCE_HELPERS:-2}",
    "-c",
    "wal_level=minimal",
    "-c",
    "max_wal_senders=0",
    "-c",
    "max_replication_slots=0",
    "-c",
    "max_logical_replication_workers=0",
    "-c",
    "jit=off",
  ]);
  // A command that creates no container still names every variable Compose requires.
  const unused = execFileSync(
    "bash",
    ["-c", 'source "$1"; home_limits_unused', "limits", join(home, "common.sh")],
    { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: tmpdir() } },
  );
  for (const name of ["HOST", "PLUGIN_ENGINE", "RUNNER", "CHANNEL"])
    expect(unused).toContain(`OPENSTEER_HOME_HEAP_${name}=`);
});

it("gives a 4 GiB machine's Host room for the plugin engine a connected agent's call wakes, beside one Run", () => {
  // At a Host limit of 640 MiB on the scratch e2-medium, one connected agent's discover woke the
  // plugin engine: the Host's container sat at its limit and the kernel killed the engine four
  // times, while 2.5 GiB of the machine stayed free.
  for (const memory of [3866, 3908, 3916, 4096]) {
    const limits = homeLimits(memory, 2);
    expect(mebibytes(limits.OPENSTEER_HOME_LIMIT_HOST_MEMORY!), `${memory}`).toBeGreaterThan(
      peak.host + peak.plugin,
    );
    expect(mebibytes(limits.OPENSTEER_HOME_LIMIT_RUNNER_MEMORY!)).toBeGreaterThanOrEqual(
      peak.runner + runAllowance,
    );
    // A Run and the plugin engine at their peaks together still leave the kernel its 768 MiB.
    expect(768 + ordinary + runAllowance).toBeLessThanOrEqual(memory);
  }
});

it("gives PostgreSQL what the machine has where no Run is on it, and more than its measured peak everywhere", () => {
  // The most 100 to 300 agents were measured to take with 64 MB of shared buffers (2026-12-24):
  // 240 MiB, of which 176 beside the buffers. Building the search index of 120,000 messages takes
  // its whole maintenance memory beside that.
  const backends = 176;
  for (const [memory, runs] of [
    [soldMachine.memTotalMib, "here"],
    [soldMachine.memTotalMib, "elsewhere"],
    [7000, "here"],
    [7000, "elsewhere"],
    [16384, "elsewhere"],
  ] as const) {
    const limits = homeLimits(memory, 2, runs);
    const limit = mebibytes(limits.OPENSTEER_HOME_LIMIT_POSTGRES_MEMORY!);
    const setting = (name: string) => Number(/^(\d+)MB$/u.exec(limits[name]!)?.[1]);
    const buffers = setting("OPENSTEER_HOME_PG_SHARED_BUFFERS");
    const maintenance = setting("OPENSTEER_HOME_PG_MAINTENANCE_MEMORY");
    // An index is built by one process: two helpers would take the maintenance memory twice more.
    expect(limits.OPENSTEER_HOME_PG_MAINTENANCE_HELPERS).toBe("0");
    expect(maintenance).toBeGreaterThanOrEqual(64);
    expect(backends + buffers + maintenance, `${memory} ${runs}`).toBeLessThanOrEqual(limit * 0.9);
  }
  // Without Runs on the machine, all it has while the others are at their ordinary peaks.
  const alone = homeLimits(soldMachine.memTotalMib, 2, "elsewhere");
  expect(mebibytes(alone.OPENSTEER_HOME_LIMIT_POSTGRES_MEMORY!)).toBe(
    soldMachine.memTotalMib -
      kept(soldMachine.memTotalMib) -
      peak.host -
      peak.plugin -
      peak.channel -
      peak.gateway,
  );
  expect(composeEnvironment(["managed", "personal-linux"])).toContain(
    "OPENSTEER_HOME_LIMIT_POSTGRES_MEMORY=2068m",
  );
  expect(composeEnvironment(["managed"])).toContain("OPENSTEER_HOME_LIMIT_POSTGRES_MEMORY=416m");
});

it("keeps the whole room of a browser of its own free on an 8 GiB machine, and refuses a smaller one", () => {
  const browser = 4096 + 128;
  for (const memory of [7168, 7800, 7941, 8192, 16384]) {
    const own = homeLimits(memory, 2, "elsewhere", "own");
    const without = homeLimits(memory, 2, "elsewhere");
    const limit = (name: string) => mebibytes(own[`OPENSTEER_HOME_LIMIT_${name}_MEMORY`]!);
    // At their peaks, PostgreSQL at its whole limit, all of them fit beside the kernel's room.
    expect(
      kept(memory) +
        peak.host +
        peak.plugin +
        peak.channel +
        peak.gateway +
        limit("POSTGRES") +
        browser,
      `${memory}`,
    ).toBeLessThanOrEqual(memory);
    expect(limit("POSTGRES")).toBeGreaterThanOrEqual(2 * peak.postgres);
    // Nothing but PostgreSQL's share pays for it.
    for (const name of Object.keys(own).filter((name) => !/POSTGRES|_PG_/u.test(name)))
      expect(own[name], name).toBe(without[name]);
  }
  expect(() => homeLimits(7167, 2, "elsewhere", "own")).toThrow(/at least 7168 MiB/u);
  expect(() => homeLimits(soldMachine.memTotalMib, 2, "elsewhere", "own")).toThrow(/too small/u);
  // The room kept free is the limit the browser has.
  expect(read("compose.yaml")).toContain("mem_limit: ${OPENSTEER_HOME_BROWSER_MEMORY:-4g}");
});

/**
 * The machine Opensteer sells, as Linux reported it: Compute Engine's e2-medium (4 GiB), its
 * MemTotal read on the scratch Cloud Computer on 2026-11-25.
 */
const soldMachine = { type: "e2-medium", memTotalMib: 3908, read: "2026-11-25" } as const;

/** home_limits as a start runs it: what it prints for Compose, what it says, and whether it ran. */
function homeStart(memoryMib: number) {
  const result = spawnSync(
    "bash",
    ["-c", 'source "$1"; home_limits "$2" 2', "limits", join(home, "common.sh"), `${memoryMib}`],
    { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: tmpdir() } },
  );
  return { status: result.status, said: result.stderr.trim(), printed: result.stdout };
}

it("refuses only a machine of a smaller class, and says why and what it needs", () => {
  expect(() => homeLimits(2048, 1)).toThrow(/too small/u);
  expect(homeStart(3583)).toMatchObject({
    status: 1,
    said: "This machine (3583 MiB) is too small for a Cloud Computer's Home: it needs at least 3584 MiB.",
  });
  expect(() => homeLimits(4096, 0)).toThrow(/CPU/u);
});

it("starts a machine short of the ordinary peaks, the shortfall out of the kept room, said at start", () => {
  for (const memory of [3584, 3700, 3865]) {
    const start = homeStart(memory);
    expect(start.status, `${memory}`).toBe(0);
    const short = 768 + ordinary + runAllowance - memory;
    expect(start.said).toBe(
      `This machine has ${short} MiB less than the Home's ordinary peaks; the system's reserve is ${768 - short} MiB.`,
    );
    // The same ceilings as a machine with its full kept room: only the system's reserve gave way.
    expect(start.printed).toBe(homeStart(3866).printed);
  }
  // The floor's kept room: 486 MiB.
  expect(homeStart(3584).said).toMatch(/the system's reserve is 486 MiB\.$/u);
  // A machine with room for every ordinary peak says nothing.
  expect(homeStart(3866).said).toBe("");
  expect(homeStart(soldMachine.memTotalMib).said).toBe("");
});

it("keeps the machine Opensteer sells well above the floor, so an OS update cannot make it refuse", () => {
  // The lowest memory the Home starts on, found from the rule itself.
  let low = 1024;
  let high: number = soldMachine.memTotalMib;
  expect(homeStart(high).status).toBe(0);
  expect(homeStart(low).status).not.toBe(0);
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (homeStart(middle).status === 0) high = middle;
    else low = middle;
  }
  expect(high).toBe(3584);
  // A rule that brings the floor within 150 MiB of the sold machine fails here.
  expect(
    soldMachine.memTotalMib - high,
    `${soldMachine.type}, read ${soldMachine.read}`,
  ).toBeGreaterThanOrEqual(150);
});

it("lets the kernel take a Run or the plugin engine before the Host or PostgreSQL, on every Linux Home", () => {
  for (const markers of [[], ["managed"]]) {
    const services = mergedServices(markers);
    expect(services.host?.oom_score_adj).toBe(-500);
    expect(services.postgres?.oom_score_adj).toBe(-500);
    // The Runner itself keeps the default; each Run's process tree raises its own to 1000.
    expect(services.runner?.oom_score_adj).toBe(undefined);
  }
});

it("applies the machine's limits on a managed Cloud Computer only, never on a self-hosted Home", () => {
  const override = parse(read("compose.managed.yaml")) as {
    services: Record<string, Record<string, unknown>>;
  };
  for (const [service, name] of Object.entries(managedServices))
    expect(override.services[service]).toMatchObject({
      cpus: `\${OPENSTEER_HOME_LIMIT_${name}_CPUS:?Machine limits required}`,
      mem_limit: `\${OPENSTEER_HOME_LIMIT_${name}_MEMORY:?Machine limits required}`,
      memswap_limit: `\${OPENSTEER_HOME_LIMIT_${name}_MEMORY:?Machine limits required}`,
    });
  // The self-hosted recipe keeps its own limits and their OPENSTEER_HOME_* overrides, and no
  // file counts Runs.
  expect(read("compose.yaml")).not.toContain("OPENSTEER_HOME_LIMIT_");
  for (const file of ["compose.yaml", "compose.managed.yaml", "common.sh"])
    expect(read(file)).not.toContain("RUNS");
  expect(composeEnvironment(["managed"])).toContain("OPENSTEER_HOME_LIMIT_RUNNER_MEMORY=2638m");

  expect(composeEnvironment([]).join("\n")).not.toContain("OPENSTEER_HOME_LIMIT_");
});

/**
 * The environment `common.sh`'s compose() gives Docker Compose when it starts the Home, on a
 * 4 GiB two-CPU machine.
 */
function composeEnvironment(markers: readonly string[]): string[] {
  const directory = mkdtempSync(join(tmpdir(), "opensteer-home-limits-"));
  try {
    writeFileSync(join(directory, "config.env"), "COMPOSE_PROJECT_NAME='shape'\n");
    for (const marker of markers) writeFileSync(join(directory, marker), "");
    const printed = execFileSync(
      "bash",
      [
        "-c",
        `source "$1"; machine_size() { echo ${markers.includes("own-browser") ? 8192 : 4096} 2; }; env() { printf '%s\\n' "$@"; }; compose up -d`,
        "shape",
        join(home, "common.sh"),
      ],
      { env: { ...process.env, OPENSTEER_HOME_DIR: directory }, encoding: "utf8" },
    );
    return printed.split("\n").filter((line) => /^[A-Z_]+=/u.test(line));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Each service's settings once Compose merges the files `common.sh` names for these markers. */
function mergedServices(markers: readonly string[]): Record<string, Record<string, unknown>> {
  const merged: Record<string, Record<string, unknown>> = {};
  for (const file of composeFiles(markers)) {
    const { services } = parse(read(file)) as {
      services: Record<string, Record<string, unknown>>;
    };
    for (const [name, settings] of Object.entries(services))
      merged[name] = { ...merged[name], ...settings };
  }
  return merged;
}

it("rotates readable Docker logs for every Home service", () => {
  for (const markers of [[], ["managed"], ["managed", "personal-linux", "own-browser"]]) {
    const services = composeAvailable ? composeConfig(markers) : mergedServices(markers);
    for (const [name, service] of Object.entries(services))
      expect(service, name).toMatchObject({
        logging: { driver: "json-file", options: { "max-size": "20m", "max-file": "3" } },
      });
  }
});

it("starts no local browser and no local browser egress on a Cloud Computer", () => {
  const managed = mergedServices(["managed"]);
  // Neither the person's profiles nor Chromium run in the VM, and nothing can leave through a
  // local browser proxy on the VM's own address: Compose creates no container for either.
  expect(managed["browser-runtime"]?.scale).toBe(0);
  expect(managed["browser-egress"]?.scale).toBe(0);
  for (const service of ["postgres", "host", "gateway", "runner", "channel-runtime"])
    expect(managed[service]?.scale).toBeUndefined();
  expect(runningServices(["managed"])).toEqual(["host", "gateway", "runner", "channel-runtime"]);
  // A self-hosted Home keeps its browser exactly as before.
  for (const markers of [[], ["secrets/egress_url"]]) {
    const services = mergedServices(markers);
    expect(services["browser-runtime"]?.scale).toBeUndefined();
    expect(services["browser-egress"]?.scale).toBeUndefined();
    expect(runningServices(markers)).toEqual([
      "host",
      "gateway",
      "runner",
      "browser-runtime",
      "browser-egress",
      "channel-runtime",
    ]);
  }
  // With a Linux computer of the owner's own, no Runner starts here.
  expect(mergedServices(["managed", "personal-linux"]).runner?.scale).toBe(0);
  // Agent home is then on that computer, whose user cannot make a folder outside their own.
  expect(mergedServices(["managed", "personal-linux"]).host?.environment).toMatchObject({
    OPENSTEER_AGENT_HOME: "/home/opensteer/Opensteer",
  });
  expect(runningServices(["managed", "personal-linux"])).toEqual([
    "host",
    "gateway",
    "channel-runtime",
  ]);
  // Its own browser runs beside it only where the Account said so, as a device of its own.
  const markers = ["managed", "personal-linux", "own-browser"];
  const own = mergedServices(markers);
  expect(runningServices(markers)).toEqual([
    "host",
    "gateway",
    "browser-runtime",
    "browser-egress",
    "channel-runtime",
  ]);
  expect([own.runner, own["browser-runtime"], own["browser-egress"]].map((s) => s?.scale)).toEqual([
    0, 1, 1,
  ]);
  const base = mergedServices([])["browser-runtime"]!;
  for (const wall of ["security_opt", "cap_drop", "mem_limit", "network_mode", "volumes"])
    expect(own["browser-runtime"]?.[wall], wall).toEqual(base[wall]);
  expect(own["browser-runtime"]?.oom_score_adj).toBeGreaterThan(0);
  // The own-browser overlay mounts its root filesystem read-only with two tmpfs mounts.
  expect(own["browser-runtime"]?.read_only).toBe(true);
  expect(own["browser-runtime"]?.tmpfs).toHaveLength(2);
  const { services } = parse(read("compose.own-browser.yaml")) as {
    services: Record<string, { environment: Record<string, string> }>;
  };
  const { environment } = services["browser-runtime"]!;
  // The key that is the device lies on a volume that outlives the container and is backed up.
  expect(environment.OPENSTEER_BROWSER_RUNTIME_DATA_DIR).toMatch(
    /^\/var\/lib\/opensteer\/browser\/\.opensteer-runtime\//u,
  );
  expect(base.volumes).toEqual(["browser-profiles:/var/lib/opensteer/browser"]);
  expect(environment.OPENSTEER_RUNNER_ENROLLMENT_TOKEN_FILE).toBe(
    services.host!.environment.OPENSTEER_INITIAL_BROWSER_RUNNER_ENROLLMENT_TOKEN_FILE,
  );
  // Maintenance and update count what runs, not the six images, or a managed Home would be torn
  // down and restarted on every maintenance pass and could never update.
  expect(read("opensteer-home")).toContain('pod_healthy "$snapshot"');
  expect(read("common.sh")).toMatch(/^pod_healthy\(\) \{\n(?:.*\n)*?.*running_services/mu);
  expect(read("common.sh")).toMatch(/^service_images\(\) \{\n(?:.*\n)*?.*running_services/mu);
});

it("only adds to what every Home has, since Docker Compose cannot be trusted to take away", () => {
  const files = readdirSync(home).filter((name) => /^compose\..*yaml$/u.test(name));
  expect(files.length).toBeGreaterThan(5);
  for (const file of files) expect(read(file), file).not.toMatch(/!(?:reset|override)/u);
  // The Host's secrets, whole in each of the two files a Home has exactly one of.
  const secrets = (file: string) =>
    (parse(read(file)) as { services: { host: { secrets?: string[] } } }).services.host.secrets;
  expect(secrets("compose.yaml")).toBeUndefined();
  expect(secrets("compose.local-runner.yaml")).toContain("main_token");
  expect(secrets("compose.personal-linux.yaml")).toEqual(
    secrets("compose.local-runner.yaml")!.filter((name) => name !== "main_token"),
  );
});

it.skipIf(!composeAvailable)(
  "gives each kind of Home its own Runner token and browser or none, as Compose itself reads the files",
  () => {
    const token = "OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN_FILE";
    const bridge = [
      "OPENSTEER_BROWSER_BRIDGE_URL",
      "OPENSTEER_BROWSER_BRIDGE_TOKEN_FILE",
      "OPENSTEER_BROWSER_RUNTIME_ID",
    ];
    const own = composeConfig(["managed", "personal-linux", "own-browser"]);
    expect(own.host!.secrets!.map((secret) => secret.source).sort()).toEqual(
      composeConfig(["managed", "personal-linux"])
        .host!.secrets!.map((secret) => secret.source)
        .concat("browser_token")
        .sort(),
    );
    expect(own["browser-runtime"]!.scale).toBe(1);
    expect(own["browser-runtime"]!.environment).toMatchObject({
      OPENSTEER_BROWSER_PROXY_URL: "http://127.0.0.1:4313",
      OPENSTEER_BROWSER_RELAY_HOST_URL: "http://127.0.0.1:4310",
      OPENSTEER_CHROMIUM_SANDBOX: "true",
    });
    for (const [markers, localRunner, localBrowser] of [
      [[], true, true],
      [["managed"], true, false],
      [["managed", "personal-linux"], false, false],
    ] as const) {
      const { host, runner } = composeConfig(markers);
      const secrets = host!.secrets!.map((secret) => secret.source);
      expect(host!.environment).toMatchObject({ OPENSTEER_DEPLOYMENT_KIND: "personal" });
      expect(secrets).toContain("messaging_token");
      expect(token in host!.environment).toBe(localRunner);
      expect(secrets.includes("main_token")).toBe(localRunner);
      expect(host!.environment.OPENSTEER_MANAGED_HOME_PERSONAL_LINUX).toBe(
        localRunner ? undefined : "true",
      );
      expect(runner!.scale).toBe(localRunner ? undefined : 0);
      for (const name of bridge) expect(name in runner!.environment, name).toBe(localBrowser);
    }
  },
);

/** The services as this machine's own Docker Compose reads the files of a Home with these markers. */
function composeConfig(markers: readonly string[]) {
  const directory = mkdtempSync(join(tmpdir(), "opensteer-home-compose-"));
  try {
    const images = ["HOST", "GATEWAY", "RUNNER", "BROWSER_RUNTIME", "BROWSER_EGRESS"]
      .concat("CHANNEL_RUNTIME")
      .map((name) => [`OPENSTEER_HOME_${name}_IMAGE`, `example.invalid/${name.toLowerCase()}:1`]);
    const limits = composeEnvironment(markers)
      .filter((line) => line.startsWith("OPENSTEER_"))
      .map((line) => line.split("=") as [string, string]);
    const printed = execFileSync(
      "docker",
      [
        "compose",
        "--project-directory",
        directory,
        ...composeFiles(markers).flatMap((file) => ["-f", join(home, file)]),
        "config",
        "--format",
        "json",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          OPENSTEER_HOME_HOSTNAME: "home.example.test",
          ...Object.fromEntries([...images, ...limits]),
        },
      },
    );
    return (
      JSON.parse(printed) as {
        services: Record<
          string,
          {
            environment: Record<string, string>;
            scale?: number;
            secrets?: { source: string }[];
          }
        >;
      }
    ).services;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** `running_services` from `common.sh` for a Home directory holding these markers. */
function runningServices(markers: readonly string[]): string[] {
  const directory = mkdtempSync(join(tmpdir(), "opensteer-home-running-"));
  try {
    mkdirSync(join(directory, "secrets"));
    for (const marker of markers) writeFileSync(join(directory, marker), "");
    return execFileSync(
      "bash",
      ["-c", 'source "$1"; running_services', "running", join(home, "common.sh")],
      {
        env: { ...process.env, OPENSTEER_HOME_DIR: directory },
        encoding: "utf8",
      },
    )
      .trim()
      .split("\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it("checks health quickly only while a service starts, then every 30 s, and never with Node", () => {
  for (const markers of [[], ["managed"]]) {
    const services = mergedServices(markers);
    for (const [name, service] of Object.entries(services)) {
      const health = service.healthcheck as Record<string, unknown> | undefined;
      if (!health) continue;
      // An idle Home spent about 0.4 of a core on 3 s checks that each started Node.
      expect(health.interval, name).toBe("30s");
      // A start waited 3.9 of its 12 s for the next of its 2 s checks.
      expect(health.start_interval, name).toBe("500ms");
      expect(health.start_period, name).toBe("60s");
      expect(health.retries, name).toBe(2);
      const test = (health.test as string[]).join(" ");
      expect(test, name).not.toMatch(/(^|[\s/])node(\s|$)/u);
    }
  }
});

it("lets an operator stop and inspect a Home on any machine, even one too small to start it", () => {
  const directory = mkdtempSync(join(tmpdir(), "opensteer-home-small-"));
  try {
    writeFileSync(join(directory, "config.env"), "COMPOSE_PROJECT_NAME='shape'\n");
    for (const marker of ["managed"]) writeFileSync(join(directory, marker), "");
    const run = (subcommand: string) =>
      spawnSync(
        "bash",
        [
          "-c",
          `source "$1"; machine_size() { echo 1024 1; }; env() { printf '%s\\n' "$@"; }; compose ${subcommand}`,
          "small",
          join(home, "common.sh"),
        ],
        { env: { ...process.env, OPENSTEER_HOME_DIR: directory }, encoding: "utf8" },
      );
    for (const subcommand of ["down", "stop", "logs", "ps", "config", "pull"])
      expect(run(subcommand).status, subcommand).toBe(0);
    // Only what creates or starts containers needs the machine's limits.
    for (const subcommand of ["up -d", "create", "start", "restart", "run --rm host true"])
      expect(run(subcommand).stderr, subcommand).toMatch(/too small/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("keeps a Cloud Computer's gateway on its own machine, with a certificate of its own", () => {
  const install = read("install.sh");
  const managed = install.slice(install.indexOf("if [[ -n $managed ]]; then\n"));
  expect(managed).toMatch(
    /^if.*\n(?: {2}#.*\n)+ {2}local_tls=true\n {2}OPENSTEER_HOME_BIND_IP=127\.0\.0\.1\n/u,
  );
  // Both published ports follow that address.
  expect(read("compose.yaml").match(/\$\{OPENSTEER_HOME_BIND_IP:-0\.0\.0\.0\}:/gu)).toHaveLength(2);
});

const logOptions = "--log-driver json-file --log-opt max-size=20m --log-opt max-file=3";

it("also rotates Docker logs for backups and update checks outside Compose", () => {
  const directory = mkdtempSync(join(tmpdir(), "opensteer-home-logs-"));
  try {
    writeFileSync(join(directory, "images.env"), "OPENSTEER_HOME_HOST_IMAGE=example.test/host\n");
    const result = spawnSync(
      "bash",
      [
        "-c",
        `source "$1/common.sh"; source "$1/backup.sh"
         docker() { echo "$*" >&2; echo migration; }
         postgres_tool() { echo migration; }
         staging=$2 backup_mounts=() volume_args=()
         restic_container true
         restic_container create true
         same_migrations "$2"`,
        "logs",
        home,
        directory,
      ],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    const commands = result.stderr.trim().split("\n");
    expect(commands).toHaveLength(3);
    for (const command of commands) expect(command).toContain(logOptions);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("neither pulls nor checks the two browser images on a Cloud Computer, which never runs them", () => {
  const directory = mkdtempSync(join(tmpdir(), "opensteer-home-images-"));
  try {
    for (const marker of ["managed"]) writeFileSync(join(directory, marker), "");
    writeFileSync(join(directory, "images.env"), "OPENSTEER_HOME_VERSION=1.2.3\n");
    const images = Object.fromEntries(
      ["host", "gateway", "runner", "browser-runtime", "browser-egress", "channel-runtime"].map(
        (service) => [service, { image: `example.test/${service}@sha256:${"a".repeat(64)}` }],
      ),
    );
    const log = join(directory, "calls.log");
    const run = (call: string) =>
      spawnSync(
        "bash",
        [
          "-c",
          `source "$1"; calls=$2
           compose() { printf 'compose %s\\n' "$*" >> "$calls"; [[ $1 == config ]] && printf '%s' '${JSON.stringify({ services: images })}'; return 0; }
           docker() { printf 'docker %s\\n' "$*" >> "$calls"; [[ $* == *release.json* ]] && echo '{"version":"1.2.3"}'; [[ $* == *oci.json* ]] && echo '{}'; return 0; }
           ${call}`,
          "images",
          join(home, "common.sh"),
          log,
        ],
        { env: { ...process.env, OPENSTEER_HOME_DIR: directory }, encoding: "utf8" },
      );
    expect(run(`fetch_release_images "${directory}/images.env" false`).status).toBe(0);
    expect(run(`check_release_stamps "${directory}/images.env"`).status).toBe(0);
    expect(run(`install_sandbox_policies "${directory}"`).status).toBe(0);
    const calls = readFileSync(log, "utf8");
    for (const command of calls.split("\n").filter((line) => line.startsWith("docker run ")))
      expect(command).toContain(logOptions);
    expect(calls).toContain("compose pull --quiet postgres host gateway runner channel-runtime\n");
    expect(calls).not.toMatch(/browser-(runtime|egress)@sha256/u);
    expect(calls).toContain("runner@sha256");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
