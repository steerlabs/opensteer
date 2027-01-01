import { execFileSync } from "node:child_process";
import {
  assertSupportsOldestApi,
  retiredHostApiVersions,
} from "../../packages/deployment-authority/src/released-api.ts";
import { compareVersions, parseReleaseTag } from "../../scripts/mobile-ios-release.ts";
import {
  ANDROID_TRACKS,
  latestTrackBinary,
  parseReleaseTag as parsePlayTag,
} from "../../scripts/mobile-android-release.ts";

const releaseSurfaces = [
  "cloud-home",
  "desktop-stable",
  "desktop-beta",
  "ios-app-store",
  "ios-testflight",
  ...ANDROID_TRACKS.map((track) => `android-${track}`),
];

const authority = "packages/deployment-authority/src/authority.ts";
const stable = /^desktop-v(\d+\.\d+\.\d+)$/u;
const beta = /^v(\d+\.\d+\.\d+)-insider$/u;
// Any SDK's build: parseReleaseTag reads only the current SDK's, but phones keep older ones.
const iosBuild =
  /^mobile-ios-build\/(?:sdk\d+\/)?(beta|stable)\/(\d+\.\d+\.\d+)\/([0-9a-f]{40,64})$/u;

function git(root, ...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
}

function apiAt(root, ref, surface) {
  const source = git(root, "show", `${ref}:${authority}`);
  const read = (name) => {
    const match = new RegExp(`^export const ${name} = ([1-9][0-9]*);$`, "m").exec(source);
    if (!Number.isSafeInteger(Number(match?.[1]))) throw Error(`Cannot read ${name} at ${ref}`);
    return Number(match[1]);
  };
  const current = read("hostApiVersion");
  // Releases before the window spoke one exact version.
  const minimum = source.includes("export const minimumHostApiVersion")
    ? read("minimumHostApiVersion")
    : current;
  if (minimum > current) throw Error(`Invalid API window at ${ref}`);
  if (surface === "cloud-home") {
    // The Home ships a web app and a server. The latter can still serve retired apps.
    assertSupportsOldestApi(`cloud-home web at ${ref}`, { minimum, current });
    return { minimum: read("minimumServedApiVersion"), current };
  }
  return { minimum, current };
}

/** Tags under a prefix, the last one published first. */
function lastPublished(root, prefix) {
  return git(
    root,
    "for-each-ref",
    "--sort=-version:refname",
    "--sort=-creatordate",
    "--format=%(creatordate:unix) %(refname:strip=2)",
    `refs/tags/${prefix}`,
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [seconds, tag] = line.split(" ");
      return { tag, publishedAt: Number(seconds) * 1000 };
    });
}

function desktopTags(tags, pattern) {
  return tags
    .flatMap((tag) => {
      const match = pattern.exec(tag);
      return match ? [{ tag, version: match[1] }] : [];
    })
    .sort((a, b) => compareVersions(b.version, a.version));
}

// Drafts in release-plan.mjs get no tag until publication. Offline PR lint uses
// that convention. The scheduled audit also verifies GitHub and Apple.
export async function checkReleasedApis({
  root = process.cwd(),
  request,
  githubToken,
  report = console.log,
} = {}) {
  const tags = git(
    root,
    "tag",
    "--list",
    "home-v*",
    "desktop-v*",
    "v*-insider",
    "mobile-android-build/*",
  ).split("\n");
  const check = (surface, tag) => {
    if (!tag) throw Error(`No published ${surface} tag. Fetch tags before checking released APIs.`);
    const window = apiAt(root, `refs/tags/${tag}`, surface);
    // Published before the version was retired. No new candidate may stop there (`checkCandidate`).
    if (retiredHostApiVersions.includes(window.current)) {
      report(`${surface} ${tag} stops at API ${window.current}, which is retired: it must update`);
      return;
    }
    assertSupportsOldestApi(`${surface} ${tag}`, window);
    report(`${surface} ${tag} serves API ${window.minimum}–${window.current}`);
  };
  check("desktop-stable", desktopTags(tags, stable)[0]?.tag);
  const newestBeta = async (pattern) => {
    for (const { tag } of desktopTags(tags, pattern)) {
      if (!request) return tag;
      const response = await request(
        `https://api.github.com/repos/steerlabs/opensteer/releases/tags/${tag}`,
        githubToken ? { headers: { authorization: `Bearer ${githubToken}` } } : undefined,
      );
      if (response.status === 404) continue;
      if (!response.ok) throw Error(`Cannot verify GitHub release ${tag} (${response.status})`);
      const release = await response.json();
      if (release.tag_name === tag && release.draft === false && release.prerelease === true)
        return tag;
    }
  };
  check("desktop-beta", await newestBeta(beta));
  const home = await newestBeta(/^home-v(\d+\.\d+\.\d+)$/u);
  if (home) check("cloud-home", home);

  // A binary can launch before it downloads an update. Inspect both sources.
  // Only Apple knows which submitted build has cleared manual release. Offline
  // lint checks the most recent submission, including one awaiting review.
  const builds = lastPublished(root, "mobile-ios-build").flatMap(({ tag, publishedAt }) => {
    const match = iosBuild.exec(tag);
    if (!match) return [];
    const [, track, version, fingerprint] = match;
    return [{ tag, publishedAt, track, version, fingerprint }];
  });
  let version;
  if (request) {
    const response = await request(
      "https://itunes.apple.com/lookup?id=6790934479&country=us&entity=software&limit=1",
    );
    if (!response.ok) throw Error(`Apple lookup failed (${response.status})`);
    version = (await response.json()).results.find((r) => r.trackId === 6790934479)?.version;
    if (!version) throw Error("Apple lookup returned no Opensteer version");
  }
  const store = builds.find(
    (build) => build.track === "stable" && (!version || build.version === version),
  );
  check(version ? `ios-app-store ${version}` : "ios-app-store", store?.tag);
  const updates = (track) =>
    lastPublished(root, `mobile-ios-update/${track}`)
      .map(({ tag }) => parseReleaseTag(tag))
      .filter(Boolean);
  const stableUpdate = updates("stable").find((update) => update.fingerprint === store.fingerprint);
  if (stableUpdate) check("ios-app-store", stableUpdate.tag);

  // TestFlight builds expire after 90 days. A new build doesn't replace earlier
  // installations. Each fingerprint receives its own most recently published update.
  // Legacy lightweight tags use the commit date as the best available upload date.
  const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const betaBuilds = builds.filter((build) => build.track === "beta");
  const fingerprints = new Set();
  for (const build of betaBuilds) {
    if (build.publishedAt <= cutoff) continue;
    check("ios-testflight", build.tag);
    fingerprints.add(build.fingerprint);
  }
  const betaUpdates = updates("beta");
  if (!betaBuilds.length) check("ios-testflight", betaUpdates[0]?.tag);
  else if (!fingerprints.size) report("ios-testflight has no unexpired build");
  for (const update of betaUpdates) {
    if (fingerprints.delete(update.fingerprint)) check("ios-testflight", update.tag);
  }

  // A Play tag records a submission, not rollout status. Re-publishing an old
  // update creates a new dated tag, just as it does on iOS.
  for (const track of ANDROID_TRACKS) {
    const surface = `android-${track}`;
    const binary = latestTrackBinary(tags, track);
    if (binary) check(surface, binary.tag);
    const update = lastPublished(root, `mobile-android-update/${track}`)
      .map(({ tag }) => parsePlayTag(tag))
      .find((record) => record && (!binary || record.fingerprint === binary.fingerprint));
    if (update) check(surface, update.tag);
    if (!binary && !update) report(`${surface} has no recorded build or update`);
  }
}

/**
 * Each candidate must work alone, even during a coordinated rollout or rollback. A phone Beta
 * installs itself, so it also waits for a published desktop Beta it can open.
 */
export function checkCandidate(surface, sha, root = process.cwd()) {
  if (!releaseSurfaces.includes(surface)) throw Error("Unknown release surface");
  if (!/^[0-9a-f]{40}$/u.test(sha)) throw Error("Expected an exact release SHA");
  const window = apiAt(root, sha, surface);
  assertSupportsOldestApi(`${surface} at ${sha}`, window);
  if (surface !== "ios-testflight" && surface !== "android-beta") return;
  const home = desktopTags(git(root, "tag", "--list", "v*-insider").split("\n"), beta)[0]?.tag;
  if (!home) throw Error("No published desktop-beta tag. Fetch tags before releasing a phone.");
  const { current } = apiAt(root, `refs/tags/${home}`);
  if (current < window.minimum)
    throw Error(
      `${surface} at ${sha} needs a Home at API ${window.minimum}, and desktop-beta ${home} stops at ${current}. Publish the desktop Beta first, then run this again.`,
    );
}

if (import.meta.main) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: node .github/scripts/ci-released-api.mjs [--live | --candidate SURFACE SHA]\nAudits release tags against the oldest supported API. --live also checks GitHub and Apple. --candidate checks only the exact source to publish, offline.",
    );
    process.exit(0);
  }
  const [mode, surface, sha] = process.argv.slice(2);
  if (mode && mode !== "--live" && mode !== "--candidate")
    throw Error("Expected --live or --candidate SURFACE SHA");
  // Every release must retain the same protocol. A stale store listing or a
  // failed audit must not prevent a compatible fix or rollback.
  if (mode === "--candidate") {
    checkCandidate(surface, sha);
    console.log(`Verified ${surface} at ${sha} is compatible with supported devices.`);
  } else {
    await checkReleasedApis({
      githubToken: process.env.GITHUB_TOKEN,
      request:
        mode === "--live"
          ? (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(15_000) })
          : undefined,
    });
    console.log("Verified release compatibility.");
  }
}
