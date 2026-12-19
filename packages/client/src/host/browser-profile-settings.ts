import { machineSelfRunnerId } from "./device-projection.js";
import {
  computerGlyph,
  deviceElsewhere,
  hostsDeployment,
  orderDevices,
  type ComputerGlyph,
  type DeviceElsewhere,
} from "../computers/computers.js";
import type { BrowserProfileSummary, HostSnapshot } from "./client.js";
import { browserSleepFromHome } from "./browser-sleep.js";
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
  /** An old profile with no device yet: the first open chooses one. */
  readonly unopened: boolean;
}

export type BrowserProfileSettingsSource = PlaceListSource &
  Pick<HostSnapshot, "browserProfileHomes" | "engineSignInProfiles" | "machines">;

function buildSettingsRow(
  profile: BrowserProfileSummary,
  catalog: BrowserProfileSummary[],
  snapshot: BrowserProfileSettingsSource,
  places: ReturnType<typeof placeList>,
  hereId: string | null,
  unopened: boolean,
): BrowserProfileSettingsRow {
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
        // An older Host says nothing of homes, so its profiles are not "unopened".
        profile.homeRunnerId === null && snapshot.browserProfileHomes !== undefined,
      ),
    );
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

/**
 * The devices a new profile can be kept on, in the one device order, or null
 * when there is nothing to choose: one device, or a Host that does not say.
 * It starts on the device the reader is at, else the Deployment's main
 * computer, else the first. One an agent asked for starts where the Host
 * would put it instead: the computer that agent works on, else the main one.
 */
export function profileHomeChoice(
  snapshot: Pick<HostSnapshot, "browserProfileHomes" | "machines">,
  hereId: string | null,
  asking?: { readonly runnerId: string | null },
): ProfileHomeChoice | null {
  const homes = snapshot.browserProfileHomes ?? [];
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
  if (options.length < 2) return null;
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
  const sentences = ["Its sign-ins and site data are erased from this Opensteer."];
  if (row.tabs > 0) {
    sentences.push(
      row.tabs === 1 ? "The tab using it closes." : `The ${row.tabs} tabs using it close.`,
    );
  }
  sentences.push("This can’t be undone.");
  return sentences.join(" ");
}

export function browserProfileDeletionRows(
  snapshot: Pick<HostSnapshot, "browserProfileDeletions" | "browserPools" | "machines">,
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
    } else if (
      !["awake", "not-pooled"].includes(
        browserSleepFromHome(snapshot.browserPools, deletion.computerId, null).browser.kind,
      )
    ) {
      status = "Will be erased when the browser next starts";
    } else {
      status = "Not erased yet";
    }
    return { profileId: deletion.profileId, status };
  });
}
