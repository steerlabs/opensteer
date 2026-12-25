import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const home = join(import.meta.dirname, "../deploy/home");
let work: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "opensteer-firewall-"));
  // Stands in for nsenter: no rule is installed yet, and each restore is recorded.
  writeFileSync(
    join(work, "nsenter"),
    `#!/usr/bin/env bash
set -eu
shift 3
tool=$1
case " $* " in
  *" -C "*) exit 1 ;;
  *" -S "*) exit 1 ;;
esac
cat > "${work}/$tool"
`,
  );
  chmodSync(join(work, "nsenter"), 0o755);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** Runs firewall.sh apply for namespace 1234 and returns the IPv4 rules it would install. */
function apply() {
  const result = spawnSync("bash", [join(home, "firewall.sh"), "1234", "apply", "false"], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${work}:${process.env.PATH}` },
  });
  const restored = join(work, "iptables-restore");
  return {
    status: result.status,
    stderr: result.stderr,
    rules: existsSync(restored)
      ? readFileSync(restored, "utf8")
          .split("\n")
          .filter((line) => line.startsWith("-A OPENSTEER-HOME"))
      : [],
  };
}

it("denies private addresses to the Home", () => {
  const { status, rules } = apply();
  expect(status).toBe(0);

  expect(rules.filter((rule) => rule.endsWith("-j RETURN") && rule.includes(" -d "))).toEqual([
    "-A OPENSTEER-HOME -d 127.0.0.0/8 -o lo -j RETURN",
  ]);
});

const inHome = (directory: string, script: string) =>
  spawnSync("bash", ["-c", `source "$1"; ${script}`, "m", join(home, "common.sh")], {
    encoding: "utf8",
    env: { ...process.env, OPENSTEER_HOME_DIR: directory, PATH: `${work}:${process.env.PATH}` },
  });

it("reads the pod for a maintenance pass with two docker calls, as Compose would list it", () => {
  const directory = mkdtempSync(join(work, "home-"));
  writeFileSync(join(directory, "managed"), "");
  writeFileSync(join(directory, "config.env"), "");
  const calls = join(directory, "docker.log");
  const pod = (lines: string[]) =>
    writeFileSync(
      join(work, "docker"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${calls}"
case $1 in
  ps) printf '%s\\n' ${lines.map((_, index) => `c${index}`).join(" ")} ;;
  inspect) printf '%s\\n' ${lines.map((line) => `'${line}'`).join(" ")} ;;
esac
`,
      { mode: 0o755 },
    );
  const healthy = [
    "postgres running healthy 11",
    "host running healthy 12",
    "gateway running healthy 13",
    "runner running healthy 14",
    "channel-runtime running healthy 15",
  ];
  const check = () =>
    inHome(directory, 's=$(pod_snapshot) && snapshot_host_pid "$s" && pod_healthy "$s"');
  pod(healthy);
  expect(check()).toMatchObject({ status: 0, stdout: "12\n" });
  // Compose's own project name (compose.yaml), its own containers only, and nothing else run.
  expect(readFileSync(calls, "utf8").split("\n")[0]).toBe(
    "ps -aq --filter label=com.docker.compose.project=opensteer-home --filter label=com.docker.compose.oneoff=False",
  );
  expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(2);
  writeFileSync(
    join(directory, "config.env"),
    `${readFileSync(join(directory, "config.env"), "utf8")}COMPOSE_PROJECT_NAME='home-b'\n`,
  );
  rmSync(calls);
  check();
  expect(readFileSync(calls, "utf8")).toContain("label=com.docker.compose.project=home-b ");
  // Not healthy: one service unhealthy, starting, stopped or missing, or one more than runs here.
  for (const pod_ of [
    healthy.map((line) => line.replace("runner running healthy", "runner running unhealthy")),
    healthy.map((line) => line.replace("gateway running healthy", "gateway running starting")),
    healthy.map((line) => line.replace("postgres running healthy", "postgres exited none")),
    healthy.slice(1),
    [...healthy, "browser-runtime running healthy 16"],
  ]) {
    pod(pod_);
    expect(check().status, pod_.join(", ")).not.toBe(0);
  }
  // A Host that is not running has no PID to check the firewall against.
  pod(healthy.map((line) => line.replace("host running healthy 12", "host exited none 0")));
  expect(inHome(directory, 'snapshot_host_pid "$(pod_snapshot)"').status).toBe(1);
  // The maintenance pass reads the pod once, not through a Compose CLI.
  const command = readFileSync(join(home, "opensteer-home"), "utf8");
  const maintain = command.slice(command.indexOf("  maintain)"), command.indexOf("  stop)"));
  expect(maintain).toContain("snapshot=$(pod_snapshot)");
  expect(maintain).not.toMatch(/compose ps|host_pid\)\s*\|\|/u);
});

it("asks the Host whether it moved in its own network namespace, for ten seconds and without Docker", () => {
  const directory = mkdtempSync(join(work, "home-"));
  writeFileSync(join(directory, "config.env"), "");
  const calls = join(directory, "calls");
  const stand = (name: string, script: string) =>
    writeFileSync(join(work, name), `#!/usr/bin/env bash\n${script}\n`, { mode: 0o755 });
  stand("docker", `echo "docker $*" >> "${calls}"; exit 1`);
  // The limit is recorded and shortened: the program it runs is the real one's.
  stand("timeout", `echo "limit $1" >> "${calls}"; shift; exec perl -e 'alarm 1; exec @ARGV' "$@"`);
  const answers = (script: string) =>
    stand("nsenter", `echo "$1 $2 $3 $4" >> "${calls}"\n${script}`);
  const moved = () => inHome(directory, "host_is_superseded 12").status === 0;
  const answer = (body: string) => `printf 'HTTP/1.1 200 OK\\r\\n\\r\\n${body}'`;

  answers(answer('{"ok":true,"superseded":true}'));
  expect(moved()).toBe(true);
  expect(readFileSync(calls, "utf8")).toBe("limit 10\n-t 12 -n bash\n");
  // Not moved: the Host says nothing of it, refuses the connection, or never answers.
  for (const script of [answer('{"ok":true}'), "exit 1", "exec sleep 30"]) {
    answers(script);
    expect(moved(), script).toBe(false);
  }
  expect(readFileSync(calls, "utf8")).not.toContain("docker");
  // A maintenance pass names the PID it read from its one look at the pod, and believes a yes, which
  // stops the Home for good, only once Docker's own container says it too.
  const command = readFileSync(join(home, "opensteer-home"), "utf8");
  const maintain = command.slice(command.indexOf("  maintain)"), command.indexOf("  stop)"));
  expect(maintain).toContain(
    'if [[ -n $pid ]] && host_is_superseded "$pid" && host_is_superseded; then',
  );
});

it("reuses a saved boot answer only when it still holds what a managed Home needs", () => {
  const directory = mkdtempSync(join(work, "home-"));
  const usable = (answer: object | string) => {
    writeFileSync(
      join(directory, "result.json"),
      typeof answer === "string" ? answer : JSON.stringify(answer),
    );
    return spawnSync(
      "bash",
      [
        "-c",
        'source "$1"; usable_boot_answer "$2"',
        "boot",
        join(home, "common.sh"),
        join(directory, "result.json"),
      ],
      { env: { ...process.env, OPENSTEER_HOME_DIR: directory } },
    ).status;
  };

  // What the installer reads from the answer after this check: the release and the credentials.
  const complete = {
    release: { version: "0.1.0" },
    setupCodeDigest: "digest",
    backup: { repository: "s3:r", password: "p", accessKeyId: "a", secretAccessKey: "s" },
    accountOrigin: "https://account.example.test",
    managedHome: {
      cloudComputerId: "cc_00000000-0000-4000-8000-000000000000",
      generation: 1,
      oidc: { clientId: "occ_x", clientSecret: "secret" },
    },
  };

  expect(usable(complete)).toBe(0);

  // A file cut short, or an answer without what the installer reads next, is asked for again.
  expect(usable(JSON.stringify(complete).slice(0, 40))).not.toBe(0);
  expect(usable("[]")).not.toBe(0);
  const { release: _release, ...withoutRelease } = complete;
  expect(usable(withoutRelease)).not.toBe(0);
  expect(usable({ ...complete, backup: { ...complete.backup, password: null } })).not.toBe(0);
  expect(
    usable({ ...complete, managedHome: { ...complete.managedHome, oidc: { clientId: "occ_x" } } }),
  ).not.toBe(0);
  expect(usable({})).not.toBe(0);
  expect(readFileSync(join(home, "install.sh"), "utf8")).toMatch(
    /usable_boot_answer "\$result" \|\| rm -f -- "\$result"/u,
  );
});

it("purges the files an interrupted feed or configuration change left behind", () => {
  const directory = mkdtempSync(join(work, "home-"));
  const left = ["feed.AbC123", "config.env.AbC123"];
  for (const file of left) writeFileSync(join(directory, file), "");
  expect(
    spawnSync("bash", ["-c", 'source "$1"; remove_home_files', "rm", join(home, "common.sh")], {
      env: { ...process.env, OPENSTEER_HOME_DIR: directory },
    }).status,
  ).toBe(0);
  for (const file of left) expect(existsSync(join(directory, file)), file).toBe(false);
});
