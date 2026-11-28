// Cloud Computer and self-hosted Home app host suffix: config.env validation, boot and
// release-feed uptake, Compose wiring to Host and Caddy together, and generated Caddyfile
// (deploy/home/common.sh, managed-boot.sh, install.sh, update.sh, compose.yaml, Caddyfile).
import { spawnSync } from "node:child_process";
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parse } from "yaml";
import { asOpensteerHomeCallsUpdate } from "./home-update.test-support.js";

const recipe = join(import.meta.dirname, "../deploy/home");
const id = "cc_00000000-0000-4000-8000-000000000001";
const clientId = "occ_00000000-0000-4000-8000-000000000002";
const secret = `ocs_${"A".repeat(43)}`;
const feedUrl = "https://releases.example.test/managed/stable.json";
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
      `OPENSTEER_HOME_RELEASE_MANIFEST_URL='${feedUrl}'`,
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
      `source "$1"; managed_feed_resolution() { echo ok; }; ${script}`,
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

it("renders on-demand TLS, strict SNI/Host, /internal/* 404, X-Opensteer-App-Origin stripping, and ticket redaction when suffix is set", () => {
  writeConfig([`OPENSTEER_HOME_APP_HOST_SUFFIX='${separateSuffix}'`]);
  writeFileSync(join(home, "tls.caddy"), "# Automatic public TLS\n");
  const publicResult = runCommon("render_caddyfile");
  expect(publicResult.status, publicResult.stderr).toBe(0);
  const publicText = publicResult.stdout;

  // Global options: on_demand_tls ask, strict_sni_host, and redaction of both connect and opensteer-ticket.
  expect(publicText).toContain(
    "on_demand_tls {\n\t\task http://127.0.0.1:4310/internal/app-certificate\n\t}",
  );
  expect(publicText).toContain("servers {\n\t\tstrict_sni_host on\n\t}");
  expect(publicText).toContain("opensteer-ticket");
  expect(publicText).toContain("/v1/browser/connect/");

  // Verify the log redaction regexp redacts both browser connect tickets and opensteer-ticket query params.
  const regexpMatch = /request>uri regexp "([^"]+)" "([^"]+)"/u.exec(publicText);
  expect(regexpMatch).not.toBeNull();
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

  // Home site keeps its certificate policy, blocks /internal/*, strips X-Opensteer-App-Origin.
  const homeSite = publicText.slice(
    publicText.indexOf("https://{$OPENSTEER_HOME_HOSTNAME} {"),
    publicText.indexOf("https://*.{$OPENSTEER_HOME_APP_HOST_SUFFIX} {"),
  );
  expect(homeSite).toContain("\timport /etc/caddy/tls.caddy\n");
  expect(homeSite).toContain("path /internal /internal/*");
  expect(homeSite).toContain("respond 404");
  expect(homeSite).toContain("header_up -X-Opensteer-App-Origin");
  expect(homeSite).toContain("stream_close_delay 5m");
  expect(homeSite).not.toContain("on_demand");

  // Wildcard app site uses tls { on_demand }, blocks /internal/*, strips X-Opensteer-App-Origin, preserves Host.
  const appSite = publicText.slice(
    publicText.indexOf("https://*.{$OPENSTEER_HOME_APP_HOST_SUFFIX} {"),
    publicText.indexOf("http://127.0.0.1:8080 {"),
  );
  expect(appSite).toContain("\ttls {\n\t\ton_demand\n\t}\n");
  expect(appSite).toContain("path /internal /internal/*");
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
    localResult.stdout.indexOf("https://*.{$OPENSTEER_HOME_APP_HOST_SUFFIX} {"),
    localResult.stdout.indexOf("http://127.0.0.1:8080 {"),
  );
  expect(localAppSite).toContain("\ttls {\n\t\tissuer internal\n\t\ton_demand\n\t}\n");
});

it("passes OPENSTEER_HOME_APP_HOST_SUFFIX to Host and Caddy together in compose.yaml and mounts the generated Caddyfile", () => {
  const compose = parse(readFileSync(join(recipe, "compose.yaml"), "utf8")) as {
    services: {
      host: { environment: Record<string, string> };
      gateway: { environment: Record<string, string>; volumes: string[] };
    };
  };
  expect(compose.services.host.environment.OPENSTEER_HOME_APP_HOST_SUFFIX).toBe(
    "${OPENSTEER_HOME_APP_HOST_SUFFIX:-}",
  );
  expect(compose.services.gateway.environment.OPENSTEER_HOME_APP_HOST_SUFFIX).toBe(
    "${OPENSTEER_HOME_APP_HOST_SUFFIX:-}",
  );
  expect(compose.services.gateway.volumes).toContain("./Caddyfile:/etc/caddy/Caddyfile:ro");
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
    ipv6Enabled: false,
    releaseManifestUrl: feedUrl,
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

it("learns appHostSuffix from release-feed on update, rejects invalid values, and restarts Host and Caddy together", () => {
  writeConfig();
  const before = readFileSync(join(home, "config.env"), "utf8");
  for (const bad of [
    undefined,
    "",
    ".apps.example.net",
    "https://apps.example.net",
    "apps.example.net:443",
    "Apps.Example.Net",
    "apps.example.net'\nOPENSTEER_HOME_HOSTNAME='evil.test",
    "apps.example.net\nother.example.net",
    7,
  ]) {
    stubAccount({ releaseManifestUrl: feedUrl, appHostSuffix: bad });
    const result = runCommon("managed_feed");
    expect(result.status, String(bad)).toBe(0);
    expect(readFileSync(join(home, "config.env"), "utf8"), String(bad)).toBe(before);
  }

  // Valid suffix is written to config.env on managed_feed.
  stubAccount({ releaseManifestUrl: feedUrl, appHostSuffix: homeHost });
  const learned = runCommon("managed_feed");
  expect(learned.status, learned.stderr).toBe(0);
  expect(suffixLines()).toEqual([`OPENSTEER_HOME_APP_HOST_SUFFIX='${homeHost}'`]);

  // Moving to a separate apps domain replaces the line.
  stubAccount({ releaseManifestUrl: feedUrl, appHostSuffix: separateSuffix });
  const moved = runCommon("managed_feed");
  expect(moved.status, moved.stderr).toBe(0);
  expect(suffixLines()).toEqual([`OPENSTEER_HOME_APP_HOST_SUFFIX='${separateSuffix}'`]);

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
  writeFileSync(
    join(work, "release.json"),
    JSON.stringify({ version: "1.2.3", images, recipe: pin }),
  );
  stubAccount({ releaseManifestUrl: feedUrl, appHostSuffix: homeHost, recipe: pin });
  const updated = runCommon(`
    source "${join(recipe, "update.sh")}"
    fetch_manifest() { cp "${work}/release.json" "$2"; }
    start_pod() { write_caddyfile && printf 'restarted:%s\\n' "$(configured_app_host_suffix)" > "${work}/restarted"; }
    record_update_result() { :; }
    ${asOpensteerHomeCallsUpdate("scheduled-update")}
  `);
  expect(updated.status, updated.stderr).toBe(0);
  expect(suffixLines()).toEqual([`OPENSTEER_HOME_APP_HOST_SUFFIX='${homeHost}'`]);
  expect(readFileSync(join(work, "restarted"), "utf8")).toBe(`restarted:${homeHost}\n`);
  expect(readFileSync(join(home, "Caddyfile"), "utf8")).toContain(
    "https://*.{$OPENSTEER_HOME_APP_HOST_SUFFIX} {",
  );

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
    "compose.yaml",
    "install-scheduler.sh",
    "opensteer-home",
    "firewall.sh",
  ]) {
    cpSync(join(recipe, file), join(candidateDir, file));
  }
  stubAccount({ releaseManifestUrl: feedUrl, appHostSuffix: homeHost });
  const prepared = runCommon(`
    release_dir="${candidateDir}"
    compose_project() { echo opensteer-home; }
    pod_project() { echo opensteer-home; }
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
  stubAccount({ releaseManifestUrl: feedUrl, appHostSuffix: separateSuffix });
  const selfHosted = runCommon(`
    release_dir="${candidateDir}"
    compose_project() { echo opensteer-home; }
    pod_project() { echo opensteer-home; }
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
