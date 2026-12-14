import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { releasedApis } from "../../packages/deployment-authority/src/released-api.ts";

const authority = "packages/deployment-authority/src/authority.ts";
const stable = /^desktop-v(\d+)\.(\d+)\.(\d+)$/u;
function version(source, name, { optional = false } = {}) {
  const match = new RegExp(`^export const ${name} = ([1-9][0-9]*);$`, "m").exec(source);
  if (!match && optional && !source.includes(`export const ${name} `)) return null;
  const value = Number(match?.[1]);
  if (!Number.isSafeInteger(value)) throw new Error(`Cannot read ${name} from ${authority}`);
  return value;
}

/**
 * released-api.ts lists what every live release speaks, and the Host API tests keep this
 * tree's window around that list. This check keeps the list's Stable desktop entry true:
 * it must name the latest published desktop-v* tag and the API window that tag serves.
 */
export function checkStableApi(root = process.cwd(), releases = releasedApis) {
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
  // Release publication creates desktop-v* tags; drafts have no tag (release-plan.mjs).
  const tags = git("tag", "--list", "desktop-v*")
    .split("\n")
    .filter((tag) => stable.test(tag));
  tags.sort((a, b) => {
    const left = stable.exec(a).slice(1).map(BigInt);
    const right = stable.exec(b).slice(1).map(BigInt);
    const difference =
      left.map((part, index) => part - right[index]).find((part) => part !== 0n) ?? 0n;
    return difference > 0n ? -1 : difference < 0n ? 1 : 0;
  });
  const tag = tags[0];
  if (!tag)
    throw new Error("No published Stable desktop-v* tag; fetch tags before checking API floors");
  const published = git("show", `refs/tags/${tag}:${authority}`);
  const current = version(published, "hostApiVersion");
  // A Stable from before the personal window serves one exact version.
  const minimum = version(published, "minimumHostApiVersion", { optional: true }) ?? current;
  const expected = { release: `Stable desktop (${tag})`, minimum, current };
  const recorded = releases.filter(({ release }) => release.startsWith("Stable desktop "));
  const [entry] = recorded;
  if (
    recorded.length !== 1 ||
    entry.release !== expected.release ||
    entry.minimum !== minimum ||
    entry.current !== current
  )
    throw new Error(
      `${tag} is the live Stable desktop and serves API ${minimum}–${current}. Record it in packages/deployment-authority/src/released-api.ts as ${JSON.stringify(expected)} (found ${JSON.stringify(recorded)}).`,
    );
  return expected;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: node .github/scripts/ci-stable-api.mjs\nChecks that released-api.ts records the latest published Stable desktop.",
    );
    process.exit(0);
  }
  const { release, minimum, current } = checkStableApi();
  console.log(`released-api.ts records ${release} at API ${minimum}–${current}`);
}
