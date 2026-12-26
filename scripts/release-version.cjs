const { execFileSync } = require("node:child_process");
const { lstatSync, readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");

function sourceGit(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function numericVersion(value) {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.test(value)
  )
    throw Error("Release base must be a numeric X.Y.Z version");
  const parts = value.split(".").map(Number);
  if (!parts.every(Number.isSafeInteger)) throw Error("Release version exceeds safe integer range");
  return parts;
}
function committedManifest(root, sha) {
  return JSON.parse(sourceGit(root, "show", `${sha}:package.json`));
}
/** A base reset must exceed the preceding derived version, not merely its base. */
function deriveVersion(root, sha) {
  if (!/^[a-f0-9]{40}$/u.test(sha)) throw Error("An exact source SHA is required");
  if (sourceGit(root, "rev-parse", "--is-shallow-repository") !== "false")
    throw Error("Release history must not be shallow");
  // Count every commit, but only start a git show when the root manifest changed.
  // Keep the unfiltered walk below so a merge that left it untouched still fails.
  const edits = new Set(
    sourceGit(
      root,
      "--no-literal-pathspecs",
      "rev-list",
      "--first-parent",
      sha,
      "--",
      ":/package.json",
    ).split("\n"),
  );
  let base;
  let derived;
  for (const line of sourceGit(
    root,
    "rev-list",
    "--first-parent",
    "--reverse",
    "--parents",
    sha,
  ).split("\n")) {
    const [commit, ...parents] = line.split(" ");
    if (parents.length > 1) throw Error("Release history must be linear");
    const current = !derived || edits.has(commit) ? committedManifest(root, commit).version : base;
    if (current !== base) {
      const next = numericVersion(current);
      if (derived) {
        const difference =
          next.map((value, index) => value - derived[index]).find((value) => value !== 0) ?? 0;
        if (difference <= 0) throw Error("Release base must exceed the previous derived version");
      }
      base = current;
      derived = next;
    } else {
      // Installed Agent Phone clients reserve three decimal digits each for minor and patch.
      derived[2]++;
      for (let i = 2; i > 0 && derived[i] === 1_000; i--) {
        derived[i] = 0;
        derived[i - 1]++;
      }
      if (!derived.every(Number.isSafeInteger))
        throw Error("Release version exceeds safe integer range");
    }
  }
  if (!derived) throw Error("Missing release history");
  return derived.join(".");
}
function stampedManifest(root, sha, version = deriveVersion(root, sha)) {
  const base = committedManifest(root, sha);
  return JSON.stringify({ ...base, version }, null, 2) + "\n";
}
/** Preserve clean-source verification, with one byte-exact generated manifest exception. */
function verifyReleaseWorkspace(root, sha) {
  checkWorkspace(root, sha);
}
// Only the stamper can supply bytes it already derived for this exact revision.
function checkWorkspace(root, sha, stamp) {
  const head = sourceGit(root, "rev-parse", "--verify", "HEAD^{commit}");
  if (head !== sha) throw Error(`Source ${sha} does not match checkout HEAD ${head}`);
  const status = sourceGit(root, "status", "--porcelain=v1", "--untracked-files=all");
  if (!status) return;
  const manifest = path.join(root, "package.json");
  if (
    status !== "M package.json" ||
    sourceGit(root, "diff", "--summary") ||
    !lstatSync(manifest).isFile() ||
    lstatSync(manifest).isSymbolicLink() ||
    readFileSync(manifest, "utf8") !== (stamp ?? stampedManifest(root, sha))
  )
    throw Error("A release requires a clean source checkout or exactly its derived version stamp");
}
function stampReleaseVersion(root, sha, expected) {
  const version = deriveVersion(root, sha);
  const stamp = stampedManifest(root, sha, version);
  checkWorkspace(root, sha, stamp);
  if (expected !== undefined && expected !== version)
    throw Error("Requested version differs from derived source version");
  writeFileSync(path.join(root, "package.json"), stamp);
  checkWorkspace(root, sha, stamp);
  return version;
}
function deriveReleaseVersion({ repositoryRoot, revision }) {
  return deriveVersion(path.resolve(repositoryRoot), revision);
}
module.exports = { deriveReleaseVersion, verifyReleaseWorkspace, stampReleaseVersion };
if (require.main === module) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: node scripts/release-version.cjs COMMIT_SHA\nDerives the release version from the given commit.",
    );
    process.exit(0);
  }
  try {
    if (process.argv.length !== 3)
      throw Error("Usage: node scripts/release-version.cjs <40-hex-sha>");
    process.stdout.write(
      deriveReleaseVersion({ repositoryRoot: process.cwd(), revision: process.argv[2] }) + "\n",
    );
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
    process.exitCode = 1;
  }
}
