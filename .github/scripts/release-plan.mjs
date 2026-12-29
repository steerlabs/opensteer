import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { ordinaryAccountReady, sameAccountWire, servingSource } from "./home-account.mjs";
import { checkCandidate } from "./ci-released-api.mjs";
import { releaseGateStep, releaseGating } from "./ci-release-gate.mjs";
const scripts = createRequire(import.meta.url);
const { deriveReleaseVersion } = scripts("../../scripts/release-version.cjs");
// Node built-ins only, so preflight and discovery need no install.
const { COMBINED_PLATFORMS, LEGACY_PLATFORMS, platformsOf, samePlatforms } = scripts(
  "../../scripts/release-platforms.cjs",
);
const repo = "steerlabs/opensteer";
/** Changes that never reach a desktop, APK, Account or Home image: documentation, CI and the website. */
export const unreleasedPaths = [
  "docs/**",
  // The website goes online by itself. Only its package.json is part of the container's build.
  "apps/marketing/!(package.json)",
  "apps/marketing/*/**",
  "packages/deployment-authority/src/released-api.ts",
  "README.md",
  "AGENTS.md",
  "CHANGELOG*.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  ".github/ISSUE_TEMPLATE/**",
  ".github/dependabot.yml",
  ".github/workflows/ci.yml",
  ".github/workflows/agent-context-budget.yml",
  ".github/workflows/desktop-packages.yml",
  ".github/workflows/mac-journeys.yml",
  ".github/actionlint.yaml",
  ".github/actions/ci-browser/**",
  ".github/actions/ci-changes/**",
  ".github/actions/ci-setup/**",
  ".github/scripts/ci-*.mjs",
  ".github/scripts/ci-*.json",
  ".github/scripts/fork-safety.mjs",
  ".github/scripts/fork-safety.test.mjs",
  ".github/scripts/local-check.mjs",
  ".github/scripts/local-check.test.mjs",
];
const insiderPattern = /^v(\d+\.\d+\.\d+)-insider$/u;
const stablePattern = /^desktop-v(\d+\.\d+\.\d+)$/u;
const exactSha = /^[a-f0-9]{40}$/u;
const releaseIdQuery =
  "query($owner:String!,$name:String!,$tag:String!){repository(owner:$owner,name:$name){release(tagName:$tag){databaseId}}}";
// One page of 100 workflow runs is about 1.4 MB, over Node's 1 MB default for a child's output.
export function execute(executable, args, root) {
  return execFileSync(executable, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 90_000,
  }).trim();
}
function isNewer(version, than) {
  const [a, b] = [version, than].map((value) => value.split(".").map(BigInt));
  return (a.map((value, index) => value - b[index]).find((value) => value !== 0n) ?? 0n) > 0n;
}
const newestOf = (versions) =>
  versions.reduce(
    (best, version) => (best === undefined || isNewer(version, best) ? version : best),
    undefined,
  );
// Releases and main's CI runs grow with every push, so neither is ever read whole:
// a release is found by its tag, and a run list is read newest first, one page.
function client(root, run) {
  const git = (...args) => run("git", args, root).trim();
  const api = (url, flags = []) =>
    JSON.parse(run("gh", ["api", ...flags, `repos/${repo}/${url}`], root));
  // Only for lists bounded by what they name: one source's runs, one run's jobs.
  const pages = (url, field) => api(url, ["--paginate", "--slurp"]).flatMap((page) => page[field]);
  const newest = (url, field) => api(url)[field];
  // GitHub's by-tag endpoint hides drafts; GraphQL names a draft's id as well. An
  // empty answer means no release, while a failed request throws.
  const findRelease = (tag) => {
    const [owner, name] = repo.split("/");
    const id = run(
      "gh",
      [
        "api",
        "graphql",
        "-f",
        `query=${releaseIdQuery}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-f",
        `tag=${tag}`,
        "--jq",
        ".data.repository.release.databaseId",
      ],
      root,
    ).trim();
    return id ? api(`releases/${id}`) : undefined;
  };
  // A draft gets its tag only when published, so a channel's tags are its published releases.
  const publishedVersions = (pattern, glob) =>
    run("git", ["ls-remote", "--tags", "--refs", `https://github.com/${repo}.git`, glob], root)
      .split("\n")
      .flatMap((line) => pattern.exec(line.split("\trefs/tags/")[1] ?? "")?.[1] ?? []);
  const manifest = (tag) => {
    const dir = mkdtempSync(path.join(tmpdir(), "opensteer-release-manifest-"));
    try {
      run(
        "gh",
        ["release", "download", tag, "--repo", repo, "--pattern", "release.json", "--dir", dir],
        root,
      );
      return JSON.parse(readFileSync(path.join(dir, "release.json"), "utf8"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  return { git, pages, newest, findRelease, publishedVersions, manifest };
}
function sameManifest(manifest, source) {
  if (
    !["sourceSha", "version", "channel", "tag"].every(
      (key) => manifest[key] === source[key === "sourceSha" ? "sha" : key],
    )
  )
    throw Error("Release manifest disagrees with selected source/version/channel/tag");
}
export function preflight(
  {
    root = process.cwd(),
    channel,
    event,
    insiderTag = "",
    sourceSha = "",
    mainSha = "",
    publish = false,
    home = false,
    prepare = false,
    live,
  },
  run = execute,
) {
  const github = client(root, run);
  const { git, findRelease, manifest } = github;
  git("fetch", "origin", "main", "--tags");
  // Preflight checks out github.sha directly, so both workflow_run and
  // workflow_dispatch share one immutable tooling revision from main.
  const toolingSha =
    event === "workflow_run" || mainSha
      ? mainSha
      : git("rev-parse", "--verify", "refs/remotes/origin/main^{commit}");
  if (!exactSha.test(toolingSha)) throw Error("Expected the main commit this release started from");
  if (
    !git("rev-list", "--first-parent", "refs/remotes/origin/main").split("\n").includes(toolingSha)
  )
    throw Error("Release tooling must be on first-parent main");
  let sha;
  let version;
  // Every insider ships Windows; a Stable follows its insider, so a promoted Mac-only insider
  // stays a Mac-only Stable.
  let windows = true;
  let preview = false;
  let ordinary = false;
  if (home && event !== "workflow_run") throw Error("A cloud Home requires a main CI run");
  if (event === "workflow_run") {
    channel = "beta";
    if (!exactSha.test(sourceSha))
      throw Error("Expected the exact SHA of the CI run that succeeded");
    if (home) {
      // A request may displace a waiting completion. Even a later red completion wakes
      // the queue to pick up the newest green push left behind it.
      sha = prepare ? sourceSha : newestGreen(undefined, toolingSha, github);
      if (!sha) return { superseded: true, supersededBy: "no green main push" };
      if (!git("rev-list", "--first-parent", toolingSha).split("\n").includes(sha))
        throw Error("Home source must be on first-parent main");
      if (!live || !sameAccountWire(root, live, sha)) {
        // Only a published, immutable Insider proves the ordinary rollout has finished.
        // It may be older than the latest green push when desktop batched several merges.
        const tag = newestInsiderTag(git);
        const version = tag && insiderPattern.exec(tag)[1];
        if (!tag || homeCovered(version, github))
          return { superseded: true, supersededBy: "waiting for desktop Account" };
        const release = findRelease(tag);
        sha = git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`);
        if (
          !release?.immutable ||
          release.draft !== false ||
          release.prerelease !== true ||
          release.target_commitish !== sha ||
          !git("rev-list", "--first-parent", toolingSha).split("\n").includes(sha) ||
          deriveReleaseVersion({ repositoryRoot: root, revision: sha }) !== version
        )
          throw Error("Expected an immutable Insider for this Home");
        const list = manifest(tag);
        sameManifest(list, { sha, tag, channel, version });
        if (list.launchCheck !== "passed") throw Error("Expected a launch-checked Insider");
        if (!ordinaryAccountReady(root, toolingSha, live, sha))
          return { superseded: true, supersededBy: "waiting for the serving Account" };
        ordinary = true;
      }
      // No Home should be built with tooling from before the split, whichever way chose it.
      if (!git("ls-tree", "--name-only", sha, "--", ".github/workflows/home-release.yml"))
        return {
          superseded: true,
          supersededBy: "waiting for the first desktop with Home trials",
        };
    } else sha = newestGreen(sourceSha, toolingSha, github);
    version = deriveReleaseVersion({ repositoryRoot: root, revision: sha });
  } else if (channel === "insider") {
    channel = "beta";
    sha = toolingSha;
    version = deriveReleaseVersion({ repositoryRoot: root, revision: sha });
  } else if (channel === "preview") {
    if (publish) throw Error("Preview dispatches are draft-only and cannot set publish=true");
    if (insiderTag) throw Error("Preview dispatches do not accept insider_tag");
    channel = "beta";
    preview = true;
    sha = toolingSha;
    version = deriveReleaseVersion({ repositoryRoot: root, revision: sha });
  } else if (channel === "stable" && insiderPattern.test(insiderTag)) {
    const release = findRelease(insiderTag);
    if (
      !release ||
      release.draft !== false ||
      release.prerelease !== true ||
      release.immutable !== true
    )
      throw Error("Stable requires a published insider prerelease");
    const provenance = manifest(insiderTag);
    sha = provenance.sourceSha;
    if (
      !exactSha.test(sha) ||
      git("rev-parse", "--verify", `refs/tags/${insiderTag}^{commit}`) !== sha
    )
      throw Error("Immutable insider provenance differs from tag");
    version = deriveReleaseVersion({ repositoryRoot: root, revision: sha });
    if (insiderPattern.exec(insiderTag)[1] !== version || release.target_commitish !== sha)
      throw Error("Insider tag/source/version disagree");
    sameManifest(provenance, { sha, version, channel: "beta", tag: insiderTag });
    // A Stable ships exactly what its insider shipped and proved.
    windows = platformsOf(provenance).includes("win-x64");
  } else throw Error("Choose insider, preview, or stable with a published insider_tag");
  if (!exactSha.test(sha)) throw Error("Expected an exact source SHA");
  git("merge-base", "--is-ancestor", sha, "refs/remotes/origin/main");
  if (
    channel === "stable" &&
    !git("rev-list", "--first-parent", "refs/remotes/origin/main").split("\n").includes(sha)
  )
    throw Error("Insider must be on first-parent main");
  const tag = home
    ? `home-v${version}`
    : channel === "beta"
      ? `v${version}-insider`
      : `desktop-v${version}`;
  if (!preview && git("tag", "--list", tag) && git("rev-parse", `${tag}^{commit}`) !== sha)
    throw Error("Existing tag points to another source");
  if (!windows) requireWindowsKept(channel, github);
  const source = {
    sha,
    tooling_sha: toolingSha,
    version,
    channel,
    tag,
    windows: String(windows),
    ...(home ? { home: "true" } : {}),
    ...(ordinary ? { ordinary: "true" } : {}),
    ...(preview ? { preview: "true" } : {}),
  };
  // The requested event starts only a build. The builder requires the exact green SHA.
  if (home) return homePlan(source, github);
  return qualify(source, github, event);
}
/**
 * Once a channel has published Windows, its Windows updaters follow it: a newer release
 * without Windows would strand them. The publisher checks this again before publishing.
 */
function requireWindowsKept(channel, { publishedVersions, manifest }) {
  const [pattern, glob, prefix, suffix] =
    channel === "beta"
      ? [insiderPattern, "refs/tags/v*-insider", "v", "-insider"]
      : [stablePattern, "refs/tags/desktop-v*", "desktop-v", ""];
  const newest = publishedVersions(pattern, glob).reduce(
    (best, version) => (best === undefined || isNewer(version, best) ? version : best),
    undefined,
  );
  if (newest === undefined) return;
  const tag = `${prefix}${newest}${suffix}`;
  if (platformsOf(manifest(tag)).includes("win-x64"))
    throw Error(`${tag} already ships Windows x64; this ${channel} release would drop it`);
}
function qualify(source, github, event) {
  const skipped = requireSourceChecks(source, github);
  if (skipped) return skipped;
  return (event === "workflow_run" ? coveredElsewhere(source, github) : undefined) ?? source;
}
function newestInsiderTag(git) {
  return git("tag", "--list", "v*-insider", "--sort=-version:refname")
    .split("\n")
    .find((tag) => insiderPattern.test(tag));
}
function homeVersions(git) {
  return git("tag", "--list", "home-v*")
    .split("\n")
    .flatMap((tag) => /^home-v(\d+\.\d+\.\d+)$/u.exec(tag)?.[1] ?? []);
}
function homeCovered(version, { git }) {
  return homeVersions(git).some((published) => !isNewer(version, published));
}
function homePlan(source, github) {
  // A draft has no tag. A retry rebuilds it, but never replaces a published Home.
  if (homeCovered(source.version, github))
    return { ...source, superseded: true, supersededBy: source.tag };
  const newest = newestOf(homeVersions(github.git));
  if (newest !== undefined && holdsEverything(`home-v${newest}`, source.sha, github))
    return { ...source, superseded: true, supersededBy: `home-v${newest}` };
  // Older apps see just ten Atom entries. Reserve a slot for the Beta and one
  // for another release. A same-number Home may have appeared after its Beta.
  const beta = insiderPattern.exec(newestInsiderTag(github.git))?.[1];
  if (
    beta &&
    isNewer(source.version, beta) &&
    homeVersions(github.git).filter((version) => !isNewer(beta, version)).length >= 8
  )
    return { ...source, superseded: true, supersededBy: "waiting for the next Beta" };
  return source;
}
export async function waitForHomeChecks(sha, run = execute, root = process.cwd(), sleep = delay) {
  if (!exactSha.test(sha)) throw Error("Expected an exact Home SHA");
  const github = client(root, run);
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      return !requireSourceChecks({ sha, channel: "beta", home: "true" }, github);
    } catch (error) {
      if (!(error instanceof SourceChecksPending)) throw error;
      await sleep(30_000);
    }
  }
  throw Error("Main CI did not qualify this Home in time");
}
/**
 * Automatic releases run one at a time, and GitHub keeps only the newest of the runs waiting
 * behind the running one. That survivor was started by whichever CI completion arrived last,
 * not necessarily by the newest commit's, so it releases the newest first-parent main commit
 * whose CI is green, between the commit that started it and main when it started. Main then
 * already held every commit whose CI completion it replaced, and the draft and publish tooling
 * comes from that main commit, so it is never older than the source.
 */
function newestGreen(sourceSha, mainSha, { git, newest }) {
  const main = git("rev-list", "--first-parent", "refs/remotes/origin/main").split("\n");
  const start = main.indexOf(mainSha);
  if (start < 0) throw Error("Release tooling must be on first-parent main");
  const index = sourceSha ? main.indexOf(sourceSha, start) : main.length - 1;
  if (index < 0) throw Error("Release source must be on first-parent main");
  const newestRun = new Map();
  for (const item of newest(
    "actions/workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=100",
    "workflow_runs",
  ))
    if (
      item.head_branch === "main" &&
      item.event === "push" &&
      exactSha.test(item.head_sha) &&
      !(newestRun.get(item.head_sha)?.run_number > item.run_number)
    )
      newestRun.set(item.head_sha, item);
  // requireSourceChecks then verifies the chosen commit's newest CI run and Check in full.
  return (
    main.slice(start, index).find((sha) => newestRun.get(sha)?.conclusion === "success") ??
    sourceSha
  );
}
/** A commit whose releasable files a published insider already holds does not release again. */
function coveredElsewhere(source, { git, publishedVersions }) {
  const latest = newestOf(publishedVersions(insiderPattern, "refs/tags/v*-insider"));
  if (latest === undefined) return undefined;
  const tag = `v${latest}-insider`;
  // The remote listed a tag that may have been published after this run fetched its tags.
  git("fetch", "--no-tags", "origin", `refs/tags/${tag}:refs/tags/${tag}`);
  return holdsEverything(tag, source.sha, { git })
    ? { ...source, superseded: true, supersededBy: tag }
    : undefined;
}
/** Whether a published release already holds every releasable file of this commit. */
function holdsEverything(tag, sha, { git }) {
  const released = git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`);
  return (
    git("merge-base", released, sha) === sha ||
    // A moved file counts at its old place as well.
    git("diff", "--name-only", "--no-renames", released, sha)
      .split("\n")
      .filter(Boolean)
      .every((file) => unreleasedPaths.some((pattern) => path.matchesGlob(file, pattern)))
  );
}

class SourceChecksPending extends Error {
  constructor(source) {
    super("Waiting for main CI to complete for the exact release source");
    this.source = source;
  }
}
function requireSourceChecks(source, { git, pages, newest }) {
  // A PR run is not main qualification, and an older success cannot hide a newer failure.
  const sha = source.sha;
  const runs = pages(
    `actions/workflows/ci.yml/runs?head_sha=${sha}&branch=main&event=push&per_page=100`,
    "workflow_runs",
  )
    .filter((item) => item.head_sha === sha && item.head_branch === "main" && item.event === "push")
    .sort((a, b) => b.run_number - a.run_number);
  const latest = runs[0];
  if (!latest || latest.status !== "completed") throw new SourceChecksPending(source);
  if (source.home === "true" && ["failure", "cancelled"].includes(latest.conclusion))
    return { ...source, superseded: true, supersededBy: latest.conclusion };
  if (latest.conclusion === "cancelled" && Number.isSafeInteger(latest.id)) {
    // Only a later main push can retire a cancelled source (including legacy coalesced runs);
    // cancellation alone must never qualify or silently discard a release.
    git("fetch", "origin", "main", "--no-tags");
    const main = git("rev-list", "refs/remotes/origin/main").split("\n");
    if (main[0] !== sha && main.includes(sha)) {
      const newer = newest(
        "actions/workflows/ci.yml/runs?branch=main&event=push&per_page=100",
        "workflow_runs",
      )
        .filter(
          (item) =>
            item.head_branch === "main" &&
            item.event === "push" &&
            item.run_number > latest.run_number &&
            item.head_sha !== sha &&
            exactSha.test(item.head_sha),
        )
        .sort((a, b) => b.run_number - a.run_number)[0];
      if (newer) return { ...source, superseded: true, supersededBy: newer.head_sha };
    }
  }
  if (latest.conclusion !== "success" || !Number.isSafeInteger(latest.id))
    throw Error("The newest main CI run for this source must succeed");
  if (
    !pages(`actions/runs/${latest.id}/jobs?filter=latest&per_page=100`, "jobs").some(
      (job) => job.name === "Check" && job.status === "completed" && job.conclusion === "success",
    )
  )
    throw Error("Check must succeed for the exact release source");
  if (source.channel === "stable") requireFullChecks(source, { git, pages, newest });
}
function requireFullChecks(source, { git, pages, newest }) {
  // Full runs cover native tasks that push CI may select out.
  const latest = ["schedule", "workflow_dispatch"]
    .flatMap((event) =>
      newest(
        `actions/workflows/ci.yml/runs?branch=main&status=completed&event=${event}&per_page=1`,
        "workflow_runs",
      ),
    )
    .filter(
      (item) =>
        item.head_branch === "main" &&
        item.status === "completed" &&
        ["schedule", "workflow_dispatch"].includes(item.event),
    )
    .sort((a, b) => b.run_number - a.run_number)[0];
  const refuse = () => {
    throw Error(
      `stable needs a green full CI run that includes ${source.sha}; dispatch a full CI run on main (gh workflow run ci.yml --ref main) or wait for the scheduled run`,
    );
  };
  if (!latest || !Number.isSafeInteger(latest.id)) refuse();
  // Push qualification may have waited while main and its full CI advanced.
  // Refresh ancestry without resolving or changing the selected release source.
  git("fetch", "origin", "main", "--no-tags");
  const main = git("rev-list", "--first-parent", "refs/remotes/origin/main").split("\n");
  const sourceIndex = main.indexOf(source.sha);
  const fullIndex = main.indexOf(latest.head_sha);
  if (sourceIndex < 0 || fullIndex < 0 || fullIndex > sourceIndex) refuse();
  // A green run qualifies whole. Otherwise only jobs for what a release ships gate it
  // (ci-release-gate.mjs): each must have run and passed, and Check must have verified them.
  const jobs = pages(`actions/runs/${latest.id}/jobs?filter=latest&per_page=100`, "jobs");
  const green = (item) => item.status === "completed" && item.conclusion === "success";
  const check = jobs.find((job) => job.name === "Check");
  if (latest.conclusion === "success" && check && green(check)) return;
  if (!check?.steps?.some((step) => step.name === releaseGateStep && green(step))) refuse();
  for (const lane of Object.keys(releaseGating)) {
    const laneJobs = jobs.filter((job) => job.name.replace(/ \(.*\)$/u, "") === lane);
    if (!laneJobs.length || !laneJobs.every(green)) refuse();
  }
}
/** A dispatch may start alongside main CI. Keep the selected SHA fixed while it qualifies. */
export async function qualifiedPreflight(
  options,
  run = execute,
  { sleep = delay, now = Date.now, timeoutMs = 60 * 60_000 } = {},
) {
  let source;
  try {
    return preflight(options, run);
  } catch (error) {
    if (!(error instanceof SourceChecksPending)) throw error;
    source = error.source;
  }
  const deadline = now() + timeoutMs;
  const github = client(options.root ?? process.cwd(), run);
  while (now() < deadline) {
    await sleep(Math.min(15_000, deadline - now()));
    try {
      return qualify(source, github, options.event);
    } catch (error) {
      if (!(error instanceof SourceChecksPending)) throw error;
    }
  }
  throw Error("Main CI did not qualify the selected source within its release wait budget");
}
export function discover(source, run = execute, root = process.cwd()) {
  if (!["true", "false"].includes(source.windows))
    throw Error("Discovery needs preflight's windows output");
  if (source.preview === "true") return { skip: false, reuse: false };
  const { findRelease, publishedVersions, manifest } = client(root, run);
  const platforms = source.windows === "true" ? COMBINED_PLATFORMS : LEGACY_PLATFORMS;
  const existing = findRelease(source.tag);
  if (source.channel === "beta" && existing?.draft === false) {
    if (existing.prerelease !== true || existing.target_commitish !== source.sha)
      throw Error("Published insider version disagrees with source");
    sameManifest(manifest(source.tag), source);
    return { skip: true, reuse: false };
  }
  // An insider's own published tag was skipped above; a Stable is never republished.
  if (
    source.channel === "beta"
      ? publishedVersions(insiderPattern, "refs/tags/v*-insider").some((version) =>
          isNewer(version, source.version),
        )
      : publishedVersions(stablePattern, "refs/tags/desktop-v*").some(
          (version) => !isNewer(source.version, version),
        )
  )
    throw Error(
      source.channel === "beta"
        ? "Never backfill an older insider release"
        : "Stable version must be newer than published Stable",
    );
  if (!existing) return { skip: false, reuse: false };
  if (existing.draft !== true || existing.target_commitish !== source.sha)
    throw Error("Existing release is published or targets another source");
  const checkedManifest = manifest(source.tag);
  sameManifest(checkedManifest, source);
  if (checkedManifest.launchCheck !== "passed")
    throw Error("Draft lacks passed launch-check evidence");
  // A draft built for other platforms is never published in this release's place.
  if (!samePlatforms(platformsOf(checkedManifest), platforms))
    throw Error(
      `Existing draft ships ${JSON.stringify(platformsOf(checkedManifest))}, not ${JSON.stringify(platforms)}; delete it to rebuild`,
    );
  return { skip: false, reuse: true };
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: node .github/scripts/release-plan.mjs <preflight, wait-home or discover>\nResolves and validates a release source from the workflow environment and writes GitHub Actions outputs.",
    );
    process.exit(0);
  }
  try {
    if (process.argv[2] === "wait-home") {
      const ready = await waitForHomeChecks(process.env.SOURCE_SHA);
      if (!ready) console.log("::notice::Skipping Home because main CI failed or was cancelled.");
      appendFileSync(process.env.GITHUB_OUTPUT, `ready=${ready}\n`);
      process.exit(0);
    }
    const result =
      process.argv[2] === "preflight"
        ? await qualifiedPreflight({
            channel: process.env.CHANNEL,
            home: process.env.HOME_RELEASE === "true",
            live: process.env.HOME_RELEASE === "true" ? await servingSource() : undefined,
            prepare: process.env.PREPARE_HOME === "true",
            event: process.env.EVENT,
            insiderTag: process.env.INSIDER_TAG,
            sourceSha: process.env.SOURCE_SHA,
            mainSha: process.env.MAIN_SHA,
            publish: process.env.PUBLISH === "true",
          })
        : process.argv[2] === "discover"
          ? discover({
              sha: process.env.SHA,
              version: process.env.VERSION,
              channel: process.env.CHANNEL,
              tag: process.env.TAG,
              windows: process.env.WINDOWS,
              preview: process.env.PREVIEW,
            })
          : (() => {
              throw Error("Expected preflight, wait-home or discover");
            })();
    // Catch a blocked promotion before building. The publisher checks the manifest SHA
    // again before making a draft public, including reused drafts.
    if (process.argv[2] === "preflight" && !result.superseded && process.env.PUBLISH === "true")
      checkCandidate(
        result.home === "true" ? "cloud-home" : `desktop-${result.channel}`,
        result.sha,
      );
    if (result.superseded)
      console.log(`::notice::Skipping ${result.sha ?? "Home release"} (${result.supersededBy})`);
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      Object.entries(result)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
