import type { ServedApiVersions } from "./authority.js";

// Release policy only. Both desktop and mobile planners skip changes to this file.
// A newer store listing does not retire older supported copies. See docs/releases.md.
export const oldestSupportedHostApiVersion = 80;

export function assertSupportsOldestApi(
  name: string,
  { minimum, current }: ServedApiVersions,
): void {
  if (
    !Number.isSafeInteger(minimum) ||
    !Number.isSafeInteger(current) ||
    minimum < 1 ||
    current < minimum
  )
    throw new Error(`Invalid API window for ${name}`);
  if (minimum > oldestSupportedHostApiVersion || current < oldestSupportedHostApiVersion)
    throw new Error(
      `${name} (API ${minimum}–${current}) excludes supported devices on API ${oldestSupportedHostApiVersion}. Keep the old format and gate new features on capabilities.`,
    );
}
