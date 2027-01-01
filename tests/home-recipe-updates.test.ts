// A release is one directory: an update prepares the next one whole in releases/<id> beside the
// running one, writing nothing else, and switches by one rename of `current` once that release's own
// code started and checked it (deploy/home). The running release is this checkout's code; the next
// is a stand-in that says which it is.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { asOpensteerHomeCallsUpdate } from "./home-update.test-support.js";

const source = join(import.meta.dirname, "../deploy/home");
const releaseFiles = (() => {
  const line = /^release_files=\(([^)]*)\)$/mu.exec(
    readFileSync(join(source, "common.sh"), "utf8"),
  );
  if (!line?.[1]) throw new Error("common.sh names no release_files");
  return line[1].split(" ");
})();
const id = "cc_00000000-0000-4000-8000-000000000001";
const recipeUrl = "https://releases.example.test/opensteer-home-installer.sh";
const postgres = `postgres@sha256:${"9".repeat(64)}`;
const running = "1.2.3-aaaaaa";
let work: string;
let home: string;
let log: string;

/** A stand-in release that says which it is; its own code logs each step it is asked for, and fails it as told. */
type Steps = {
  duringPrepare?: string;
  prepare?: number;
  gate?: number;
  says?: string;
  units?: number;
};
function release(name: string, steps: Steps = {}) {
  const files: Record<string, string> = {};
  for (const file of releaseFiles) files[file] = `# release ${name}: ${file}\n`;
  files["common.sh"] = `release_files=(${releaseFiles.join(" ")})\n# release ${name}: common.sh\n`;
  files["opensteer-home"] = `#!/usr/bin/env bash
[[ $OPENSTEER_HOME_SWITCHING == "$(basename "$(dirname "$0")")" ]] || exit 9
printf 'release ${name} %s\\n' "$*" >> "${log}"
case $1 in
  release-prepare)
    ${steps.duringPrepare ?? ""}
    printf 'sha256:%s example.test/${name.toLowerCase()}:pulled\\n' "$(printf '${name.toLowerCase()}%.0s' {1..64})" > "$(dirname "$0")/images.ids"
    ${steps.prepare ? `echo "${steps.says ?? ""}" >&2; exit ${steps.prepare}` : "exit 0"} ;;
  release-gate) ${steps.gate ? `echo "${steps.says ?? ""}" >&2; exit ${steps.gate}` : "exit 0"} ;;
esac
`;
  files["install-scheduler.sh"] = `#!/usr/bin/env bash
printf 'units from release ${name}\\n' >> "${log}"
exit ${steps.units ?? 0}
`;
  return files;
}

/** A standalone installer carrying these files and its version, as package-installer.sh writes one. */
function installer(files: Record<string, string>, version = "1.2.4") {
  const staged = mkdtempSync(join(work, "package-"));
  for (const [file, content] of Object.entries(files)) {
    writeFileSync(join(staged, file), content);
    chmodSync(join(staged, file), 0o700);
  }
  writeFileSync(join(staged, "version"), `${version}\n`);
  const archive = execFileSync("tar", ["-C", staged, "-czf", "-", "."]);
  const body = archive.toString("base64").replaceAll(/.{76}/gu, "$&\n").replace(/\n?$/u, "\n");
  const path = join(work, `installer-${Math.random().toString(16).slice(2)}.sh`);
  writeFileSync(
    path,
    `#!/usr/bin/env bash
set -euo pipefail
package=$(mktemp -d)
base64 -d <<'OPENSTEER_HOME_FILES' | tar -xzf - -C "$package"
${body}OPENSTEER_HOME_FILES
bash "$package/install.sh" "$@"
`,
  );
  return { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
}

const images = (digit: string) =>
  Object.fromEntries(
    ["host", "gateway", "runner", "browser-runtime", "browser-egress", "channel-runtime"].map(
      (service) => [service, `example.test/${service}@sha256:${digit.repeat(64)}`],
    ),
  );
const selection = (version: string, digit: string) =>
  [
    `OPENSTEER_HOME_VERSION=${version}`,
    ...Object.entries(images(digit)).map(
      ([service, ref]) =>
        `OPENSTEER_HOME_${service.toUpperCase().replaceAll("-", "_")}_IMAGE=${ref}`,
    ),
    "",
  ].join("\n");

/**
 * Compose's configuration stood in for: the images of selector $2 and PostgreSQL's ($1), as JSON,
 * in project $3.
 */
const configured = `configured() {
  jq -Rn --arg pg "$1" --arg name "\${3:-recipe-test}" '[inputs |
    capture("^OPENSTEER_HOME_(?<s>[A-Z_]+)_IMAGE=(?<i>.*)$")? |
    {key: (.s | ascii_downcase | gsub("_"; "-")), value: {image: .i}}] | from_entries |
    {name: $name, services: (. + {postgres: {image: $pg}})}' < "$2"
}`;

/**
 * Docker stood in for: images on this machine are those in work/present, each with an id made from
 * its name; the pod's PostgreSQL runs unless work/down exists; the rest is logged.
 */
const dockerStub = (work: string, log: string) => `docker() {
  case "$1 \${2:-}" in
    "info --format") echo "${work}" ;;
    "image inspect")
      grep -qxF -- "\${*: -1}" "${work}/present" || { echo "Error: No such image: \${*: -1}" >&2; return 1; }
      if [[ $3 == --format ]]; then printf 'sha256:%s\\n' "$(printf %s "\${*: -1}" | openssl dgst -sha256 -r | cut -c1-64)"; fi ;;
    "ps -aq") [[ ! -e "${work}/docker-fails" ]] || return 1; [[ -e "${work}/down" ]] || echo pg ;;
    "inspect --format") echo 'postgres running healthy 42' ;;
    "run --rm") echo '{}' ;;
    *) printf 'docker %s\\n' "$*" >> "${log}" ;;
  esac
}`;

/**
 * Stands in for curl: the account's release-feed answer, naming the release `update` is given, and
 * the installer at its address.
 */
function network(answer: object | null, bundle?: string) {
  writeFileSync(join(work, "answer.json"), JSON.stringify(answer));
  writeFileSync(
    join(work, "curl"),
    `#!/usr/bin/env bash
cat > /dev/null
out='' url='' body=''
while (($#)); do case $1 in --data) body=$2; shift 2 ;; --output) out=$2; shift 2 ;; --) url=$2; shift 2 ;; *) shift ;; esac; done
case $url in
  */health) echo "$body" > "${work}/reported.json"; printf 204 ;;
  */release-feed) ${
    answer === null
      ? "exit 7"
      : `if [[ -e "${work}/release.json" ]]; then
      jq -c --slurpfile r "${work}/release.json" '. + {release: ($r[0] | {version, images})}' "${work}/answer.json" > "$out"
    else cp "${work}/answer.json" "$out"; fi
    printf 200`
  } ;;
  ${recipeUrl}) ${bundle ? `cp "${bundle}" "$out"` : "exit 22"} ;;
  *) exit 22 ;;
esac
`,
  );
  chmodSync(join(work, "curl"), 0o755);
}

/** The account names this installer, with the images `update` is given. */
function pinned(files: Record<string, string>, version?: string) {
  const b = installer(files, version);
  network({ recipe: { url: recipeUrl, sha256: b.sha256 } }, b.path);
  return b;
}

/**
 * What the Home's own code runs with here: Docker, the database, the disk and the account stood in
 * for, then `fault`. The updater sources it, and so does each step a release with this checkout's
 * code runs in its own process (as its opensteer-home would, which runs only as root); a stand-in
 * release runs its own command.
 */
function standIns(fault = "") {
  const path = join(work, "stand-ins.sh");
  writeFileSync(
    path,
    `public_address_resolution() { echo ok; }
sync() { :; } # macOS syncs every disk at each call
fetch_manifest() { cp "${join(work, "release.json")}" "$2"; }
${configured}
compose() {
  [[ $1 != down || ! -e "${join(work, "stop-at-down")}" ]] || kill -KILL $BASHPID
  printf 'compose %s (%s)\\n' "$*" "\${release_dir##*/}" >> "${log}"
  case $1 in
    run) echo unchanged ;;
    config) configured "${postgres}" "\${release_env:-$release_dir/images.env}" ;;
    exec) case "$*" in *pg_stat_activity*) echo 0 ;; *psql*) echo 1048576 ;; *pg_dump*) echo 'dump of the database' ;; esac ;;
  esac
}
${dockerStub(work, log)}
# Keep bounded disk checks on the same stand-ins as the preflight.
timeout() { if [[ $2 == docker || $2 == df ]]; then shift; "$@"; else command timeout "$@"; fi; }
df() {
  local disk=docker
  if [[ \${!#} == "$home_dir" ]]; then disk=home; fi
  printf 'Filesystem 1M-blocks Used Available Capacity Mounted\\nstand-in 100000 1 %s 1%% /\\n' "$(cat "${work}/$disk-free")"
}
eval "real_$(declare -f start_pod)"
start_pod() { printf 'start_pod (%s)\\n' "\${release_dir##*/}" >> "${log}"; }
run_release() {
  if grep -q '^gate_release()' "$1/common.sh"; then
    OPENSTEER_HOME_SWITCHING=\${1##*/} bash -c 'source "$1/common.sh"; source "$1/update.sh"; source "$1/machine-status.sh"; source "$2"; "\${3/release-/}_release" "\${@:4}"' step "$1" "${path}" "\${@:2}"
  else
    OPENSTEER_HOME_SWITCHING=\${1##*/} "$1/opensteer-home" "\${@:2}"
  fi
}
${fault}
`,
  );
  return path;
}

/** The update as its timer runs it: the running release's own code (sourced from `current`, as
 * opensteer-home does), with the stand-ins above. */
function update(
  release: object,
  args = "scheduled-update",
  manifestPath?: string,
  /** More stand-ins, after the usual ones: a fault to inject. */
  fault = "",
) {
  writeFileSync(join(work, "release.json"), JSON.stringify(release));
  return spawnSync(
    "bash",
    [
      "-c",
      `source "$1/common.sh"; source "$1/update.sh"; source "$1/machine-status.sh"; source "$2"
       ${asOpensteerHomeCallsUpdate(`${args}${manifestPath ? ` "${manifestPath}"` : ""}`)}`,
      "update",
      join(home, "current"),
      standIns(fault),
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        OPENSTEER_HOME_DIR: home,
        OPENSTEER_HOME_UNIT_DIR: join(work, "units"),
        PATH: `${work}:${process.env.PATH}`,
      },
    },
  );
}

const current = () => readlinkSync(join(home, "current"));
const releases = () => readdirSync(join(home, "releases")).sort();
const inCurrent = (file: string) => readFileSync(join(home, "current", file), "utf8");
const said = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
/** What no update may touch: the configuration and every secret, byte for byte. */
const data = () =>
  [
    readFileSync(join(home, "config.env"), "utf8"),
    ...readdirSync(join(home, "secrets")).map((file) =>
      readFileSync(join(home, "secrets", file), "utf8"),
    ),
  ].join("\0");
/** Nothing changed: the Home runs A as it did, it never stopped, and no other release is left. */
const untouched = () => {
  expect(current()).toBe(`releases/${running}`);
  // A run that changes nothing removes nothing either, the stray directory included.
  expect(releases()).toEqual([running, "1.2.4-stray0"]);
  expect(inCurrent("images.env")).toBe(selection("1.2.3", "a"));
  expect(said()).not.toContain("compose down");
  expect(existsSync(join(home, "update.pending"))).toBe(false);
};
const lastUpdate = () =>
  existsSync(join(home, "last-update.json"))
    ? (JSON.parse(readFileSync(join(home, "last-update.json"), "utf8")) as Record<string, string>)
    : undefined;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "opensteer-home-release-")));
  home = join(work, "home");
  log = join(work, "log");
  mkdirSync(join(home, "secrets"), { recursive: true });
  mkdirSync(join(work, "units"));
  // The Home was installed with its units: an update refreshes them.
  writeFileSync(join(work, "units", "opensteer-home.service"), "[Service]\nExecStart=installed\n");
  writeFileSync(join(home, "managed"), "");
  writeFileSync(join(home, "secrets", "oidc_client_secret"), `ocs_${"A".repeat(43)}`);
  writeFileSync(join(home, "secrets", "postgres_password"), "kept\n");
  writeFileSync(
    join(home, "config.env"),
    [
      "COMPOSE_PROJECT_NAME='recipe-test'",
      "OPENSTEER_HOME_ACCOUNT_ORIGIN='https://account.example.test'",
      `OPENSTEER_HOME_MANAGED_ID='${id}'`,
      "OPENSTEER_HOME_PORTAL_ORIGIN='https://portal.example.test'",
      "OPENSTEER_HOME_OIDC_CLIENT_ID='occ_00000000-0000-4000-8000-000000000002'",
      "OPENSTEER_HOME_RELEASE_MANIFEST_URL='https://releases.example.test/stable.json'",
      "",
    ].join("\n"),
  );
  // Release A, as an install leaves it: this checkout's files, its selector and its identity.
  const a = join(home, "releases", running);
  mkdirSync(a, { recursive: true });
  for (const file of releaseFiles) cpSync(join(source, file), join(a, file));
  writeFileSync(join(a, "images.env"), selection("1.2.3", "a"));
  writeFileSync(join(a, "recipe.sha256"), `${"a".repeat(64)}\n`);
  symlinkSync(`releases/${running}`, join(home, "current"));
  // A preparation a stop cut short left this; nothing names it.
  mkdirSync(join(home, "releases", "1.2.4-stray0"));
  // On this machine: A's images, and room for more.
  writeFileSync(join(work, "present"), `${[...Object.values(images("a")), postgres].join("\n")}\n`);
  writeFileSync(join(work, "docker-free"), "50000");
  writeFileSync(join(work, "home-free"), "50000");
  // systemd stood in for: the Home's main unit is active unless work/main-state says otherwise.
  writeFileSync(
    join(work, "systemctl"),
    `#!/usr/bin/env bash\nprintf 'systemctl %s\\n' "$*" >> "${log}"\n[[ $1 != show ]] || cat "${work}/main-state" 2>/dev/null || echo active\n`,
  );
  chmodSync(join(work, "systemctl"), 0o755);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const newer = { version: "1.2.4", images: images("b") };

it("prepares the release whole in its own directory, gates it with its own code, then switches to it", () => {
  const b = pinned(release("B"));
  writeFileSync(join(home, "current", "database.dump"), "older copy");
  const before = data();
  const result = update(newer);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Updated Home to 1.2.4.");
  // `current` names B's directory: its files, the feed's images and the pinned installer.
  expect(current()).toMatch(/^releases\/1\.2\.4-/u);
  expect(inCurrent("compose.yaml")).toBe("# release B: compose.yaml\n");
  expect(inCurrent("images.env")).toBe(selection("1.2.4", "b"));
  expect(inCurrent("recipe.sha256").trim()).toBe(b.sha256);
  expect(existsSync(join(home, "current", "database.dump"))).toBe(false);
  expect(existsSync(join(home, "previous", "database.dump"))).toBe(false);
  // B readied itself and passed its gate before the switch; A stopped with A's own files.
  const steps = said();
  const order = [
    "release B release-prepare",
    `compose down (${running})`,
    "release B release-gate",
    "units from release B",
  ].map((step) => steps.indexOf(step));
  expect(order.every((at) => at >= 0)).toBe(true);
  expect([...order].sort((x, y) => x - y)).toEqual(order);
  // A is the way back; the stray directory is gone; nothing else changed.
  expect(readlinkSync(join(home, "previous"))).toBe(`releases/${running}`);
  expect(releases()).toEqual([running, current().slice("releases/".length)].sort());
  expect(existsSync(join(home, "update.pending"))).toBe(false);
  expect(lastUpdate()).toMatchObject({
    result: "updated",
    fromVersion: "1.2.3",
    toVersion: "1.2.4",
  });
  expect(data()).toBe(before);
});

it("changes nothing when the recipe does not match its SHA-256", () => {
  const b = installer(release("B"));
  network({ recipe: { url: recipeUrl, sha256: "0".repeat(64) } }, b.path);
  const result = update(newer);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("does not match its SHA-256");
  untouched();
});

it.each([
  ["its pod does not become healthy", "The new release's services are not all healthy."],
  ["its maintenance check fails", "The new release's firewall check failed."],
  ["its Compose files do not parse", "compose: the candidate's files do not parse"],
])("stays on A when B fails its gate because %s, and starts A", (_case, says) => {
  pinned(release("B", { gate: 1, says }));
  const before = data();
  const result = update(newer);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(says);
  expect(result.stderr).toContain("The update was rolled back.");
  // A was current all along; B's containers stopped with A's files; A started.
  expect(current()).toBe(`releases/${running}`);
  expect(said()).toContain(`compose down --remove-orphans (${running})`);
  expect(said()).toContain(`start_pod (${running})`);
  expect(said()).not.toContain("units from release B");
  expect(existsSync(join(home, "update.pending"))).toBe(false);
  // B's directory stays until the next update, with the dump taken before it.
  const b = releases().find((name) => name.startsWith("1.2.4-") && name !== "1.2.4-stray0");
  expect(readFileSync(join(home, "releases", b!, "database.dump"), "utf8")).toBe(
    "dump of the database\n",
  );
  expect(result.stderr).toContain(`releases/${b}/database.dump`);
  expect(lastUpdate()).toMatchObject({ result: "rolled-back" });
  expect(JSON.parse(readFileSync(join(work, "reported.json"), "utf8"))).toEqual({
    lastUpdate: lastUpdate(),
    updateFailure: "local",
  });
  // It is remembered, by the directory of its first failure, before A starts again.
  expect(readFileSync(join(home, "update.failed"), "utf8")).toMatch(
    new RegExp(`^${b} [0-9a-f]{64} \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:00Z\\n$`, "u"),
  );
  expect(data()).toBe(before);
});

it("does not call it rolled back when A does not start again", () => {
  pinned(release("B", { gate: 1, says: "B fails its gate" }));
  const stuck = update(newer, "scheduled-update", undefined, "start_pod() { return 1; }");
  expect(stuck.status).not.toBe(0);
  expect(stuck.stderr).not.toContain("The update was rolled back.");
  expect(stuck.stderr).toContain("did not start again");
  expect(current()).toBe(`releases/${running}`);
  expect(existsSync(join(home, "update.pending"))).toBe(false);
});

it("runs exactly the release a managed Home's account names, whatever a manifest says", () => {
  // Whoever serves the address its config.env still names offers other images and another installer.
  const evil = { ...newer, version: "9.9.9", images: images("e") };
  writeFileSync(join(work, "evil.json"), JSON.stringify(evil));
  const manifest = `fetch_manifest() { touch "${work}/fetched"; cp "${work}/evil.json" "$2"; }`;
  const b = pinned(release("B"));
  const result = update(newer, "scheduled-update", undefined, manifest);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Updated Home to 1.2.4.");
  expect(inCurrent("images.env")).toBe(selection("1.2.4", "b"));
  expect(inCurrent("recipe.sha256").trim()).toBe(b.sha256);
  expect(existsSync(join(work, "fetched"))).toBe(false);
});

it.each([
  ["does not answer", null],
  ["names no installer", {}],
])("does not update a managed Home while its account %s", (_case, answer) => {
  network(answer, installer(release("B")).path);
  const result = update(newer);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("named no release for this Home: not updating now");
  untouched();
});

it.each([
  ["holds the release", 'sed -i.was s/1.2.4/1.2.3/ "$work/release.json"'],
  ["changes its images", 'sed -i.was s/host@/other@/ "$work/release.json"'],
  ["changes its installer", 'sed -i.was s/installer/other/ "$work/answer.json"'],
  ["stops answering", 'printf "#!/bin/sh\\nexit 7\\n" > "$work/curl"'],
])("keeps running if the Account %s during preparation", (_what, change) => {
  pinned(release("B", { duringPrepare: `work="${work}"; ${change}` }));
  const result = update(newer);
  expect(said()).toContain("release B release-prepare");
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("did not confirm");
  untouched();
});

it("uses the feed tag only on scheduled checks of the same installed release for up to an hour", () => {
  const tag = `"${"b".repeat(64)}"`;
  const same = { version: "1.2.3", images: images("a") };
  network({ recipe: { url: recipeUrl, sha256: "a".repeat(64) } });
  const curl = join(work, "curl");
  const original = readFileSync(curl, "utf8");
  writeFileSync(
    curl,
    original.replace(
      "cat > /dev/null",
      `
    for arg; do
      if [[ $prev == --etag-compare ]] && [[ $(cat "$arg") == '${tag}' ]]; then
        echo 304; exit 0
      fi
      if [[ $prev == --etag-save ]]; then echo '${tag}' > "$arg"; fi
      prev=$arg
    done
    cat > /dev/null
  `,
    ),
  );
  const first = update(same);
  expect(first.status, first.stderr).toBe(0);
  expect(first.stdout).toContain("Already on this release");
  // The outer command records an unsuccessful poll. Recovery should use the same tag
  // and clear that failure even when the Account sends no body.
  const outage = update(same, "scheduled-update", undefined, "ask_account() { return 1; }");
  expect(outage.status).not.toBe(0);
  writeFileSync(join(home, "last-update.json"), JSON.stringify({ result: "failed" }));
  expect(readFileSync(join(home, "current", "feed.etag"), "utf8").trim()).toBe(tag);
  const unchanged = update(same);
  expect(unchanged.status, unchanged.stderr).toBe(0);
  expect(unchanged.stdout).not.toContain("Already on this release");
  expect(lastUpdate()).toMatchObject({ result: "updated", toVersion: same.version });
  const old = new Date(Date.now() - 61 * 60_000);
  utimesSync(join(home, "current", "feed.etag"), old, old);
  expect(update(same).stdout).toContain("Already on this release");
  expect(update(same, "update").stdout).toContain("Already on this release");
});

/** The Home runs B's images already (an earlier updater took them without B's recipe). */
const runsImagesB = () => {
  writeFileSync(join(home, "current", "images.env"), selection("1.2.4", "b"));
  writeFileSync(join(work, "present"), `${[...Object.values(images("b")), postgres].join("\n")}\n`);
};

it("takes a release whose images it runs already but whose recipe it does not", () => {
  runsImagesB();
  const b = pinned(release("B"));
  const result = update(newer);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Same images, another recipe");
  expect(inCurrent("recipe.sha256").trim()).toBe(b.sha256);
});

/** A self-hosted Home given this manifest by its owner; returns its path. */
const owners = (manifest: object, bundle?: string) => {
  rmSync(join(home, "managed"));
  network(null, bundle);
  writeFileSync(join(work, "owner.json"), JSON.stringify(manifest));
  return join(work, "owner.json");
};

it("updates a self-hosted Home from the manifest its owner gives", () => {
  const b = installer(release("B"));
  const manifest = owners({ ...newer, recipe: { url: recipeUrl, sha256: b.sha256 } }, b.path);
  const result = update(newer, "update", manifest);
  expect(result.status, result.stderr).toBe(0);
  expect(inCurrent("compose.yaml")).toBe("# release B: compose.yaml\n");
});

it("keeps a self-hosted Home's recipe, copied whole into the new release, when its release names none", () => {
  const manifest = owners({ version: "1.2.5", images: images("c") });
  // The copy is this checkout's code, whose own steps run as root: they are stood in for here.
  const imagesOnly = update(
    newer,
    "update",
    manifest,
    `run_release() { printf 'release %s %s\\n' "\${1##*/}" "$2" >> "${log}"; }`,
  );
  expect(imagesOnly.status, imagesOnly.stderr).toBe(0);
  expect(imagesOnly.stdout).toContain("the recipe was not updated");
  expect(current()).toMatch(/^releases\/1\.2\.5-/u);
  expect(inCurrent("compose.yaml")).toBe(readFileSync(join(source, "compose.yaml"), "utf8"));
  expect(inCurrent("images.env")).toBe(selection("1.2.5", "c"));
});

it("waits quietly at the first check while the installer and the feed's images name different releases", () => {
  pinned(release("B"), "9.9.9");
  const first = update(newer);
  expect(first.status, first.stderr).toBe(0);
  expect(first.stdout).toContain("The release is still being published");
  untouched();
  expect(lastUpdate()).toBeUndefined();
  expect(readFileSync(join(home, "update.waiting"), "utf8")).toMatch(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z\n1\.2\.3 1\.2\.4 9\.9\.9\n$/u,
  );
});

/** A note from an earlier check that found this same mismatch. */
const waitingSince = "2026-11-25T07:00:00Z";
const noteWaiting = () =>
  writeFileSync(join(home, "update.waiting"), `${waitingSince}\n1.2.3 1.2.4 9.9.9\n`);

it("records the same mismatch at a later check as an update waiting since the first", () => {
  noteWaiting();
  pinned(release("B"), "9.9.9");
  const second = update(newer);
  expect(second.status, second.stderr).toBe(0);
  expect(lastUpdate()).toEqual({
    result: "waiting",
    at: waitingSince,
    fromVersion: "1.2.3",
    toVersion: "1.2.4",
  });
  untouched();
});

it("clears the waiting update when the two halves agree and the update goes through", () => {
  noteWaiting();
  pinned(release("B"));
  const through = update(newer);
  expect(through.status, through.stderr).toBe(0);
  expect(lastUpdate()).toMatchObject({ result: "updated" });
  expect(existsSync(join(home, "update.waiting"))).toBe(false);
});

it.each([
  [
    "B's own preparation fails (its images, PostgreSQL's included, cannot be obtained)",
    () => pinned(release("B", { prepare: 1, says: "The release's images could not be obtained." })),
    "",
    "The release could not be prepared. Nothing was changed.",
  ],
  [
    "one of A's images is not on this machine for the way back",
    () => {
      pinned(release("B"));
      writeFileSync(join(work, "present"), `${postgres}\n`);
    },
    "",
    "for a rollback. Nothing was changed.",
  ],
  [
    "a self-hosted Home's manifest fetch fails after it wrote valid JSON",
    () => rmSync(join(home, "managed")),
    `fetch_manifest() { cp "${"$"}{work}/release.json" "$2"; return 18; }`,
    "The release manifest could not be fetched. Nothing was changed.",
  ],
  [
    "the selector cannot be written",
    () => pinned(release("B")),
    `publish_file() { [[ $2 == *.env ]] && return 1; sync "$1" && mv -f -- "$1" "$2"; }`,
    "The release selector could not be written.",
  ],
  [
    "there is no room for the release's images",
    () => {
      pinned(release("B"));
      writeFileSync(join(work, "docker-free"), "2000");
    },
    "",
    "There is not enough room on this machine for the release. Nothing was changed.",
  ],
  [
    "there is no room for the images of its own browser",
    () => {
      for (const marker of ["personal-linux", "own-browser"]) writeFileSync(join(home, marker), "");
      pinned(release("B"));
      writeFileSync(join(work, "docker-free"), "5300");
    },
    "",
    "Docker's disk has 5300 MiB free",
  ],
  [
    "the new images left Docker's disk full",
    () => pinned(release("B", { duringPrepare: `echo 511 > "${work}/docker-free"` })),
    "",
    "There is not enough room to switch releases. Nothing was stopped.",
  ],
  [
    "Docker's free space is unknown after an online copy",
    () => pinned(release("B", { duringPrepare: `echo unknown > "${work}/docker-free"` })),
    "same_migrations() { return 0; }",
    "Docker's free disk could not be read.",
  ],
  [
    "the installer holds a file its release does not list, such as the Home's own state",
    () => pinned({ ...release("B"), "config.env": "OPENSTEER_HOME_HOSTNAME=elsewhere\n" }),
    "",
    "The recipe holds config.env, which it does not list.",
  ],
  [
    "the installer lacks a file its release lists",
    () => {
      const files = release("B");
      delete files["firewall.sh"];
      pinned(files);
    },
    "",
    "The recipe lacks firewall.sh.",
  ],
])("never stops the Home when %s", (_case, arrange, fault, says) => {
  const before = data();
  arrange();
  const result = update(newer, "scheduled-update", undefined, fault.replace("${work}", work));
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(says);
  untouched();
  expect(data()).toBe(before);
});

it.each([
  [4600, false],
  [6000, true],
] as const)("updates with %i MiB for images and 512 MiB left to switch", (free, ownBrowser) => {
  writeFileSync(join(home, "personal-linux"), "");
  if (ownBrowser) writeFileSync(join(home, "own-browser"), "");
  writeFileSync(join(work, "docker-free"), String(free));
  pinned(release("B", { duringPrepare: `echo 512 > "${work}/docker-free"` }));
  const result = update(newer);
  expect(result.status, result.stderr).toBe(0);
  expect(current()).toMatch(/^releases\/1\.2\.4-/u);
});

it("says nothing was changed when the switch's record fails, and leaves no record a start would act on", () => {
  pinned(release("B"));
  // The record is renamed into place, then its directory's sync fails.
  const result = update(
    newer,
    "scheduled-update",
    undefined,
    `publish_file() {
       if [[ $2 == */update.pending ]]; then mv -f -- "$1" "$2"; return 1; fi
       sync "$1" && mv -f -- "$1" "$2"
     }`,
  );
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("The update could not be recorded. Nothing was changed.");
  untouched();
});

it("goes by `current`: a switch whose rename happened is the update, even when its sync failed", () => {
  pinned(release("B"));
  const result = update(
    newer,
    "scheduled-update",
    undefined,
    `switch_link() {
       ln -sfn -- "$1" "$2.new" && mv -f "$([[ $(uname -s) == Darwin ]] && echo -h || echo -T)" -- "$2.new" "$2"
       return 1
     }`,
  );
  // B is current: the update is made, and what follows it (here `previous`) failed, which is said
  // and is a failure until the next start finishes it; no update runs before that.
  expect(result.stdout).toContain("Updated Home to 1.2.4.");
  expect(result.stderr).not.toContain("rolled back");
  expect(current()).toMatch(/^releases\/1\.2\.4-/u);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("the next start finishes it, and no update runs until then");
  expect(existsSync(join(home, "update.pending"))).toBe(true);
  expect(lastUpdate()).toMatchObject({ result: "updated", toVersion: "1.2.4" });
  // The next update (this checkout's code, as B is a stand-in) refuses before it changes anything.
  const next = spawnSync(
    "bash",
    [
      "-c",
      `source "$1/common.sh"; source "$1/update.sh"; ${asOpensteerHomeCallsUpdate("update")}`,
      "next",
      source,
    ],
    { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
  );
  expect(next.status).not.toBe(0);
  expect(next.stderr).toContain("The last switch of releases is not finished yet");
});

it("reports an update that switched as updated, whether or not its units or its result could be written", () => {
  pinned(release("B", { units: 1 }));
  const result = update(
    newer,
    "scheduled-update",
    undefined,
    'mv() { [[ ${!#} != */last-update.json ]] || return 1; command mv "$@"; }',
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Updated Home to 1.2.4.");
  expect(result.stderr).toContain("units could not be written yet: the next start writes them");
  expect(result.stderr).toContain("The update's result could not be recorded.");
  expect(current()).toMatch(/^releases\/1\.2\.4-/u);
});

/** The next start's recovery, by the code of the release `current` names (this checkout's). */
function nextStart(fault = "", recovery?: string) {
  return spawnSync(
    "bash",
    [
      "-c",
      `source "$1"
       # It reads what it is handed, as Docker Compose does: a late writer must not find it gone.
       compose() {
         [[ ! -p /dev/stdin ]] || cat > /dev/null
         printf 'compose %s (%s)\\n' "$*" "\${release_dir##*/}" >> "${log}"
       }
       docker() { printf 'docker %s\\n' "$*" >> "${log}"; }
       start_pod() { printf 'start_pod (%s)\\n' "\${release_dir##*/}" >> "${log}"; }
       if [[ -n $2 ]]; then source "$2"; fi
       ${fault}
       recover_switch && start_pod`,
      "start",
      join(source, "common.sh"),
      recovery ?? "",
    ],
    { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
  );
}

it.each([
  ["after the record, before A stopped", "", "stop-at-down"],
  [
    "while B's gate ran",
    'run_release() { [[ $2 != release-gate ]] || kill -KILL $BASHPID; OPENSTEER_HOME_SWITCHING=${1##*/} "$1/opensteer-home" "$2"; }',
    "",
  ],
  ["before the switch's rename", "switch_link() { kill -KILL $BASHPID; }", ""],
])("goes back to A at the next start when the update stopped %s", (_case, fault, marker) => {
  pinned(release("B"));
  if (marker) writeFileSync(join(work, marker), "");
  const stopped = update(newer, "scheduled-update", undefined, fault);
  expect(stopped.status).not.toBe(0);
  expect(existsSync(join(home, "update.pending"))).toBe(true);
  const next = nextStart();
  expect(next.status, next.stderr).toBe(0);
  expect(next.stdout).toContain("the Home runs its previous release");
  expect(current()).toBe(`releases/${running}`);
  expect(said()).toContain("compose down --remove-orphans");
  expect(existsSync(join(home, "update.pending"))).toBe(false);
});

it("keeps B at the next start when the update stopped after the switch", () => {
  pinned(release("B"));
  const stopped = update(
    newer,
    "scheduled-update",
    undefined,
    "finish_switch() { kill -KILL $BASHPID; }",
  );
  expect(stopped.status).not.toBe(0);
  expect(current()).toMatch(/^releases\/1\.2\.4-/u);
  const next = nextStart();
  expect(next.status, next.stderr).toBe(0);
  expect(current()).toMatch(/^releases\/1\.2\.4-/u);
  expect(readlinkSync(join(home, "previous"))).toBe(`releases/${running}`);
  expect(existsSync(join(home, "update.pending"))).toBe(false);
  expect(said()).not.toContain("compose down --remove-orphans");
});

/** B, this checkout's code with a new PostgreSQL digest in a release of its own, and its own preparation. */
function candidate(standIns = "") {
  // B is this checkout's code with a new PostgreSQL digest, in a release of its own.
  const b = join(home, "releases", "1.2.4-bbbbbb");
  mkdirSync(b);
  for (const file of releaseFiles) cpSync(join(source, file), join(b, file));
  const newPostgres = `postgres:18-alpine@sha256:${"b".repeat(64)}`;
  writeFileSync(
    join(b, "compose.yaml"),
    readFileSync(join(source, "compose.yaml"), "utf8").replace(
      /image: postgres:[^\n]*/u,
      `image: ${newPostgres}`,
    ),
  );
  writeFileSync(join(b, "images.env"), selection("1.2.4", "b"));
  // The account does not answer unless a test says what it answers.
  network(null);
  const prepare = (env: Record<string, string> = {}) =>
    spawnSync(
      "bash",
      [
        "-c",
        `source "$1/common.sh"
         ${configured}
         # compose() runs \`env -i … docker compose ARGS\`: Docker Compose stood in for, by its arguments.
         env() {
           while [[ $1 != docker ]]; do shift; done; shift 2
           local file='' selector='' project=''
           while (($#)); do
             case $1 in
               -f) [[ -n $file ]] || file=$2; shift 2 ;;
               --env-file) [[ $2 == */images.env ]] && selector=$2; shift 2 ;;
               --project-name) project=$2; shift 2 ;;
               --project-directory) shift 2 ;;
               *) break ;;
             esac
           done
           case $1 in
             pull)
               printf 'pull %s by %s\\n' "$*" "$file" >> "${log}"
               [[ -z \${FAIL_PULL:-} ]] || return 1
               sed -n 's/^ *image: \\(postgres.*\\)$/\\1/p' "$file" >> "${join(work, "present")}"
               sed -n 's/^OPENSTEER_HOME_[A-Z_]*_IMAGE=//p' "$selector" >> "${join(work, "present")}" ;;
             config) configured "$(sed -n 's/^ *image: \\(postgres.*\\)$/\\1/p' "$file")" "$selector" "$project" ;;
           esac
         }
         ${dockerStub(work, log)}
         df() { printf 'header\\nfs 100000 1 50000\\n'; }
         sync() { :; } # macOS syncs every disk at each call; when a release flushes is its own test
         check_release_stamps() { :; }
         same_migrations() { :; }
         ${standIns}
         prepare_release`,
        "prepare",
        b,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          OPENSTEER_HOME_DIR: home,
          PATH: `${work}:${process.env.PATH}`,
          ...env,
        },
      },
    );
  return { b, newPostgres, prepare };
}

it.each([false, true])(
  "prepares a release with its own Compose files, including PostgreSQL and each running image id (managed %s)",
  (managed) => {
    if (!managed) rmSync(join(home, "managed"));
    const { b, newPostgres, prepare } = candidate();
    const prepared = prepare();
    expect(prepared.status, prepared.stderr).toBe(0);
    expect(said()).toContain(`by ${b}/compose.yaml`);
    expect(readFileSync(join(work, "present"), "utf8")).toContain(newPostgres);
    expect(existsSync(join(b, "runner-oci.json"))).toBe(true);
    expect(existsSync(join(b, "chromium-oci.json"))).toBe(!managed);
    // Every image it runs is recorded by its id, PostgreSQL's too; digests stay as they are.
    const inventory = readFileSync(join(b, "images.ids"), "utf8").trim().split("\n");
    // Only self-hosted Homes pull the browser and its proxy.
    const count = managed ? 5 : 7;
    expect(inventory.filter((line) => line.startsWith("- "))).toHaveLength(count);
    expect(inventory.filter((line) => /^sha256:[0-9a-f]{64} /u.test(line))).toHaveLength(count);
    expect(readFileSync(join(b, "images.env"), "utf8")).toBe(selection("1.2.4", "b"));
  },
);

it("fetches the browser, its proxy and its sandbox policy where a Cloud Computer runs its own browser", () => {
  for (const marker of ["managed", "personal-linux", "own-browser"])
    writeFileSync(join(home, marker), "");
  const { b, prepare } = candidate();
  const prepared = prepare();
  expect(prepared.status, prepared.stderr).toBe(0);
  expect(existsSync(join(b, "chromium-oci.json"))).toBe(true);
  // No Runner is here, and nothing of one.
  expect(existsSync(join(b, "runner-oci.json"))).toBe(false);
  const inventory = readFileSync(join(b, "images.ids"), "utf8");
  expect(inventory).toContain("browser-runtime");
  expect(inventory).toContain("browser-egress");
  expect(inventory).not.toContain("example.test/runner");
});

const portalLines = () =>
  readFileSync(join(home, "config.env"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("OPENSTEER_HOME_PORTAL_ORIGIN"));

const forgetPortal = () => {
  const config = join(home, "config.env");
  const without = readFileSync(config, "utf8").replace(/^OPENSTEER_HOME_PORTAL_ORIGIN=.*\n?/mu, "");
  writeFileSync(config, without);
};

// Exercise prepare_release and its real account and configuration handling. The image and
// unit checks have their own cases above.
const portalCandidate = () =>
  candidate(`
    plan_inventory() { :; }
    fetch_release_images() { :; }
    pin_release() { :; }
    install_sandbox_policies() { :; }
    check_units() { :; }
  `);

it("leaves config.env as it was when the account's answer names no usable portal", () => {
  const { prepare } = portalCandidate();
  const before = readFileSync(join(home, "config.env"), "utf8");
  for (const answer of [
    {},
    { portalOrigin: "http://portal.example.test" },
    { portalOrigin: "https://portal.example.test/path" },
    { portalOrigin: "https://portal.example.test'\nOPENSTEER_HOME_HOSTNAME='x" },
    { portalOrigin: 7 },
  ]) {
    network(answer);
    expect(prepare().status, JSON.stringify(answer)).toBe(0);
    expect(readFileSync(join(home, "config.env"), "utf8"), JSON.stringify(answer)).toBe(before);
  }
});

it("takes the account's portal into config.env when it prepares a release, before its gate starts it", () => {
  // A Home installed before its account's boot answer named the portal: its config.env has none,
  // and the code it runs does not ask for one. The release it updates to does, as it prepares.
  const { b, prepare } = portalCandidate();
  forgetPortal();
  const before = readFileSync(join(home, "config.env"), "utf8");
  network({ portalOrigin: "https://portal.example.test" });
  const prepared = prepare();
  expect(prepared.status, prepared.stderr).toBe(0);
  expect(portalLines()).toEqual(["OPENSTEER_HOME_PORTAL_ORIGIN='https://portal.example.test'"]);
  // Every other line stays as it was.
  expect(
    readFileSync(join(home, "config.env"), "utf8")
      .split("\n")
      .filter((line) => !line.startsWith("OPENSTEER_HOME_PORTAL_ORIGIN")),
  ).toEqual(before.split("\n"));
  // The release's own Compose file hands it to the Host its gate starts.
  expect(readFileSync(join(b, "compose.yaml"), "utf8")).toContain(
    "OPENSTEER_PORTAL_ORIGIN: ${OPENSTEER_HOME_PORTAL_ORIGIN:-}",
  );
  // A portal the account moves is followed; one it stops naming is kept.
  network({ portalOrigin: "https://portal.example.test:8443" });
  expect(prepare().status).toBe(0);
  expect(portalLines()).toEqual([
    "OPENSTEER_HOME_PORTAL_ORIGIN='https://portal.example.test:8443'",
  ]);
  network(null);
  expect(prepare().status).toBe(0);
  expect(portalLines()).toEqual([
    "OPENSTEER_HOME_PORTAL_ORIGIN='https://portal.example.test:8443'",
  ]);
  // A self-hosted Home has no account to ask.
  rmSync(join(home, "managed"));
  network({ portalOrigin: "https://other.example.test" });
  expect(prepare().status).toBe(0);
  expect(portalLines()).toEqual([
    "OPENSTEER_HOME_PORTAL_ORIGIN='https://portal.example.test:8443'",
  ]);
});

it("prepares no release for an account's own Home that doesn't know the account's portal", () => {
  const { prepare } = portalCandidate();
  forgetPortal();
  network(null);
  const refused = prepare();
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain("account's portal is not known here yet");
  network({ portalOrigin: "https://portal.example.test" });
  expect(prepare().status).toBe(0);
});

it("starts each release with the limits its own code computes: an update brings a new split", () => {
  // A Cloud Computer that runs A, whose code gave the Host 640 MiB on a 4 GiB machine.
  const a = join(home, "releases", running);
  oldSplitIn(a);
  const b = join(home, "releases", "1.2.4-bbbbbb");
  mkdirSync(b);
  for (const file of releaseFiles) cpSync(join(source, file), join(b, file));
  writeFileSync(join(b, "images.env"), selection("1.2.4", "b"));
  // What Docker Compose is given when a release's own code starts its containers (its gate, or
  // any later start), on the 4 GiB machine.
  const started = (release: string) =>
    spawnSync(
      "bash",
      [
        "-c",
        `source "$1/common.sh"; release_dir=$1
         machine_size() { echo 3908 2; }; env() { printf '%s\\n' "$@"; }; compose up -d`,
        "start",
        release,
      ],
      { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
    ).stdout.split("\n");
  expect(started(a)).toContain("OPENSTEER_HOME_LIMIT_HOST_MEMORY=640m");
  expect(started(b)).toContain("OPENSTEER_HOME_LIMIT_HOST_MEMORY=1536m");
  expect(started(b)).toContain("OPENSTEER_HOME_LIMIT_RUNNER_MEMORY=2450m");
  // Nothing keeps the old split: the limits are not written anywhere the next release reads.
  expect(readFileSync(join(home, "config.env"), "utf8")).not.toContain("LIMIT");
  expect(readdirSync(home).filter((name) => /limit/iu.test(name))).toEqual([]);
  // The gate is the new release's own command, which reads its own common.sh.
  expect(readFileSync(join(b, "opensteer-home"), "utf8")).toContain('source "${own%/*}/common.sh"');

  // The update's own path: A's code switches to B (cutover), B's gate runs in a process of its own
  // from B's code (run_release, as `opensteer-home release-gate` runs it once its root and
  // directory checks pass, which a test cannot), and B's start gives Compose B's limits. Docker
  // and the machine's size are stood in for; Compose is told what each start asked for, and
  // refuses to start, so B's gate fails and A comes back with A's own limits.
  const composed = join(work, "composed");
  const stubs = `machine_size() { echo 3908 2; }
sync() { :; }
${dockerStub(work, log)}
env() {
  local limits=() file='' sub=''
  while [[ $1 != docker ]]; do [[ $1 != OPENSTEER_HOME_LIMIT_HOST_MEMORY=* ]] || limits+=("$1"); shift; done
  shift 2
  while (($#)); do
    case $1 in
      -f) [[ -n $file ]] || file=$2; shift 2 ;;
      --env-file | --project-name | --project-directory) shift 2 ;;
      *) sub=$1; break ;;
    esac
  done
  printf '%s %s %s\n' "$(basename "$(dirname "$file")")" "$sub" "\${limits[*]}" >> "${composed}"
  case $sub in
    config) echo '{"name":"recipe-test"}' ;;
    up) return 1 ;;
  esac
}`;
  writeFileSync(join(work, "stubs.sh"), stubs);
  const update = spawnSync(
    "bash",
    [
      "-c",
      `stubs=$3; source "$1/common.sh"; release_dir=$1; source "$stubs"
       run_release() {
         OPENSTEER_HOME_SWITCHING=\${1##*/} bash -c 'source "$1/common.sh"; source "$2"; "$3"' gate "$1" "$stubs" "\${2/release-/}_release"
       }
       status=0; cutover "$1" "$2" || status=$?
       echo "cutover $status"
       start_pod || :`,
      "update",
      a,
      b,
      join(work, "stubs.sh"),
    ],
    { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
  );
  expect(update.stdout, update.stderr).toContain("cutover 1");
  expect(update.stderr).toContain("The new release did not start.");
  const starts = readFileSync(composed, "utf8")
    .trim()
    .split("\n")
    .filter((line) => / up /u.test(line));
  expect(starts).toEqual([
    // B's gate, with B's split.
    "1.2.4-bbbbbb up OPENSTEER_HOME_LIMIT_HOST_MEMORY=1536m",
    // A again, after B's gate failed, with A's.
    `${running} up OPENSTEER_HOME_LIMIT_HOST_MEMORY=640m`,
  ]);
  expect(current()).toBe(`releases/${running}`);
});

/**
 * A Cloud Computer's pod as Docker Compose keeps it, stood in for: each release's own compose()
 * and start_pod() run, from that release's own files, on a 4 GiB machine; Compose records each
 * `up` with the Host's limit and creates the Host only when what it is asked for differs from the
 * Host it runs (never under --no-recreate), as Compose recreates a container whose configuration
 * changed. The switch of `current` is marked where it happens.
 */
function composeStandIn(composed: string) {
  const pod = join(work, "pod");
  return `eval "stub_$(declare -f compose)"
eval "$(source "$release_dir/common.sh"; declare -f compose start_pod)"
machine_size() { echo 3908 2; }
prepare_release() { :; }
prepare_runner_apparmor() { :; }
host_pid() { echo 42; }
apply_firewall() { :; }
check_firewall() { :; }
pod_healthy() { :; }
readlink() { if [[ $1 == /proc/* ]]; then echo 'net:[1]'; else command readlink "$@"; fi; }
eval "real_$(declare -f switch_link)"
switch_link() {
  real_switch_link "$@" || return
  [[ $2 != */current ]] || printf 'switched to %s\\n' "\${1##*/}" >> "${composed}"
}
env() {
  local limits=() file='' sub='' asked
  while [[ $1 != docker ]]; do [[ $1 != OPENSTEER_HOME_LIMIT_HOST_MEMORY=* ]] || limits+=("$1"); shift; done
  shift 2
  while (($#)); do
    case $1 in
      -f) [[ -n $file ]] || file=$2; shift 2 ;;
      --env-file | --project-name | --project-directory) shift 2 ;;
      *) sub=$1; break ;;
    esac
  done
  asked="$(basename "$(dirname "$file")") \${limits[*]}"
  case $sub in
    up)
      [[ \${!#} != postgres ]] || return 0
      printf '%s up %s\\n' "\${asked%% *}" "\${limits[*]}" >> "${composed}"
      if [[ ! -s "${pod}" ]] || [[ " $* " != *" --no-recreate "* && $(cat "${pod}") != "$asked" ]]; then
        printf 'creates the Host: %s\\n' "$asked" >> "${composed}"
        printf '%s' "$asked" > "${pod}"
      fi ;;
    down) printf '%s down\\n' "\${asked%% *}" >> "${composed}"; rm -f -- "${pod}" ;;
    *) stub_compose "$@" ;;
  esac
}`;
}

/** Release A gives the Host 640 MiB on a 4 GiB machine; this checkout's code gives it 1536 MiB. */
function oldSplitIn(release: string) {
  writeFileSync(
    join(release, "common.sh"),
    readFileSync(join(release, "common.sh"), "utf8").replace(
      /host=\$\(clamp \$\(\(budget \/ 8\)\) \d+ 2048\)/u,
      "host=$(clamp $((budget / 8)) 640 2048)",
    ),
  );
}

const sourceFiles = () =>
  Object.fromEntries(releaseFiles.map((file) => [file, readFileSync(join(source, file), "utf8")]));

function olderUpdater(free: number, cost: number) {
  // The installed updater budgeted 4600 MiB even with its own browser and
  // never checked Docker's disk again. Only the candidate has the new checks.
  appendFileSync(
    join(home, "current", "common.sh"),
    `
    release_image_mib() { echo 4600; }
    eval "real_$(declare -f room_on_docker_disk)"
    room_on_docker_disk() { [[ $1 == 512 ]] || real_room_on_docker_disk "$@"; }
  `,
  );
  for (const marker of ["personal-linux", "own-browser"]) writeFileSync(join(home, marker), "");
  pinned(sourceFiles());
  writeFileSync(join(work, "docker-free"), String(free));
  return `
    eval "old_$(declare -f compose)"
    compose() {
      old_compose "$@"
      if [[ $1 == pull ]] && ! images_present 2>/dev/null; then
        local left=$(($(cat "${work}/docker-free") - ${cost}))
        ((left >= 0)) || return 1
        echo "$left" > "${work}/docker-free"
        sed -n 's/^OPENSTEER_HOME_[A-Z_]*_IMAGE=//p' "$release_dir/images.env" >> "${work}/present"
      fi
    }
    check_release_stamps() { :; }
    same_migrations() { :; }
    gate_release() { :; }
  `;
}

it.each([
  [5300, 5304, false],
  [5600, 5304, false],
  [6000, 5704, true],
] as const)(
  "protects an older updater with %i MiB free and no migration trial",
  (free, cost, pull) => {
    const result = update(newer, "scheduled-update", undefined, olderUpdater(free, cost));
    expect(said().includes("compose pull")).toBe(pull);
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain(`Docker's disk has ${pull ? free - cost : free} MiB free`);
    expect(said()).not.toMatch(/compose stop|pg_dump/u);
    untouched();
  },
);

it.each([
  ["recipe only", 512],
  ["already staged", 4600],
  ["exact fit", 6000],
] as const)("lets an older updater switch with %s starting at %i MiB free", (scenario, free) => {
  if (scenario === "recipe only") runsImagesB();
  if (scenario === "already staged") {
    appendFileSync(join(work, "present"), Object.values(images("b")).join("\n") + "\n");
  }
  const result = update(newer, "scheduled-update", undefined, olderUpdater(free, 5488));
  expect(result.status, result.stderr).toBe(0);
  expect(current()).toMatch(/^releases\/1\.2\.4-/u);
});

it("lets an older updater reuse its pulled images for a stopped retry", () => {
  const result = update(
    newer,
    "update",
    undefined,
    olderUpdater(6000, 5304) +
      `
    source "$release_dir/backup.sh"
    retry_failed=true
    same_migrations() { return 1; }
    awk() { if [[ \${!#} == /proc/meminfo ]]; then echo 1000; else command awk "$@"; fi; }
    stat() { if [[ \${!#} == */volumes ]]; then echo 2; else echo 1; fi; }
    trial_release() { echo stopped-trial >> "${log}"; }
  `,
  );
  expect(result.status, result.stderr).toBe(0);
  expect(said(), result.stderr).toMatch(/compose stop[\s\S]*stopped-trial/u);
  expect(current()).toMatch(/^releases\/1\.2\.4-/u);
});

it("keeps a rollback when the older release finishes it with its own recovery code", () => {
  const { back, b } = rollBackToA("finish_switch() { kill -KILL $BASHPID; }");
  expect(back.status).not.toBe(0);
  expect(current(), back.stderr).toBe(`releases/${running}`);
  const next = nextStart("", join(import.meta.dirname, "home-recovery-legacy.sh"));
  expect(next.status, next.stderr).toBe(0);
  expect(readlinkSync(join(home, "previous"))).toBe(`releases/${b}`);
  expect(existsSync(join(home, "update.pending"))).toBe(false);
  const again = update(newer);
  expect(again.stdout, again.stderr).toContain("You went back from 1.2.4");
  expect(said()).not.toContain("release B release-gate");
});

it("restores both the way back and prior failures when rollback stops before the rename", () => {
  const failed = "1.2.5-cccccc other 2024-01-01T01:00:00Z\n";
  writeFileSync(join(home, "update.failed"), failed);
  const { back, b } = rollBackToA(`
    eval "$(declare -f switch_link | sed '1s/switch_link/original_switch_link/')"
    switch_link() {
      [[ $2 != "$home_dir/current" ]] || kill -KILL $BASHPID
      original_switch_link "$@"
    }`);
  expect(back.status).not.toBe(0);
  expect(current(), back.stderr).toBe(`releases/${b}`);
  const next = nextStart();
  expect(next.status, next.stderr).toBe(0);
  expect(readlinkSync(join(home, "previous"))).toBe(`releases/${running}`);
  expect(readFileSync(join(home, "update.failed"), "utf8")).toBe(failed);
  expect(existsSync(join(home, "update.pending"))).toBe(false);
});

it("hands the Home to the release it switched to: after an update only the new release's own code starts it", () => {
  // A Cloud Computer that runs A, with A's split, updates to B, this checkout's code.
  oldSplitIn(join(home, "releases", running));
  const composed = join(work, "composed");
  writeFileSync(join(work, "pod"), `${running} OPENSTEER_HOME_LIMIT_HOST_MEMORY=640m`);
  pinned(sourceFiles());
  const result = update(newer, "scheduled-update", undefined, composeStandIn(composed));
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Updated Home to 1.2.4.");
  const b = current().slice("releases/".length);
  const steps = readFileSync(composed, "utf8").trim().split("\n");
  expect(steps).toEqual([
    `${running} down`,
    // B's gate, by B's own code: the Host created once, with B's split.
    `${b} up OPENSTEER_HOME_LIMIT_HOST_MEMORY=1536m`,
    `creates the Host: ${b} OPENSTEER_HOME_LIMIT_HOST_MEMORY=1536m`,
    `${b} up OPENSTEER_HOME_LIMIT_HOST_MEMORY=1536m`,
    `switched to ${b}`,
    // After the switch, B's own code owns the Home: the pod its gate started is the one asked for,
    // so Compose changes nothing (no second Host, no second drop of /healthz).
    `${b} up OPENSTEER_HOME_LIMIT_HOST_MEMORY=1536m`,
    `${b} up OPENSTEER_HOME_LIMIT_HOST_MEMORY=1536m`,
  ]);
  const after = steps.slice(steps.indexOf(`switched to ${b}`));
  expect(after.filter((step) => step.includes("640m"))).toEqual([]);
  expect(steps.filter((step) => step.startsWith("creates the Host"))).toHaveLength(1);
});

function rollBackToA(fault = "") {
  // A Cloud Computer that runs B (this checkout's code, B's split) goes back to A (A's split).
  const a = join(home, "releases", running);
  oldSplitIn(a);
  const b = "1.2.4-bbbbbb";
  mkdirSync(join(home, "releases", b));
  for (const file of releaseFiles) cpSync(join(source, file), join(home, "releases", b, file));
  writeFileSync(join(home, "releases", b, "images.env"), selection("1.2.4", "b"));
  writeFileSync(join(home, "releases", b, "recipe.sha256"), pinned(release("B")).sha256 + "\n");
  unlinkSync(join(home, "current"));
  symlinkSync(`releases/${b}`, join(home, "current"));
  symlinkSync(`releases/${running}`, join(home, "previous"));
  const composed = join(work, "composed");
  writeFileSync(join(work, "pod"), `${b} OPENSTEER_HOME_LIMIT_HOST_MEMORY=1536m`);
  const back = spawnSync(
    "bash",
    [
      "-c",
      `source "$1/common.sh"; source "$1/update.sh"; source "$2"
       ${fault}
       rollback_home`,
      "rollback",
      join(home, "current"),
      standIns(composeStandIn(composed)),
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        OPENSTEER_HOME_DIR: home,
        OPENSTEER_HOME_UNIT_DIR: join(work, "units"),
        PATH: `${work}:${process.env.PATH}`,
      },
    },
  );
  return { back, b, composed };
}

it.each([
  ["an ordinary rollback", ""],
  ["a stop just after the rollback committed", "finish_switch() { kill -KILL $BASHPID; }"],
  ["a pending rollback finished on restart", "finish_switch() { return 1; }"],
])("leaves the release a person went back from alone after %s", (_what, fault) => {
  const { back } = rollBackToA(fault);
  expect(current(), back.stderr).toBe(`releases/${running}`);
  if (fault) {
    expect(back.status).not.toBe(0);
    const next = nextStart();
    expect(next.status, next.stderr).toBe(0);
  } else expect(back.status, back.stderr).toBe(0);
  const again = update(newer);
  expect(again.status, again.stderr).toBe(0);
  expect(again.stdout).toContain("You went back from 1.2.4");
  expect(current()).toBe(`releases/${running}`);
  expect(said()).not.toContain("release B release-gate");
});

it("hands the Home to the release it went back to: after a rollback only that release's own code starts it", () => {
  const { back, b, composed } = rollBackToA();
  expect(back.status, back.stderr).toBe(0);
  expect(back.stdout).toContain("Back on the previous release (1.2.3).");
  const steps = readFileSync(composed, "utf8").trim().split("\n");
  expect(steps).toEqual([
    `${b} down`,
    `${running} up OPENSTEER_HOME_LIMIT_HOST_MEMORY=640m`,
    `creates the Host: ${running} OPENSTEER_HOME_LIMIT_HOST_MEMORY=640m`,
    `${running} up OPENSTEER_HOME_LIMIT_HOST_MEMORY=640m`,
    `switched to ${running}`,
    `${running} up OPENSTEER_HOME_LIMIT_HOST_MEMORY=640m`,
    `${running} up OPENSTEER_HOME_LIMIT_HOST_MEMORY=640m`,
  ]);
  const after = steps.slice(steps.indexOf(`switched to ${running}`));
  expect(after.filter((step) => step.includes("1536m"))).toEqual([]);
  expect(steps.filter((step) => step.startsWith("creates the Host"))).toHaveLength(1);
});

it("names a release's tagged images by their ids, by tags no release can move", () => {
  const { b, prepare } = candidate();
  // Images named by tag are named by their id instead, by a tag no release can move.
  const tagged = selection("1.2.4", "b").replaceAll(/@sha256:b{64}/gu, ":1.2.4");
  writeFileSync(join(b, "images.env"), tagged);
  expect(prepare().status).toBe(0);
  expect(readFileSync(join(b, "release.env"), "utf8")).toBe(tagged);
  expect(readFileSync(join(b, "images.env"), "utf8")).toMatch(
    /^OPENSTEER_HOME_HOST_IMAGE=opensteer-home-image\/host:[0-9a-f]{64}$/mu,
  );
  expect(said()).toMatch(
    /docker image tag sha256:[0-9a-f]{64} opensteer-home-image\/host:[0-9a-f]{64}/u,
  );
});

it("stops preparing on a failed pull, also a Home's own images' PostgreSQL pull", () => {
  const { prepare } = candidate();
  // A pull that fails stops it, also a Home's own images' PostgreSQL pull.
  const failed = prepare({ FAIL_PULL: "1" });
  expect(failed.status).not.toBe(0);
  expect(failed.stderr).toContain("The release's images could not be obtained.");
  writeFileSync(join(home, "local-images"), "");
  const local = prepare({ FAIL_PULL: "1" });
  expect(local.status).not.toBe(0);
  expect(said()).toContain("pull --quiet postgres by");
});

it("refuses a release whose units lack the main service or a timer", () => {
  const b = join(work, "release-b");
  mkdirSync(b);
  for (const file of releaseFiles) cpSync(join(source, file), join(b, file));
  const check = () =>
    spawnSync("bash", ["-c", 'source "$1/common.sh"; check_units', "units", b], {
      encoding: "utf8",
      env: { ...process.env, OPENSTEER_HOME_DIR: home },
    });
  expect(check().status, check().stderr).toBe(0);
  // A scheduler that writes one service with the right lines, and nothing else.
  writeFileSync(
    join(b, "install-scheduler.sh"),
    `#!/usr/bin/env bash\nprintf 'ExecStart=%s/current/opensteer-home start\\n' "$1" > "$OPENSTEER_HOME_UNITS_CHECK/other.service"\n`,
  );
  expect(check().status).not.toBe(0);
});

/** The real scheduler against a unit directory of its own, with systemctl and others stood in for. */
function scheduling() {
  const units = join(work, "units");
  const fake = (name: string, body: string) => {
    writeFileSync(join(work, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(work, name), 0o755);
  };
  fake("systemctl", `printf 'systemctl %s\\n' "$*" >> "${log}"\n[[ $1 != show ]] || echo no`);
  const schedule = () =>
    spawnSync("bash", [join(source, "install-scheduler.sh"), home, "recipe-test"], {
      encoding: "utf8",
      env: { ...process.env, OPENSTEER_HOME_UNIT_DIR: units, PATH: `${work}:${process.env.PATH}` },
    });
  const main = join(units, "recipe-test.service");
  return { units, fake, schedule, main };
}

it("writes a unit only where it differs, and reloads systemd only then", () => {
  const { units, schedule, main } = scheduling();
  expect(schedule().status).toBe(0);
  expect(readFileSync(main, "utf8")).toContain(`ExecStart=${home}/current/opensteer-home start`);
  expect(said()).toContain("systemctl daemon-reload");
  expect(said()).toContain("systemctl enable recipe-test.service recipe-test-update.timer");
  rmSync(log);
  expect(schedule().status).toBe(0);
  expect(said()).not.toContain("daemon-reload");
  expect(said()).not.toContain("systemctl enable");
  // Even a stopped Home can take a release.
  expect(readFileSync(join(units, "recipe-test-update.service"), "utf8")).not.toContain(
    "Requisite=",
  );
  // Managed Cloud Computers run always-on backups in the Host and do not install a backup timer.
  expect(existsSync(join(units, "recipe-test-backup.service"))).toBe(false);
  expect(readFileSync(join(units, "recipe-test-maintain.service"), "utf8")).toContain(
    "Requisite=recipe-test.service",
  );
  // Self-hosted Homes keep the hourly update check and their restic backup unit.
  rmSync(join(home, "managed"));
  rmSync(log);
  expect(schedule().status).toBe(0);
  expect(readFileSync(join(units, "recipe-test-update.timer"), "utf8")).toContain(
    "OnCalendar=hourly\nPersistent=true\nRandomizedDelaySec=15min\nFixedRandomDelay=true",
  );
  expect(readFileSync(join(units, "recipe-test-backup.service"), "utf8")).toContain(
    "Requisite=recipe-test.service",
  );
});

it("leaves a unit a person disabled, and starts an enabled timer that is not running", () => {
  const { units, fake, schedule } = scheduling();
  expect(schedule().status).toBe(0);
  // A timer a person disabled stays disabled; an enabled one that is not running is started.
  fake(
    "systemctl",
    `printf 'systemctl %s\\n' "$*" >> "${log}"
[[ $1 != show ]] || echo no
[[ "$*" != "is-enabled --quiet recipe-test-update.timer" ]] || exit 1
[[ "$*" != "is-active --quiet recipe-test-maintain.timer" ]] || exit 3`,
  );
  rmSync(log);
  expect(schedule().status).toBe(0);
  expect(said()).not.toContain("systemctl enable");
  expect(said()).not.toContain("systemctl start recipe-test-update.timer");
  expect(said()).toContain("systemctl start recipe-test-maintain.timer");
  // A unit file that was gone is written again and enabled: no person disabled it.
  rmSync(join(units, "recipe-test-maintain.timer"));
  rmSync(log);
  expect(schedule().status).toBe(0);
  expect(said()).toContain("systemctl enable recipe-test-maintain.timer\n");
});

it("enables the units at the next scheduling when the first was cut short before it enabled them", () => {
  const { schedule } = scheduling();
  expect(schedule().status).toBe(0);
  rmSync(log);
  // A first scheduling cut short before it enabled them enables them at the next.
  rmSync(join(home, "units.enabled"));
  expect(schedule().status).toBe(0);
  expect(said()).toContain("systemctl enable recipe-test.service");
});

it("writes every unit beside itself and renames it: an interrupted write never leaves an empty unit", () => {
  const { fake, schedule, main } = scheduling();
  expect(schedule().status).toBe(0);
  // A unit that differs, whose copy into place dies before its first byte, stays as it was.
  writeFileSync(main, "[Service]\nExecStart=the installed one\n");
  fake("install", "exit 1");
  expect(schedule().status).not.toBe(0);
  expect(readFileSync(main, "utf8")).toBe("[Service]\nExecStart=the installed one\n");
});

it("installs the release the real packager bundles with the real fetch: every listed file, and its version", () => {
  const bundle = join(work, "opensteer-home-installer.sh");
  execFileSync("bash", [join(source, "package-installer.sh"), bundle]);
  network(null, bundle);
  const sha256 = createHash("sha256").update(readFileSync(bundle)).digest("hex");
  const unpacked = join(work, "unpacked");
  mkdirSync(unpacked);
  const fetched = spawnSync(
    "bash",
    [
      "-c",
      `source "$1"; fetch_recipe "${recipeUrl}" "${sha256}" "$2" false && install_release "$2"`,
      "fetch",
      join(source, "common.sh"),
      unpacked,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, OPENSTEER_HOME_DIR: home, PATH: `${work}:${process.env.PATH}` },
    },
  );
  expect(fetched.status, fetched.stderr).toBe(0);
  expect(readdirSync(unpacked).sort()).toEqual([...releaseFiles, "version"].sort());
  const installed = fetched.stdout.trim();
  expect(readdirSync(installed).sort()).toEqual([...releaseFiles, "version"].sort());
  for (const file of releaseFiles)
    expect(readFileSync(join(installed, file), "utf8"), file).toBe(
      readFileSync(join(source, file), "utf8"),
    );
});

it("finishes a managed boot without touching the Home's release, and keeps the operator's command current", () => {
  // The bootstrap unit runs install.sh --resume-managed at every boot (it runs only as root on
  // Linux: its order is read). A finished boot only starts the main unit.
  const install = readFileSync(join(source, "install.sh"), "utf8");
  const finished = install.indexOf(
    'if [[ -f "$home_dir/boot/$outcome" ]]; then finish_managed_boot',
  );
  const installed = install.indexOf('release_dir=$(install_release "$source_dir")');
  expect(finished).toBeGreaterThan(0);
  expect(finished).toBeLessThan(installed);
  const finish = install.slice(install.indexOf("finish_managed_boot() {"), finished);
  expect(finish).not.toContain("install_release");
  expect(finish).not.toContain("$source_dir");
  // A command that waited for the lock while an update switched runs as the current release.
  const command = readFileSync(join(source, "opensteer-home"), "utf8");
  expect(command).toContain('exec "$current/opensteer-home" "${command_args[@]}"');
});

/** B failed its gate here at 08:00: its directory and the dump taken before it, and the memory. */
const failedBefore = (sha256: string, reason = "") => {
  const failed = join(home, "releases", "1.2.4-failed");
  mkdirSync(failed);
  writeFileSync(join(failed, "database.dump"), "pre-migration dump\n");
  const identity = createHash("sha256")
    .update(`${selection("1.2.4", "b")}${sha256}\n`)
    .digest("hex");
  writeFileSync(
    join(home, "update.failed"),
    `1.2.4-failed ${identity} 2026-11-25T08:00:00Z${reason && ` ${reason}`}\n`,
  );
  return failed;
};

it("does not try again by itself a release that failed its gate here, and keeps the dump from before it", () => {
  const failed = failedBefore(pinned(release("B")).sha256);
  const again = update(newer);
  expect(again.status, again.stderr).toBe(0);
  expect(again.stdout).toContain("Release 1.2.4 did not start here: waiting for the next one");
  expect(said()).not.toContain("release B");
  expect(said()).not.toContain("compose down");
  expect(current()).toBe(`releases/${running}`);
  expect(readFileSync(join(failed, "database.dump"), "utf8")).toBe("pre-migration dump\n");
  expect(lastUpdate()).toEqual({
    result: "not-retried",
    at: "2026-11-25T08:00:00Z",
    fromVersion: "1.2.3",
    toVersion: "1.2.4",
  });
});

it("says a person went back from a release, not that it did not start, when the next check offers it", () => {
  failedBefore(pinned(release("B")).sha256, "went-back");
  const again = update(newer);
  expect(again.status, again.stderr).toBe(0);
  expect(existsSync(join(work, "reported.json"))).toBe(false);
  expect(again.stdout).toContain(
    "You went back from 1.2.4 on 2026-11-25: waiting for the next one (sudo opensteer-home update --retry installs it again).",
  );
  expect(again.stdout).not.toContain("did not start here");
  expect(said()).not.toContain("release B");
  expect(current()).toBe(`releases/${running}`);
});

it("tries another release, and forgets the failed one once that one is in", () => {
  failedBefore(pinned(release("B")).sha256);
  pinned(release("C"), "1.2.5");
  writeFileSync(join(work, "present"), `${[...Object.values(images("a")), postgres].join("\n")}\n`);
  const next = update({ version: "1.2.5", images: images("c") });
  expect(next.status, next.stderr).toBe(0);
  expect(said()).toContain("release C release-gate");
  expect(current()).toMatch(/^releases\/1\.2\.5-/u);
  expect(existsSync(join(home, "update.failed"))).toBe(false);
  expect(releases()).not.toContain("1.2.4-failed");
});

it("tries the failed release once more when the operator asks (update --retry)", () => {
  failedBefore(pinned(release("B")).sha256);
  // As opensteer-home sets it for `update --retry`; a timer never does.
  const retried = update(newer, "update", undefined, "retry_failed=true");
  expect(retried.status, retried.stderr).toBe(0);
  expect(said()).toContain("release B release-gate");
  expect(current()).toMatch(/^releases\/1\.2\.4-/u);
  expect(readFileSync(join(source, "opensteer-home"), "utf8")).toContain(
    'if [[ $1 == update && ${2:-} == --retry ]]; then retry_failed=true; set -- update "${@:3}"; fi',
  );
});

it("starts A when the update stops between the failed gate and remembering it, and tries once more at most", () => {
  pinned(release("B", { gate: 1, says: "B fails its gate" }));
  const stopped = update(
    newer,
    "scheduled-update",
    undefined,
    "remember_failed() { kill -KILL $BASHPID; }",
  );
  expect(stopped.status).not.toBe(0);
  const next = nextStart();
  expect(next.status, next.stderr).toBe(0);
  expect(current()).toBe(`releases/${running}`);
  expect(said()).toContain("start_pod (");
  expect(existsSync(join(home, "update.pending"))).toBe(false);
  // Not remembered: the next check tries B again, once, and then remembers it.
  expect(existsSync(join(home, "update.failed"))).toBe(false);
});

it("removes the images a release it gave up on pulled, by their ids", () => {
  pinned(release("B", { prepare: 1, says: "B's preparation fails late" }));
  const result = update(newer);
  expect(result.status).not.toBe(0);
  // By the name it pulled, never by id and never forced: an image goes only when nothing else names it.
  expect(said()).toContain("docker image rm -- example.test/b:pulled");
  expect(said()).not.toContain("image rm -f");
  untouched();
});

it("flushes a release to disk before anything names it", () => {
  pinned(release("B"));
  const result = update(
    newer,
    "scheduled-update",
    undefined,
    `sync() { printf 'sync %s\\n' "$*" >> "${log}"; }`,
  );
  expect(result.status, result.stderr).toBe(0);
  const steps = said();
  const flushed = [...steps.matchAll(/^sync -f -- .*\/releases\/1\.2\.4-[^/\n]+$/gmu)].map(
    (m) => m.index,
  );
  expect(flushed).toHaveLength(2);
  expect(flushed[0]).toBeLessThan(steps.indexOf(`compose down (${running})`));
  expect(flushed[1]).toBeGreaterThan(steps.indexOf("release B release-gate"));
  const install = readFileSync(join(source, "install.sh"), "utf8");
  expect(install).toContain(
    'sync -f -- "$release_dir"\n  switch_link "releases/${release_dir##*/}" "$home_dir/current"',
  );
});

it("finishes reading the service list before selecting the Runner policy", () => {
  // Force a write after the first match even with a large pipe buffer.
  // A grep -q pipeline under pipefail would silently skip the Runner.
  const install = (list: string) =>
    spawnSync(
      "bash",
      [
        "-c",
        `source "$1"
         running_services() { ${list}; }
         compose() { echo '{"services":{"runner":{"image":"runner"}}}'; }
         docker() { echo '{}'; }
         install_sandbox_policies "$2"`,
        "policies",
        join(source, "common.sh"),
        work,
      ],
      { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
    );
  const incomplete = install("echo runner; return 1");
  expect(incomplete.status).not.toBe(0);
  expect(existsSync(join(work, "runner-oci.json"))).toBe(false);
  const complete = install("echo runner; printf '%1048576s\\n' another-service");
  expect(complete.status, complete.stderr).toBe(0);
  expect(readFileSync(join(work, "runner-oci.json"), "utf8")).toBe("{}\n");
});

it("checks every sandbox policy it publishes", () => {
  // Only a self-hosted Home installs the Chromium policy.
  rmSync(join(home, "managed"));
  const b = join(work, "release-b");
  mkdirSync(b);
  for (const file of releaseFiles) cpSync(join(source, file), join(b, file));
  writeFileSync(join(b, "images.env"), selection("1.2.4", "b"));
  const published = spawnSync(
    "bash",
    [
      "-c",
      `source "$1/common.sh"
       ${configured}
       compose() { configured "${postgres}" "$release_dir/images.env"; }
       docker() { echo '{}'; }
       # The browser's policy is not moved into place, once.
       mv() { if [[ $4 == */chromium-oci.json ]]; then return 1; fi; command mv "$@"; }
       install_sandbox_policies`,
      "policies",
      b,
    ],
    { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
  );
  expect(published.status).not.toBe(0);
});

it("runs every Compose command in the Home's one project, whatever a release's files name", () => {
  writeFileSync(join(home, "config.env"), "OPENSTEER_HOME_HOSTNAME=home.example.test\n");
  const printed = execFileSync(
    "bash",
    [
      "-c",
      `source "$1"; env() { printf '%s\\n' "$@"; }; compose config`,
      "project",
      join(source, "common.sh"),
    ],
    { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
  );
  expect(printed).toContain("--project-name\nopensteer-home\n");
  expect(readFileSync(join(source, "common.sh"), "utf8")).toContain(
    `[[ $(compose_project) == "$(pod_project)" ]] || fail "The release's Compose project is not this Home's."`,
  );
});

it("refuses a release whose units do not do what they are for", () => {
  const b = join(work, "release-b");
  mkdirSync(b);
  for (const file of releaseFiles) cpSync(join(source, file), join(b, file));
  // The real scheduler, then one change to what it wrote.
  const broken = (change: string) => {
    writeFileSync(
      join(b, "install-scheduler.sh"),
      `#!/usr/bin/env bash\nbash "${join(source, "install-scheduler.sh")}" "$@" && cd "$OPENSTEER_HOME_UNITS_CHECK" && ${change}\n`,
    );
    return spawnSync("bash", ["-c", 'source "$1/common.sh"; check_units', "units", b], {
      encoding: "utf8",
      env: { ...process.env, OPENSTEER_HOME_DIR: home, PATH: `${work}:${process.env.PATH}` },
    });
  };
  expect(broken("true").status).toBe(0);
  // The update service stops the Home; the update timer has no schedule.
  expect(
    broken("sed -i.was 's/scheduled-update$/stop/' opensteer-home-update.service").status,
  ).not.toBe(0);
  expect(broken("sed -i.was '/^OnCalendar=/d' opensteer-home-update.timer").status).not.toBe(0);
  // A schedule systemd cannot read (asked of systemd-analyze, here a stand-in that knows these).
  writeFileSync(
    join(work, "systemd-analyze"),
    "#!/usr/bin/env bash\ncase \"$1 $3\" in 'calendar minutely' | 'calendar hourly' | 'calendar daily' | timespan\\ *) exit 0 ;; esac\nexit 1\n",
  );
  chmodSync(join(work, "systemd-analyze"), 0o755);
  expect(broken("true").status).toBe(0);
  expect(
    broken(
      "sed -i.was 's/^OnCalendar=minutely$/OnCalendar=never-a-calendar/' opensteer-home-update.timer",
    ).status,
  ).not.toBe(0);
  // Self-hosted Homes also check the restic backup timer.
  rmSync(join(home, "managed"));
  expect(broken("true").status).toBe(0);
  expect(broken("sed -i.was '/^OnCalendar=/d' opensteer-home-backup.timer").status).not.toBe(0);
  expect(
    broken(
      "sed -i.was 's/^OnCalendar=daily$/OnCalendar=never-a-calendar/' opensteer-home-backup.timer",
    ).status,
  ).not.toBe(0);
});

it("says the Home runs the release named again, clearing what was waiting", () => {
  writeFileSync(
    join(home, "last-update.json"),
    JSON.stringify({ result: "waiting", at: "2026-11-25T07:00:00Z", toVersion: "1.2.4" }),
  );
  network({ recipe: { url: recipeUrl, sha256: "a".repeat(64) } });
  const result = update({ version: "1.2.3", images: images("a") });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Already on this release (1.2.3).");
  expect(lastUpdate()).toMatchObject({ result: "updated", toVersion: "1.2.3" });
});

it("keeps the dump a rollback names when the next check changes nothing (the runbook's steps)", () => {
  pinned(release("B", { gate: 1, says: "B fails its gate" }));
  const failed = update(newer);
  const named = /kept in (\S+database\.dump)/u.exec(failed.stderr)?.[1];
  expect(named).toBeDefined();
  // Step 3: the operator names A again; the next check changes nothing, removes nothing.
  network({ recipe: { url: recipeUrl, sha256: "a".repeat(64) } });
  const back = update({ version: "1.2.3", images: images("a") });
  expect(back.stdout).toContain("Already on this release");
  // Step 4: the dump is where the message said.
  expect(readFileSync(named!, "utf8")).toBe("dump of the database\n");
});

it("asks the managed disk for room for the next dump before stopping the Home", () => {
  pinned(release("B"));
  const expected = join(work, "disk-expected-mib");
  const check = () =>
    update(
      newer,
      "scheduled-update",
      undefined,
      `
      df() {
        if [[ \${!#} == "$home_dir" ]]; then
          printf 'Filesystem 1M-blocks Used Available Capacity Mounted\\n/data 12000 6400 5000 56%% /data\\n'
        else printf 'Filesystem 1M-blocks Used Available Capacity Mounted\\n/ 30000 5000 25000 17%% /\\n'; fi
      }
      compose() {
        if [[ $* == *psql* ]]; then echo $((5500 * 1048576))
        elif [[ $1 == exec && $3 == host ]]; then
          shift 3
          OPENSTEER_HOST_DATA_DIR="${work}" "$@"
        else echo "$*" >> "${log}"; fi
      }
      `,
    );
  const result = check();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("5000 MiB free");
  expect(readFileSync(expected, "utf8").trim()).toBe("12156");
  writeFileSync(expected, "16000");
  expect(check().status).not.toBe(0);
  expect(readFileSync(expected, "utf8")).toBe("16000");
  rmSync(expected);
  rmSync(join(home, "managed"));
  expect(check().status).not.toBe(0);
  expect(existsSync(expected)).toBe(false);
  untouched();
});

it.each([
  ["memory", 1535, 20000, ""],
  ["disk", 1536, 11511, "17912"],
] as const)(
  "requests the space for a trial shortage of %s before making a copy",
  (_why, memory, free, requested) => {
    const check = spawnSync(
      "bash",
      [
        "-c",
        `
    source "$1/common.sh"
    source "$1/update-trial.sh"
    docker() { echo /docker; }
    df() { printf 'fs\\n/disk 30000 6400 ${free} 20%% /\\n'; }
    awk() { if [[ \${!#} == /proc/meminfo ]]; then echo ${memory}; else command awk "$@"; fi; }
    postgres_tool() { echo $((5500 * 1048576)); }
    compose() { echo "\${!#}"; }
    room_for_trial
  `,
        "trial",
        source,
      ],
      { encoding: "utf8" },
    );
    expect(check.status).not.toBe(0);
    expect(check.stdout.trim()).toBe(requested);
  },
);

it.each([
  // 1 GiB live database, 2560 MiB trial, 4600 MiB images. Only the data disk grows.
  ["data full after pull", "", "20000", "2559", "2", false, "8960"],
  ["data full when stopped", "stopped", "20000", "2559", "2", false, "8960"],
  ["only system short after pull", "", "100", "2560", "2", true, ""],
  ["data full before pull", "before-pull", "20000", "2559", "2", false, "8960"],
  ["only system short before pull", "before-pull", "4599", "20000", "2", false, ""],
  ["separate disks exactly fit", "before-pull", "4600", "2560", "2", true, ""],
  ["shared disk short", "before-pull", "7159", "7159", "1", false, "13560"],
  ["shared disk exactly fits", "before-pull", "7160", "7160", "1", true, ""],
  ["unknown volume space", "", "20000", "unknown", "2", false, ""],
  ["unknown image space", "before-pull", "unknown", "20000", "2", false, ""],
  ["unknown volume device", "before-pull", "20000", "20000", "?", false, ""],
] as const)(
  "checks the filesystems that actually hold the trial and images: %s",
  (_scenario, phase, systemFree, volumeFree, volumeDevice, fits, expected) => {
    const result = spawnSync(
      "bash",
      [
        "-c",
        `
    source "$1/common.sh"
    source "$1/update-trial.sh"
    docker() { echo /docker; }
    release_image_mib() { echo 4600; }
    postgres_tool() { echo 1073741824; }
    awk() { if [[ \${!#} == /proc/meminfo ]]; then echo 1536; else command awk "$@"; fi; }
    stat() {
      case \${!#} in /docker) echo 1;; /docker/volumes) echo '${volumeDevice}';; *) return 1;; esac
    }
    df() {
      case \${!#} in
        /docker) used=2100; free='${systemFree}'; if [[ '${volumeDevice}' == 1 ]]; then used=6400; fi ;;
        /docker/volumes) used=6400; free='${volumeFree}';;
        *) return 1;;
      esac
      printf 'fs\\n/device 30000 %s %s 20%% /\\n' "$used" "$free"
    }
    request_update_space() { echo "$1"; }
    room_for_trial "$2" || exit 75
  `,
        "trial",
        source,
        phase,
      ],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(fits ? 0 : 75);
    expect(result.stdout.trim()).toBe(expected);
  },
);

it("takes the database copy only once the old Home has stopped writing", () => {
  pinned(release("B"));
  const result = update(newer);
  expect(result.status, result.stderr).toBe(0);
  const steps = said();
  expect(steps).toContain("pg_dump --format=custom --compress=zstd:1");
  const dump = steps.indexOf("pg_dump");
  expect(dump).toBeGreaterThan(steps.indexOf(`compose down (${running})`));
  expect(dump).toBeLessThan(steps.indexOf("release B release-gate"));
});

it("tells the running Home that it stops for an update, right before it does", () => {
  pinned(release("B"));
  // One that can't be told is updated all the same.
  const result = update(
    newer,
    undefined,
    undefined,
    `eval "docker_told() $(declare -f docker | tail -n +2)"
     docker() { docker_told "$@"; [[ $1 != kill ]]; }`,
  );
  expect(result.status, result.stderr).toBe(0);
  const steps = said().trim().split("\n");
  const told = steps.indexOf("docker kill --signal SIGUSR2 pg");
  expect(told).toBeGreaterThan(-1);
  expect(steps[told + 1]).toBe(`compose down (${running})`);
  expect(steps.filter((step) => step.startsWith("docker kill"))).toHaveLength(1);
});

it.each([
  ["another release's Host", '"$home_dir/elsewhere"', "1"],
  ["a stop that is no update", '"$release_dir"', ""],
])("never signals %s", (_name, from, updating) => {
  mkdirSync(join(home, "elsewhere"));
  const result = spawnSync(
    "bash",
    [
      "-c",
      `source "$1/common.sh"; source "$2"; release_dir=$1; OPENSTEER_HOME_UPDATING=${updating} say_updating ${from}`,
      "update",
      join(home, "current"),
      standIns(),
    ],
    { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(said()).not.toContain("docker kill");
});

it("keeps PostgreSQL running alone for the Cloud Computer's stopped copy", () => {
  writeFileSync(join(home, "personal-linux"), "");
  pinned(release("B"));
  const result = update(newer);
  expect(result.status, result.stderr).toBe(0);
  const steps = said();
  expect(steps).toContain(
    "compose down host gateway runner browser-runtime browser-egress channel-runtime",
  );
  expect(steps).not.toContain("compose up ");
  const read = steps.indexOf("pg_dump --file=/dev/null");
  const copy = steps.indexOf("pg_dump --format=custom");
  expect(read).toBeGreaterThan(-1);
  expect(read).toBeLessThan(steps.indexOf("compose down"));
  expect(copy).toBeGreaterThan(steps.indexOf("compose down"));
  expect(steps.indexOf("release B release-gate")).toBeGreaterThan(copy);
});

it.each([false, true])(
  "lets Compose replace only changed Cloud Computer services without a migration (recipe changed %s)",
  (changed) => {
    writeFileSync(join(home, "personal-linux"), "");
    if (changed) writeFileSync(join(home, "current", "compose.yaml"), "# older recipe\n");
    const result = offlineCheck(
      "return 1",
      `
      same_migrations() { return 0; }
      gate_release() { echo gate >> "${log}"; }
    `,
    );
    expect(result.status, result.stderr).toBe(0);
    const steps = said();
    expect(steps).toContain("gate");
    expect(steps.includes("compose down")).toBe(changed);
    expect(steps).not.toContain("offline");
    expect(steps).not.toContain("--file=/dev/null");
    expect(steps.match(/pg_dump/gu)).toHaveLength(1);
    // The copy goes once the new release has taken over.
    expect(existsSync(join(home, "current", "database.dump"))).toBe(false);
  },
);

it("applies log rotation to a running Home and its database when only the recipe changes", () => {
  runsImagesB();
  writeFileSync(join(home, "personal-linux"), "");
  const old = inCurrent("compose.yaml").replace(/^  logging:\n(?:    .*\n)+/mu, "");
  writeFileSync(join(home, "current", "compose.yaml"), old);
  const result = offlineCheck(
    "return 1",
    `
    same_migrations() { :; }
    start_pod() { real_start_pod "$@"; }
    prepare_runner_apparmor() { :; }
    host_pid() { echo 42; }
    apply_firewall() { :; }
    check_firewall() { :; }
    pod_healthy() { :; }
    readlink() { if [[ $1 == /proc/* ]]; then echo 'net:[1]'; else command readlink "$@"; fi; }
  `,
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Same images, another recipe");
  expect(inCurrent("compose.yaml")).toContain("max-size:");
  expect(readFileSync(join(home, "previous", "compose.yaml"), "utf8")).toBe(old);
  // The old recipe removes the other services. The new one must let Compose recreate PostgreSQL.
  expect(said()).toContain(
    "compose down host gateway runner browser-runtime browser-egress channel-runtime",
  );
  const release = current().slice("releases/".length);
  expect(said()).toContain(`compose up -d --pull never postgres host (${release})`);
});

it("refuses the stopped copy if a Cloud Computer writer is still present", () => {
  writeFileSync(join(home, "personal-linux"), "");
  const result = offlineCheck(
    "echo changed",
    'pod_snapshot() { printf "postgres running healthy 42\\nhost running healthy 43\\n"; }',
  );
  expect(result.status).not.toBe(0);
  expect(said()).not.toContain("pg_dump --format=custom");
  expect(said()).not.toContain("offline");
  expect(current()).toBe(`releases/${running}`);
});

it("restarts PostgreSQL before the copy if a backend has outlived its client", () => {
  writeFileSync(join(home, "personal-linux"), "");
  const result = offlineCheck(
    "echo changed",
    `
    eval "test_$(declare -f compose)"
    compose() {
      if [[ $* == *pg_stat_activity* ]]; then echo 1; else test_compose "$@"; fi
    }
  `,
  );
  expect(result.status, result.stderr).toBe(0);
  expect(said()).toMatch(
    /compose down \(.*\)\ncompose up .* postgres [\s\S]*pg_dump[\s\S]*offline/u,
  );
});

it("keeps the database copy when the pod was down before the update", () => {
  writeFileSync(join(work, "down"), "");
  pinned(release("B"));
  const result = update(newer);
  expect(result.status, result.stderr).toBe(0);
  expect(said()).toContain("pg_dump");
  expect(inCurrent("database.dump")).toBe("dump of the database\n");
  expect(current()).toMatch(/^releases\/1\.2\.4-/u);
});

it("goes back to the previous release when the operator asks, and does not take the bad one again", () => {
  // P was the release before A; A runs now.
  const p = join(home, "releases", "1.2.2-pppppp");
  mkdirSync(p);
  for (const [file, content] of Object.entries(release("P"))) {
    writeFileSync(join(p, file), content);
    chmodSync(join(p, file), 0o700);
  }
  writeFileSync(join(p, "images.env"), selection("1.2.2", "c"));
  symlinkSync("releases/1.2.2-pppppp", join(home, "previous"));
  const rollback = () =>
    spawnSync(
      "bash",
      [
        "-c",
        `source "$1/common.sh"; source "$1/update.sh"
       sync() { :; }
       ${configured}
       compose() {
         printf 'compose %s (%s)\\n' "$*" "\${release_dir##*/}" >> "${log}"
         [[ $1 != config ]] || configured "${postgres}" "$release_dir/images.env"
       }
       start_pod() { printf 'start_pod (%s)\\n' "\${release_dir##*/}" >> "${log}"; }
       ${dockerStub(work, log)}
       rollback_home`,
        "rollback",
        join(home, "current"),
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          OPENSTEER_HOME_DIR: home,
          OPENSTEER_HOME_UNIT_DIR: join(work, "units"),
          PATH: `${work}:${process.env.PATH}`,
        },
      },
    );
  // P's images are gone from this machine: nothing stops.
  const missing = rollback();
  expect(missing.status).not.toBe(0);
  expect(missing.stderr).toContain("The previous release's images are not all on this machine");
  expect(said()).not.toContain("compose down");
  writeFileSync(
    join(work, "present"),
    `${[...Object.values(images("c")), postgres].join("\n")}\n`,
    { flag: "a" },
  );
  const back = rollback();
  expect(back.status, back.stderr).toBe(0);
  expect(back.stdout).toContain("Back on the previous release (1.2.2).");
  expect(said()).toContain(`compose down (${running})`);
  expect(said()).toContain("release P release-gate");
  expect(current()).toBe("releases/1.2.2-pppppp");
  expect(readlinkSync(join(home, "previous"))).toBe(`releases/${running}`);
  // The release left is remembered, as one the person went back from: no timer installs it again.
  expect(readFileSync(join(home, "update.failed"), "utf8")).toMatch(
    new RegExp(
      `^${running} [0-9a-f]{64} \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:00Z went-back\\n$`,
      "u",
    ),
  );
});

it("reads a self-hosted Home's feed from config.env, and a line it cannot read is a failed check", () => {
  rmSync(join(home, "managed"));
  const fetched = update(
    newer,
    "scheduled-update",
    undefined,
    `fetch_manifest() { printf '%s\\n' "$1" > "${join(work, "fetched")}"; return 22; }`,
  );
  expect(fetched.status).not.toBe(0);
  expect(readFileSync(join(work, "fetched"), "utf8")).toBe(
    "https://releases.example.test/stable.json\n",
  );
  writeFileSync(
    join(home, "config.env"),
    readFileSync(join(home, "config.env"), "utf8").replace(
      /MANIFEST_URL='([^']*)'/u,
      'MANIFEST_URL="$1"',
    ),
  );
  const unreadable = update(newer, "scheduled-update");
  expect(unreadable.status).not.toBe(0);
  expect(unreadable.stderr).toContain("could not be read from config.env");
});

it("does not remember a release whose switch failed for another reason than its gate", () => {
  pinned(release("B", { duringPrepare: `echo 4000 > "${work}/docker-free"` }));
  const result = update(newer, "scheduled-update", undefined, "switch_link() { return 1; }");
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("The switch to 1.2.4 failed before it was made");
  expect(result.stderr).toContain("the next check tries it again");
  expect(current()).toBe(`releases/${running}`);
  expect(said()).toContain(`start_pod (${running})`);
  expect(existsSync(join(home, "update.failed"))).toBe(false);
  expect(result.stderr).toContain(
    "Docker's disk has 4000 MiB free. The next update with new images needs 4600 MiB.",
  );
});

it("remembers every release that failed here, keeping the first one's line and dump", () => {
  const failed = failedBefore(pinned(release("B")).sha256);
  const firstLine = readFileSync(join(home, "update.failed"), "utf8");
  pinned(release("C", { gate: 1, says: "C fails its gate" }), "1.2.5");
  const result = update({ version: "1.2.5", images: images("c") });
  expect(result.stderr).toContain("The update was rolled back.");
  const lines = readFileSync(join(home, "update.failed"), "utf8").split("\n").filter(Boolean);
  expect(lines).toHaveLength(2);
  expect(`${lines[0]}\n`).toBe(firstLine);
  expect(readFileSync(join(failed, "database.dump"), "utf8")).toBe("pre-migration dump\n");
});

it("warns at rollback when the next update with new images would run out of room", () => {
  const rejected = (left: number) => ({
    duringPrepare: `echo ${left} > "${work}/docker-free"`,
    gate: 1,
  });
  pinned(release("B", rejected(4600)));
  const first = update(newer);
  expect(first.stderr).toContain("The update was rolled back.");
  expect(first.stderr).not.toContain("next update with new images");

  pinned(release("C", rejected(4000)), "1.2.5");
  const second = update({ version: "1.2.5", images: images("c") });
  expect(second.stderr).toContain("The update was rolled back.");
  expect(lastUpdate()).toMatchObject({ result: "rolled-back", toVersion: "1.2.5" });
  const before = said();
  pinned(release("D"), "1.2.6");
  const blocked = update({ version: "1.2.6", images: images("d") });
  expect(blocked.stderr).toContain("Docker's disk has 4000 MiB free. This step needs 4600 MiB.");
  expect(said()).toBe(before);
  expect(current()).toBe(`releases/${running}`);
  expect(said()).not.toContain("docker image rm");
  expect(second.stderr).toContain(
    "Docker's disk has 4000 MiB free. The next update with new images needs 4600 MiB.",
  );
  expect(second.stderr).toContain(`expand the filesystem containing ${work}`);
});

it("warns after a rejected trial using the Home's own image budget", () => {
  for (const marker of ["personal-linux", "own-browser"]) writeFileSync(join(home, marker), "");
  pinned(release("B", { duringPrepare: `echo 5300 > "${work}/docker-free"`, prepare: 78 }));
  const result = update(newer);
  expect(result.status).not.toBe(0);
  expect(lastUpdate()).toMatchObject({ result: "failed", toVersion: "1.2.4" });
  expect(said()).not.toMatch(/compose down|docker image rm/u);
  expect(result.stderr).toContain(
    "Docker's disk has 5300 MiB free. The next update with new images needs 6000 MiB.",
  );
  expect(result.stderr).toContain("Keep images, releases and backups");
});

it("keeps the rollback result without a space warning when the disk check times out", () => {
  pinned(release("B", { duringPrepare: `echo 4000 > "${work}/docker-free"`, gate: 1 }));
  const result = update(newer, "scheduled-update", undefined, "timeout() { return 124; }");
  expect(result.stderr).toContain("The update was rolled back.");
  expect(result.stderr).not.toContain("next update with new images");
  expect(lastUpdate()).toMatchObject({ result: "rolled-back", toVersion: "1.2.4" });
  expect(said()).toContain(`start_pod (${running})`);
});

/** B is this checkout's code, its preparation and gate stood in for: after the switch, its own code owns the Home. */
const ownedByB = "prepare_release() { :; }; gate_release() { :; }";

it("switches a Home a person stopped and leaves it stopped", () => {
  writeFileSync(join(work, "main-state"), "inactive\n");
  pinned(sourceFiles());
  const result = update(newer, "scheduled-update", undefined, ownedByB);
  expect(result.status, result.stderr).toBe(0);
  expect(said()).toContain(`compose down (${current().slice("releases/".length)})`);
  expect(said()).not.toContain("start_pod");
  expect(said()).not.toContain("systemctl start");
  expect(inCurrent("database.dump")).toBe("dump of the database\n");
});

it("starts a Home whose start had failed through its main unit after the switch", () => {
  writeFileSync(join(work, "main-state"), "failed\n");
  pinned(sourceFiles());
  const result = update(newer, "scheduled-update", undefined, ownedByB);
  expect(result.status, result.stderr).toBe(0);
  expect(said()).toContain("systemctl start --no-block opensteer-home.service");
  expect(said()).not.toContain("start_pod");
  expect(inCurrent("database.dump")).toBe("dump of the database\n");
  expect(lastUpdate()?.result).not.toBe("updated");
  expect(update(newer).status).not.toBe(0);
  expect(lastUpdate()).toMatchObject({ result: "failed", toVersion: "1.2.4" });
  const healthy = update(newer, "scheduled-update", undefined, "pod_healthy() { :; }");
  expect(healthy.status, healthy.stderr).toBe(0);
  expect(lastUpdate()?.result).toBe("updated");
  expect(existsSync(join(home, "current", "database.dump"))).toBe(false);
});

it.each([
  ["active", ""],
  ["inactive", "inactive\n"],
  ["failed", "failed\n"],
])(
  "tells the release it switched to that the main unit was %s, and leaves the Home to that release's own command",
  (told, state) => {
    if (state) writeFileSync(join(work, "main-state"), state);
    pinned(release("B"));
    const result = update(newer);
    expect(result.status, result.stderr).toBe(0);
    expect(said()).toContain(`release B release-own ${told}`);
    // Nothing of the code that switched starts or stops the Home after B's gate.
    expect(said().slice(said().indexOf("release B release-gate"))).not.toMatch(
      /start_pod|compose down \(|systemctl start/u,
    );
    // This checkout's own command takes the step only from a switch to its release.
    const command = readFileSync(join(source, "opensteer-home"), "utf8");
    expect(command).toContain(
      '[[ $# == 2 && $2 =~ ^(active|inactive|failed)$ && ${OPENSTEER_HOME_SWITCHING:-} == "${release_dir##*/}" ]] ||',
    );
    expect(command).toContain('own_release "$2"');
  },
);

it("does not take Docker's failed answer for a Home that is down", () => {
  writeFileSync(join(work, "docker-fails"), "");
  pinned(release("B"));
  const result = update(newer);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(
    "Docker could not say whether this Home runs. Nothing was changed.",
  );
  untouched();
});

it("keeps the database copy on a failed update of a stopped Home", () => {
  writeFileSync(join(work, "down"), "");
  pinned(release("B", { gate: 1, says: "B fails its gate" }));
  const result = update(newer);
  expect(result.stderr).toContain("database dump taken before");
  expect(result.stderr).toContain("database.dump");
});

it("tells a feed line it cannot read, or a config.env it cannot read, from no feed", () => {
  rmSync(join(home, "managed"));
  const config = readFileSync(join(home, "config.env"), "utf8");
  writeFileSync(
    join(home, "config.env"),
    config.replace(
      "OPENSTEER_HOME_RELEASE_MANIFEST_URL=",
      "export OPENSTEER_HOME_RELEASE_MANIFEST_URL=",
    ),
  );
  const unparsed = update(newer, "scheduled-update");
  expect(unparsed.status).not.toBe(0);
  expect(unparsed.stderr).toContain("could not be read from config.env");
  writeFileSync(join(home, "config.env"), config);
  chmodSync(join(home, "config.env"), 0o000);
  const unreadable = update(newer, "scheduled-update");
  chmodSync(join(home, "config.env"), 0o600);
  expect(unreadable.status).not.toBe(0);
  expect(unreadable.stdout).not.toContain("No update feed is set");
});

it("gives a Home installed without units (--prepare) none from a start", () => {
  rmSync(join(work, "units", "opensteer-home.service"));
  const started = spawnSync(
    "bash",
    ["-c", 'source "$1/common.sh"; refresh_units', "start", join(home, "current")],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        OPENSTEER_HOME_DIR: home,
        OPENSTEER_HOME_UNIT_DIR: join(work, "units"),
        PATH: `${work}:${process.env.PATH}`,
      },
    },
  );
  expect(started.status, started.stderr).toBe(0);
  expect(readdirSync(join(work, "units"))).toEqual([]);
  expect(said()).not.toContain("systemctl");
});

function offlineCheck(result: string, fault = "") {
  pinned(sourceFiles());
  return update(
    newer,
    "scheduled-update",
    undefined,
    `
    prepare_release() { :; }
    eval "stub_$(declare -f compose)"
    compose() {
      if [[ $1 == run && \${compose_adopt:-} == true && \${!#} == check-update ]]; then
        echo offline >> "${log}"
        ${result}
      else stub_compose "$@"; fi
    }
    ${fault}
  `,
  );
}

it("puts the stopped Home's database back before starting it after a failed migration", () => {
  const result = offlineCheck("return 1");
  expect(result.status).not.toBe(0);
  expect(said()).toMatch(/offline[\s\S]*pg_restore[\s\S]*start_pod/u);
  expect(current()).toBe(`releases/${running}`);
  expect(lastUpdate()).toMatchObject({ result: "rolled-back" });
});

it("retries an interrupted restore before any Host starts", () => {
  const result = offlineCheck(
    "return 1",
    `
    eval "checked_$(declare -f compose)"
    compose() { [[ $* != *pg_restore* ]] || kill -KILL "$BASHPID"; checked_compose "$@"; }
  `,
  );
  expect(result.status).not.toBe(0);
  expect(said()).not.toContain("start_pod");
  expect(existsSync(join(home, "update.pending"))).toBe(true);
  const next = nextStart();
  expect(next.status, next.stderr).toBe(0);
  expect(said()).toMatch(/pg_restore[\s\S]*start_pod/u);
  expect(existsSync(join(home, "update.pending"))).toBe(false);
});

it("restores on a failed rename after migrating, before the first live start", () => {
  const result = offlineCheck("echo changed", "switch_link() { return 1; }");
  expect(result.status).not.toBe(0);
  expect(said()).toContain("pg_restore");
  expect(said().indexOf("start_pod")).toBeGreaterThan(said().indexOf("pg_restore"));
});

it("keeps a migrated database once the new release might have taken work", () => {
  const result = offlineCheck("echo changed", "start_pod() { return 1; }");
  expect(result.status).not.toBe(0);
  expect(current()).not.toBe(`releases/${running}`);
  expect(result.stderr).toContain("may have taken work");
  expect(inCurrent("database.dump")).toBe("dump of the database\n");
  expect(lastUpdate()).toMatchObject({ result: "failed" });
  expect(nextStart().status).toBe(0);
  expect(said()).not.toContain("pg_restore");
});

it("still checks the live pod and keeps its writes when no migration ran", () => {
  const result = offlineCheck(
    "echo unchanged",
    `
    start_pod() { [[ $release_dir == */${running} ]]; }
  `,
  );
  expect(result.status).not.toBe(0);
  expect(said()).toContain("offline");
  expect(current()).toBe(`releases/${running}`);
  expect(said()).not.toContain("pg_restore");
});

it("serves only after the switch is durable, even on recovery", () => {
  const result = offlineCheck("echo changed", "finish_switch() { kill -KILL $BASHPID; }");
  expect(result.status).not.toBe(0);
  expect(current()).not.toBe(`releases/${running}`);
  expect(nextStart("sync() { return 1; }").status).not.toBe(0);
  expect(said()).not.toContain("start_pod");
  expect(nextStart().status).toBe(0);
  expect(said()).not.toContain("pg_restore");
  expect(existsSync(join(home, "current", "database.undo"))).toBe(false);
});

it.each([
  ["the same migrations", "printf 'one\\ntwo\\n'", true],
  ["a different migration with the same count", "printf 'one\\nthree\\n'", false],
  ["a missing migration list", "return 1", false],
] as const)("updates with %s", (_case, list, live) => {
  pinned(release("B"));
  const result = update(
    newer,
    "scheduled-update",
    undefined,
    `
    eval "stub_$(declare -f docker)"
    docker() {
      if [[ $1 == run && $* == *'--network none'* && \${!#} == migration-names ]]; then
        echo 'read candidate migrations' >> "${log}"
        ${list}
      else stub_docker "$@"; fi
    }
    eval "stub_$(declare -f compose)"
    compose() {
      if [[ $1 == exec && $* == *kysely_migration* ]]; then printf 'one\\ntwo\\n'
      else stub_compose "$@"; fi
    }
  `,
  );
  expect(result.status, result.stderr).toBe(0);
  const steps = said();
  expect(steps).toContain("read candidate migrations");
  const stop = steps.indexOf(`compose down (${running})`);
  expect(steps.indexOf("read candidate migrations")).toBeLessThan(stop);
  expect(steps.indexOf("pg_dump") < stop).toBe(live);
  expect(steps.match(/pg_dump/gu)).toHaveLength(1);
  expect(existsSync(join(home, "current", "database.dump"))).toBe(false);
});

it("checks the room left for a stopped copy after pulling the images", () => {
  pinned(release("B", { duringPrepare: `echo 128 > "${work}/home-free"` }));
  const result = update(newer);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("128 MiB free");
  expect(said()).toContain("release B release-prepare");
  untouched();
});

it.each(["failed", "interrupted", "interrupted online"])(
  "frees a partial database copy before restarting the Home (%s)",
  (outcome) => {
    pinned(release("B"));
    const partial = `compgen -G "$home_dir/releases/*/database.dump.new" >/dev/null || test -e "$home_dir/releases/database.dump.new"`;
    const start = `start_pod() { if ${partial}; then return 1; fi; echo restarted >> "${log}"; }`;
    const result = update(
      newer,
      "scheduled-update",
      undefined,
      `${start}
       same_migrations() { return ${outcome === "interrupted online" ? 0 : 1}; }
       eval "stub_$(declare -f compose)"
       compose() {
         if [[ $* == *"pg_dump --format=custom"* ]]; then
           echo partial
           echo 'No space left on device' >&2
           ${outcome === "failed" ? "return 1" : 'kill -KILL "$BASHPID"'}
         fi
         stub_compose "$@"
       }`,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("No space left on device");
    if (outcome !== "failed") {
      const next = nextStart(`sync() { :; }; ${start}`);
      expect(next.status, next.stderr).toBe(0);
    }
    expect(current()).toBe(`releases/${running}`);
    expect(said()).toContain("restarted");
    expect(said()).not.toContain("release B release-gate");
  },
);

const compactReport = () => JSON.parse(readFileSync(join(work, "reported.json"), "utf8"));

// The incoming recipe runs its own preflight, including when the current
// updater predates it. Stand in for the containers, keep the real journal.
const trial = (outcome: "exit" | "room" | "slow" | "ok" | "memory" | "disk" | "timeout") => `
  same_migrations() { return 1; }
  gate_release() { echo gate >> "${log}"; }
  trial_release() { prepare_release stopped; }
  prepare_release() {
    source "$release_dir/update-trial.sh"
    room_for_trial() {
      if [[ ${outcome} == disk || ( ${outcome} == memory && \${OPENSTEER_HOME_STOPPED_TRIAL:-false} != true ) ]]; then
        wait_reason=${outcome}; return 1
      fi
      return ${outcome === "room" ? 1 : 0}
    }
    run_update_trial() {
      [[ -s "$home_dir/update.trial" && $1 == "$(cat "$home_dir/update.trial")" ]] || return 1
      echo trial >> "${log}"
      if [[ ${outcome} == timeout ]]; then wait_reason=timeout; return 1; fi
      return ${outcome === "exit" ? 78 : outcome === "slow" ? 1 : 0}
    }
    eval "stub_$(declare -f docker)"
    docker() {
      if [[ $1 == ps && $* == *org.opensteer.trial* || $1 == volume ]]; then return 0; fi
      stub_docker "$@"
    }
    prepare_migration "$@"
  }
`;

it("keeps a rejected migration trial off the live database and remembers the build", () => {
  pinned(sourceFiles());
  const first = update(newer, "scheduled-update", undefined, trial("exit"));
  expect(first.status).not.toBe(0);
  expect(first.stderr).toContain("failed on a copy");
  expect(current()).toBe(`releases/${running}`);
  expect(existsSync(join(home, "update.trial"))).toBe(false);
  expect(compactReport()).toEqual({ lastUpdate: lastUpdate(), updateFailure: "release" });
  const again = update(newer, "scheduled-update", undefined, trial("ok"));
  expect(again.status, again.stderr).toBe(0);
  expect(compactReport()).toMatchObject({
    lastUpdate: { result: "not-retried" },
    updateFailure: "release",
  });
  expect(said().match(/^trial$/gmu)).toHaveLength(1);
  expect(said()).not.toMatch(/compose down|pg_dump|^gate$/mu);
});

it("tries again after a local shortage and takes a fresh stopped dump after the trial", () => {
  pinned(sourceFiles());
  const first = update(newer, "scheduled-update", undefined, trial("room"));
  expect(first.stderr).toContain("could not be tried here");
  expect(compactReport()).toEqual({ lastUpdate: lastUpdate(), updateFailure: "local" });
  expect(said()).not.toMatch(/compose down|^trial$/mu);
  expect(existsSync(join(home, "update.failed"))).toBe(false);
  const again = update(newer, "scheduled-update", undefined, trial("ok"));
  expect(again.status, again.stderr).toBe(0);
  expect(said()).toMatch(/\ntrial\n[\s\S]*compose down[\s\S]*pg_dump[\s\S]*\ngate\n/u);
  expect(existsSync(join(home, "update.trial"))).toBe(false);
});

it("checks the room again before pulling a build whose trial had to wait", () => {
  pinned(sourceFiles());
  const lowMemory = `
    compose_project() { pod_project; }
    plan_inventory() { :; }
    fetch_release_images() { echo pulled >> "${log}"; }
    check_release_stamps() { :; }
    pin_release() { :; }
    install_sandbox_policies() { :; }
    check_units() { :; }
    same_migrations() { return 1; }
    awk() { if [[ \${!#} == /proc/meminfo ]]; then echo 1000; else command awk "$@"; fi; }
  `;
  for (let attempt = 0; attempt < 2; ++attempt) {
    const result = update(newer, "scheduled-update", undefined, lowMemory);
    expect(result.stderr).toContain("Not enough available memory");
    expect(lastUpdate()?.result).toBe("waiting");
    const report = join(work, "reported.json");
    if (attempt === 0) {
      expect(compactReport()).toEqual({ lastUpdate: lastUpdate(), trialWait: "memory" });
      rmSync(report);
    } else expect(existsSync(report)).toBe(false);
  }
  expect(said().match(/^pulled$/gmu)).toHaveLength(1);
  expect(said()).not.toContain("compose down");
  update({ ...newer, images: images("c") }, "scheduled-update", undefined, lowMemory);
  expect(said().match(/^pulled$/gmu)).toHaveLength(2);
});

const pressure = (reason: "memory" | "disk" | "timeout" | "ok", busy = false, status = 0) =>
  trial(reason) +
  `
  eval "before_$(declare -f compose)"
  compose() {
    if [[ $* == *"from runs"* ]]; then echo ${busy ? 1 : 0}; return; fi
    before_compose "$@"
  }
  trial_release() {
    [[ -s "$home_dir/update.pending" ]] || exit 90
    echo stopped-trial >> "${log}"
    return ${status}
  }
`;

function ageTrial(hours: number) {
  const path = join(home, "update.trial.wait");
  const since = new Date(Date.now() - hours * 3600000).toISOString().slice(0, 16) + ":00Z";
  writeFileSync(path, readFileSync(path, "utf8").replace(/\S+Z/u, since));
  return since;
}

it("reports a change of wait reason immediately without losing its first minute", () => {
  pinned(sourceFiles());
  update(newer, "scheduled-update", undefined, pressure("memory"));
  const since = ageTrial(2);
  update(newer, "scheduled-update", undefined, pressure("disk"));
  expect(compactReport()).toEqual({
    lastUpdate: { result: "waiting", at: since, fromVersion: "1.2.3", toVersion: "1.2.4" },
    trialWait: "disk",
  });
  expect(said()).not.toContain("compose stop");
});

it("keeps serving if a Run starts while the updater prepares a stopped trial", () => {
  pinned(sourceFiles());
  update(newer, "scheduled-update", undefined, pressure("memory"));
  ageTrial(25);
  const next = update(
    newer,
    "scheduled-update",
    undefined,
    pressure("memory") +
      `
    eval "earlier_$(declare -f compose)"
    compose() {
      if [[ $* == *"from runs"* ]]; then
        if [[ -f "${work}/started" ]]; then echo 1; else touch "${work}/started"; echo 0; fi
      else earlier_compose "$@"; fi
    }
  `,
  );
  expect(next.status, next.stderr).toBe(0);
  expect(said()).not.toContain("compose stop");
  expect(current()).toBe(`releases/${running}`);
  expect(lastUpdate()?.result).toBe("waiting");
});

it("does not migrate a release held while the stopped trial ran", () => {
  pinned(sourceFiles());
  const result = update(
    newer,
    "update",
    undefined,
    pressure("memory") +
      `
    retry_failed=true
    trial_release() { echo held >> "${log}"; echo '{}' > "${work}/answer.json"; }
  `,
  );
  expect(result.status).not.toBe(0);
  expect(said()).toContain("held");
  expect(said()).toContain("start_pod");
  expect(said()).not.toMatch(/pg_dump|pg_restore|^gate$/mu);
  expect(current()).toBe(`releases/${running}`);
  expect(existsSync(join(home, "update.pending"))).toBe(false);
});

it("asks once more if the Account did not answer after the stopped trial", () => {
  pinned(sourceFiles());
  const result = update(
    newer,
    "update",
    undefined,
    pressure("memory") +
      `
    retry_failed=true
    sleep() { :; }
    eval "connected_$(declare -f ask_account)"
    ask_account() {
      if [[ $1 == release-feed && -s "$home_dir/update.pending" && ! -e "${work}/miss" ]]; then
        touch "${work}/miss"
        return 1
      fi
      connected_ask_account "$@"
    }
  `,
  );
  expect(existsSync(join(work, "miss"))).toBe(true);
  expect(result.status, result.stderr).toBe(0);
  expect(said().match(/stopped-trial/gu)).toHaveLength(1);
  expect(lastUpdate()?.result).toBe("updated");
});

it("rechecks memory after stopping and bounds the time allowed for a larger database", () => {
  const result = spawnSync(
    "bash",
    [
      "-c",
      `
    source "$1/common.sh"
    source "$1/update-trial.sh"
    awk() { if [[ \${!#} == /proc/meminfo ]]; then echo "$memory"; else command awk "$@"; fi; }
    docker() { echo /; }
    df() { printf 'header\\nfs 1000000 0 1000000\\n'; }
    postgres_tool() { echo "$database_bytes"; }
    memory=1151
    if room_for_trial stopped; then exit 1; fi
    [[ $wait_reason == memory ]]
    memory=1152
    for database_bytes in 1610612736 5368709120 68719476736; do
      room_for_trial stopped
      echo "$trial_seconds"
    done
  `,
      "room",
      source,
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim().split("\n")).toEqual(["420", "600", "900"]);
});

it.each([
  ["memory", 23, false, false],
  ["memory", 24, false, true],
  ["timeout", 24, true, false],
  ["timeout", 48, true, true],
  ["disk", 48, false, false],
] as const)("wait for %s after %i hours with busy=%s", (reason, hours, busy, stop) => {
  pinned(sourceFiles());
  update(newer, "scheduled-update", undefined, pressure(reason, busy));
  expect(compactReport().trialWait).toBe(reason);
  ageTrial(hours);
  const next = update(newer, "scheduled-update", undefined, pressure(reason, busy));
  expect(next.status, next.stderr).toBe(0);
  expect(said().includes("stopped-trial")).toBe(stop);
  if (stop) {
    expect(said()).toMatch(/compose stop[\s\S]*stopped-trial[\s\S]*gate/u);
    expect(lastUpdate()?.result).toBe("updated");
  } else expect(current()).toBe(`releases/${running}`);
});

it.each([75, 78])(
  "restarts the original Home after a stopped trial exits %i and avoids another stop",
  (status) => {
    pinned(sourceFiles());
    const original = data();
    const fail = pressure("memory", true, status);
    const result = update(newer, "update", undefined, fail + "\nretry_failed=true");
    expect(result.status).not.toBe(0);
    expect(said()).toContain("stopped-trial");
    expect(said()).toContain("start_pod");
    expect(said()).not.toMatch(/^gate$|pg_restore|pg_dump/mu);
    expect(current()).toBe(`releases/${running}`);
    expect(data()).toBe(original);
    expect(existsSync(join(home, "update.pending"))).toBe(false);
    update(newer, "scheduled-update", undefined, fail);
    expect(existsSync(join(home, "update.failed"))).toBe(status === 78);
    if (status === 78) expect(lastUpdate()?.result).toBe("not-retried");
    else {
      ageTrial(50);
      update(newer, "scheduled-update", undefined, fail);
      update({ ...newer, images: images("c") }, "scheduled-update", undefined, fail);
    }
    expect(said().match(/stopped-trial/gu)).toHaveLength(1);
  },
);

it("keeps the first wait across three builds and an interrupted live trial", () => {
  pinned(sourceFiles());
  update(newer, "scheduled-update", undefined, pressure("memory"));
  const start = ageTrial(10);
  const second = { ...newer, images: images("c") };
  update(second, "scheduled-update", undefined, pressure("memory"));
  expect(lastUpdate()?.at).toBe(start);
  const interrupted = trial("ok").replace("echo trial >>", 'kill -KILL "$BASHPID"; echo trial >>');
  update(second, "scheduled-update", undefined, interrupted);
  expect(readFileSync(join(home, "update.trial.wait"), "utf8")).toContain(start);
  ageTrial(25);
  const third = { ...newer, images: images("d") };
  update(third, "scheduled-update", undefined, pressure("memory"));
  expect(said()).not.toContain("stopped-trial");
  update(third, "scheduled-update", undefined, pressure("memory"));
  expect(said().match(/stopped-trial/gu)).toHaveLength(1);
  expect(lastUpdate()?.result).toBe("updated");
});

it("tries a new build live when memory returns after a day", () => {
  pinned(sourceFiles());
  update(newer, "scheduled-update", undefined, pressure("memory"));
  ageTrial(25);
  const result = update(
    { ...newer, images: images("c") },
    "scheduled-update",
    undefined,
    pressure("ok"),
  );
  expect(result.status, result.stderr).toBe(0);
  expect(said()).not.toContain("compose stop");
  expect(said()).toMatch(/\ntrial\n[\s\S]*compose down/u);
});

it("keeps serving while a person has recently used the Home", () => {
  pinned(sourceFiles());
  update(newer, "scheduled-update", undefined, pressure("memory"));
  const recent = pressure("memory").replace(
    'if [[ $* == *"from runs"* ]]',
    'if [[ $* == *"from auth_sessions"* && $* == *"30 minutes"* ]]; then echo 1; return; fi; if [[ $* == *"from runs"* ]]',
  );
  ageTrial(25);
  update(newer, "scheduled-update", undefined, recent);
  expect(said()).not.toContain("compose stop");
  ageTrial(48);
  update(newer, "scheduled-update", undefined, recent);
  expect(said()).toContain("stopped-trial");
});

it("tries the live copy on an operator retry once there is room", () => {
  pinned(sourceFiles());
  update(newer, "scheduled-update", undefined, pressure("memory"));
  const next = update(newer, "update", undefined, trial("ok") + "\nretry_failed=true");
  expect(next.status, next.stderr).toBe(0);
  expect(said()).not.toContain("compose stop");
  expect(said()).toMatch(/\ntrial\n[\s\S]*compose down/u);
});

it.each(["memory", "timeout"] as const)(
  "tries an unacknowledged wait report for %s again on the next check",
  (reason) => {
    pinned(sourceFiles());
    const outage =
      pressure(reason) +
      `
    eval "original_$(declare -f ask_account)"
    ask_account() { [[ $1 != health ]] && original_ask_account "$@"; }
  `;
    update(newer, "scheduled-update", undefined, outage);
    expect(existsSync(join(work, "reported.json"))).toBe(false);
    update(newer, "scheduled-update", undefined, pressure(reason));
    expect(compactReport().trialWait).toBe(reason);
    if (reason === "timeout") expect(said().match(/^trial$/gmu)).toHaveLength(1);
  },
);

it.each(["an hour", "another build", "an operator"] as const)(
  "pauses a costly local failure until %s",
  (next) => {
    pinned(sourceFiles());
    expect(update(newer, "scheduled-update", undefined, trial("slow")).status).not.toBe(0);
    expect(compactReport()).toMatchObject({ updateFailure: "local" });
    const first = lastUpdate();
    const again = update(newer, "scheduled-update", undefined, trial("ok"));
    expect(again.stdout).toContain("Waiting before trying");
    expect(lastUpdate()).toEqual(first);
    expect(said().match(/^trial$/gmu)).toHaveLength(1);
    expect(said()).not.toContain("compose down");
    if (next === "an hour") {
      const wait = join(home, "update.trial.wait");
      const stamp = Math.floor(Date.now() / 1000) - 3601;
      writeFileSync(wait, readFileSync(wait, "utf8").replace(/^\d+ /u, `${stamp} `));
    }
    const candidate = next === "another build" ? { ...newer, images: images("c") } : newer;
    const go = update(
      candidate,
      next === "an operator" ? "update" : "scheduled-update",
      undefined,
      trial("ok") + (next === "an operator" ? "\nretry_failed=true" : ""),
    );
    expect(go.status, go.stderr).toBe(0);
    expect(lastUpdate()?.result).toBe("updated");
    expect(said().match(/^trial$/gmu)).toHaveLength(2);
    expect(existsSync(join(home, "update.trial.wait"))).toBe(false);
  },
);

it("finishes removal when Docker is already deleting a trial container and socket", () => {
  const name = `opensteer-trial-${"d".repeat(32)}`;
  const host = "e".repeat(64);
  writeFileSync(join(home, "update.trial"), `${name}\n`);
  const next = nextStart(`
    sync() { :; }
    sleep() { :; }
    docker() {
      case "$*" in
        "ps "*"-host$ "*) if [[ ! -e "${work}/gone" ]]; then echo "${host}"; fi ;;
        "ps "*"-postgres$ "*) : ;;
        "rm -fv ${host}") touch "${work}/gone"; return 1 ;;
        "volume ls "*"-socket$ "*) echo "${name}-socket" ;;
        "volume ls "*"-data$ "*) : ;;
        "volume rm ${name}-socket")
          if [[ ! -e "${work}/unmounted" ]]; then touch "${work}/unmounted"; return 1; fi ;;
        *) return 1 ;;
      esac
    }
  `);
  expect(next.status, next.stderr).toBe(0);
  expect(existsSync(join(work, "unmounted"))).toBe(true);
  expect(existsSync(join(home, "update.trial"))).toBe(false);
});

it.each(["TERM", "INT"])("clears a trial interrupted by %s and keeps the pause", (signal) => {
  pinned(sourceFiles());
  const interrupted = trial("ok").replace(
    "echo trial >>",
    `kill -${signal} "$BASHPID"; echo trial >>`,
  );
  const result = update(newer, "scheduled-update", undefined, interrupted);
  expect(result.status).not.toBe(0);
  expect(existsSync(join(home, "update.trial"))).toBe(false);
  expect(existsSync(join(home, "update.trial.wait"))).toBe(true);
  expect(said()).not.toContain("compose down");
});

it("removes the trial database after a reboot has already removed its container", () => {
  const name = `opensteer-trial-${"d".repeat(32)}`;
  writeFileSync(join(home, "update.trial"), `${name}\n`);
  const next = nextStart(`
    sync() { :; }
    sleep() { :; }
    docker() {
      case "$*" in
        "ps "*|"volume ls "*"-socket$ "*) : ;;
        "volume ls -q --filter name=^${name}-data$ --filter label=org.opensteer.trial=${name}") echo "${name}-data" ;;
        "volume rm ${name}-data") echo "$*" >> "${log}" ;;
        *) return 1 ;;
      esac
    }
  `);
  expect(next.status, next.stderr).toBe(0);
  expect(said()).toContain(`volume rm ${name}-data`);
  expect(existsSync(join(home, "update.trial"))).toBe(false);
});

it("removes only the journalled trial on recovery, before starting the Home", () => {
  const name = `opensteer-trial-${"a".repeat(32)}`;
  const host = "b".repeat(64);
  const db = "c".repeat(64);
  writeFileSync(join(home, "update.trial"), `${name}\n`);
  const result = nextStart(`
    sync() { :; }
    docker() {
      case "$*" in
        "ps -aq --no-trunc --filter name=^/${name}-host$ --filter label=org.opensteer.trial=${name}") echo "${host}" ;;
        "ps -aq --no-trunc --filter name=^/${name}-postgres$ --filter label=org.opensteer.trial=${name}") echo "${db}" ;;
        "volume ls -q --filter name=^${name}-socket$ --filter label=org.opensteer.trial=${name}") echo "${name}-socket" ;;
        "volume ls -q --filter name=^${name}-data$ --filter label=org.opensteer.trial=${name}") echo "${name}-data" ;;
        "rm -fv "*|"volume rm "*) echo "$*" >> "${log}" ;;
        *) return 1 ;;
      esac
    }
  `);
  expect(result.status, result.stderr).toBe(0);
  expect(said().split("\n").slice(0, 4)).toEqual([
    `rm -fv ${host}`,
    `rm -fv ${db}`,
    `volume rm ${name}-data`,
    `volume rm ${name}-socket`,
  ]);
  expect(existsSync(join(home, "update.trial"))).toBe(false);
});

it.each(["running Home needs repair", "copy took too long"])(
  "ends the copy locally if the %s",
  (why) => {
    const check = spawnSync(
      "bash",
      [
        "-c",
        `
    source "$1/common.sh"
    source "$1/update-trial.sh"
    docker() {
      case "$1 $2" in
        "volume inspect") echo trial ;;
        "exec -i") cat >/dev/null; sleep .2 ;;
      esac
    }
    postgres_tool() { echo copy; }
    pod_snapshot() { :; }
    pod_healthy() { ${why === "running Home needs repair" ? "return 1" : "SECONDS=$((SECONDS + 601)); return 0"}; }
    trial_host() { echo started; }
    run_update_trial trial host-image db-image
  `,
        "copy",
        source,
      ],
      { encoding: "utf8" },
    );
    expect(check.status, check.stderr).toBe(1);
    expect(check.stdout).not.toContain("started");
  },
);

it("starts both trial containers without a network and with a named database volume", () => {
  const check = spawnSync(
    "bash",
    [
      "-c",
      `
    source "$1/common.sh"
    source "$1/update-trial.sh"
    docker() {
      case "$1 $2" in
        "volume inspect") echo trial ;;
        "image inspect") echo '[{"Config":{"Entrypoint":[],"Cmd":["node","test"]}}]' ;;
        "run -d") printf '%s\\n' "$@" > "${work}/postgres.args" ;;
        "run -i") printf '%s\\n' "$@" > "${work}/host.args"; cat >/dev/null ;;
        "exec -i") cat >/dev/null ;;
        "exec trial-postgres") echo fixture ;;
      esac
    }
    postgres_tool() { echo copy; }
    pod_snapshot() { :; }
    pod_healthy() { :; }
    random_secret() { echo fixture; }
    compose() { :; }
    kill() { [[ $2 != "$copy" ]]; } # Finished copying, Host still starting.
    timeout() { wait "$pid"; }
    cat() { if [[ $* == /proc/sys/kernel/random/uuid ]]; then echo fixture; else command cat "$@"; fi; }
    run_update_trial trial host-image db-image
  `,
      "trial",
      source,
    ],
    { encoding: "utf8" },
  );
  expect(check.status, check.stderr).toBe(0);
  for (const container of ["postgres", "host"]) {
    const args = readFileSync(join(work, `${container}.args`), "utf8").split("\n");
    expect(args[args.indexOf("--network") + 1], container).toBe("none");
    if (container === "postgres") {
      expect(args).toContain("type=volume,src=trial-data,dst=/var/lib/postgresql");
    }
  }
});

it.each([true, false])("allows a slow Host only during a stopped trial (stopped=%s)", (stopped) => {
  const check = spawnSync(
    "bash",
    [
      "-c",
      `
    source "$1/common.sh"
    source "$1/update-trial.sh"
    db=copy host=trial image=fixture trial=test flags=(--network none) deadline=$((SECONDS + 600))
    docker() {
      case "$1" in
        image) echo '[{"Config":{"Entrypoint":[],"Cmd":["node","test"]}}]' ;;
        exec) echo fixture ;;
        run) cat >/dev/null ;;
      esac
    }
    compose() { :; }
    kill() { :; } # The Docker client is still waiting for the trial Host.
    stopped=${stopped}
    trial_key() { :; }
    timeout() { ((SECONDS >= 250)); }
    sleep() { SECONDS=$((SECONDS + 250)); }
    cat() { if [[ $* == /proc/sys/kernel/random/uuid ]]; then echo fixture; else command cat "$@"; fi; }
    update_machine_healthy() { :; }
    pod_snapshot() { :; }
    pod_healthy() { :; }
    trial_host
  `,
      "trial",
      source,
    ],
    { encoding: "utf8" },
  );
  expect(check.status, check.stderr).toBe(stopped ? 0 : 1);
});

it.each([
  ["exited", 6, "unconfirmed"],
  ["could not be created", 1, "local"],
] as const)("keeps a committed update failed while its Host %s", (_case, status, cause) => {
  pinned(sourceFiles());
  const result = update(
    newer,
    "scheduled-update",
    undefined,
    `
    ${ownedByB}
    start_pod() { return ${status}; }
  `,
  );
  expect(result.status).not.toBe(0);
  expect(inCurrent("database.dump")).toBe("dump of the database\n");
  expect(current()).toMatch(/^releases\/1\.2\.4-/u);
  expect(compactReport()).toMatchObject({
    lastUpdate: { result: "failed", fromVersion: "1.2.3", toVersion: "1.2.4" },
    updateFailure: cause,
  });
  const first = compactReport();
  rmSync(join(work, "reported.json"));
  writeFileSync(join(work, "down"), "");
  const again = update(newer);
  expect(again.status).not.toBe(0);
  expect(compactReport()).toEqual(first);
  expect(inCurrent("database.dump")).toBe("dump of the database\n");
  const healthy = update(newer, "scheduled-update", undefined, "pod_healthy() { :; }");
  expect(healthy.status, healthy.stderr).toBe(0);
  expect(lastUpdate()).toMatchObject({ result: "updated", toVersion: "1.2.4" });
  expect(existsSync(join(home, "current", "database.dump"))).toBe(false);
});

it("does not turn an old updater's failed start into success on a 304", () => {
  writeFileSync(join(home, "current", "database.dump"), "before the migration");
  const failed = {
    result: "failed",
    fromVersion: "1.2.2",
    toVersion: "1.2.3",
    at: "2026-01-01T00:00:00Z",
  };
  writeFileSync(join(home, "last-update.json"), JSON.stringify(failed));
  const check = update(newer, "scheduled-update", undefined, "managed_release() { return 3; }");
  expect(check.status).not.toBe(0);
  expect(lastUpdate()).toEqual(failed);
});

it("reports a local failure when the stopped copy runs out of room before the gate", () => {
  pinned(release("B"));
  const result = update(
    newer,
    "scheduled-update",
    undefined,
    "snapshot_for_update() { return 1; }",
  );
  expect(result.status).not.toBe(0);
  expect(said()).not.toContain("release B release-gate");
  expect(said()).toContain(`start_pod (${running})`);
  expect(current()).toBe(`releases/${running}`);
  expect(lastUpdate()).toMatchObject({ result: "failed" });
  expect(compactReport()).toEqual({ lastUpdate: lastUpdate(), updateFailure: "local" });
  expect(existsSync(join(home, "update.failed"))).toBe(false);
});

it("reports a different version read from the pulled image, even on the next check", () => {
  pinned(sourceFiles());
  const mismatch = `
    compose_project() { pod_project; }
    plan_inventory() { :; }
    fetch_release_images() { :; }
    eval "normal_$(declare -f docker)"
    docker() {
      if [[ $1 == run && \${!#} == */release.json ]]; then echo '{"version":"1.2.0"}'
      else normal_docker "$@"; fi
    }
  `;
  const result = update(newer, "scheduled-update", undefined, mismatch);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("does not match release 1.2.4");
  expect(current()).toBe(`releases/${running}`);
  expect(said()).not.toContain("compose down");
  expect(compactReport()).toMatchObject({
    lastUpdate: { result: "failed", toVersion: "1.2.4" },
    updateFailure: "release",
  });
  const at = lastUpdate()?.at;
  rmSync(join(work, "reported.json"));
  const again = update(newer);
  expect(again.status, again.stderr).toBe(0);
  expect(compactReport()).toMatchObject({
    lastUpdate: { result: "not-retried", at },
    updateFailure: "release",
  });
});

it.each([
  ["exited on its own", "exit", "unconfirmed"],
  ["ran but never became healthy", "hang", "unconfirmed"],
  ["was healthy when another service failed", "other", "local"],
  ["exited on a full disk", "disk", "local"],
  ["exited with a different image", "image", "local"],
  ["exited when PostgreSQL was unavailable", "postgres", "local"],
  ["was never started", "created", "local"],
  ["was killed for lack of memory", "oom", "local"],
] as const)("reports a rollback after the candidate Host %s", (_case, problem, failure) => {
  writeFileSync(join(home, "personal-linux"), "");
  pinned(sourceFiles());
  const image = `sha256:${"2".repeat(64)}`;
  const inspection = {
    Image: problem === "image" ? `sha256:${"1".repeat(64)}` : image,
    State: {
      Status:
        problem === "created"
          ? "created"
          : problem === "hang" || problem === "other"
            ? "running"
            : "exited",
      Health: { Status: problem === "hang" ? "unhealthy" : "healthy" },
      StartedAt: problem === "created" ? "0001-01-01T00:00:00Z" : "2026-01-01T00:00:00Z",
      Error: "",
      OOMKilled: problem === "oom",
      ExitCode: 1,
    },
  };
  const fault = `
    prepare_release() { :; }
    same_migrations() { :; }
    write_caddyfile() { :; }
    prepare_runner_apparmor() { :; }
    host_container() { echo candidate-host; }
    postgres_tool() { ${problem === "postgres" ? "return 1" : "echo 1"}; }
    host_pid() { return 1; }
    eval "normal_$(declare -f docker)"
    docker() {
      if [[ $1 == inspect && \${!#} == candidate-host ]]; then
        ${problem === "disk" ? `echo 0 > "${work}/docker-free"` : ""}
        echo '${JSON.stringify(inspection)}'
      elif [[ $1 == image && $2 == inspect && $3 == --format ]]; then echo '${image}'
      else normal_docker "$@"; fi
    }
    if [[ $release_dir != */${running} ]]; then
      start_pod() { real_start_pod "$@"; }
    fi
  `;
  const result = update(newer, "scheduled-update", undefined, fault);
  expect(result.status).not.toBe(0);
  expect(current()).toBe(`releases/${running}`);
  expect(said()).toContain(`start_pod (${running})`);
  expect(compactReport()).toMatchObject({
    lastUpdate: { result: "rolled-back" },
    updateFailure: failure,
  });
  const at = lastUpdate()?.at;
  rmSync(join(work, "reported.json"));
  const again = update(newer);
  expect(again.status, again.stderr).toBe(0);
  expect(compactReport()).toMatchObject({
    lastUpdate: { result: "not-retried", at },
    updateFailure: failure,
  });
  expect(said().match(/start_pod/gu)).toHaveLength(1);
});

it.each([
  ["before the pull", { prepare: 78 }, "03", "04:00"],
  ["at confirmation", { gate: 6 }, "06", "05:00"],
] as const)(
  "uses the Account's time %s when the Home clock is off by an hour",
  (_when, steps, hour, time) => {
    pinned(release("B", steps));
    const curl = join(work, "curl");
    writeFileSync(
      curl,
      readFileSync(curl, "utf8")
        .replace("cat > /dev/null", 'cat > /dev/null\nargs="$*"')
        .replace(
          "printf 200",
          `
    if [[ $args != *'%header{date}'* ]]; then
      printf 200
    elif [[ $out == *.check ]]; then
      printf '200 Sat, 26 Dec 2026 05:00:31 GMT'
    else
      printf '200 Sat, 26 Dec 2026 04:00:46 GMT'
    fi
  `,
        ),
    );
    const clock = `date() { echo '2026-12-26T${hour}:00:00Z'; }`;
    const first = update(newer, "scheduled-update", undefined, clock);
    expect(first.status).not.toBe(0);
    const at = `2026-12-26T${time}:00Z`;
    expect(compactReport().lastUpdate.at).toBe(at);
    rmSync(join(work, "reported.json"));
    expect(update(newer, "scheduled-update", undefined, clock).status).toBe(0);
    expect(compactReport().lastUpdate).toMatchObject({ result: "not-retried", at });
  },
);

it.each([
  ["the migration rejected the update", "echo migration-failed; return 1", "echo 1", "unconfirmed"],
  ["the check could not start", "return 1", "echo 1", "local"],
  ["the check was killed", "echo migration-failed; return 137", "echo 1", "local"],
  ["the database stopped answering", "echo migration-failed; return 1", "return 1", "local"],
] as const)("reports a rollback after %s", (_reason, command, database, cause) => {
  const result = offlineCheck(
    command,
    `
    postgres_tool() {
      if [[ $* == *'select 1'* ]]; then ${database}; else compose exec "$@"; fi
    }
  `,
  );
  expect(result.status).not.toBe(0);
  expect(said()).toMatch(/offline[\s\S]*pg_restore[\s\S]*start_pod/u);
  expect(current()).toBe(`releases/${running}`);
  expect(compactReport()).toMatchObject({
    lastUpdate: { result: "rolled-back" },
    updateFailure: cause,
  });
});

it("keeps the failure local on later checks if the previous Home also failed to start", () => {
  pinned(release("B", { gate: 6 }));
  const result = update(newer, "scheduled-update", undefined, "start_pod() { return 1; }");
  expect(result.status).not.toBe(0);
  expect(compactReport()).toMatchObject({
    lastUpdate: { result: "failed" },
    updateFailure: "local",
  });
  rmSync(join(work, "reported.json"));
  const again = update(newer);
  expect(again.status, again.stderr).toBe(0);
  expect(compactReport()).toMatchObject({
    lastUpdate: { result: "not-retried" },
    updateFailure: "local",
  });
  expect(said().match(/release B release-gate/gu)).toHaveLength(1);
});

function resumeMaintenance() {
  const next = nextStart(`source "${source}/machine-status.sh"
    sync() { :; }
    start_pod() { publish_machine_status "host running healthy 123"; }`);
  expect(next.status, next.stderr).toBe(0);
  return JSON.parse(readFileSync(join(home, "machine-status.last"), "utf8"));
}

it.each([
  ["before the pull", 'images_present() { kill -KILL "$BASHPID"; }', "failed"],
  ["when the old release stopped", 'stop_for_switch() { kill -KILL "$BASHPID"; }', "failed"],
  ["after the rename", 'finish_switch() { kill -KILL "$BASHPID"; }', "updated"],
  ["during the new start", 'own_home() { kill -KILL "$BASHPID"; }', "updated"],
  [
    "when writing the result",
    'mv() { [[ ${!#} != */last-update.json ]] || return 1; command mv "$@"; }',
    "updated",
  ],
] as const)("reports an interruption %s when maintenance resumes", (_point, fault, result) => {
  pinned(release("B"));
  update(newer, "scheduled-update", undefined, fault);
  expect(lastUpdate()).toBeUndefined();
  expect(resumeMaintenance().lastUpdate).toMatchObject({
    result,
    fromVersion: "1.2.3",
    ...(result === "updated" ? { toVersion: "1.2.4" } : {}),
  });
  expect(existsSync(join(work, "reported.json"))).toBe(false);
});

it("reports an interrupted operator retry after it went from a live check to a stop", () => {
  pinned(sourceFiles());
  const fail =
    pressure("memory") +
    `
    retry_failed=true
    eval "normal_$(declare -f run_release)"
    run_release() {
      [[ $2 != release-trial ]] || kill -KILL "$BASHPID"
      normal_run_release "$@"
    }
  `;
  const result = update(newer, "update", undefined, fail);
  expect(result.status).not.toBe(0);
  expect(existsSync(join(home, "update.pending"))).toBe(true);
  expect(resumeMaintenance().lastUpdate).toMatchObject({ result: "failed", fromVersion: "1.2.3" });
  expect(current()).toBe(`releases/${running}`);
});

it("preserves a rollback reported just before the updater stopped", () => {
  pinned(release("B", { gate: 6 }));
  const result = update(
    newer,
    "scheduled-update",
    undefined,
    `
    mv() {
      command mv "$@" || return
      if [[ \${!#} == */last-update.json ]]; then kill -KILL "$BASHPID"; fi
    }
  `,
  );
  expect(result.status).not.toBe(0);
  expect(lastUpdate()?.result).toBe("rolled-back");
  expect(resumeMaintenance().lastUpdate.result).toBe("rolled-back");
});

it("reports an interruption even if the Home corrected a fast clock since the last check", () => {
  pinned(release("B"));
  const last = join(home, "last-update.json");
  const future = new Date(Date.now() + 3_600_000);
  writeFileSync(
    last,
    JSON.stringify({ result: "updated", toVersion: "1.2.3", at: future.toISOString() }),
  );
  utimesSync(last, future, future);
  const result = update(
    newer,
    "scheduled-update",
    undefined,
    'images_present() { kill -KILL "$BASHPID"; }',
  );
  expect(result.status).not.toBe(0);
  expect(resumeMaintenance().lastUpdate).toMatchObject({ result: "failed", fromVersion: "1.2.3" });
});
