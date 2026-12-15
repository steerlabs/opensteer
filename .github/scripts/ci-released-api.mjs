import { execFileSync } from "node:child_process";
import {
  appStoreVersion,
  existingApiGaps,
  releasedApiGaps,
  releasedApis,
  releasingTogether,
} from "../../packages/deployment-authority/src/released-api.ts";
import {
  compareVersions,
  parseReleaseTag,
  trackRecords,
} from "../../scripts/mobile-ios-release.ts";

const authority = "packages/deployment-authority/src/authority.ts";
const stable = /^desktop-v(\d+\.\d+\.\d+)$/u;
const beta = /^v(\d+\.\d+\.\d+)-insider$/u;
// Any SDK's build: parseReleaseTag reads only the current SDK's, but phones keep older ones.
const storeBuild = /^mobile-ios-build\/(?:sdk\d+\/)?stable\/(\d+\.\d+\.\d+)\/([0-9a-f]{40,64})$/u;

function git(root, ...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
}

function apiAt(root, ref) {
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
  return { minimum, current };
}

/** Tags under a prefix, the last one published first. */
function lastPublished(root, prefix) {
  return git(
    root,
    "for-each-ref",
    "--sort=-version:refname",
    "--sort=-creatordate",
    "--format=%(refname:strip=2)",
    `refs/tags/${prefix}`,
  ).split("\n");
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
// that convention. Releases and the scheduled audit also verify GitHub and Apple.
export async function checkReleasedApis({
  root = process.cwd(),
  releases = releasedApis,
  appStore = appStoreVersion,
  together = releasingTogether,
  allowedGaps = existingApiGaps,
  request,
} = {}) {
  const gaps = releasedApiGaps(releases);
  for (const { surface, sha } of together) {
    if (!/^[0-9a-f]{40}$/u.test(sha)) throw Error("Expected an exact release SHA");
    const { minimum, current } = apiAt(root, sha);
    const live = releases.find((r) => r.surface === surface);
    if (live?.minimum === minimum && live.current === current)
      throw Error(
        `${surface} is live at API ${minimum}–${current}. Remove it from releasingTogether.`,
      );
  }
  if (JSON.stringify(gaps) !== JSON.stringify(allowedGaps))
    throw Error(`Update the shrink-only list of live API gaps. Observed ${JSON.stringify(gaps)}`);
  const tags = git(root, "tag", "--list", "desktop-v*", "v*-insider", "mobile-ios-*").split("\n");
  const check = (surface, source) => {
    if (!source)
      throw Error(`No published ${surface} tag. Fetch tags before checking released APIs.`);
    const { tag } = source;
    const { minimum, current } = apiAt(root, `refs/tags/${tag}`);
    // Only the window matters: a release that keeps its window needs no record change.
    const entry = releases.find((r) => r.surface === surface);
    if (entry.minimum !== minimum || entry.current !== current)
      throw Error(
        `${tag} serves API ${minimum}–${current}. Record ${JSON.stringify({ surface, minimum, current })} in released-api.ts (found ${JSON.stringify(entry)}).`,
      );
  };
  check("desktop-stable", desktopTags(tags, stable)[0]);
  const insiders = desktopTags(tags, beta);
  let insider = insiders[0];
  if (request) {
    for (const source of insiders) {
      const response = await request(
        `https://api.github.com/repos/steerlabs/opensteer/releases/tags/${source.tag}`,
      );
      if (response.status !== 404) {
        if (!response.ok)
          throw Error(`Cannot verify GitHub release ${source.tag} (${response.status})`);
        const release = await response.json();
        if (
          release.tag_name === source.tag &&
          release.draft === false &&
          release.prerelease === true
        ) {
          insider = source;
          break;
        }
      }
      insider = undefined;
    }
  }
  check("desktop-beta", insider);
  check("ios-testflight", trackRecords(tags, "beta", "update")[0]);

  const version = appStore;
  if (request) {
    const response = await request("https://itunes.apple.com/lookup?id=6790934479");
    if (!response.ok) throw Error(`Apple lookup failed (${response.status})`);
    const live = (await response.json()).results.find((r) => r.trackId === 6790934479)?.version;
    if (!live || live !== version)
      throw Error(`Apple lists ${live}, released-api.ts records appStoreVersion ${version}`);
  }
  // A pending build or its OTA is invisible to installed phones on another fingerprint.
  // 0.1.803 predates the mobile release tags. Its source is the matching insider.
  const build = lastPublished(root, "mobile-ios-build")
    .map((tag) => storeBuild.exec(tag))
    .find((match) => match?.[1] === version);
  // Rolling back publishes an older version again, so the last one published is live.
  const update =
    build &&
    lastPublished(root, "mobile-ios-update/stable")
      .map(parseReleaseTag)
      .find((record) => record?.fingerprint === build[2]);
  const tag = update?.tag ?? build?.[0] ?? (version === "0.1.803" ? "v0.1.803-insider" : undefined);
  check("ios-app-store", tag && { tag });
}

/**
 * A release may not add an app -> Home pair that cannot connect. Releases recorded as
 * going live together are counted as live, so a cutover no build can bridge is checked
 * as one step instead of two that each lock someone out.
 */
export function checkCandidate(
  surface,
  sha,
  root = process.cwd(),
  releases = releasedApis,
  together = releasingTogether,
  allowedGaps = existingApiGaps,
) {
  const candidates = [{ surface, sha }, ...together.filter((r) => r.surface !== surface)].map(
    (release) => {
      if (!/^[0-9a-f]{40}$/u.test(release.sha)) throw Error("Expected an exact release SHA");
      return { surface: release.surface, ...apiAt(root, release.sha) };
    },
  );
  const [candidate] = candidates;
  const before = releasedApiGaps(releases);
  const added = releasedApiGaps(releases, candidates).filter(
    (pair) => !allowedGaps.includes(pair) || !before.includes(pair),
  );
  const paired = candidates
    .slice(1)
    .map((r) => ` with ${r.surface} (API ${r.minimum}–${r.current})`)
    .join("");
  if (added.length)
    throw Error(
      `Refusing ${surface} at ${sha} (API ${candidate.minimum}–${candidate.current})${paired}. Incompatible app -> Home pairs: ${added.join(", ")}`,
    );
}

if (import.meta.main) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: node .github/scripts/ci-released-api.mjs [--live | --candidate SURFACE SHA]\nChecks released-api.ts against published tags; --live also asks GitHub and Apple, and --candidate refuses a release that would leave an app unable to reach a Home.",
    );
    process.exit(0);
  }
  const [mode, surface, sha] = process.argv.slice(2);
  if (mode && mode !== "--live" && mode !== "--candidate")
    throw Error("Expected --live or --candidate SURFACE SHA");
  await checkReleasedApis({
    request: mode ? (url) => fetch(url, { signal: AbortSignal.timeout(15_000) }) : undefined,
  });
  if (mode === "--candidate") checkCandidate(surface, sha);
  console.log("Verified live Host API windows and app/Home pairs.");
}
