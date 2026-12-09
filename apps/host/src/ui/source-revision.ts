import { execFileSync } from "node:child_process";

declare const __OPENSTEER_HOST_SOURCE_REVISION__: string | null;

export function validSourceRevision(value: string | undefined): string | null {
  return value && /^[0-9a-f]{40}$/u.test(value) && value !== "0".repeat(40) ? value : null;
}

export function checkoutSourceRevision(directory: string): string | null {
  try {
    return validSourceRevision(
      execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: directory,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      }).trim(),
    );
  } catch {
    return null;
  }
}

export function hostSourceRevision(): string | null {
  return typeof __OPENSTEER_HOST_SOURCE_REVISION__ === "undefined"
    ? checkoutSourceRevision(import.meta.dirname)
    : __OPENSTEER_HOST_SOURCE_REVISION__;
}
