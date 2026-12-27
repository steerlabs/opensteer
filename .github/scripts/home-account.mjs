import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import accountClients from "./home-account-clients.json" with { type: "json" };

// CI regenerates the protocol lock from Zod. Also compare the source of the
// transports, paths, refinements and signed documents that JSON Schema cannot see.
export const accountWire = [
  ...accountClients,
  ".github/scripts/home-account-clients.json",
  "packages/control-plane-protocol/wire.lock.json",
  "packages/control-plane-protocol/wire.served",
  "packages/control-plane-protocol/src",
  "packages/deployment-authority/src",
  "packages/protocol/src/problems.ts",
  "deploy/home/machine-status.sh",
  "deploy/home/update.sh",
  "deploy/home/update-trial.sh",
  "deploy/home/install.sh",
  "deploy/home/managed-boot.sh",
  "deploy/home/managed-adopt.py",
  "deploy/home/backup.sh",
  ".github/scripts/home-images.sh",
  "apps/control-plane/src/cloud-computers/home-release-follower.ts",
];

export function sameAccountWire(root, live, source) {
  if (live === source && /^[0-9a-f]{40}$/u.test(live)) return true;
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  if (
    !/^[0-9a-f]{40}$/u.test(live) ||
    !git("rev-list", "--first-parent", source).split("\n").includes(live)
  )
    return false;
  if (git("diff", "--name-only", "--no-renames", live, source, "--", ...accountWire)) return false;
  // The same shell library also does local snapshots, starts Docker and configures
  // the gateway. Only these complete functions talk to Account or read its answers.
  const common = (ref) => {
    if (!git("ls-tree", "--name-only", ref, "--", "deploy/home/common.sh")) return;
    const script = git("show", ref + ":deploy/home/common.sh");
    const calls = script.match(
      /^(?:ask_account|managed_release|account_portal|account_app_host_suffix|follow_account_portal|follow_account_app_host_suffix)\(\) \{[^]*?^\}$/gmu,
    );
    if (calls?.length !== 6) return;
    // Include callers elsewhere in the script, including a newly added route.
    const routes = script
      .split("\n")
      .filter((line) => /\bask_account\b|\/v1\/cloud-computers\//u.test(line));
    return [...calls, ...routes].join("\n");
  };
  const before = common(live);
  return !!before && before === common(source);
}

// Sample separate, uncached connections over the Account's readiness interval.
// Any disagreement during a rollout leaves publication to the ordinary release.
export async function servingSource(request = fetch, sleep = delay) {
  let live;
  for (let i = 0; i < 10; i++) {
    if (i) await sleep(1200);
    const response = await request("https://accounts.opensteer.com/healthz", {
      redirect: "error",
      cache: "no-store",
      headers: { connection: "close" },
      signal: AbortSignal.timeout(5000),
    }).catch(() => undefined);
    await response?.body?.cancel();
    const source = response?.headers.get("opensteer-source-revision");
    if (!response?.ok || !source || !/^[a-f0-9]{40}$/u.test(source) || (live && live !== source))
      return;
    live = source;
  }
  return live;
}

// An immutable Insider proves the desktop rollout completed. A positive report
// of an older or foreign Account overrides that evidence even on this path.
export function ordinaryAccountReady(root, main, live, source) {
  if (!live) return true;
  const history = execFileSync("git", ["rev-list", "--first-parent", main], {
    cwd: root,
    encoding: "utf8",
  }).split("\n");
  return history.includes(live) && history.indexOf(live) <= history.indexOf(source);
}

// Sample again immediately before exposing a release. A rollback during the
// build leaves only a private draft, which the ordinary release can complete.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: node .github/scripts/home-account.mjs\nFails unless the serving Account can work with the Home built from SHA.",
    );
    process.exit(0);
  }
  const live = await servingSource();
  const ready =
    process.env.ORDINARY === "true"
      ? ordinaryAccountReady(process.cwd(), "refs/remotes/origin/main", live, process.env.SHA)
      : live && sameAccountWire(process.cwd(), live, process.env.SHA);
  if (!ready)
    throw Error("Account changed or cannot confirm this Home. Wait for the ordinary release.");
}
