import { spawnSync } from "node:child_process";

/**
 * A released plugin app answers any Opensteer from `minimum` on, and every release stays signed as
 * Opensteer for good. So `minimum` has to be one that has shipped, and one whose packaged app takes
 * no source-build setting.
 */
export function requireSafeCaller(repository: string, minimum: string): void {
  // A release makes its Insider's tag as it is published; Stable is always one of those.
  const release = `refs/tags/v${minimum}-insider`;
  const git = (...arguments_: string[]) =>
    spawnSync("git", ["-C", repository, ...arguments_], { stdio: "ignore" }).status === 0;
  const how = "docs/releases.md says how it is set.";
  if (!/^\d+\.\d+\.\d+$/u.test(minimum) || !git("rev-parse", "--verify", `${release}^{commit}`))
    throw new Error(
      `minimumDesktopVersion is ${minimum}, which is not a released Opensteer. ${how}`,
    );
  if (!git("grep", "-q", "sourceBuildOverrides", release, "--", "apps/desktop/src/config.ts"))
    throw new Error(
      `minimumDesktopVersion is ${minimum}, which still takes source-build settings. ${how}`,
    );
}
