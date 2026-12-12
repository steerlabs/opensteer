import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * What an interface build was made from, written at the root of the output of the repository's
 * own build (the web app's Vite build, the mobile app's export): the interface epoch and Host API
 * version of the source tree, and the upstream Opensteer revision that source is based on. The
 * Home serves a build only in its own interface epoch, and calls it behind when the revision is
 * not its own. The shape is `UiBuildStampSchema` in packages/protocol/src/ui-builds.ts.
 */
export const interfaceStampPath = "opensteer-interface.json";

/**
 * The Home's revision as the clone or its update fetched it: the customize guides set this ref,
 * and the source is based on where HEAD meets it.
 */
export const upstreamRef = "refs/opensteer/upstream";

export function interfaceStamp(root) {
  const authority = readFileSync(
    path.join(root, "packages/deployment-authority/src/authority.ts"),
    "utf8",
  );
  const constant = (name) => {
    const match = new RegExp(`^export const ${name} = (\\d+);$`, "mu").exec(authority);
    if (!match) throw new Error(`No ${name} in packages/deployment-authority/src/authority.ts`);
    return Number(match[1]);
  };
  const sourceRevision = upstreamRevision(root);
  let customRevision;
  try {
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    if (sourceRevision && git("status", "--porcelain") === "")
      customRevision = git("rev-parse", "HEAD");
  } catch {
    // A source archive has no recoverable Git revision.
  }
  return {
    ...(customRevision ? { customRevision } : {}),
    interfaceEpoch: constant("interfaceEpoch"),
    hostApiVersion: constant("hostApiVersion"),
    sourceRevision,
  };
}

/** Null when it cannot tell: no Git, no ref, or no history in common. */
function upstreamRevision(root) {
  try {
    const revision = execFileSync("git", ["merge-base", "HEAD", upstreamRef], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /^[0-9a-f]{40}$/u.test(revision) ? revision : null;
  } catch {
    return null;
  }
}

export function writeInterfaceStamp(root, directory) {
  writeFileSync(
    path.join(directory, interfaceStampPath),
    `${JSON.stringify(interfaceStamp(root))}\n`,
  );
}
