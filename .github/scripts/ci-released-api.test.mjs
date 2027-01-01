import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { updateTag as androidUpdateTag } from "../../scripts/mobile-android-release.ts";
import { buildTag, updateTag } from "../../scripts/mobile-ios-release.ts";
import { checkCandidate, checkReleasedApis } from "./ci-released-api.mjs";

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "released-api-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", ["-C", root, ...args], { stdio: "pipe", encoding: "utf8" }).trim();
  const file = path.join(root, "packages/deployment-authority/src/authority.ts");
  mkdirSync(path.dirname(file), { recursive: true });
  git("init", "-b", "main");
  git("config", "user.name", "CI Test");
  git("config", "user.email", "ci@opensteer.invalid");
  git("config", "commit.gpgsign", "false");
  const commit = (current, minimum, served) => {
    writeFileSync(
      file,
      `export const hostApiVersion = ${current};\n` +
        (minimum === undefined ? "" : `export const minimumHostApiVersion = ${minimum};\n`) +
        (served === undefined ? "" : `export const minimumServedApiVersion = ${served};\n`),
    );
    git("add", ".");
    git("commit", "-m", `API ${current}`);
    return git("rev-parse", "HEAD");
  };
  const tag = (name) => git("tag", "--no-sign", name);
  const publish = (name, sha, date) =>
    execFileSync("git", ["-C", root, "tag", "--no-sign", "-a", "-m", "Published", name, sha], {
      stdio: "pipe",
      env: { ...process.env, GIT_COMMITTER_DATE: date },
    });
  const group = "1".repeat(8) + "-1111-4111-8111-111111111111";
  const fingerprint = "a".repeat(40);
  const ota = (track, version, hash = fingerprint) => updateTag(track, version, hash, group);
  commit(66);
  tag("desktop-v0.1.9");
  tag(ota("beta", "0.1.9"));
  tag("v0.1.9-insider");
  const old = commit(81);
  tag("desktop-v0.1.10");
  tag(buildTag("stable", "0.1.8", fingerprint));
  const current = commit(82, 81);
  tag("v0.1.10-insider");
  tag(ota("beta", "0.1.10"));
  tag(buildTag("stable", "0.1.11", "b".repeat(40)));
  tag(ota("stable", "0.1.11", "b".repeat(40)));
  const live = (version) => async (url) =>
    url.includes("itunes.apple.com")
      ? Response.json({ results: [{ trackId: 6790934479, version }] })
      : Response.json({ draft: false, prerelease: true, tag_name: url.split("/").at(-1) });
  const reports = [];
  return {
    root,
    git,
    commit,
    tag,
    publish,
    ota,
    old,
    current,
    live,
    request: live("0.1.8"),
    reports,
    report: (line) => reports.push(line),
  };
}

test("uses numeric tag order, historical exact APIs and only the listed App Store fingerprint", async (t) => {
  const f = fixture(t);
  f.commit(82, 82);
  f.tag(f.ota("stable", "0.1.12", "b".repeat(40)));
  await checkReleasedApis(f);
  await assert.rejects(
    checkReleasedApis({ ...f, request: f.live("0.1.11") }),
    /ios-app-store.*0.1.12/,
  );
  f.tag(f.ota("stable", "0.1.13"));
  await assert.rejects(checkReleasedApis(f), /ios-app-store.*0.1.13/);
});

test("checks the latest update for each unexpired TestFlight runtime across SDKs", async (t) => {
  const f = fixture(t);
  const older = "a".repeat(40);
  const newer = "b".repeat(40);
  f.tag(`mobile-ios-build/beta/0.1.10/${older}`);
  f.tag(buildTag("beta", "0.1.20", newer));
  f.tag(f.ota("beta", "0.1.20", newer));
  f.commit(82, 82);
  f.tag(f.ota("beta", "0.1.19", older));
  await assert.rejects(checkReleasedApis(f), /ios-testflight.*0\.1\.19.*supported devices/);
  await assert.rejects(checkReleasedApis({ ...f, request: undefined }), /ios-testflight.*0\.1\.19/);

  // A later publication can roll just this runtime back to an older commit.
  const rollback = f.ota("beta", "0.1.8", older);
  f.publish(rollback, f.old, "2090-01-01T00:00:00Z");
  f.git("tag", "--no-sign", buildTag("beta", "0.1.21", newer), f.current);
  f.reports.length = 0;
  await checkReleasedApis(f);
  const updates = f.reports.filter((line) => line.startsWith("ios-testflight mobile-ios-update"));
  assert.equal(updates.length, 2);
  assert.ok(updates.some((line) => line.includes(rollback)));
  assert.ok(updates.some((line) => line.includes("0.1.20")));
});

test("an update cannot extend the 90-day TestFlight lifetime of its binary", async (t) => {
  const f = fixture(t);
  const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
  const expired = "c".repeat(40);
  const broken = f.commit(82, 82);
  f.publish(buildTag("beta", "0.1.7", expired), broken, daysAgo(91));
  f.tag(f.ota("beta", "0.1.30", expired));
  await checkReleasedApis(f);
  assert.ok(f.reports.includes("ios-testflight has no unexpired build"));
  const active = buildTag("beta", "0.1.8", "a".repeat(40));
  f.publish(active, f.current, daysAgo(89));
  await checkReleasedApis(f);
  assert.ok(f.reports.some((line) => line.includes(active)));
});

for (const [platform, makeUpdate] of [
  ["ios", updateTag],
  ["android", androidUpdateTag],
]) {
  for (const track of ["beta", "stable"]) {
    test(`${platform} ${track} uses publication order when an update is rolled back`, async (t) => {
      const f = fixture(t);
      const bad = f.commit(82, 82);
      const publish = (version, sha, day) => {
        const tag = makeUpdate(
          track,
          version,
          "a".repeat(40),
          `${day.repeat(8)}-1111-4111-8111-111111111111`,
        );
        f.publish(tag, sha, `2090-01-0${day}T00:00:00Z`);
      };
      publish("0.1.9", f.old, "2");
      await checkReleasedApis(f);
      publish("0.1.12", bad, "3");
      await assert.rejects(checkReleasedApis(f), /0.1.12.*supported devices/);
      publish("0.1.9", f.old, "4");
      await checkReleasedApis(f);
    });
  }
}

test("reads the App Store window from a build made with any SDK", async (t) => {
  const f = fixture(t);
  const bad = f.commit(82, 82);
  for (const [version, prefix] of [
    ["0.1.20", "mobile-ios-build"],
    ["0.1.21", "mobile-ios-build/sdk26"],
    ["0.1.22", "mobile-ios-build/sdk27"],
  ]) {
    const hash = version.at(-1).repeat(40);
    const live = { ...f, request: f.live(version) };
    await assert.rejects(checkReleasedApis(live), /No published ios-app-store/);
    f.git("tag", "--no-sign", `${prefix}/stable/${version}/${hash}`, f.old);
    await checkReleasedApis(live);
    f.git("tag", "--no-sign", f.ota("stable", version, hash), bad);
    await assert.rejects(checkReleasedApis(live), /API 82–82/);
  }
});

test("an OTA cannot hide a broken first launch of the embedded phone app", async (t) => {
  const f = fixture(t);
  const bad = f.commit(82, 82);
  const hash = "c".repeat(40);
  f.git("tag", "--no-sign", buildTag("stable", "0.1.12", hash), bad);
  f.git("tag", "--no-sign", f.ota("stable", "0.1.12", hash), f.old);
  // A pending App Store build stays out of the live audit until Apple lists it.
  await checkReleasedApis(f);
  await assert.rejects(
    checkReleasedApis({ ...f, request: f.live("0.1.12") }),
    /stable\/0.1.12.*supported devices/,
  );
  f.git("tag", "--no-sign", buildTag("beta", "0.1.13", hash), bad);
  f.git("tag", "--no-sign", f.ota("beta", "0.1.13", hash), f.current);
  await assert.rejects(checkReleasedApis(f), /beta\/0.1.13.*supported devices/);
});

test("a published copy that stops at the retired API is named, not a failure, and never a candidate", async (t) => {
  const f = fixture(t);
  const retired = f.commit(80);
  f.tag("desktop-v0.1.11");
  f.tag("v0.1.12-insider");
  f.tag(f.ota("stable", "0.1.12"));
  await checkReleasedApis(f);
  for (const surface of [
    "desktop-stable desktop-v0.1.11",
    "ios-app-store mobile-ios-update/stable",
  ])
    assert.ok(
      f.reports.some((line) => line.startsWith(surface) && /API 80.*must update/.test(line)),
      surface,
    );
  assert.throws(
    () => checkCandidate("desktop-stable", retired, f.root),
    /excludes supported devices on API 81/,
  );
  // Only the version retired by name: an older or a narrower one is still a mistake.
  f.commit(79);
  f.tag("desktop-v0.1.12");
  await assert.rejects(checkReleasedApis(f), /desktop-v0.1.12.*supported devices/);
});

test("offline lint accepts a wider API window and rejects losing the supported version", async (t) => {
  const f = fixture(t);
  f.commit(83, 81);
  f.tag("v0.1.12-insider");
  await checkReleasedApis({ ...f, request: undefined });
  f.commit(83, 82);
  f.tag("v0.1.13-insider");
  await assert.rejects(
    checkReleasedApis({ ...f, request: undefined }),
    /v0.1.13-insider.*API 82–83/,
  );
});

test("the live audit sends its read-only token only to GitHub release lookups", async (t) => {
  const f = fixture(t);
  f.commit(82, 81, 81);
  f.tag("home-v0.1.10");
  const request = async (url, options) => {
    const auth = new Headers(options?.headers).get("authorization");
    if (new URL(url).origin === "https://api.github.com") {
      if (!auth) return new Response(null, { status: 403 });
      assert.equal(auth, "Bearer test-token");
    } else {
      assert.equal(auth, null);
    }
    return f.request(url);
  };
  await assert.rejects(checkReleasedApis({ ...f, request }), /Cannot verify GitHub release .*403/);
  await checkReleasedApis({ ...f, request, githubToken: "test-token" });

  const workflow = parse(
    readFileSync(new URL("../workflows/released-api.yml", import.meta.url), "utf8"),
  );
  assert.deepEqual(workflow.permissions, { contents: "read" });
  const audit = workflow.jobs.live.steps.find((step) => step.run?.endsWith(" --live"));
  assert.equal(audit.env.GITHUB_TOKEN, "${{ github.token }}");
});

test("checks published Beta releases, skips drafts and unassociated tags, and verifies Apple independently", async (t) => {
  const f = fixture(t);
  f.commit(82, 82);
  f.tag("v0.1.12-insider");
  f.tag("v0.1.11-insider");
  f.tag("home-v0.1.13");
  let version = "0.1.8";
  const request = async (url) => {
    if (url.includes("itunes.apple.com")) {
      const lookup = new URL(url);
      assert.equal(lookup.searchParams.get("country"), "us");
      return Response.json({ results: [{ trackId: 6790934479, version }] });
    }
    const tag = url.split("/").at(-1);
    return tag === "v0.1.12-insider" || tag === "home-v0.1.13"
      ? new Response(null, { status: 404 })
      : Response.json({ draft: tag === "v0.1.11-insider", prerelease: true, tag_name: tag });
  };
  await checkReleasedApis({ ...f, request });
  version = "0.1.11";
  await checkReleasedApis({ ...f, request });
  version = "0.1.99";
  await assert.rejects(checkReleasedApis({ ...f, request }), /No published ios-app-store 0.1.99/);
  version = undefined;
  await assert.rejects(checkReleasedApis({ ...f, request }), /no Opensteer version/);
  await assert.rejects(
    checkReleasedApis({ ...f, request: async () => new Response(null, { status: 503 }) }),
    /503/,
  );
});

test("fails closed on missing tags or an unreadable API", async (t) => {
  const f = fixture(t);
  f.git("tag", "-d", "desktop-v0.1.9", "desktop-v0.1.10");
  await assert.rejects(checkReleasedApis(f), /No published desktop-stable/);
  f.commit("unknown");
  f.tag("desktop-v0.1.11");
  await assert.rejects(checkReleasedApis(f), /Cannot read/);
});

test("a phone can miss all updates even after every live channel has learned API 82", async (t) => {
  const f = fixture(t);
  f.tag("desktop-v0.1.11");
  f.tag(f.ota("stable", "0.1.12"));
  await checkReleasedApis(f);
  const incompatible = f.commit(82, 82);
  const rollback = f.commit(67);
  for (const surface of [
    "desktop-stable",
    "desktop-beta",
    "ios-app-store",
    "ios-testflight",
    "android-stable",
    "android-beta",
  ]) {
    checkCandidate(surface, f.old, f.root);
    checkCandidate(surface, f.current, f.root);
    for (const sha of [incompatible, rollback])
      assert.throws(
        () => checkCandidate(surface, sha, f.root),
        /excludes supported devices on API 81/,
      );
  }
  assert.throws(() => checkCandidate("unknown", f.current, f.root), /Unknown release/);
  assert.throws(() => checkCandidate("ios-testflight", "main", f.root), /exact release SHA/);
});

test("a phone Beta waits for a published desktop Beta it can open", (t) => {
  const f = fixture(t);
  const phone = f.commit(81, 81);
  f.commit(80);
  f.tag("v0.1.12-insider");
  for (const surface of ["ios-testflight", "android-beta"])
    assert.throws(
      () => checkCandidate(surface, phone, f.root),
      /needs a Home at API 81, and desktop-beta v0.1.12-insider stops at 80/,
    );
  // The desktop itself, and what a reviewer publishes by hand, are not held.
  for (const surface of ["desktop-beta", "desktop-stable", "ios-app-store", "android-stable"])
    checkCandidate(surface, phone, f.root);
  f.git("checkout", "--detach", phone);
  f.tag("v0.1.13-insider");
  for (const surface of ["ios-testflight", "android-beta"]) checkCandidate(surface, phone, f.root);
  f.git("tag", "-d", ...f.git("tag", "--list", "v*-insider").split("\n"));
  assert.throws(() => checkCandidate("ios-testflight", phone, f.root), /No published desktop-beta/);
});

test("the publish command checks the exact source even when release metadata is unavailable", (t) => {
  const f = fixture(t);
  f.git("tag", "-d", ...f.git("tag").split("\n"));
  const check = (sha) =>
    execFileSync(
      process.execPath,
      [path.join(import.meta.dirname, "ci-released-api.mjs"), "--candidate", "desktop-stable", sha],
      { cwd: f.root, stdio: "pipe", encoding: "utf8" },
    );
  const broken = f.commit(82, 82);
  assert.match(check(f.current), /is compatible with supported devices/);
  assert.throws(() => check(broken), /excludes supported devices/);
});

test("checks the newest Play submission by versionCode on each track", async (t) => {
  const f = fixture(t);
  await checkReleasedApis(f);
  for (const track of ["beta", "stable"])
    assert.ok(f.reports.includes(`android-${track} has no recorded build or update`));
  const bad = f.commit(82, 82);
  for (const track of ["stable", "beta"]) {
    const tag = (version, code, sha) =>
      f.git(
        "tag",
        "--no-sign",
        `mobile-android-build/${track}/${version}/${code}/${"a".repeat(40)}`,
        sha,
      );
    tag("0.1.25", 101, bad);
    await assert.rejects(
      checkReleasedApis(f),
      new RegExp(`mobile-android-build/${track}.*supported devices`),
    );
    tag("0.1.24", 102, f.current);
    await checkReleasedApis(f);
  }
});

test("a cloud Home can lead every app while answering the oldest installed clients", async (t) => {
  const f = fixture(t);
  const home = f.commit(83, 81, 80);
  checkCandidate("cloud-home", home, f.root);
  f.tag("home-v0.1.99");
  await checkReleasedApis(f);
  assert.ok(f.reports.includes("cloud-home home-v0.1.99 serves API 80–83"));
  assert.ok(f.reports.includes("desktop-beta v0.1.10-insider serves API 81–82"));
  const incompatible = f.commit(84, 81, 82);
  assert.throws(
    () => checkCandidate("cloud-home", incompatible, f.root),
    /excludes supported devices/,
  );
  f.tag("home-v0.1.100");
  await assert.rejects(
    checkReleasedApis(f),
    /cloud-home home-v0.1.100.*excludes supported devices/,
  );
});
