// A Home's maintenance unit makes a pass and then waits until the next one is due (deploy/home
// await_maintenance): at once for what Docker says, within one tick for what it does not say, and
// after twenty ticks whatever was seen, should an event be lost.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const recipe = join(import.meta.dirname, "../deploy/home");
let work: string;
let home: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "opensteer-home-maintenance-"));
  home = join(work, "home");
  mkdirSync(home);
  writeFileSync(join(home, "config.env"), "COMPOSE_PROJECT_NAME='home-b'\n");
  writeFileSync(join(home, "host.pid"), "4242\n");
  writeFileSync(join(work, "rules"), "-A OUTPUT -j OPENSTEER-HOME\n");
  writeFileSync(join(work, "healthz"), '{"ok":true}\n');
  // Stands in for the Host's network namespace: its filter rules and its /healthz answer.
  writeFileSync(
    join(work, "nsenter"),
    `#!/usr/bin/env bash
echo "$4" >> "${work}/looked"
[[ $1 == -t && $2 == 4242 && $4 == bash ]] && cat "${work}/rules" "${work}/healthz" 2>/dev/null
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(work, "docker"),
    `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${work}/docker-args"\n`,
    { mode: 0o755 },
  );
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** Runs `script` with common.sh's functions; the firewall's own check passes unless it says not. */
function run(script: string) {
  const result = spawnSync(
    "bash",
    [
      "-c",
      `source "$1"; W=${JSON.stringify(work)}; check_firewall() { [[ ! -e $W/bad-rules ]]; }; ${script}`,
      "maintenance",
      join(recipe, "common.sh"),
    ],
    {
      encoding: "utf8",
      env: { ...process.env, OPENSTEER_HOME_DIR: home, PATH: `${work}:${process.env.PATH}` },
      timeout: 60_000,
    },
  );
  expect(result.signal, result.stderr).toBeNull();
  return result;
}
/** How often the Host's namespace was looked into. */
const looks = () =>
  existsSync(join(work, "looked"))
    ? readFileSync(join(work, "looked"), "utf8").trim().split("\n").length
    : 0;

/** Events that say `said` and then nothing, on a stream Docker keeps open. */
const saying = (...said: string[]) =>
  `exec 8< <(printf '%s\\n' ${said.map((line) => `'${line}'`).join(" ")}; exec sleep 50)
events=$!; trap 'kill "$events" 2>/dev/null' EXIT`;
const quiet = `exec 8< <(exec sleep 50); events=$!; trap 'kill "$events" 2>/dev/null' EXIT`;

it("asks Docker only for this Home's own containers that stop or whose health changes", () => {
  expect(run("pod_events").status).toBe(0);
  const asked = readFileSync(join(work, "docker-args"), "utf8").trim().split("\n");
  expect(asked[0]).toBe("events");
  const filters = asked.flatMap((arg, index) => (arg === "--filter" ? [asked[index + 1]] : []));
  expect(filters).toEqual([
    "type=container",
    "label=com.docker.compose.project=home-b",
    "label=com.docker.compose.oneoff=False",
    "event=die",
    "event=health_status",
  ]);
  // From before the pass on: what stops while the reader connects is still said.
  expect(Number(asked[asked.indexOf("--since") + 1])).toBeGreaterThan(Date.now() / 1000 - 60);
});

it("is due at once when a container stops or turns unhealthy", () => {
  for (const stream of [
    saying("die"),
    saying("health_status: unhealthy"),
    // Turning healthy is no reason; the stop after it is.
    saying("health_status: healthy", "die"),
  ]) {
    // A tick of a minute, the test's own limit: only the event can end this in time.
    expect(run(`maintenance_tick=60; ${stream}; await_maintenance`).status, stream).toBe(0);
  }
});

it("ends when Docker's events end, for the unit's timer to try again and never in a loop of its own", () => {
  const ended = run("maintenance_tick=60; exec 8< <(:); await_maintenance");
  expect(ended.status).toBe(1);
  expect(ended.stderr).toContain("Docker's events ended.");
  // So the unit ends too: nothing between the wait and the shell's own errexit takes the failure.
  const command = readFileSync(join(recipe, "opensteer-home"), "utf8");
  expect(command).toContain("set -euo pipefail");
  expect(command).toMatch(/^ {4}await_maintenance$/mu);
});

it("is due within a tick when a firewall rule is missing or changed, or the Host moved", () => {
  for (const change of [
    'echo > "$W/rules"',
    'echo "-A OUTPUT -j ACCEPT" >> "$W/rules"',
    `echo '{"ok":true,"superseded":true}' > "$W/healthz"`,
  ]) {
    writeFileSync(join(work, "rules"), "-A OUTPUT -j OPENSTEER-HOME\n");
    writeFileSync(join(work, "healthz"), '{"ok":true}\n');
    rmSync(join(work, "looked"), { force: true });
    // The change comes after the wait began, and before its first tick ends.
    const result = run(
      `maintenance_tick=0.2; ${quiet}
eval "$(declare -f host_view | sed '1s/host_view/look/')"
host_view() { look "$1"; [[ -e $W/changed ]] || { touch "$W/changed"; ${change}; }; }
await_maintenance; rm "$W/changed"`,
    );
    expect(result.status, change).toBe(0);
    expect(looks(), change).toBe(2);
  }
});

it("is due after a tick when the rules were already broken as the wait began", () => {
  // Broken between the pass and the wait: what is read then never becomes what is expected.
  writeFileSync(join(work, "bad-rules"), "");
  expect(run(`maintenance_tick=0.2; ${quiet}; await_maintenance`).status).toBe(0);
  expect(looks()).toBe(2);
});

it("is due after a tick when the Host moved just after the pass, before the wait began", () => {
  writeFileSync(join(work, "healthz"), '{"ok":true,"superseded":true}\n');
  expect(run(`maintenance_tick=0.2; ${quiet}; await_maintenance`).status).toBe(0);
  expect(looks()).toBe(2);
});

it("is due within a tick when a backup or an update left a result the Host was not handed", () => {
  writeFileSync(join(home, "last-update.json"), "{}");
  const result = run(`maintenance_tick=0.2; ${quiet}
touch -t 202601010000 "$home_dir/machine-status.last"; await_maintenance`);
  expect(result.status, result.stderr).toBe(0);
  expect(looks()).toBe(2);
});

it("is due after twenty ticks although nothing was said: an event may have been lost", () => {
  expect(run(`maintenance_tick=0.05; ${quiet}; await_maintenance`).status).toBe(0);
  expect(looks()).toBe(21);
  // The ticks are the present fifteen seconds: the longest a missing rule goes unnoticed.
  expect(run('echo "$maintenance_tick"').stdout).toBe("15\n");
});

it("lets a Home that moved away and is stopped rest, instead of passing again and again", () => {
  rmSync(join(home, "host.pid"));
  expect(run(`maintenance_tick=0.05; ${quiet}; await_maintenance`).status).toBe(0);
  expect(looks()).toBe(21);
});

it("hands the maintenance unit a pass that ends before the Home stops, and starts it after 15 s", () => {
  const units = join(work, "units");
  mkdirSync(units);
  const written = spawnSync(
    "bash",
    [join(recipe, "install-scheduler.sh"), home, "opensteer-home"],
    {
      encoding: "utf8",
      env: { ...process.env, OPENSTEER_HOME_UNITS_CHECK: units },
    },
  );
  expect(written.status, written.stderr).toBe(0);
  const service = readFileSync(join(units, "opensteer-home-maintain.service"), "utf8").split("\n");
  // Not a oneshot, whose start would be a job that never ends.
  expect(service).toContain("Type=exec");
  expect(service).toContain(`ExecStart=${home}/current/opensteer-home scheduled-maintain`);
  // Never against a Home that is not started, and stopped before the Home is: its own containers
  // stopping are not a Home that failed.
  for (const line of ["Requisite", "PartOf", "After"])
    expect(service).toContain(`${line}=opensteer-home.service`);
  // A pass that fails is tried again as before.
  expect(readFileSync(join(units, "opensteer-home-maintain.timer"), "utf8")).toContain(
    "OnUnitInactiveSec=15s",
  );
  for (const task of ["update", "backup"])
    expect(readFileSync(join(units, `opensteer-home-${task}.service`), "utf8")).toContain(
      "Type=oneshot",
    );
});
