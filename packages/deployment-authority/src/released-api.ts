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
}

/**
 * The API window each surface's live release serves. Only the window is recorded, so a
 * release that keeps its window needs no edit here. CI reads each window from the newest
 * published tag; a draft, an upload or an approval pending manual release does not count.
 */
export const releasedApis: readonly ReleasedApi[] = [
  { surface: "desktop-stable", minimum: 67, current: 67 }, // desktop-v0.1.808
  { surface: "desktop-beta", minimum: 80, current: 80 },
  { surface: "ios-app-store", minimum: 67, current: 67 },
  { surface: "ios-testflight", minimum: 80, current: 80 },
];

/** The version Apple lists as live. Tags cannot say this: builds are tagged before review. */
export const appStoreVersion = "0.1.803";

/**
 * Releases that no build can bridge, so they must go live together. Each one's release
 * check counts the others as live. Approve the phone with manual release, publish the
 * desktop, then release the phone at once. Remove the entries once both are live.
 */
export const releasingTogether: readonly {
  readonly surface: ReleaseSurface;
  readonly sha: string;
}[] = [
  { surface: "desktop-stable", sha: "7b75f132d30782e2bff10e607680c3dd91a1b6eb" },
  { surface: "ios-app-store", sha: "b565b57cfe55f26954389b363bb98bd0a0b0fe2d" },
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
  candidates: readonly ReleasedApi[] = [],
): string[] {
  const surfaces = Object.keys(releaseSurfaces) as ReleaseSurface[];
  if (
    releases.length !== surfaces.length ||
    surfaces.some((surface) => !releases.some((r) => r.surface === surface))
  )
    throw new Error("Expected exactly one live release per surface");
  if (candidates.some((candidate) => !surfaces.includes(candidate.surface)))
    throw new Error("Unknown release surface");
  if (new Set(candidates.map((candidate) => candidate.surface)).size !== candidates.length)
    throw new Error("Expected one candidate per surface");
  const live = releases.map((r) => candidates.find((c) => c.surface === r.surface) ?? r);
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
