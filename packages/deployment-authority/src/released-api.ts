import type { ServedApiVersions } from "./authority.js";

export interface ReleasedApi extends ServedApiVersions {
  readonly release: string;
}

/**
 * Update only when people can get the release on that surface (published or approved).
 * A draft, uploaded binary or pending review does not replace a live release.
 * CI checks the Stable desktop entry against the latest published desktop-v* tag
 * (.github/scripts/ci-stable-api.mjs).
 * No Google Play release was found for com.opensteer.mobile on 2026-12-14.
 */
export const releasedApis: readonly ReleasedApi[] = [
  { release: "Stable desktop (desktop-v0.1.808)", minimum: 67, current: 67 },
  { release: "Beta desktop (v0.1.914-insider)", minimum: 80, current: 80 },
  // Apple lists 0.1.803 (source v0.1.803-insider). Stable 0.1.910 is still in review.
  { release: "iPhone App Store 0.1.803", minimum: 67, current: 67 },
  // The beta build and the published update share the 0.1.914 fingerprint.
  { release: "iPhone TestFlight (mobile-ios-update/beta/0.1.914)", minimum: 80, current: 80 },
];

/**
 * Already excluded at floor 80. Remove the desktop entry when Stable 0.1.910 is published
 * and the iPhone entry when its replacement reaches the App Store. Never add an entry.
 */
export const existingApiGaps = [
  "Stable desktop (desktop-v0.1.808)",
  "iPhone App Store 0.1.803",
] as const;
