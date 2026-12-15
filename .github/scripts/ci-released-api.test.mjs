import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { releasedApiGaps } from "../../packages/deployment-authority/src/released-api.ts";
import { buildTag, updateTag } from "../../scripts/mobile-ios-release.ts";
import { checkCandidate, checkReleasedApis } from "./ci-released-api.mjs";

// The temporary repository models the API 67 to 80 transition, even after all live apps moved to 80.
const historicalGaps = [
  "desktop-beta -> desktop-stable",
  "desktop-stable -> desktop-beta",
  "ios-app-store -> desktop-beta",
  "ios-testflight -> desktop-stable",
];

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
  const commit = (current, minimum) => {
    writeFileSync(
      file,
      `export const hostApiVersion = ${current};\n` +
        (minimum === undefined ? "" : `export const minimumHostApiVersion = ${minimum};\n`),
    );
    git("add", ".");
    git("commit", "-m", `API ${current}`);
    return git("rev-parse", "HEAD");
  };
  const tag = (name) => git("tag", "--no-sign", name);
  const group = "1".repeat(8) + "-1111-4111-8111-111111111111";
  const fingerprint = "a".repeat(40);
  const ota = (track, version, hash = fingerprint) => updateTag(track, version, hash, group);
  commit(66);
  tag("desktop-v0.1.9");
  tag(ota("beta", "0.1.9"));
  tag("v0.1.9-insider");
  const old = commit(67);
  tag("desktop-v0.1.10");
  tag(buildTag("stable", "0.1.8", fingerprint));
  const current = commit(80, 80);
  tag("v0.1.10-insider");
  tag(ota("beta", "0.1.10"));
  tag(buildTag("stable", "0.1.11", "b".repeat(40)));
  tag(ota("stable", "0.1.11", "b".repeat(40)));
  const releases = [
    { surface: "desktop-stable", minimum: 67, current: 67 },
    { surface: "desktop-beta", minimum: 80, current: 80 },
    { surface: "ios-app-store", minimum: 67, current: 67 },
    { surface: "ios-testflight", minimum: 80, current: 80 },
  ];
  return {
    root,
    git,
    commit,
    tag,
    ota,
    old,
    current,
    releases,
    appStore: "0.1.8",
    together: [],
    allowedGaps: historicalGaps,
  };
}

test("rejects any unrecorded gap even on historical releases", async (t) => {
  const f = fixture(t);
  await assert.rejects(checkReleasedApis({ ...f, allowedGaps: [] }), /shrink-only/);
  assert.throws(
    () => checkCandidate("desktop-stable", f.old, f.root, f.releases, [], []),
    /Incompatible/,
  );
});

test("checks numeric tag order, historical exact APIs, and the live App Store fingerprint only", async (t) => {
  const f = fixture(t);
  f.commit(81, 80);
  await checkReleasedApis(f);
  for (const entry of f.releases) {
    const releases = f.releases.map((r) => (r === entry ? { ...r, current: r.current + 1 } : r));
    await assert.rejects(checkReleasedApis({ ...f, releases }), new RegExp(entry.surface));
    const missing = f.releases.filter((r) => r !== entry);
    for (const incomplete of [missing, [...missing, missing[0]]])
      await assert.rejects(checkReleasedApis({ ...f, releases: incomplete }), /exactly one/);
  }
  f.tag(f.ota("stable", "0.1.12"));
  await assert.rejects(checkReleasedApis(f), /ios-app-store/);
});

test("reads the App Store window from the last update published, including a rollback", async (t) => {
  const f = fixture(t);
  const publish = (version, sha, group, date) =>
    execFileSync(
      "git",
      [
        "-C",
        f.root,
        "tag",
        "--no-sign",
        "-a",
        "-m",
        "Published",
        updateTag(
          "stable",
          version,
          "a".repeat(40),
          `${group.repeat(8)}-1111-4111-8111-111111111111`,
        ),
        sha,
      ],
      { stdio: "pipe", env: { ...process.env, GIT_COMMITTER_DATE: date } },
    );
  const bridge = f.commit(80, 67);
  const bridged = f.releases.map((r) =>
    r.surface === "ios-app-store" ? { ...r, current: 80 } : r,
  );
  publish("0.1.9", f.old, "2", "2090-01-01T00:00:00Z");
  await checkReleasedApis(f);
  publish("0.1.12", bridge, "3", "2090-01-02T00:00:00Z");
  await assert.rejects(checkReleasedApis(f), /0.1.12.* serves API 67–80/);
  // Stable rolls back: 0.1.9 is published again as a new update group.
  publish("0.1.9", f.old, "4", "2090-01-03T00:00:00Z");
  await checkReleasedApis(f);
  await assert.rejects(checkReleasedApis({ ...f, releases: bridged }));
});

test("reads the App Store window from a build made with any SDK", async (t) => {
  const f = fixture(t);
  for (const [version, prefix] of [
    ["0.1.20", "mobile-ios-build"],
    ["0.1.21", "mobile-ios-build/sdk26"],
    ["0.1.22", "mobile-ios-build/sdk27"],
  ]) {
    const hash = version.at(-1).repeat(40);
    const live = { ...f, appStore: version };
    await assert.rejects(checkReleasedApis(live), /No published ios-app-store tag/);
    f.git("tag", "--no-sign", `${prefix}/stable/${version}/${hash}`, f.old);
    await checkReleasedApis(live);
    f.git("tag", "--no-sign", f.ota("stable", version, hash), f.current);
    await assert.rejects(checkReleasedApis(live), /serves API 80–80/);
  }
});

test("needs no record change for a release that keeps its window", async (t) => {
  const f = fixture(t);
  f.git("commit", "--allow-empty", "-m", "same window");
  f.tag("v0.1.11-insider");
  f.tag(f.ota("beta", "0.1.11"));
  await checkReleasedApis(f);
  f.commit(81, 80);
  f.tag("v0.1.12-insider");
  await assert.rejects(
    checkReleasedApis(f),
    /v0.1.12-insider serves API 80–81. Record {"surface":"desktop-beta","minimum":80,"current":81}/,
  );
});

test("checks published Beta releases, skips drafts and unassociated tags, and verifies Apple independently", async (t) => {
  const f = fixture(t);
  f.tag("v0.1.12-insider");
  f.tag("v0.1.11-insider");
  let version = "0.1.8";
  const request = async (url) => {
    if (url.includes("itunes.apple.com"))
      return Response.json({ results: [{ trackId: 6790934479, version }] });
    const tag = url.split("/").at(-1);
    return tag === "v0.1.12-insider"
      ? new Response(null, { status: 404 })
      : Response.json({ draft: tag === "v0.1.11-insider", prerelease: true, tag_name: tag });
  };
  await checkReleasedApis({ ...f, request });
  version = "0.1.11";
  await assert.rejects(checkReleasedApis({ ...f, request }), /Apple lists 0.1.11/);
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

test("a candidate may close gaps but cannot swap one for a different app or Home", (t) => {
  const { root, old, current, commit, releases } = fixture(t);
  const bridge = commit(80, 67);
  const check = (surface, sha) => checkCandidate(surface, sha, root, releases, [], historicalGaps);
  for (const { surface } of releases) check(surface, bridge);
  check("ios-testflight", current);
  assert.throws(() => check("ios-app-store", current), /ios-app-store -> desktop-stable/);
  assert.throws(() => check("ios-testflight", old), /ios-testflight -> desktop-beta/);
  assert.throws(() => check("desktop-stable", current), /ios-app-store -> desktop-stable/);
  assert.throws(() => check("desktop-beta", old), /ios-testflight -> desktop-beta/);
  assert.throws(() => check("unknown", current), /Unknown release/);
  assert.throws(() => check("ios-testflight", "main"), /exact release SHA/);
  const closed = releases.map((r) => ({ ...r, minimum: 67, current: 80 }));
  closed[0] = releases[0];
  assert.deepEqual(releasedApiGaps(closed), []);
  assert.throws(
    () => checkCandidate("ios-testflight", current, root, closed, [], historicalGaps),
    /ios-testflight -> desktop-stable/,
  );
});

test("checks releases recorded as going live together as one step", async (t) => {
  const f = fixture(t);
  const check = (surface, sha, together) =>
    checkCandidate(surface, sha, f.root, f.releases, together, historicalGaps);
  // No build bridges 67 and 80, so either release alone locks someone out.
  assert.throws(() => check("desktop-stable", f.current, []), /ios-app-store -> desktop-stable/);
  assert.throws(() => check("ios-app-store", f.current, []), /ios-app-store -> desktop-stable/);
  const together = [
    { surface: "desktop-stable", sha: f.current },
    { surface: "ios-app-store", sha: f.current },
  ];
  check("desktop-stable", f.current, together);
  check("ios-app-store", f.current, together);
  // A paired release still cannot open a gap elsewhere.
  assert.throws(
    () => check("desktop-stable", f.old, [{ surface: "ios-app-store", sha: f.current }]),
    /with ios-app-store \(API 80–80\).*ios-app-store -> desktop-stable/,
  );
  await checkReleasedApis({ ...f, together });
  const live = f.releases.map((r) =>
    r.surface === "desktop-stable" ? { ...r, minimum: 80, current: 80 } : r,
  );
  await assert.rejects(
    checkReleasedApis({ ...f, releases: live, together }),
    /desktop-stable is live at API 80–80. Remove it from releasingTogether/,
  );
});
