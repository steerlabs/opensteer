/** The inclusive API window an app or Home understands. */
export interface ServedApiVersions {
  readonly minimum: number;
  readonly current: number;
}

/** Whether this tree can speak to the Host that served a descriptor. */
export type HostApiCompatibility = "client-too-old" | "compatible" | "host-too-old";

export function windowCompatibility(
  home: ServedApiVersions,
  app: ServedApiVersions,
): HostApiCompatibility {
  if (home.current < app.minimum) return "host-too-old";
  if (home.minimum > app.current) return "client-too-old";
  return "compatible";
}

export const releaseSurfaces = {
  "desktop-stable": "home+app",
  "desktop-beta": "home+app",
  "ios-app-store": "app",
  "ios-testflight": "app",
} as const;
export type ReleaseSurface = keyof typeof releaseSurfaces;

export interface ReleasedApi extends ServedApiVersions {
  readonly surface: ReleaseSurface;
  readonly version: string;
}

/**
 * Only replace a record once people can get the release. A draft, an upload or approval
 * pending manual release does not count. CI checks published tags and Apple's listing.
 */
export const releasedApis: readonly ReleasedApi[] = [
  { surface: "desktop-stable", version: "0.1.808", minimum: 67, current: 67 },
  { surface: "desktop-beta", version: "0.1.915", minimum: 80, current: 80 },
  { surface: "ios-app-store", version: "0.1.803", minimum: 67, current: 67 },
  { surface: "ios-testflight", version: "0.1.915", minimum: 80, current: 80 },
];

// App -> Home. Remove each pair as soon as it overlaps. Never add one.
export const existingApiGaps: readonly string[] = [
  "desktop-beta -> desktop-stable",
  "desktop-stable -> desktop-beta",
  "ios-app-store -> desktop-beta",
  "ios-testflight -> desktop-stable",
];

/** A desktop release replaces both its app and its Home in the same comparison. */
export function releasedApiGaps(
  releases: readonly ReleasedApi[],
  candidate?: ServedApiVersions & { readonly surface: ReleaseSurface },
): string[] {
  const surfaces = Object.keys(releaseSurfaces) as ReleaseSurface[];
  if (
    releases.length !== surfaces.length ||
    surfaces.some((surface) => !releases.some((r) => r.surface === surface))
  )
    throw new Error("Expected exactly one live release per surface");
  if (candidate && !surfaces.includes(candidate.surface))
    throw new Error("Unknown release surface");
  const live = releases.map((r) => (candidate?.surface === r.surface ? candidate : r));
  for (const { minimum, current, surface } of live)
    if (
      !Number.isSafeInteger(minimum) ||
      !Number.isSafeInteger(current) ||
      minimum < 1 ||
      current < minimum
    )
      throw new Error(`Invalid API window for ${surface}`);
  const gaps: string[] = [];
  for (const home of live) {
    if (releaseSurfaces[home.surface] !== "home+app") continue;
    for (const app of live)
      if (windowCompatibility(home, app) !== "compatible")
        gaps.push(`${app.surface} -> ${home.surface}`);
  }
  return gaps.sort();
}
