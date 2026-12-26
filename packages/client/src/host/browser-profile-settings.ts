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

/** One profile as Settings lists it: who may browse as it, and what deleting it closes. */
export interface BrowserProfileSettingsRow {
  readonly profile: BrowserProfileSummary;
  readonly identity: PlaceBrowserIdentity;
  /** Its tabs, waiting ones included: deleting the profile closes them. */
  readonly tabs: number;
  /** The device it lives on, named only when that is not the one the reader is at. */
  readonly device: DeviceElsewhere | null;
  /** Why its cloud browser cannot open, while it cannot. */
  readonly missing: string | null;
  /** An old profile with no device yet: the first open chooses one. */
  readonly unopened: boolean;
}

export type BrowserProfileSettingsSource = PlaceListSource &
  Partial<Pick<HostSnapshot, "identityConfig">> &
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
    identity: browserIdentity(profile.id, catalog),
    device: deviceElsewhere(
      snapshot.machines,
      snapshot.machines.find(
        (machine) =>
          profile.homeRunnerId !== null && machineSelfRunnerId(machine) === profile.homeRunnerId,
      )?.id ?? null,
      hereId,
    ),
    missing: missing ? hostedMissingWords(missing) : null,
    unopened,
    tabs: places.filter(
      (place) => place.identity?.kind === "profile" && place.identity.profileId === profile.id,
    ).length,
  };
}

export function browserProfileSettingsRows(
  snapshot: BrowserProfileSettingsSource,
  hereId: string | null,
): BrowserProfileSettingsRow[] {
  const places = placeList(snapshot);
  return [...snapshot.browserProfiles]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((profile) =>
      buildSettingsRow(
        profile,
        snapshot.browserProfiles,
        snapshot,
        places,
        hereId,
        profile.homeRunnerId === null,
      ),
    );
}

/**
 * Default From/To pair when opening "Copy sign-ins…" on a browser profile row.
 * Uses the already-sorted Settings rows: when this computer has one local
 * profile and there is one cloud profile — and the person opened the action on
 * one of those two profiles — pre-fills local → cloud so the common move is one
 * click; otherwise defaults from the clicked profile into the first other
 * profile (or from the first connected Chrome into the clicked profile when
 * there is only one profile).
 */
export function browserSignInCopyDefaults(
  rows: readonly BrowserProfileSettingsRow[],
  snapshot: Pick<HostSnapshot, "browserPlacements" | "machines">,
  hereId: string | null,
  rowProfileId: string,
  chromeSources: readonly { readonly id: string; readonly connected: boolean }[] = [],
): { readonly from: string; readonly to: string } | null {
  if (rows.length === 0) return null;
  const cloudProfileIds = new Set(
    hostedPlaces(snapshot.browserPlacements)
      .map((place) => place.profileId)
      .filter((id): id is string => Boolean(id)),
  );
  const cloudRows = rows.filter((entry) => cloudProfileIds.has(entry.profile.id));
  const hereMachine = hereId
    ? snapshot.machines.find(
        (machine) => machine.id === hereId || machineSelfRunnerId(machine) === hereId,
      )
    : null;
  const hereRunnerId = hereMachine ? machineSelfRunnerId(hereMachine) : null;
  const localRows = rows.filter((entry) => {
    if (cloudProfileIds.has(entry.profile.id)) return false;
    return hereRunnerId ? entry.profile.homeRunnerId === hereRunnerId : true;
  });
  if (
    localRows.length === 1 &&
    cloudRows.length === 1 &&
    localRows[0]!.profile.id !== cloudRows[0]!.profile.id &&
    (rowProfileId === localRows[0]!.profile.id || rowProfileId === cloudRows[0]!.profile.id)
  ) {
    return { from: localRows[0]!.profile.id, to: cloudRows[0]!.profile.id };
  }
  const other = rows.find((entry) => entry.profile.id !== rowProfileId);
  if (other) return { from: rowProfileId, to: other.profile.id };
  const connectedChrome = chromeSources.find((source) => source.connected);
  if (connectedChrome) return { from: connectedChrome.id, to: rowProfileId };
  return null;
}

export interface BrowserSignInCopyStorageIssue {
  readonly site: string;
  readonly reason: "open" | "may-ask-again" | "unknown";
}

function formatSiteList(sites: readonly string[]): {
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
    text: `${labels.slice(0, 3).join(", ")} and ${labels.length - 3} more`,
  };
}

/** Plain summary for a completed `browser.sign-in.copy` command. */
export function browserSignInCopyResultWords(
  result: {
    readonly copied: number;
    readonly limitedAccess?: readonly string[] | undefined;
    readonly skipped: readonly { readonly site: string; readonly reason: string }[];
    readonly storage?: readonly BrowserSignInCopyStorageIssue[] | undefined;
  },
  targetProfileName?: string | null,
): { readonly summary: string; readonly note: string | null } {
  const { copied, limitedAccess = [], skipped, storage = [] } = result;
  const skippedPart = skipped.length > 0 ? ` (${skipped.length} skipped)` : "";
  const summary =
    copied === 0
      ? storage.length > 0
        ? `Some site data may not have come over${skippedPart}.`
        : skipped.length > 0
          ? `No sign-ins were copied${skippedPart}.`
          : "No sign-ins to copy."
      : `Copied sign-ins for ${copied} ${copied === 1 ? "site" : "sites"}${skippedPart}.`;

  const unknown = formatSiteList(
    storage.filter((item) => item.reason === "unknown").map((item) => item.site),
  );
  const open = formatSiteList(
    storage.filter((item) => item.reason === "open").map((item) => item.site),
  );
  const mayAskAgain = formatSiteList(
    storage.filter((item) => item.reason === "may-ask-again").map((item) => item.site),
  );
  const limited = formatSiteList(limitedAccess);
  const skippedNames = formatSiteList(skipped.map((item) => item.site));

  const notes: string[] = [];
  if (unknown.count > 0) {
    const pronoun = unknown.count === 1 ? "it" : "them";
    notes.push(
      `We can’t tell whether everything came over for ${unknown.text}. Check ${pronoun} before you copy ${pronoun} again.`,
    );
  }
  if (open.count > 0) {
    const target = targetProfileName?.trim();
    const prefix = target
      ? `Already open in ${target}: ${open.text}.`
      : `Already open: ${open.text}.`;
    notes.push(
      open.count === 1
        ? `${prefix} If it asks you to sign in, close its tab and copy again.`
        : `${prefix} If they ask you to sign in, close their tabs and copy again.`,
    );
  }
  if (mayAskAgain.count > 0) {
    notes.push(`${mayAskAgain.text} may ask you to sign in again.`);
  }
  if (limited.count > 0) {
    notes.push(
      `Chrome’s “On specific sites” access may have hidden some cookies for ${limited.text}. Switch it to “On all sites” in Chrome and copy again if ${limited.count === 1 ? "it asks" : "they ask"} you to sign in.`,
    );
  }
  if (skippedNames.count > 0) {
    notes.push(`Skipped ${skippedNames.text}.`);
  }
  if (copied > 0 && mayAskAgain.count === 0 && limited.count === 0) {
    notes.push("Some sites may ask you to sign in again.");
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

/** The Cloud Computers without room: each profile there is a browser of its own. */
function fullComputers(placements: HostSnapshot["browserPlacements"] | undefined) {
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

/**
 * The devices a new profile can be kept on, in the one device order, or null
 * when there is nothing to choose: one device, a Host that does not say, or
 * no room anywhere, which `profileRoomRefusal` tells apart.
 * It starts on the device the reader is at, else the Deployment's main
 * computer, else the first. One an agent asked for starts where the Host
 * would put it instead: the computer that agent works on, else the main one.
 */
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
  // Show the remaining device when the Cloud Computer cannot keep this profile.
  if (options.length < (absent || homes.length < eligible.length ? 1 : 2)) return null;
  const initial =
    (asking
      ? options.find(({ id }) => id === asking.runnerId)
      : options.find(({ here }) => here)) ??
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
