// What a maintenance pass (`opensteer-home maintain`, every 15 s) does when part of a Home died: it
// starts again what died and what stands on it, and leaves the rest running. PostgreSQL outlives its
// Host. A container that stopped is started again, not made anew, so the log of its last minutes stays.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const source = join(import.meta.dirname, "../deploy/home");
const joined = ["gateway", "runner", "channel-runtime"];
let work: string;
let home: string;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "opensteer-home-mend-")));
  home = join(work, "home");
  mkdirSync(home);
  mkdirSync(join(work, "pod"));
  writeFileSync(join(home, "config.env"), "OPENSTEER_HOME_HOSTNAME=cc.example.test\n");
  writeFileSync(join(home, "managed"), "");
  // What runs: work/pod/<service> holds "STATE HEALTH PID".
  for (const [index, service] of ["postgres", "host", ...joined].entries())
    writeFileSync(join(work, "pod", service), `running healthy ${11 + index}\n`);
  writeFileSync(join(home, "host.pid"), "12\n");
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** The real maintain branch. Only its root check, its lock and Docker itself are stood in for. */
function maintain(fails = "", byTimer = false, dockerEvents = "sleep 0.2; echo c1; exec sleep 30", kills = "") {
  rmSync(join(work, "events"), { force: true });
  const command = readFileSync(join(source, "opensteer-home"), "utf8");
  const prelude = /^\[\[ \$EUID == 0 \]\][^\n]*\n[\s\S]*?\n {2}exit 1\nfi\n/mu;
  expect(command).toMatch(prelude);
  const standIn = `
pod=${JSON.stringify(join(work, "pod"))} events=${JSON.stringify(join(work, "events"))} fails=${JSON.stringify(fails)} kills=${JSON.stringify(kills)}
sync() { :; }
lock_release() { :; }
recover_home() { :; }
host_is_superseded() { return 1; }
publish_machine_status() { :; }
flock() { echo "lock $*" >> "$events"; }
sleep() { [[ $1 != 15 ]] || echo 'sleeps 15' >> "$events"; [[ $1 == 15 ]] || command sleep "$1"; }

write_caddyfile() { :; }
prepare_runner_apparmor() { :; }
stranded_services() { :; }
check_firewall() { [[ ! -e ${JSON.stringify(join(work, "open"))} ]]; }
apply_firewall() { rm -f ${JSON.stringify(join(work, "open"))}; }
readlink() { if [[ $1 == /proc/* ]]; then echo "net:[$1]"; else command readlink "$@"; fi; }
host_pid() { cut -d' ' -f3 "$pod/host"; }
host_container() { echo c1; }
pod_snapshot() { local f; for f in "$pod"/*; do [[ -f $f ]] && printf '%s %s\\n' "\${f##*/}" "$(cat "$f")"; done; return 0; }
compose() {
  local action=$1 service services=() waits=false
  shift
  [[ " $* " != *" --wait "* ]] || waits=true
  while (($#)); do case $1 in --wait-timeout | --pull) shift 2 ;; -*) shift ;; *) services+=("$1"); shift ;; esac; done
  if [[ $action == "$fails" ]]; then echo "$action fails" >> "$events"; return 1; fi
  ((\${#services[@]})) || services=(postgres host gateway runner channel-runtime)
  case $action in
    down) echo down >> "$events"; rm -f -- "$pod"/* ;;
    logs) ;;
    rm) for service in "\${services[@]}"; do [[ ! -f $pod/$service ]] || echo "removes $service" >> "$events"; rm -f -- "$pod/$service"; done ;;
    stop) for service in "\${services[@]}"; do [[ ! -f $pod/$service || $(cat "$pod/$service") == exited* ]] || echo "stops $service" >> "$events"; [[ ! -f $pod/$service ]] || echo 'exited none 0' > "$pod/$service"; done ;;
    up) for service in "\${services[@]}"; do
        if [[ ! -f $pod/$service ]]; then echo "creates $service" >> "$events"
        elif [[ $(cat "$pod/$service") == exited* ]]; then echo "starts $service" >> "$events"
        else continue; fi
        echo 'running healthy 99' > "$pod/$service"
        [[ $service != "$kills" ]] || { kills=''; echo 'exited none 0' > "$pod/host"; echo 'host dies again' >> "$events"; }
      done
      # Docker Compose waits for every service it was given, and does not see that the Host is gone.
      if $waits && [[ " \${services[*]} " == *" gateway "* && $(cat "$pod/host") == exited* ]]; then echo 'waits 240 s' >> "$events"; return 1; fi ;;
  esac
}
`;
  const testable = command
    .replace(
      prelude,
      `own=${JSON.stringify(join(source, "opensteer-home"))}\nhome_dir=${JSON.stringify(home)}\n`,
    )
    .replace('case "${1:-}" in', `${standIn}case "\${1:-}" in`);
  expect(testable).toContain(standIn);
  const path = join(work, "opensteer-home");
  writeFileSync(path, testable, { mode: 0o700 });
  const bin = join(work, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "docker"),
    // As Docker 29 does it: an event has no ID of its own, only its container has one.
    `#!/bin/bash\necho "docker $1" >> ${JSON.stringify(join(work, "events"))}\n[[ "$*" != *'{{.ID}}'* ]] || exit 1\n${dockerEvents}\n`,
    { mode: 0o700 },
  );
  const { INVOCATION_ID: _, ...own } = process.env;
  const env = { ...own, PATH: `${bin}:${process.env.PATH}` };
  const began = Date.now();
  const done = spawnSync("bash", [path, "maintain"], {
    encoding: "utf8",
    env: byTimer ? { ...env, INVOCATION_ID: "1" } : env,
  });
  const events = join(work, "events");
  return {
    status: done.status,
    stderr: done.stderr,
    ms: Date.now() - began,
    events: existsSync(events) ? readFileSync(events, "utf8").trim().split("\n") : [],
  };
}
const dies = (service: string, state = "exited none 0") =>
  writeFileSync(join(work, "pod", service), `${state}\n`);
const remade = joined.flatMap((service) => [`removes ${service}`, `creates ${service}`]);

it("leaves a Home where everything is healthy alone", () => {
  expect(maintain()).toMatchObject({ status: 0, events: [] });
});

it("starts a Host that died again, and what joined it anew; its database runs on", () => {
  dies("host");
  const { status, stderr, events } = maintain();
  expect(status, stderr).toBe(0);
  expect(events.toSorted()).toEqual(["starts host", ...remade].toSorted());
  expect(readFileSync(join(work, "pod", "postgres"), "utf8")).toBe("running healthy 11\n");
  // Nothing that joins the Host starts before the Host does.
  for (const service of joined)
    expect(events.indexOf(`creates ${service}`)).toBeGreaterThan(events.indexOf("starts host"));
});

it("stops a Host that hangs, or that another PID took the place of, before it starts it again", () => {
  dies("host", "running unhealthy 12");
  expect(maintain().events).toEqual(expect.arrayContaining(["stops host", "starts host"]));
  writeFileSync(join(home, "host.pid"), "7\n");
  const { events } = maintain();
  expect(events).toEqual(expect.arrayContaining(["stops host", "starts host"]));
  expect(events.join()).not.toMatch(/postgres|down/u);
});

it("starts the Host again after a database that died: it stood on it", () => {
  dies("postgres");
  const { events } = maintain();
  expect(events.toSorted()).toEqual(
    ["stops host", "starts postgres", "starts host", ...remade].toSorted(),
  );
  expect(events.indexOf("starts host")).toBeGreaterThan(events.indexOf("starts postgres"));
});

it("makes only the service anew that died beside a healthy Host", () => {
  dies("channel-runtime");
  expect(maintain().events).toEqual(["removes channel-runtime", "creates channel-runtime"]);
});

it("removes a service that does not belong to this Home, and does not come back to it", () => {
  dies("browser-runtime", "running healthy 40");
  expect(maintain().events).toEqual(["removes browser-runtime"]);
  expect(maintain().events).toEqual([]);
});

it("falls back to a clean start of the whole Home when the mending itself fails", () => {
  dies("host");
  const { events } = maintain("rm");
  expect(events.slice(0, 2)).toEqual(["rm fails", "down"]);
  expect(events).toEqual(
    expect.arrayContaining(["creates postgres", "creates host", "creates gateway"]),
  );
});

it("does not wait for the others when the Host dies again while they start", () => {
  dies("host");
  const { status, events } = maintain("", false, undefined, "gateway");
  // The pass ends at once with a Home that is down whole; the timer's next pass starts it.
  expect(events).toContain("host dies again");
  expect(events).not.toContain("waits 240 s");
  expect(events.at(-1)).toBe("down");
  expect(status).not.toBe(0);
  expect(maintain().events).toEqual(expect.arrayContaining(["creates postgres", "creates host"]));
});

it("rests after a pass by the timer until a container dies, without the Home's lock", () => {
  const { status, stderr, ms, events } = maintain("", true);
  expect(status, stderr).toBe(0);
  expect(events).toEqual(["lock -u 9", "docker events"]);
  expect(ms).toBeLessThan(8_000);
  // The timer starts the next pass at once: the pass itself is what waits.
  expect(readFileSync(join(source, "install-scheduler.sh"), "utf8")).toContain(
    "OnUnitInactiveSec=1s",
  );
});

it("still rests when Docker cannot tell what dies", () => {
  expect(maintain("", true, "exit 1").events).toEqual([
    "lock -u 9",
    "docker events",
    "sleeps 15",
  ]);
});
