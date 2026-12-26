import type { MachineSummary } from "@opensteer/protocol";
import { deviceElsewhere, hostsDeployment, orderDevices } from "../computers/computers.js";
import { browserCapabilities, hostedPlaces, missingBrowser } from "./browser-controller.js";
import type {
  BrowserIdentityOpenInput,
  BrowserProfileSummary,
  HostClient,
  HostSnapshot,
} from "./client.js";
import { createDedicatedProfile } from "./connected-agents.js";
import { machineSelfRunnerId } from "./device-projection.js";
import { linkOnComputerNetwork } from "./link-places.js";
import {
  browserIdentity,
  sameIdentity,
  type BrowserIdentityChoice,
  type StartPageProfileChoice,
} from "./start-page-model.js";

/** Where the current client is running: its own RunnerId (never a DeviceId) and local browser capability. */
export interface BrowserHere {
  readonly runnerId: string | null;
  readonly local: boolean;
  /** Profile IDs whose native store is ready on this device right now. */
  readonly localProfileIds?: ReadonlySet<string>;
}

export type BrowserChoicesSnapshot = Pick<
  HostSnapshot,
  "connection" | "browserProfiles" | "browserPlacements" | "machines"
> &
  Partial<Pick<HostSnapshot, "identityConfig">>;

export type BrowserChoiceSnapshot = BrowserChoicesSnapshot &
  Pick<HostSnapshot, "loadedResources" | "browserProfileHomes" | "tabs">;

export interface LocalProfileOffer {
  readonly runnerId: string;
  readonly name: string;
}

function machineForRunner(
  machines: readonly MachineSummary[],
  runnerId: string | null,
): MachineSummary | undefined {
  if (runnerId === null) return undefined;
  return machines.find((machine) => machineSelfRunnerId(machine) === runnerId);
}

function isOnlineBrowserRunner(
  snapshot: Pick<HostSnapshot, "browserProfileHomes" | "browserPlacements" | "machines">,
  runnerId: string,
): boolean {
  const machine = machineForRunner(snapshot.machines, runnerId);
  if (
    machine &&
    machine.status === "online" &&
    machine.modules.browser?.readiness === "ready" &&
    (snapshot.browserProfileHomes?.includes(runnerId) ?? true)
  ) {
    return true;
  }
  return snapshot.browserPlacements.some(
    (placement) => placement.runnerId === runnerId && placement.available,
  );
}

function orderProfilesForChoice(
  snapshot: Pick<HostSnapshot, "browserProfiles" | "machines">,
  choices: readonly StartPageProfileChoice[],
  hereMachineId: string | null,
): readonly StartPageProfileChoice[] {
  const homeOf = ({ identity }: StartPageProfileChoice): string | null =>
    identity.kind === "profile"
      ? (snapshot.browserProfiles.find(({ id }) => id === identity.profileId)?.homeRunnerId ?? null)
      : null;
  const devices = orderDevices(
    snapshot.machines.filter(
      (machine) =>
        machineSelfRunnerId(machine) !== null &&
        choices.some((choice) => homeOf(choice) === machineSelfRunnerId(machine)),
    ),
    hereMachineId,
  ).map<string>((machine) => machineSelfRunnerId(machine)!);
  const rank = (choice: StartPageProfileChoice): number => {
    if (choice.identity.kind === "guest") return devices.length + 1;
    const index = devices.indexOf(homeOf(choice) ?? "");
    return index < 0 ? devices.length : index;
  };
  return [...choices].sort(
    (left, right) =>
      rank(left) - rank(right) ||
      left.presentation.name.localeCompare(right.presentation.name, undefined, {
        numeric: true,
        sensitivity: "base",
      }) ||
      (left.identity.kind === "profile" && right.identity.kind === "profile"
        ? left.identity.profileId.localeCompare(right.identity.profileId)
        : 0),
  );
}

/**
 * Availability: every selectable browser identity and whether it can open right now.
 * Both the picker and the resolver consume this single projection.
 */
export function browserChoices(
  snapshot: BrowserChoicesSnapshot,
  here: BrowserHere,
): readonly StartPageProfileChoice[] {
  const connected = snapshot.connection === "connected";
  const hereMachineId = machineForRunner(snapshot.machines, here.runnerId)?.id ?? null;
  const guestSupported =
    here.local ||
    snapshot.browserPlacements.length === 0 ||
    snapshot.browserPlacements.some((placement) => browserCapabilities(placement).guest);
  const identities: BrowserIdentityChoice[] = [
    ...snapshot.browserProfiles.map((profile) => ({
      kind: "profile" as const,
      profileId: profile.id,
    })),
    ...(guestSupported ? [{ kind: "guest" as const }] : []),
  ];
  const anyBrowser = snapshot.browserPlacements.some((placement) => placement.available);

  const mapped = identities.map((identity): StartPageProfileChoice => {
    const presentation = browserIdentity(
      identity.kind === "profile" ? identity.profileId : null,
      snapshot.browserProfiles,
    );
    if (identity.kind === "guest") {
      return {
        identity,
        presentation,
        device: null,
        away: null,
        available: here.local || (connected && anyBrowser),
      };
    }
    const profile = snapshot.browserProfiles.find(({ id }) => id === identity.profileId);
    const homeRunnerId = profile?.homeRunnerId ?? null;
    const home = machineForRunner(snapshot.machines, homeRunnerId);
    const placement =
      homeRunnerId !== null
        ? snapshot.browserPlacements.find((p) => p.runnerId === homeRunnerId)
        : undefined;
    const hosted = hostedPlaces(snapshot.browserPlacements).find(
      (place) => place.profileId === identity.profileId,
    );
    const missing = profile && missingBrowser(snapshot, profile, hosted);
    const localHere =
      here.local &&
      here.runnerId !== null &&
      homeRunnerId === here.runnerId &&
      (here.localProfileIds?.has(identity.profileId) ?? false);
    const away = localHere || hosted ? null : home && home.status !== "online" ? home.name : null;
    const available =
      localHere ||
      (connected &&
        !missing &&
        presentation.kind === "profile" &&
        presentation.available &&
        (hosted
          ? hosted.placement.available
          : home
            ? away === null && (placement ? placement.available : anyBrowser)
            : anyBrowser));
    return {
      identity,
      presentation,
      device: deviceElsewhere(snapshot.machines, home?.id ?? null, hereMachineId),
      away,
      ...(missing ? { missing } : {}),
      available,
    };
  });

  return orderProfilesForChoice(snapshot, mapped, hereMachineId);
}

/**
 * Picks one profile among eligible profiles homed on `runnerId`:
 * most recently used by a person tab on that device, then name, then ID.
 */
function pickBestProfileOnRunner(
  snapshot: Pick<HostSnapshot, "browserPlacements" | "browserProfiles" | "machines" | "tabs">,
  candidates: readonly BrowserProfileSummary[],
  runnerId: string,
): BrowserProfileSummary | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;
  const machineId = machineForRunner(snapshot.machines, runnerId)?.id ?? null;
  const candidateIds = new Set(candidates.map((profile) => profile.id));
  const latest = new Map<string, number>();
  if (machineId !== null) {
    for (const tab of snapshot.tabs.rows.values()) {
      if (
        tab.kind !== "page" ||
        tab.openedBy !== "person" ||
        !tab.profile ||
        tab.computer.computerId !== machineId
      )
        continue;
      const profileId = tab.profile.profileId;
      if (!candidateIds.has(profileId)) continue;
      const at = Date.parse(tab.updatedAt) || 0;
      latest.set(profileId, Math.max(latest.get(profileId) ?? -1, at));
    }
  }
  // Of several cloud browsers nobody has used yet, the main one.
  const main = snapshot.browserPlacements.find((p) => p.runnerId === runnerId)?.hosted?.profileId;
  const [chosen] = [...candidates].sort((left, right) => {
    const leftAt = latest.get(left.id) ?? -1;
    const rightAt = latest.get(right.id) ?? -1;
    return (
      rightAt - leftAt ||
      Number(right.id === main) - Number(left.id === main) ||
      left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" }) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    );
  });
  return chosen ?? null;
}

export function openInputForIdentity(
  snapshot: Pick<HostSnapshot, "browserProfileHomes" | "browserPlacements" | "machines">,
  here: BrowserHere,
  identity: BrowserIdentityChoice,
): BrowserIdentityOpenInput {
  if (identity.kind === "profile") return { identity };
  if (here.runnerId !== null && (here.local || isOnlineBrowserRunner(snapshot, here.runnerId))) {
    return { identity, placement: { kind: "runner", runnerId: here.runnerId } };
  }
  return { identity };
}

function inventoryReady(snapshot: Pick<HostSnapshot, "loadedResources">): boolean {
  return (
    snapshot.loadedResources.includes("browser-profile") &&
    snapshot.loadedResources.includes("browser-placement") &&
    snapshot.loadedResources.includes("machine")
  );
}

/**
 * Rule 1: resolves this device's default browsing target from Profile, Preference, and Availability.
 *
 * Order: available Preference -> local person profile -> local Guest -> Main's online person profile -> Guest.
 * Returns null until browser-profile, browser-placement, and machine inventories have loaded
 * (except when offline with a local browser on this device).
 */
export function resolveBrowserChoice(input: {
  readonly snapshot: BrowserChoiceSnapshot;
  readonly here: BrowserHere;
  readonly preference: BrowserIdentityChoice | null;
}): BrowserIdentityOpenInput | null {
  const { snapshot, here, preference } = input;
  // Touch resource-backed fields before checking loadedResources so callers passing a
  // resource-backed snapshot always initiate reads for browser-profile, browser-placement & machine.
  void snapshot.browserProfiles;
  void snapshot.browserPlacements;
  void snapshot.machines;
  const connected = snapshot.connection === "connected";
  const ready = inventoryReady(snapshot);

  if (!ready && !(here.local && !connected)) return null;

  const choices = browserChoices(snapshot, here);
  const availableChoice = (identity: BrowserIdentityChoice): boolean =>
    choices.some((entry) => entry.available && sameIdentity(entry.identity, identity));

  // 1. Available explicit Preference (temporary fallback below never mutates Preference).
  if (preference && availableChoice(preference)) {
    return openInputForIdentity(snapshot, here, preference);
  }

  // 2. Local person profile homed on this device (profiles with homeRunnerId === null are never auto-picked).
  if (here.runnerId !== null) {
    const localProfiles = snapshot.browserProfiles.filter(
      (profile) =>
        profile.homeRunnerId === here.runnerId &&
        availableChoice({ kind: "profile", profileId: profile.id }),
    );
    const localPick = pickBestProfileOnRunner(snapshot, localProfiles, here.runnerId);
    if (localPick) return { identity: { kind: "profile", profileId: localPick.id } };
  }

  // 3. Local Guest when this device has its own browser.
  if (here.local && availableChoice({ kind: "guest" })) {
    return openInputForIdentity(snapshot, here, { kind: "guest" });
  }

  // 4. Main computer's online person profile (or available hosted browser profile on Cloud Homes).
  const mainMachine = snapshot.machines.find(hostsDeployment);
  const mainRunnerId = mainMachine ? machineSelfRunnerId(mainMachine) : null;
  if (mainRunnerId !== null) {
    const mainProfiles = snapshot.browserProfiles.filter(
      (profile) =>
        profile.homeRunnerId === mainRunnerId &&
        availableChoice({ kind: "profile", profileId: profile.id }),
    );
    const mainPick = pickBestProfileOnRunner(snapshot, mainProfiles, mainRunnerId);
    if (mainPick) return { identity: { kind: "profile", profileId: mainPick.id } };
  }

  // 5. Guest (normal Host placement).
  if (availableChoice({ kind: "guest" })) {
    return openInputForIdentity(snapshot, here, { kind: "guest" });
  }

  // Persistent-only hosted browser (e.g. Cloud Computer) where Guest is absent.
  const hosted = hostedPlaces(snapshot.browserPlacements).find(({ profileId }) =>
    availableChoice({ kind: "profile", profileId }),
  );
  if (hosted) return { identity: { kind: "profile", profileId: hosted.profileId } };

  return null;
}

/**
 * Resolves where a chat-reply link should open.
 *
 * Private-network addresses (localhost, RFC1918, .local, bare hosts) route to the conversation's
 * computer even when that computer is not here. Public links follow Rule 1.
 */
export function replyLinkTarget(input: {
  readonly snapshot: BrowserChoiceSnapshot;
  readonly here: BrowserHere;
  readonly preference: BrowserIdentityChoice | null;
  readonly conversationRunnerId: string | null;
  readonly url: string;
}): BrowserIdentityOpenInput | null {
  const { snapshot, here, preference, conversationRunnerId, url } = input;
  if (linkOnComputerNetwork(url) && conversationRunnerId !== null) {
    if (!machineForRunner(snapshot.machines, conversationRunnerId)) return null;
    const localConversation = here.local && here.runnerId === conversationRunnerId;
    const hostCanBrowseThere =
      snapshot.connection === "connected" && isOnlineBrowserRunner(snapshot, conversationRunnerId);
    const canBrowseThere = localConversation || hostCanBrowseThere;
    if (!canBrowseThere) return null;

    const homedThere = snapshot.browserProfiles.filter(
      (profile) =>
        profile.homeRunnerId === conversationRunnerId &&
        !missingBrowser(snapshot, profile) &&
        (hostCanBrowseThere ||
          (localConversation && (here.localProfileIds?.has(profile.id) ?? false))),
    );
    if (
      preference?.kind === "profile" &&
      homedThere.some((profile) => profile.id === preference.profileId)
    ) {
      return { identity: preference };
    }
    const picked = pickBestProfileOnRunner(snapshot, homedThere, conversationRunnerId);
    if (picked) return { identity: { kind: "profile", profileId: picked.id } };

    const placement = snapshot.browserPlacements.find((p) => p.runnerId === conversationRunnerId);
    const guestAllowed = localConversation || !placement || browserCapabilities(placement).guest;
    if (guestAllowed) {
      return {
        identity: { kind: "guest" },
        placement: { kind: "runner", runnerId: conversationRunnerId },
      };
    }
    return null;
  }

  return resolveBrowserChoice({ snapshot, here, preference });
}

/**
 * Rule 2: a link opened inside an existing browser tab stays in that tab's profile.
 * When the tab belongs to a private engine sign-in or deleted profile (not listed in
 * `browserProfiles` once loaded), falls back to Rule 1 (`resolveBrowserChoice`).
 * Returns `null` when the caller should keep the tab's own profile ID.
 */
export function resolveTabLinkStandIn(input: {
  readonly snapshot: BrowserChoiceSnapshot;
  readonly here: BrowserHere;
  readonly preference: BrowserIdentityChoice | null;
  readonly tabProfileId: string;
}): BrowserIdentityOpenInput | null {
  const { snapshot, here, preference, tabProfileId } = input;
  const listed =
    !snapshot.loadedResources.includes("browser-profile") ||
    snapshot.browserProfiles.some(({ id }) => id === tabProfileId);
  return listed ? null : resolveBrowserChoice({ snapshot, here, preference });
}

function disambiguateProfileName(base: string, existingNames: readonly string[]): string {
  const trimmed = (base.trim() || "Personal").slice(0, 120);
  const taken = new Set(existingNames.map((name) => name.trim().toLocaleLowerCase()));
  if (!taken.has(trimmed.toLocaleLowerCase())) return trimmed;
  for (let n = 2; n < 1000; n += 1) {
    const suffix = ` (${n})`;
    const candidate = `${trimmed.slice(0, 120 - suffix.length).trimEnd()}${suffix}`;
    if (!taken.has(candidate.toLocaleLowerCase())) return candidate;
  }
  return trimmed;
}

/**
 * Offers 1-tap local profile creation on any device that can host a profile and has no person
 * profile homed there yet (including a moved Main Mac).
 */
export function localProfileOffer(
  snapshot: Pick<
    HostSnapshot,
    "connection" | "loadedResources" | "browserProfiles" | "browserProfileHomes" | "machines"
  >,
  here: BrowserHere,
): LocalProfileOffer | null {
  if (snapshot.connection !== "connected") return null;
  if (!snapshot.loadedResources.includes("browser-profile")) return null;
  if (here.runnerId === null) return null;
  if (!snapshot.browserProfileHomes?.includes(here.runnerId)) return null;
  if (snapshot.browserProfiles.some((profile) => profile.homeRunnerId === here.runnerId)) {
    return null;
  }
  const machine = machineForRunner(snapshot.machines, here.runnerId);
  const name = disambiguateProfileName(
    machine?.name ?? "Personal",
    snapshot.browserProfiles.map((profile) => profile.name),
  );
  return { runnerId: here.runnerId, name };
}

/**
 * Creates a local person profile via the existing `browser.profile.create` command and remembers it
 * as this device's explicit preference. Anything picked meanwhile is the newer choice and stays:
 * then the profile is kept without becoming the choice, and this answers null.
 */
export async function createLocalProfile(
  client: Pick<HostClient, "dispatch" | "browserPreferences"> &
    Partial<Pick<HostClient, "getSnapshot">>,
  offer: LocalProfileOffer,
  idempotencyKey: string,
): Promise<BrowserIdentityChoice | null> {
  const { browserPreferences } = client;
  const picked = browserPreferences.browserChoice;
  const before = client.getSnapshot?.();
  const beforeDeploymentId = before?.deploymentId ?? null;
  const beforeUserId = before?.user?.id ?? null;
  const profileId = await createDedicatedProfile(client, {
    name: offer.name,
    homeRunnerId: offer.runnerId,
    idempotencyKey,
  });
  const choice: BrowserIdentityChoice = { kind: "profile", profileId };
  const after = client.getSnapshot?.();
  const sameViewer =
    !before ||
    !after ||
    (after.deploymentId === beforeDeploymentId && (after.user?.id ?? null) === beforeUserId);
  if (!sameViewer || browserPreferences.browserChoice !== picked) return null;
  browserPreferences.pickBrowser(choice);
  return choice;
}
