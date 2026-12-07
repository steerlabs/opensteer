import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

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
 * The personal minimum may not exclude the latest published Stable desktop: its
 * Macs must keep working as apps update. The following cutovers were decided outright and
 * are the only exceptions: scoped personal sync (65), removing the team server
 * (66), whose wire left every team declaration at once, and running tasks on
 * every computer (67), removing Chrome tab sharing (68), and one switch per device with its
 * capabilities as a list (69).
 */
export function checkStableApi(root = process.cwd()) {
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
  const current = readFileSync(path.join(root, authority), "utf8");
  // A Stable from before the personal window serves one exact version; there is no floor to keep.
  const personal =
    version(published, "minimumHostApiVersion", { optional: true }) === null
      ? null
      : {
          published: version(published, "hostApiVersion"),
          minimum: version(current, "minimumHostApiVersion"),
        };
  const scopedPersonalCutover =
    personal?.minimum === 65 &&
    version(current, "hostApiVersion") === 65 &&
    personal.published < 64;
  const teamRemovalCutover = personal?.minimum === 66 && version(current, "hostApiVersion") === 66;
  const everyComputerCutover =
    personal?.minimum === 67 && version(current, "hostApiVersion") === 67;
  const removeChromeTabs = personal?.minimum === 68 && version(current, "hostApiVersion") === 68;
  const deviceCapabilityList =
    personal?.minimum === 69 && version(current, "hostApiVersion") === 69;
  if (
    personal &&
    personal.minimum > personal.published &&
    !scopedPersonalCutover &&
    !teamRemovalCutover &&
    !everyComputerCutover &&
    !removeChromeTabs &&
    !deviceCapabilityList
  )
    throw new Error(
      `minimumHostApiVersion ${personal.minimum} excludes ${tag} (hostApiVersion ${personal.published}). Keep Stable Macs reachable.`,
    );
  return { tag, personal };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: node .github/scripts/ci-stable-api.mjs\nChecks that stable Home API operations stay compatible with released clients.",
    );
    process.exit(0);
  }
  const { tag, personal } = checkStableApi();
  console.log(
    personal
      ? personal.minimum > personal.published
        ? `Personal API ${personal.minimum} cuts over from ${tag} (personal API ${personal.published})`
        : `Personal API minimum ${personal.minimum} admits ${tag} (personal API ${personal.published})`
      : `${tag} predates the personal API window; no personal floor applies`,
  );
}
