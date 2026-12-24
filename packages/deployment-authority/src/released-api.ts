import type { ServedApiVersions } from "./authority.js";

// Release policy only. Both desktop and mobile planners skip changes to this file.
// A newer store listing does not retire older supported copies. See docs/releases.md.
export const oldestSupportedHostApiVersion = 81;

/**
 * Retired on purpose. A published copy that stops at one of these can't open a Home of this tree:
 * both sides say Update Opensteer. The audit names such a copy instead of failing on it.
 * 80: one plugin system (docs/plugins-and-custom-ui.md) replaced what came with a device.
 */
export const retiredHostApiVersions: readonly number[] = [80];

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
