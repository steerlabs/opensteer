import { classifyClientFailure } from "../connections/operation-error.js";
import { homeFailureText } from "./failure-text.js";
import type { BrowserSignInProblem } from "@opensteer/protocol";
import { orderedBrowserProfiles } from "./browser-choice.js";
import { machineSelfRunnerId } from "./device-projection.js";
import {
  computerGlyph,
  deviceElsewhere,
  hostsDeployment,
  orderDevices,
  type ComputerGlyph,
  type DeviceElsewhere,
} from "../computers/computers.js";
import { browserSiteLabel } from "./browser-sign-in.js";
import { cloudBrowserMissingWords } from "../feedback/client-issue.js";
import {
  cloudWithoutBrowser,
  missingBrowser,
  hostedMissingWords,
  hostedPlaces,
} from "./browser-controller.js";
import type { BrowserProfileSummary, HostSnapshot } from "./client.js";

import { placeList, type PlaceListSource } from "./places.js";
import { browserIdentity, type PlaceBrowserIdentity } from "./start-page-model.js";

/** The account that owns the cloud browsers, never a local placeholder or a site sign-in. */
export function browserProfileAccount(
  snapshot: Pick<HostSnapshot, "browserPlacements" | "ownerProfile">,
) {
  return snapshot.ownerProfile?.accountBacked && snapshot.browserPlacements.some((p) => p.hosted)
    ? (snapshot.ownerProfile.email ?? null)
    : null;
}

/** Name a shared computer once. Keep offline warnings and mixed destinations on their rows. */
export function commonProfileDevice(rows: readonly { readonly device: DeviceElsewhere | null }[]) {
  const first = rows[0]?.device;
  return rows.length > 1 && first?.online && rows.every((row) => row.device?.id === first.id)
    ? first
    : null;
}

/** One profile as Settings lists it: who may browse as it, and what deleting it closes. */
export interface BrowserProfileSettingsRow {
  readonly signInCopy?: import("@opensteer/protocol/browser-sources").SignInCopyStatus | undefined;
  readonly profile: BrowserProfileSummary;
  /** The main cloud browser can be renamed but never deleted. */
  readonly main: boolean;
  readonly identity: PlaceBrowserIdentity;
  /** Its tabs, waiting ones included: deleting the profile closes them. */
  readonly tabs: number;
  /** The assigned computer, including this one for a person’s profile. */
  readonly device: DeviceElsewhere | null;
  /** Why its cloud browser cannot open, while it cannot. */
  readonly missing: string | null;
  /** An old profile with no device yet: the first open chooses one. */
  readonly unopened: boolean;
}

export type BrowserProfileSettingsSource = PlaceListSource &
  Partial<Pick<HostSnapshot, "identityConfig" | "browserSignInCopies">> &
  Pick<
    HostSnapshot,
    "browserPlacements" | "browserProfileHomes" | "engineSignInProfiles" | "machines"
  >;

function buildSettingsRow(
  profile: BrowserProfileSummary,
  catalog: BrowserProfileSummary[],
  snapshot: BrowserProfileSettingsSource,
  places: ReturnType<typeof placeList>,
  hereId: string | null,
  unopened: boolean,
): BrowserProfileSettingsRow {
  const missing = missingBrowser(snapshot, profile);
  return {
    profile,
    signInCopy: snapshot.browserSignInCopies?.find((copy) => copy.to === profile.id),
    main: snapshot.browserPlacements.some((p) => p.hosted?.profileId === profile.id),
    identity: browserIdentity(profile.id, catalog),
    device: deviceElsewhere(snapshot.machines, profile.homeRunnerId, hereId),
    missing: missing ? hostedMissingWords(missing) : null,
    unopened,
    tabs: places.filter(
      (place) => place.identity?.kind === "profile" && place.identity.profileId === profile.id,
    ).length,
  };
}

export function browserProfileSettingsRows(
  snapshot: BrowserProfileSettingsSource,
  hereId: string | null = null,
): BrowserProfileSettingsRow[] {
  const places = placeList(snapshot);
  return orderedBrowserProfiles(snapshot, hereId).map((profile) =>
    buildSettingsRow(
      profile,
      snapshot.browserProfiles,
      snapshot,
      places,
      null,
      profile.homeRunnerId === null,
    ),
  );
}

export interface BrowserSignInCopyStorageIssue {
  readonly site: string;
  readonly reason: "open" | "may-ask-again" | "unknown";
}

function formatSiteList(
  sites: readonly string[],
  all = false,
): {
  readonly count: number;
  readonly text: string;
} {
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const site of sites) {
    const label = browserSiteLabel(site);
    if (seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
  }
  if (labels.length === 0) return { count: 0, text: "" };
  if (labels.length === 1) return { count: 1, text: labels[0]! };
  if (labels.length === 2) return { count: 2, text: `${labels[0]} and ${labels[1]}` };
  if (labels.length === 3)
    return { count: 3, text: `${labels[0]}, ${labels[1]}, and ${labels[2]}` };
  return {
    count: labels.length,
    text: all
      ? labels.join(", ")
      : `${labels.slice(0, 3).join(", ")} and ${labels.length - 3} more`,
  };
}

const skipWords: Readonly<Record<BrowserSignInProblem, string>> = {
  "no-state": "no data to copy",
  stopped: "sharing stopped",
  "chrome-blocked": "blocked by Chrome",
  limit: "sharing limit reached",
  unsupported: "unsupported site data",
  "too-large": "too much site data",
  "no-chrome": "Chrome unavailable",
  "chrome-offline": "Chrome offline",
  "choose-source": "source unclear",
  "session-closed": "browser closed",
  "runtime-outdated": "browser update needed",
  "unsupported-operation": "unsupported site data",
  "not-allowed": "not allowed",
  "site-removed": "sharing removed",
};

/** A receipt counts sites with copied data. Only the sites can confirm a sign-in. */
export function browserSignInCopyResultWords(
  result: {
    readonly copied: number;
    readonly limitedAccess?: readonly string[] | undefined;
    readonly skipped: readonly { readonly site: string; readonly reason: string }[];
    readonly storage?: readonly BrowserSignInCopyStorageIssue[] | undefined;
  },
  targetProfileName?: string | null,
  display?: { readonly time?: string | undefined; readonly allSites: boolean },
): { readonly summary: string; readonly note: string | null } {
  const { copied, limitedAccess = [], skipped, storage = [] } = result;
  const skippedPart = skipped.length > 0 ? ` (${skipped.length} skipped)` : "";
  const count =
    copied === 0
      ? storage.length > 0
        ? `Some site data may not have come over${skippedPart}`
        : skipped.length > 0
          ? `No site data was copied${skippedPart}`
          : "No site data to copy"
      : `Copied data for ${copied} ${copied === 1 ? "site" : "sites"}${skippedPart}`;
  const summary =
    `${count}${display?.time ? ", " + display.time : ""}.` +
    (copied ? " You may still need to sign in." : "");

  const unknown = formatSiteList(
    storage.filter((item) => item.reason === "unknown").map((item) => item.site),
    display?.allSites,
  );
  const open = formatSiteList(
    storage.filter((item) => item.reason === "open").map((item) => item.site),
    display?.allSites,
  );
  const mayAskAgain = formatSiteList(
    storage.filter((item) => item.reason === "may-ask-again").map((item) => item.site),
    display?.allSites,
  );
  const limited = formatSiteList(limitedAccess, display?.allSites);

  const notes: string[] = [];
  if (unknown.count > 0) {
    const pronoun = unknown.count === 1 ? "it" : "them";
    notes.push(
      `We can’t tell whether everything came over for ${unknown.text}. Check ${pronoun} before you copy ${pronoun} again.`,
    );
  }
  if (open.count > 0) {
    const target = targetProfileName?.trim();
    notes.push(
      `${open.text} ${open.count === 1 ? "is" : "are"} already open${target ? " in " + target : ""}. Save your work before reloading.`,
    );
  }
  if (mayAskAgain.count > 0) {
    notes.push(`${mayAskAgain.text} may ask you to sign in again.`);
  }
  if (limited.count > 0) {
    notes.push(`Chrome has limited access to ${limited.text}. Sign in there if asked.`);
  }
  if (skipped.length > 0) {
    const groups = new Map<string, string[]>();
    for (const { site, reason } of skipped) {
      const words = Object.hasOwn(skipWords, reason)
        ? skipWords[reason as BrowserSignInProblem]
        : "unavailable";
      const sites = groups.get(words);
      if (sites) sites.push(site);
      else groups.set(words, [site]);
    }
    for (const [words, sites] of groups) {
      notes.push(`Skipped ${formatSiteList(sites, display?.allSites).text} (${words}).`);
    }
    if (copied === 0) notes.push("Sign in on skipped sites if needed.");
  }
  return { summary, note: notes.length > 0 ? notes.join(" ") : null };
}

/** Erase-only AI engine sign-in storage rows, one per device, kept separate from person profiles. */
export function engineSignInSettingsRows(
  snapshot: BrowserProfileSettingsSource,
  hereId: string | null,
): BrowserProfileSettingsRow[] {
  const engineProfiles = snapshot.engineSignInProfiles ?? [];
  if (engineProfiles.length === 0) return [];
  const places = placeList(snapshot);
  return [...engineProfiles]
    .sort((left, right) => {
      const leftName =
        snapshot.machines.find((m) => machineSelfRunnerId(m) === left.homeRunnerId)?.name ??
        left.name;
      const rightName =
        snapshot.machines.find((m) => machineSelfRunnerId(m) === right.homeRunnerId)?.name ??
        right.name;
      return leftName.localeCompare(rightName) || left.id.localeCompare(right.id);
    })
    .map((profile) => buildSettingsRow(profile, engineProfiles, snapshot, places, hereId, false));
}

/** A device a new profile can live on, as its menu lists it. */
export interface ProfileHomeOption {
  readonly glyph: ComputerGlyph;
  /** The device the reader is at. */
  readonly here: boolean;
  readonly id: string;
  readonly name: string;
}

/** Where a new profile can live, and where it lives unless the person says otherwise. */
export interface ProfileHomeChoice {
  readonly initial: string;
  readonly options: readonly ProfileHomeOption[];
}

export const noComputerCanBrowse = "No computer can browse right now.";

/** The Cloud Computers without room: each profile there is a browser of its own. */
export function fullComputers(placements: HostSnapshot["browserPlacements"] | undefined) {
  return hostedPlaces(placements).filter(({ placement }) => !placement.hostedRoom);
}

/**
 * Why nobody can make a profile now: the only devices that keep profiles are Cloud Computers without
 * room. Null while there is a place for one, or while the Host says of none.
 */
export function profileRoomRefusal(
  snapshot: Pick<HostSnapshot, "browserProfileHomes"> &
    Partial<Pick<HostSnapshot, "browserPlacements" | "identityConfig" | "machines">>,
): string | null {
  const homes = snapshot.browserProfileHomes ?? [];
  const absent = cloudWithoutBrowser(snapshot);
  if (absent && snapshot.browserProfileHomes && homes.every((id) => id === absent))
    return cloudBrowserMissingWords;
  const full = fullComputers(snapshot.browserPlacements);
  if (!homes.length || homes.some((id) => !full.some((p) => p.placement.runnerId === id)))
    return null;
  const count = full.filter(({ missing }) => !missing).length;
  return count > 1
    ? `This Cloud Computer has room for ${count} browser profiles.`
    : "This Cloud Computer has room for one browser profile.";
}

/** A confirmed capacity refusal can arrive before the refreshed placements. The Home
 * sends these conflicts without a separate reason, including its original one-profile wording. */
export function isProfileRoomError(error: unknown): boolean {
  const failure = classifyClientFailure(error);
  if (failure.reason !== "conflict" || failure.outcomeUnknown) return false;
  const text = homeFailureText(error, "");
  return (
    text === "This cloud browser has one profile." ||
    /^This Cloud Computer has room for (?:one browser profile|\d+ browser profiles)\.$/u.test(text)
  );
}

/** Show even a sole destination. Start on the Home unless an agent requested its own computer. */
export function profileHomeChoice(
  snapshot: Pick<HostSnapshot, "browserProfileHomes" | "machines"> &
    Partial<Pick<HostSnapshot, "browserPlacements" | "identityConfig">>,
  hereId: string | null,
  asking?: { readonly runnerId: string | null },
): ProfileHomeChoice | null {
  const eligible = snapshot.browserProfileHomes ?? [];
  const full = fullComputers(snapshot.browserPlacements).map((p) => p.placement.runnerId);
  const absent = cloudWithoutBrowser(snapshot);
  const homes = eligible.filter((runnerId) => runnerId !== absent && !full.includes(runnerId));
  const hereMachine = snapshot.machines.find(({ id }) => id === hereId);
  const hereRunnerId = hereMachine ? machineSelfRunnerId(hereMachine) : null;
  const options = orderDevices(
    snapshot.machines.flatMap((machine) => {
      const runnerId = machineSelfRunnerId(machine);
      return runnerId && homes.includes(runnerId)
        ? [
            {
              glyph: computerGlyph(machine),
              here: machine.id === hereId,
              id: runnerId,
              name: machine.name,
              main: hostsDeployment(machine),
            },
          ]
        : [];
    }),
    hereRunnerId,
  );
  if (!options.length) return null;
  const initial =
    options.find(({ id }) => id === asking?.runnerId) ??
    options.find(({ main }) => main) ??
    options[0]!;
  return {
    initial: initial.id,
    options: options.map(({ glyph, here, id, name }) => ({ glyph, here, id, name })),
  };
}

/** What deleting a profile takes with it, beyond its sign-ins and site data. */
export function browserProfileDeleteConsequence(row: BrowserProfileSettingsRow): string {
  // Of a cloud browser that cannot be reached nobody can say here what becomes of its data.
  const what = row.missing ? "Its history is" : "Its sign-ins and site data are";
  const sentences = [what + " erased from this Opensteer."];
  if (row.tabs > 0) {
    sentences.push(
      row.tabs === 1 ? "The tab using it closes." : `The ${row.tabs} tabs using it close.`,
    );
  }
  sentences.push("This can’t be undone.");
  return sentences.join(" ");
}

export function browserProfileDeletionRows(
  snapshot: Pick<HostSnapshot, "browserProfileDeletions" | "machines">,
): { readonly profileId: string; readonly status: string }[] {
  return (snapshot.browserProfileDeletions ?? []).map((deletion) => {
    const machine = snapshot.machines.find(
      (machine) => machineSelfRunnerId(machine) === deletion.computerId,
    );
    const name = machine?.name ?? "its device";
    let status: string;
    if (machine?.status !== "online") {
      status = `Will be erased when ${name} is back online`;
    } else if (deletion.state === "pending-restart") {
      status = `Erased after Opensteer restarts on ${name}`;
    } else {
      status = "Not erased yet";
    }
    return { profileId: deletion.profileId, status };
  });
}
