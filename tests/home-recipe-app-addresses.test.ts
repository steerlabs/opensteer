// Cloud Computer and self-hosted Home app host suffix: config.env validation, boot and
// release-feed uptake, Compose wiring to Host and Caddy together, and generated Caddyfile
// (deploy/home/common.sh, managed-boot.sh, install.sh, update.sh, compose.yaml, Caddyfile).
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { parse } from "yaml";
import { asOpensteerHomeCallsUpdate } from "./home-update.test-support.js";

const recipe = join(import.meta.dirname, "../deploy/home");
const id = "cc_00000000-0000-4000-8000-000000000001";
const clientId = "occ_00000000-0000-4000-8000-000000000002";
const secret = `ocs_${"A".repeat(43)}`;
const homeHost = "cc-00000000-0000-4000-8000-000000000001.home.example.test";
const separateSuffix = "cc-00000000-0000-4000-8000-000000000001.apps.example.net";
const baseCaddyfile = readFileSync(join(recipe, "Caddyfile"), "utf8");

let work: string;
let home: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "opensteer-home-app-addresses-"));
  home = join(work, "home");
  mkdirSync(join(home, "secrets"), { recursive: true });
  writeFileSync(join(home, "managed"), "");
  writeFileSync(join(home, "secrets", "oidc_client_secret"), secret);
  writeFileSync(join(home, "tls.caddy"), "# Automatic public TLS\n");
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function writeConfig(extraLines: readonly string[] = []) {
  writeFileSync(
    join(home, "config.env"),
    [
      `OPENSTEER_HOME_HOSTNAME=${homeHost}`,
      "OPENSTEER_HOME_ACCOUNT_ORIGIN='https://account.example.test'",
      `OPENSTEER_HOME_MANAGED_ID='${id}'`,
      `OPENSTEER_HOME_OIDC_CLIENT_ID='${clientId}'`,
      ...extraLines,
      "",
    ].join("\n"),
  );
}

function stubAccount(answer: object | null) {
  writeFileSync(
    join(work, "curl"),
    `#!/usr/bin/env bash
cat > /dev/null
out='' url=''
while (($#)); do
  case $1 in --output) out=$2; shift 2 ;; --) url=$2; shift 2 ;; *) shift ;; esac
done
${answer === null ? "exit 7" : `printf '%s' ${JSON.stringify(JSON.stringify(answer))} > "$out"; printf 200`}
`,
  );
  chmodSync(join(work, "curl"), 0o755);
}

function runCommon(script: string) {
  return spawnSync(
    "bash",
    [
      "-c",
      `source "$1"; public_address_resolution() { echo ok; }; ${script}`,
      "app-addresses",
      join(recipe, "common.sh"),
    ],
    {
      encoding: "utf8",
      env: { ...process.env, OPENSTEER_HOME_DIR: home, PATH: `${work}:${process.env.PATH}` },
    },
  );
}

const suffixLines = () =>
  readFileSync(join(home, "config.env"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("OPENSTEER_HOME_APP_HOST_SUFFIX"));

it("leaves temporary reply saves off the backup while keeping working folders", () => {
  const backup = readFileSync(join(recipe, "backup.sh"), "utf8");
  expect(backup).toContain("--exclude=/snapshot/volumes/runner-data/private/reply-folders");
  expect(backup).not.toContain("--exclude=/snapshot/volumes/agent-home");
});

it("renders the Caddyfile byte-for-byte identical to today when OPENSTEER_HOME_APP_HOST_SUFFIX is unset or empty", () => {
  for (const extra of [
    [],
    ["OPENSTEER_HOME_APP_HOST_SUFFIX="],
    ["OPENSTEER_HOME_APP_HOST_SUFFIX=''"],
  ]) {
    for (const tls of ["# Automatic public TLS\n", "tls internal\n"]) {
      writeConfig(extra);
      writeFileSync(join(home, "tls.caddy"), tls);
      const rendered = runCommon("render_caddyfile");
      expect(rendered.status, rendered.stderr).toBe(0);
      expect(rendered.stdout).toBe(baseCaddyfile);
    }
  }
  // write_caddyfile publishes it atomically at $home_dir/Caddyfile with mode 0444.
  writeConfig();
  const written = runCommon("write_caddyfile");
  expect(written.status, written.stderr).toBe(0);
  expect(readFileSync(join(home, "Caddyfile"), "utf8")).toBe(baseCaddyfile);
  expect(statSync(join(home, "Caddyfile")).mode & 0o777).toBe(0o444);
});

it("keeps the previous Caddyfile if the first part could not be written", () => {
  for (const lines of [[], [`OPENSTEER_HOME_APP_HOST_SUFFIX='${separateSuffix}'`]]) {
    writeConfig(lines);
    writeFileSync(join(home, "Caddyfile"), "previous");
    const written = runCommon(`
      first=yes
      cat() {
        if [[ $first == yes ]]; then first=no; printf partial; return 1; fi
        command cat "$@"
      }
      write_caddyfile
    `);
    expect(written.status).not.toBe(0);
    expect(readFileSync(join(home, "Caddyfile"), "utf8")).toBe("previous");
  }
});

it("renders on-demand TLS, strict SNI/Host, the certificate question withheld, X-Opensteer-App-Origin stripping, and ticket redaction when suffix is set", () => {
  writeConfig([`OPENSTEER_HOME_APP_HOST_SUFFIX='${separateSuffix}'`]);
  writeFileSync(join(home, "tls.caddy"), "# Automatic public TLS\n");
  const publicResult = runCommon("render_caddyfile");
  expect(publicResult.status, publicResult.stderr).toBe(0);
  const publicText = publicResult.stdout;

  // Global options: on_demand_tls ask, strict_sni_host, and redaction of connect, opensteer-ticket
  // and opensteer-share.
  expect(publicText).toContain(
    "on_demand_tls {\n\t\task http://127.0.0.1:4310/internal/app-certificate\n\t}",
  );
  expect(publicText).toContain("servers {\n\t\tstrict_sni_host on\n\t}");
  expect(publicText).toContain("opensteer-ticket");
  expect(publicText).toContain("opensteer-share");
  expect(publicText).toContain("/v1/browser/connect/");

  // Verify the log redaction regexp redacts both browser connect tickets and opensteer-ticket query params
  // in both request>uri and request>headers>Referer (S2).
  const regexpMatch = /request>uri regexp "([^"]+)" "([^"]+)"/u.exec(publicText);
  expect(regexpMatch).not.toBeNull();
  const refererMatch = /request>headers>Referer regexp "([^"]+)" "([^"]+)"/u.exec(publicText);
  expect(refererMatch).not.toBeNull();
  expect(refererMatch![1]).toBe(regexpMatch![1]);
  expect(refererMatch![2]).toBe(regexpMatch![2]);
  const re = new RegExp(regexpMatch![1]!, "gu");
  const redact = (uri: string) =>
    uri.replace(re, (_m, g1 = "", g2 = "") =>
      regexpMatch![2]!.replace("${1}", g1).replace("${2}", g2),
    );
  expect(redact("/v1/browser/connect/secret123?x=1")).toBe("/v1/browser/connect/REDACTED?x=1");
  expect(redact("/?opensteer-ticket=tok_secret")).toBe("/?opensteer-ticket=REDACTED");
  expect(redact("/app?a=1&opensteer-ticket=tok_secret&b=2")).toBe(
    "/app?a=1&opensteer-ticket=REDACTED&b=2",
  );
  expect(redact("/v1/browser/connect/sec1?opensteer-ticket=tok2")).toBe(
    "/v1/browser/connect/REDACTED?opensteer-ticket=REDACTED",
  );
  expect(
    redact(`https://aaaaaaaaaaaaaaaaaaaaaaaaaa.${separateSuffix}/?opensteer-ticket=ref_tok`),
  ).toBe(`https://aaaaaaaaaaaaaaaaaaaaaaaaaa.${separateSuffix}/?opensteer-ticket=REDACTED`);
  // A share link's reference and mac, redacted the same way in the URI and the Referer.
  expect(redact("/?opensteer-share=11111111-1111-4111-8111-111111111111.mac_secret")).toBe(
    "/?opensteer-share=REDACTED",
  );
  expect(redact("/notes?a=1&opensteer-share=ref.mac&b=2")).toBe(
    "/notes?a=1&opensteer-share=REDACTED&b=2",
  );
  expect(
    redact(`https://aaaaaaaaaaaaaaaaaaaaaaaaaa.${separateSuffix}/?opensteer-share=ref.mac`),
  ).toBe(`https://aaaaaaaaaaaaaaaaaaaaaaaaaa.${separateSuffix}/?opensteer-share=REDACTED`);

  // S3: literal validated suffix in generated Caddyfile (no {$OPENSTEER_HOME_APP_HOST_SUFFIX} placeholder).
  expect(publicText).not.toContain("{$OPENSTEER_HOME_APP_HOST_SUFFIX}");
  const appHeader = `https://*.${separateSuffix} {`;
  expect(publicText).toContain(appHeader);

  // Home site keeps its certificate policy, withholds only the certificate question, strips X-Opensteer-App-Origin.
  const homeSite = publicText.slice(
    publicText.indexOf("https://{$OPENSTEER_HOME_HOSTNAME} {"),
    publicText.indexOf(appHeader),
  );
  expect(homeSite).toContain("\timport /etc/caddy/tls.caddy\n");
  expect(homeSite).toContain("@certificate_question path /internal/app-certificate\n");
  expect(homeSite).toContain("respond 404");
  expect(homeSite).toContain("header_up -X-Opensteer-App-Origin");
  expect(homeSite).toContain("stream_close_delay 5m");
  expect(homeSite).not.toContain("on_demand");

  // Wildcard app site uses tls { on_demand }, withholds only the certificate question, strips X-Opensteer-App-Origin, preserves Host.
  const appSite = publicText.slice(
    publicText.indexOf(appHeader),
    publicText.indexOf("http://127.0.0.1:8080 {"),
  );
  expect(appSite).toContain("\ttls {\n\t\ton_demand\n\t}\n");
  expect(appSite).toContain("@certificate_question path /internal/app-certificate\n");
  expect(appSite).toContain("respond 404");
  expect(appSite).toContain("reverse_proxy 127.0.0.1:4310 {");
  expect(appSite).toContain("header_up -X-Opensteer-App-Origin");
  expect(appSite).toContain("stream_close_delay 5m");
  expect(appSite).not.toContain("header_up Host");

  // --local Home: Home site keeps import /etc/caddy/tls.caddy, wildcard site uses issuer internal + on_demand.
  writeFileSync(join(home, "tls.caddy"), "tls internal\n");
  const localResult = runCommon("render_caddyfile");
  expect(localResult.status, localResult.stderr).toBe(0);
  const localAppSite = localResult.stdout.slice(
    localResult.stdout.indexOf(appHeader),
    localResult.stdout.indexOf("http://127.0.0.1:8080 {"),
  );
  expect(localAppSite).toContain("\ttls {\n\t\tissuer internal\n\t\ton_demand\n\t}\n");
});

it("passes OPENSTEER_HOME_APP_HOST_SUFFIX to Host and Caddy together in compose.yaml and mounts the generated Caddyfile with create_host_path: false", () => {
  const compose = parse(readFileSync(join(recipe, "compose.yaml"), "utf8")) as {
    services: {
      host: { environment: Record<string, string> };
      gateway: { environment: Record<string, string>; volumes: unknown[] };
    };
  };
  expect(compose.services.host.environment.OPENSTEER_HOME_APP_HOST_SUFFIX).toBe(
    "${OPENSTEER_HOME_APP_HOST_SUFFIX:-}",
  );
  expect(compose.services.gateway.environment.OPENSTEER_HOME_APP_HOST_SUFFIX).toBe(
    "${OPENSTEER_HOME_APP_HOST_SUFFIX:-}",
  );
  expect(compose.services.gateway.volumes).not.toContain("./Caddyfile:/etc/caddy/Caddyfile:ro");
  expect(compose.services.gateway.volumes).toContainEqual({
    type: "bind",
    source: "./Caddyfile",
    target: "/etc/caddy/Caddyfile",
    read_only: true,
    bind: { create_host_path: false },
  });
  // S6: backup.sh writes the Caddyfile before staging `compose create` so create_host_path: false never fails.
  const backupScript = readFileSync(join(recipe, "backup.sh"), "utf8");
  expect(backupScript).toContain("write_caddyfile");
});

it("validates OPENSTEER_HOME_APP_HOST_SUFFIX in config.env (quoted or bare) and rejects malformed values", () => {
  for (const line of [
    `OPENSTEER_HOME_APP_HOST_SUFFIX='${homeHost}'`,
    `OPENSTEER_HOME_APP_HOST_SUFFIX=${homeHost}`,
    `OPENSTEER_HOME_APP_HOST_SUFFIX='${separateSuffix}'`,
  ]) {
    writeConfig([line]);
    const result = runCommon("configured_app_host_suffix");
    expect(result.status, line).toBe(0);
    expect(result.stdout.trim(), line).toBe(
      line.includes("separate") ? separateSuffix : line.split("=")[1]!.replaceAll("'", ""),
    );
  }
  for (const bad of [
    "OPENSTEER_HOME_APP_HOST_SUFFIX='https://apps.example.test'",
    "OPENSTEER_HOME_APP_HOST_SUFFIX='.apps.example.test'",
    "OPENSTEER_HOME_APP_HOST_SUFFIX='apps.example.test.'",
    "OPENSTEER_HOME_APP_HOST_SUFFIX='apps.example.test:443'",
    "OPENSTEER_HOME_APP_HOST_SUFFIX='Apps.Example.Test'",
    "OPENSTEER_HOME_APP_HOST_SUFFIX='localhost'",
    `OPENSTEER_HOME_APP_HOST_SUFFIX='${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(45)}.com'`,
    'OPENSTEER_HOME_APP_HOST_SUFFIX="apps.example.test"',
  ]) {
    writeConfig([bad]);
    const result = runCommon("configured_app_host_suffix");
    expect(result.status, bad).not.toBe(0);
  }

  // S3: duplicate OPENSTEER_HOME_APP_HOST_SUFFIX lines in config.env fail closed.
  writeConfig([
    `OPENSTEER_HOME_APP_HOST_SUFFIX='${homeHost}'`,
    `OPENSTEER_HOME_APP_HOST_SUFFIX='${separateSuffix}'`,
  ]);
  const dupResult = runCommon("configured_app_host_suffix");
  expect(dupResult.status).not.toBe(0);
  expect(dupResult.stderr).toContain("multiple");

  // S3: compose() hands the validated config.env suffix to docker compose via env -i so an invoking
  // shell's OPENSTEER_HOME_APP_HOST_SUFFIX cannot desync Host from the generated Caddyfile.
  writeConfig([`OPENSTEER_HOME_APP_HOST_SUFFIX='${separateSuffix}'`]);
  const composeStub = runCommon(`
    machine_size() { echo 4096 2; }
    env() {
      local arg suffix='__UNSET__'
      for arg in "$@"; do
        case $arg in OPENSTEER_HOME_APP_HOST_SUFFIX=*) suffix=\${arg#*=} ;; esac
      done
      printf '%s\\n' "$suffix" > "${work}/compose-suffix"
    }
    OPENSTEER_HOME_APP_HOST_SUFFIX='shell-override.example.test' compose up
  `);
  expect(composeStub.status, composeStub.stderr).toBe(0);
  expect(readFileSync(join(work, "compose-suffix"), "utf8").trim()).toBe(separateSuffix);
});

it("validates optional appHostSuffix in managed-boot.sh boot responses", () => {
  const bootScript = readFileSync(join(recipe, "managed-boot.sh"), "utf8");
  // Extract the response-validation jq program from managed-boot.sh (starts at `def secret:`).
  const jqStart = bootScript.indexOf("def secret:");
  expect(jqStart).toBeGreaterThan(0);
  const jqEnd = bootScript.indexOf('\n\' "$response"', jqStart);
  const jqProgram = bootScript.slice(jqStart, jqEnd);

  const validResponse = {
    hostname: homeHost,
    accountOrigin: "https://account.example.test",
    setupCodeDigest: "a".repeat(64),
    release: {
      version: "1.2.3",
      images: Object.fromEntries(
        ["browser-egress", "browser-runtime", "channel-runtime", "gateway", "host", "runner"].map(
          (service) => [
            service,
            `ghcr.io/steerlabs/opensteer-home-${service}@sha256:${"b".repeat(64)}`,
          ],
        ),
      ),
    },
    backup: {
      endpoint: "https://s3.example.test",
      bucket: "opensteer-backups",
      prefix: "slot-1",
      repository: "s3:https://s3.example.test/opensteer-backups/slot-1",
      password: "backup-password",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret-key",
    },
  };
  const check = (payload: object) =>
    spawnSync(
      "jq",
      [
        "-e",
        "--arg",
        "hostname",
        homeHost,
        "--arg",
        "origin",
        "https://account.example.test",
        "--arg",
        "id",
        id,
        jqProgram,
      ],
      { input: JSON.stringify(payload), encoding: "utf8" },
    ).status;

  expect(check(validResponse)).toBe(0);
  expect(check({ ...validResponse, appHostSuffix: homeHost })).toBe(0);
  expect(check({ ...validResponse, appHostSuffix: separateSuffix })).toBe(0);
  for (const bad of [
    "",
    ".home.example.test",
    "https://home.example.test",
    "home.example.test:443",
    "HOME.EXAMPLE.TEST",
    `${homeHost}\n`,
    `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(45)}.com`,
    42,
  ]) {
    expect(check({ ...validResponse, appHostSuffix: bad }), String(bad)).not.toBe(0);
  }
});

it("learns appHostSuffix from release-feed and rejects invalid values", () => {
  writeConfig();
  const before = readFileSync(join(home, "config.env"), "utf8");
  const badPayloads = [
    undefined,
    "",
    ".apps.example.net",
    "https://apps.example.net",
    "apps.example.net:443",
    "Apps.Example.Net",
    "apps.example.net'\nOPENSTEER_HOME_HOSTNAME='evil.test",
    "apps.example.net\nother.example.net",
    7,
  ];
  const badDir = join(work, "bad-feeds");
  mkdirSync(badDir, { recursive: true });
  for (const [index, bad] of badPayloads.entries()) {
    writeFileSync(join(badDir, `${index}.json`), JSON.stringify({ appHostSuffix: bad }));
  }
  const rejected = runCommon(`
    for payload in "${badDir}"/*.json; do
      follow_account_app_host_suffix "$payload" || exit 1
    done
  `);
  expect(rejected.status, rejected.stderr).toBe(0);
  expect(readFileSync(join(home, "config.env"), "utf8")).toBe(before);

  const named = {
    release: { version: "1.2.3", images: {} },
    recipe: { url: "https://releases.example.test/home.sh", sha256: "c".repeat(64) },
  };
  const readRelease = `managed_release "${work}/release" "${work}/recipe"`;
  // Valid suffix is written to config.env when the account's release is read.
  stubAccount({ ...named, appHostSuffix: homeHost });
  const learned = runCommon(readRelease);
  expect(learned.status, learned.stderr).toBe(0);
  expect(suffixLines()).toEqual([`OPENSTEER_HOME_APP_HOST_SUFFIX='${homeHost}'`]);

  // Moving to a separate apps domain replaces the line.
  stubAccount({ ...named, appHostSuffix: separateSuffix });
  const moved = runCommon(readRelease);
  expect(moved.status, moved.stderr).toBe(0);
  expect(suffixLines()).toEqual([`OPENSTEER_HOME_APP_HOST_SUFFIX='${separateSuffix}'`]);

  // S5: absent key (older Account) keeps the configured suffix untouched.
  stubAccount({ ...named });
  const absent = runCommon(readRelease);
  expect(absent.status, absent.stderr).toBe(0);
  expect(suffixLines()).toEqual([`OPENSTEER_HOME_APP_HOST_SUFFIX='${separateSuffix}'`]);

  // S5: explicit null removes OPENSTEER_HOME_APP_HOST_SUFFIX from config.env.
  stubAccount({ ...named, appHostSuffix: null });
  const cleared = runCommon(readRelease);
  expect(cleared.status, cleared.stderr).toBe(0);
  expect(suffixLines()).toEqual([]);
});

it("restarts Host and Caddy together when scheduled-update learns a new appHostSuffix and cleans up Caddyfile", () => {
  // Same-release scheduled-update that brings a suffix where there was none starts the pod with
  // the generated Caddyfile and updated config.env.
  writeConfig();
  const pin = {
    url: "https://releases.example.test/opensteer-home-installer.sh",
    sha256: "c".repeat(64),
  };
  const runningDir = join(home, "releases", "running");
  mkdirSync(runningDir, { recursive: true });
  symlinkSync("releases/running", join(home, "current"));
  writeFileSync(join(runningDir, "recipe.sha256"), `${pin.sha256}\n`);
  const images = Object.fromEntries(
    ["host", "gateway", "runner", "browser-runtime", "browser-egress", "channel-runtime"].map(
      (service) => [service, `example.test/${service}@sha256:${"a".repeat(64)}`],
    ),
  );
  writeFileSync(
    join(runningDir, "images.env"),
    [
      "OPENSTEER_HOME_VERSION=1.2.3",
      ...Object.entries(images).map(
        ([service, ref]) =>
          `OPENSTEER_HOME_${service.toUpperCase().replaceAll("-", "_")}_IMAGE=${ref}`,
      ),
      "",
    ].join("\n"),
  );
  const named = { release: { version: "1.2.3", images }, recipe: pin };
  // The Home's main unit is named as running or stopped here: update.sh asks systemd, and a
  // machine that has systemd (a Linux build machine) answers "inactive" for a unit it never had.
  const scheduledUpdate = (unit: "active" | "inactive") =>
    runCommon(`
    source "${join(recipe, "update.sh")}"
    main_state() { echo ${unit}; }
    start_pod() { write_caddyfile && printf 'restarted:%s\\n' "$(configured_app_host_suffix)" > "${work}/restarted"; }
    record_update_result() { :; }
    ${asOpensteerHomeCallsUpdate("scheduled-update")}
  `);
  stubAccount({ ...named, appHostSuffix: homeHost });
  const updated = scheduledUpdate("active");
  expect(updated.status, updated.stderr).toBe(0);
  expect(suffixLines()).toEqual([`OPENSTEER_HOME_APP_HOST_SUFFIX='${homeHost}'`]);
  expect(readFileSync(join(work, "restarted"), "utf8")).toBe(`restarted:${homeHost}\n`);
  expect(readFileSync(join(home, "Caddyfile"), "utf8")).toContain(`https://*.${homeHost} {`);

  // S5: explicit null on same release removes the suffix, restarts Host+Caddy, and restores unset Caddyfile.
  stubAccount({ ...named, appHostSuffix: null });
  const turnedOff = scheduledUpdate("active");
  expect(turnedOff.status, turnedOff.stderr).toBe(0);
  expect(suffixLines()).toEqual([]);
  expect(readFileSync(join(work, "restarted"), "utf8")).toBe("restarted:\n");
  expect(readFileSync(join(home, "Caddyfile"), "utf8")).toBe(baseCaddyfile);

  // A Home a person stopped learns the suffix and stays stopped: its next start reads it.
  rmSync(join(work, "restarted"));
  stubAccount({ ...named, appHostSuffix: separateSuffix });
  const stopped = scheduledUpdate("inactive");
  expect(stopped.status, stopped.stderr).toBe(0);
  expect(suffixLines()).toEqual([`OPENSTEER_HOME_APP_HOST_SUFFIX='${separateSuffix}'`]);
  expect(existsSync(join(work, "restarted"))).toBe(false);

  // remove_home_files cleans up the generated Caddyfile.
  expect(existsSync(join(home, "Caddyfile"))).toBe(true);
  expect(runCommon("remove_home_files").status).toBe(0);
  expect(existsSync(join(home, "Caddyfile"))).toBe(false);
});

it("takes appHostSuffix during prepare_release on a release upgrade and keeps self-hosted config untouched", () => {
  // Simulate an older Home upgrading to this release: config.env starts without a suffix.
  writeConfig();
  const candidateDir = join(home, "releases", "1.2.4-next");
  mkdirSync(candidateDir, { recursive: true });
  for (const file of [
    "common.sh",
    "update-trial.sh",
    "compose.yaml",
    "install-scheduler.sh",
    "opensteer-home",
    "firewall.sh",
  ]) {
    cpSync(join(recipe, file), join(candidateDir, file));
  }
  stubAccount({ appHostSuffix: homeHost, portalOrigin: "https://portal.example.test" });
  const prepared = runCommon(`
    release_dir="${candidateDir}"
    compose_project() { echo opensteer-home; }
    pod_project() { echo opensteer-home; }
    pod_state() { echo down; }
    images_present() { :; }
    room_on_docker_disk() { :; }
    plan_inventory() { :; }
    fetch_release_images() { :; }
    check_release_stamps() { :; }
    pin_release() { :; }
    install_sandbox_policies() { :; }
    check_units() { :; }
    prepare_release
  `);
  expect(prepared.status, prepared.stderr).toBe(0);
  expect(suffixLines()).toEqual([`OPENSTEER_HOME_APP_HOST_SUFFIX='${homeHost}'`]);

  // Self-hosted Home ignores release-feed and preserves its hand-configured suffix.
  rmSync(join(home, "managed"));
  stubAccount({ appHostSuffix: separateSuffix });
  const selfHosted = runCommon(`
    release_dir="${candidateDir}"
    compose_project() { echo opensteer-home; }
    pod_project() { echo opensteer-home; }
    images_present() { :; }
    room_on_docker_disk() { :; }
    plan_inventory() { :; }
    fetch_release_images() { :; }
    check_release_stamps() { :; }
    pin_release() { :; }
    install_sandbox_policies() { :; }
    check_units() { :; }
    prepare_release
  `);
  expect(selfHosted.status, selfHosted.stderr).toBe(0);
  expect(suffixLines()).toEqual([`OPENSTEER_HOME_APP_HOST_SUFFIX='${homeHost}'`]);
});

it("wires OPENSTEER_HOME_APP_HOST_SUFFIX through install.sh and keeps packaged installer filenames fetch_recipe-safe", () => {
  const installScript = readFileSync(join(recipe, "install.sh"), "utf8");
  expect(installScript).toContain(
    'OPENSTEER_HOME_APP_HOST_SUFFIX=$(account_app_host_suffix "$result")',
  );
  expect(installScript).toContain('valid_app_host_suffix "$OPENSTEER_HOME_APP_HOST_SUFFIX"');
  expect(installScript).toContain("PORTAL_ORIGIN APP_HOST_SUFFIX");
  expect(installScript).toContain("\nwrite_caddyfile\n");

  const packaged = join(work, "opensteer-home-installer.sh");
  const pkg = spawnSync("bash", [join(recipe, "package-installer.sh"), packaged], {
    encoding: "utf8",
  });
  expect(pkg.status, pkg.stderr).toBe(0);
  const unpack = runCommon(`
    out="${work}/unpacked"
    mkdir -p "$out"
    sha=$(openssl dgst -sha256 -r "${packaged}" | cut -d' ' -f1)
    curl() {
      local out_file=''
      while (($#)); do
        case $1 in --output) out_file=$2; shift 2 ;; *) shift ;; esac
      done
      cp "${packaged}" "$out_file"
    }
    fetch_recipe "https://releases.example.test/opensteer-home-installer.sh" "$sha" "$out" true
  `);
  expect(unpack.status, unpack.stderr).toBe(0);
});

it("follows the one redirect a GitHub release answers with, and checks where it leads", () => {
  const packaged = join(work, "opensteer-home.sh");
  const pkg = spawnSync("bash", [join(recipe, "package-installer.sh"), packaged], {
    encoding: "utf8",
  });
  expect(pkg.status, pkg.stderr).toBe(0);
  const published =
    "https://github.test/steerlabs/opensteer/releases/download/v1/opensteer-home.sh";
  const fetching = (leads: string, pinned = true) =>
    runCommon(`
      out=$(mktemp -d "${work}/unpacked-XXXXXX")
      sha=$(openssl dgst -sha256 -r "${packaged}" | cut -d' ' -f1)
      public_address_resolution() {
        echo "checked $1" >&2
        [[ $1 != *//10.* ]] && printf 'host:443:203.0.113.7'
      }
      curl() {
        local out_file='' url=''
        while (($#)); do
          case $1 in --output) out_file=$2; shift 2 ;; --) url=$2; shift 2 ;; *) shift ;; esac
        done
        echo "fetched $url" >&2
        case $url in
          "${published}") : > "$out_file"; printf %s "${leads}" ;;
          */again*) : > "$out_file"; printf %s "${leads}" ;;
          *) cp "${packaged}" "$out_file" ;;
        esac
      }
      fetch_recipe "${published}" "$sha" "$out" ${pinned}
    `);

  const lies = "https://assets.test/file?sig=a%2Bb&expires=1";
  const followed = fetching(lies);
  expect(followed.status, followed.stderr).toBe(0);
  expect(followed.stderr.trim().split("\n")).toEqual([
    `checked ${published}`,
    `fetched ${published}`,
    "checked https://assets.test/file",
    `fetched ${lies}`,
  ]);
  const own = fetching(lies, false);
  expect(own.status, own.stderr).toBe(0);
  expect(own.stderr).not.toContain("checked");

  for (const [leads, says] of [
    ["https://10.0.0.1/file", "only to public HTTPS addresses"],
    ["http://assets.test/file", "leads somewhere else"],
    ["https://user@assets.test/file", "leads somewhere else"],
    ["https://assets.test/again", "leads somewhere else"],
  ] as const) {
    const refused = fetching(leads);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(says);
    if (!leads.endsWith("again")) expect(refused.stderr).not.toContain(`fetched ${leads}`);
  }
});

const pinnedCaddyImage =
  "caddy@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0";
const pinnedNodeImage =
  "node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8";

function hasPinnedCaddyRuntime(): boolean {
  for (const image of [pinnedCaddyImage, pinnedNodeImage]) {
    // This runs during test collection, before Vitest can enforce a test timeout.
    const probe = spawnSync("docker", ["image", "inspect", image], {
      stdio: "ignore",
      timeout: 3_000,
      killSignal: "SIGKILL",
    });
    if (probe.status !== 0) {
      return false;
    }
  }
  return true;
}

function rawTlsRequest(options: {
  port: number;
  servername: string;
  hostHeader: string;
  path: string;
  extraHeaders?: Record<string, string>;
}): Promise<{ statusCode: number; headers: Record<string, string>; body: string; san: string }> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: "127.0.0.1",
      port: options.port,
      servername: options.servername,
      rejectUnauthorized: false,
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`TLS request timed out for SNI=${options.servername} ${options.path}`));
    }, 10_000);
    let san = "";
    const chunks: Buffer[] = [];
    socket.on("secureConnect", () => {
      san = socket.getPeerCertificate().subjectaltname ?? "";
      const headerLines = [
        `GET ${options.path} HTTP/1.1`,
        `Host: ${options.hostHeader}`,
        "Connection: close",
        ...Object.entries(options.extraHeaders ?? {}).map(([k, v]) => `${k}: ${v}`),
        "",
        "",
      ].join("\r\n");
      socket.write(headerLines);
    });
    socket.on("data", (chunk) =>
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
    );
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("end", () => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const sep = raw.indexOf("\r\n\r\n");
      const head = sep === -1 ? raw : raw.slice(0, sep);
      let body = sep === -1 ? "" : raw.slice(sep + 4);
      const [statusLine = "", ...rest] = head.split("\r\n");
      const statusCode = Number(statusLine.split(" ")[1] ?? "0");
      const headers: Record<string, string> = {};
      for (const line of rest) {
        const idx = line.indexOf(":");
        if (idx > 0) headers[line.slice(0, idx).toLowerCase()] = line.slice(idx + 1).trim();
      }
      if (headers["transfer-encoding"]?.toLowerCase().includes("chunked")) {
        let decoded = "";
        let pos = 0;
        while (pos < body.length) {
          const lineEnd = body.indexOf("\r\n", pos);
          if (lineEnd === -1) break;
          const size = Number.parseInt(body.slice(pos, lineEnd), 16);
          if (!Number.isFinite(size) || size <= 0) break;
          decoded += body.slice(lineEnd + 2, lineEnd + 2 + size);
          pos = lineEnd + 2 + size + 2;
        }
        body = decoded;
      }
      resolve({ statusCode, headers, body, san });
    });
  });
}

function rawHttpRequest(
  port: number,
  hostHeader: string,
  path: string,
): Promise<{ statusCode: number; location: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, headers: { Host: hostHeader } },
      (res) => {
        res.resume();
        resolve({ statusCode: res.statusCode ?? 0, location: res.headers.location });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

it.runIf(hasPinnedCaddyRuntime())(
  "enforces ask isolation, on-demand issuance/refusal, strict SNI/Host, header stripping, HTTP redirect, and WebSocket upgrade with the pinned Caddy binary",
  async () => {
    const suffix = separateSuffix;
    const acceptedApp = `aaaaaaaaaaaaaaaaaaaaaaaaaa.${suffix}`;
    const refusedApp = `bbbbbbbbbbbbbbbbbbbbbbbbbb.${suffix}`;
    writeConfig([`OPENSTEER_HOME_APP_HOST_SUFFIX='${suffix}'`]);
    writeFileSync(join(home, "tls.caddy"), "tls internal\n");
    const rendered = runCommon("render_caddyfile");
    expect(rendered.status, rendered.stderr).toBe(0);
    const caddyfileB64 = Buffer.from(rendered.stdout, "utf8").toString("base64");

    // Mock Host listening on 127.0.0.1:4310 inside the shared network namespace (matching compose.yaml).
    const mockHostScript = `
const http = require("node:http");
const crypto = require("node:crypto");
const accepted = ${JSON.stringify(acceptedApp)};
const askHits = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1:4310");
  if (url.pathname === "/ready") {
    res.writeHead(200).end("ok");
    return;
  }
  if (url.pathname === "/internal/app-certificate") {
    askHits.push({
      domain: url.searchParams.get("domain"),
      host: req.headers.host,
      forwarded: Boolean(
        req.headers["x-forwarded-for"] ||
        req.headers["x-forwarded-host"] ||
        req.headers["x-forwarded-proto"] ||
        req.headers["forwarded"]
      ),
    });
    const ok =
      req.headers.host === "127.0.0.1:4310" &&
      !req.headers["x-forwarded-for"] &&
      !req.headers["x-forwarded-host"] &&
      !req.headers["x-forwarded-proto"] &&
      !req.headers["forwarded"] &&
      url.searchParams.get("domain") === accepted;
    res.writeHead(ok ? 204 : 404).end();
    return;
  }
  if (url.pathname === "/__ask_hits") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(askHits));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
    path: req.url,
    host: req.headers.host,
    appOriginHeader: req.headers["x-opensteer-app-origin"] ?? null,
  }));
});
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  const accept = crypto
    .createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\\r\\n" +
    "Upgrade: websocket\\r\\n" +
    "Connection: Upgrade\\r\\n" +
    "Sec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n"
  );
  const payload = Buffer.from(JSON.stringify({
    host: req.headers.host,
    appOriginHeader: req.headers["x-opensteer-app-origin"] ?? null,
  }));
  const header = payload.length < 126
    ? Buffer.from([0x81, payload.length])
    : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
  socket.write(Buffer.concat([header, payload]));
  socket.end();
});
server.listen(4310, "127.0.0.1");
`;
    const runId = randomUUID().slice(0, 8);
    const hostContainer = `os-caddy-test-host-${runId}`;
    const caddyContainer = `os-caddy-test-gw-${runId}`;
    try {
      execFileSync(
        "docker",
        [
          "run",
          "-d",
          "--rm",
          "--name",
          hostContainer,
          "-p",
          "127.0.0.1:0:80",
          "-p",
          "127.0.0.1:0:443",
          "-p",
          "127.0.0.1:0:8080",
          pinnedNodeImage,
          "node",
          "-e",
          mockHostScript,
        ],
        { stdio: "pipe" },
      );
      execFileSync(
        "docker",
        [
          "run",
          "-d",
          "--rm",
          "--name",
          caddyContainer,
          `--network=container:${hostContainer}`,
          "-e",
          `OPENSTEER_HOME_HOSTNAME=${homeHost}`,
          "-e",
          `CADDYFILE_B64=${caddyfileB64}`,
          pinnedCaddyImage,
          "sh",
          "-c",
          'printf "%s" "$CADDYFILE_B64" | base64 -d > /tmp/Caddyfile && printf "tls internal\\n" > /etc/caddy/tls.caddy && exec caddy run --config /tmp/Caddyfile --adapter caddyfile',
        ],
        { stdio: "pipe" },
      );

      const portOf = (internalPort: number) => {
        const mapped = execFileSync("docker", ["port", hostContainer, `${internalPort}/tcp`], {
          encoding: "utf8",
        }).trim();
        return Number(mapped.split(":").at(-1));
      };
      const httpPort = portOf(80);
      const httpsPort = portOf(443);
      const readyPort = portOf(8080);

      // Wait until Caddy's readiness listener answers 200 on /ready.
      await vi.waitFor(
        async () => {
          const ready = await rawHttpRequest(readyPort, "127.0.0.1:8080", "/ready");
          expect(ready.statusCode).toBe(200);
        },
        { timeout: 4_000, interval: 100 },
      );

      // 1. Accepted app name gets a local-issuer certificate, preserves original Host, and strips X-Opensteer-App-Origin.
      const appOk = await rawTlsRequest({
        port: httpsPort,
        servername: acceptedApp,
        hostHeader: acceptedApp,
        path: "/hello?opensteer-ticket=secret_ticket_value",
        extraHeaders: { "X-Opensteer-App-Origin": "https://spoofed.example" },
      });
      expect(appOk.statusCode).toBe(200);
      expect(appOk.san).toContain(`DNS:${acceptedApp}`);
      expect(JSON.parse(appOk.body)).toEqual({
        path: "/hello?opensteer-ticket=secret_ticket_value",
        host: acceptedApp,
        appOriginHeader: null,
      });

      // Home site also strips X-Opensteer-App-Origin and preserves its Host.
      const homeOk = await rawTlsRequest({
        port: httpsPort,
        servername: homeHost,
        hostHeader: homeHost,
        path: "/ping",
        extraHeaders: { "X-Opensteer-App-Origin": "https://spoofed.example" },
      });
      expect(homeOk.statusCode).toBe(200);
      expect(homeOk.san).toContain(`DNS:${homeHost}`);
      expect(JSON.parse(homeOk.body)).toEqual({
        path: "/ping",
        host: homeHost,
        appOriginHeader: null,
      });

      // 2. The certificate question is unreachable through BOTH public sites (with and without
      // forwarding headers), and it is the ONLY path withheld: the Home's own routes under
      // /internal/v1 (connected agents' MCP, Runners and devices dialing the Home, the app
      // tunnel) are part of its public surface and reach the Host; an app owns its whole path.
      for (const site of [homeHost, acceptedApp]) {
        for (const path of ["/internal/v1/mcp", "/internal/v1/runners", "/internal"]) {
          const through = await rawTlsRequest({
            port: httpsPort,
            servername: site,
            hostHeader: site,
            path,
          });
          expect(through.statusCode, `${site} ${path}`).toBe(200);
          expect(JSON.parse(through.body), `${site} ${path}`).toMatchObject({ path, host: site });
        }
      }
      for (const site of [homeHost, acceptedApp]) {
        for (const blockedPath of [
          `/internal/app-certificate`,
          `/internal/app-certificate?domain=${acceptedApp}`,
        ]) {
          for (const extraHeaders of [
            {},
            {
              "X-Forwarded-For": "127.0.0.1",
              "X-Forwarded-Host": "127.0.0.1:4310",
              "X-Forwarded-Proto": "http",
              Forwarded: "for=127.0.0.1",
            },
          ]) {
            const blocked = await rawTlsRequest({
              port: httpsPort,
              servername: site,
              hostHeader: site,
              path: blockedPath,
              extraHeaders,
            });
            expect(blocked.statusCode, `${site} ${blockedPath}`).toBe(404);
          }
        }
      }

      // 3. Odd Host with valid SNI rejected with 421 Misdirected Request (strict_sni_host on).
      const oddHost = await rawTlsRequest({
        port: httpsPort,
        servername: homeHost,
        hostHeader: "127.0.0.1:4310",
        path: `/internal/app-certificate?domain=${acceptedApp}`,
      });
      expect(oddHost.statusCode).toBe(421);

      const crossHost = await rawTlsRequest({
        port: httpsPort,
        servername: homeHost,
        hostHeader: acceptedApp,
        path: "/ping",
      });
      expect(crossHost.statusCode).toBe(421);

      // 4. Refused app name (ask -> 404) and odd SNI get NO certificate (TLS handshake fails).
      for (const badSni of [refusedApp, `a.b.${suffix}`, "unmanaged.example.test"]) {
        await expect(
          rawTlsRequest({
            port: httpsPort,
            servername: badSni,
            hostHeader: badSni,
            path: "/ping",
          }),
          badSni,
        ).rejects.toThrow();
      }

      // 5. HTTP on port 80 redirects (308) to HTTPS for both the Home site and the wildcard app site.
      const homeRedirect = await rawHttpRequest(httpPort, homeHost, "/setup");
      expect(homeRedirect.statusCode).toBe(308);
      expect(homeRedirect.location).toBe(`https://${homeHost}/setup`);

      const appRedirect = await rawHttpRequest(httpPort, acceptedApp, "/app?x=1");
      expect(appRedirect.statusCode).toBe(308);
      expect(appRedirect.location).toBe(`https://${acceptedApp}/app?x=1`);

      // 6. WebSocket upgrade through the wildcard app site works, preserving Host and stripping X-Opensteer-App-Origin.
      const wsMessage = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`wss://127.0.0.1:${httpsPort}/ws`, {
          createConnection: () =>
            tls.connect({
              host: "127.0.0.1",
              port: httpsPort,
              servername: acceptedApp,
              rejectUnauthorized: false,
            }),
          headers: {
            Host: acceptedApp,
            "X-Opensteer-App-Origin": "https://spoofed.example",
          },
        });
        ws.once("message", (data) => {
          ws.close();
          resolve(data.toString());
        });
        ws.once("error", reject);
      });
      expect(JSON.parse(wsMessage)).toEqual({
        host: acceptedApp,
        appOriginHeader: null,
      });

      // Verify every /internal/app-certificate hit seen by the mock Host came strictly from Caddy's loopback ask.
      const hitsRes = await rawTlsRequest({
        port: httpsPort,
        servername: homeHost,
        hostHeader: homeHost,
        path: "/__ask_hits",
      });
      const hits = JSON.parse(hitsRes.body) as {
        domain: string;
        host: string;
        forwarded: boolean;
      }[];
      expect(hits.length).toBeGreaterThanOrEqual(2);
      expect(hits.every((h) => h.host === "127.0.0.1:4310" && !h.forwarded)).toBe(true);
      expect(hits.map((h) => h.domain)).toContain(acceptedApp);
      expect(hits.map((h) => h.domain)).toContain(refusedApp);
    } finally {
      spawnSync("docker", ["rm", "-f", caddyContainer, hostContainer], { stdio: "ignore" });
    }
  },
);
