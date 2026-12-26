import { computerPresence, deviceWords, homeKindWords } from "@opensteer/client/computers";
import { isNetworkedHome } from "@opensteer/client/connections";
import { runsOnName } from "@opensteer/control-plane-protocol";
import {
  clientNeedsUpdateLabel,
  deploymentStatusInfoLabel,
  hostNeedsUpdateLabel,
  placeStatus,
} from "@opensteer/protocol/deployment-status";
import type {
  DeploymentAccessDeployment,
  DeploymentAccessSnapshot,
  DeploymentAccessUnavailable,
  DeploymentStatusInfo,
} from "@opensteer/protocol/desktop";
import type { ComputerFacts } from "./computer-facts.js";
import type { IconName } from "../components/icon.js";
import { deploymentConnectionStatusInfo } from "./desktop-deployment-selection.js";

/**
 * One place on the full window that opens when no place is open.
 *
 * A row is named by what a person calls the place and described by what kind of computer runs
 * it and how that computer is, in the words every other screen says it in: "Computer · Asleep",
 * "Cloud Computer · On". Nothing here is a category of software or an address.
 */
export interface PlaceRow {
  readonly current: boolean;
  readonly facts?: ComputerFacts | undefined;
  readonly detail: string;
  readonly icon: IconName;
  readonly id: string;
  readonly name: string;
  /** The computer it runs on, as a sentence says it; null until that is known. Never `name`. */
  readonly runsOn: string | null;
  /** Whether choosing the row opens the place; a row that cannot explains why. */
  readonly opens: boolean;
  readonly status: DeploymentStatusInfo;
  /** This app is too old for the Host at this row, so updating this computer unblocks it. */
  readonly appNeedsUpdate: boolean;
  /** Too old for this app, and listed here with a route to reach it for an update. */
  readonly updatable: boolean;
}

export interface PlaceRowContext {
  /** What this computer is called from itself: "This Mac" on macOS. */
  readonly thisComputer: string;
  readonly facts?: ReadonlyMap<string, ComputerFacts>;
  /**
   * The Homes the Account says are Opensteer Cloud Computers; null
   * while that is unknown (not read yet, the read failed, or no Account here).
   */
  readonly cloud?: ReadonlySet<string> | null;
}

/**
 * Every place the snapshot lists, in the order a person looks for them: this
 * computer, their other computers, then servers, then what was added by hand.
 * The snapshot already leaves out a place nothing here could ever open (desktop
 * main's `opensOnlyOnItsComputer`). A listing the Account knows about but this app
 * could not verify stays in the list with the reason, as does one asleep or not
 * responding: each can open again.
 */
export function placeRows(
  snapshot: DeploymentAccessSnapshot,
  context: PlaceRowContext,
): readonly PlaceRow[] {
  const signedIn = snapshot.account.status === "signed-in";
  const elsewhere = snapshot.mainComputer?.elsewhere;
  const ranked = snapshot.deployments.map((deployment) => ({
    rank: placeRank(deployment),
    row: placeRow(
      deployment,
      snapshot.selectedDeploymentId,
      signedIn,
      context,
      elsewhere?.deploymentId === deployment.id && elsewhere.kind === "cloud",
    ),
  }));
  for (const entry of unlistedUnavailable(snapshot))
    ranked.push({ rank: 9, row: unavailableRow(entry, context) });
  return ranked
    .sort((left, right) => left.rank - right.rank || left.row.name.localeCompare(right.row.name))
    .map(({ row }) => row);
}

/** How many places `placeRows` lists: two or more is the only time there is one to choose. */
export function placeCount(
  snapshot: Pick<DeploymentAccessSnapshot, "deployments" | "unavailable">,
): number {
  return snapshot.deployments.length + unlistedUnavailable(snapshot).length;
}

function unlistedUnavailable(
  snapshot: Pick<DeploymentAccessSnapshot, "deployments" | "unavailable">,
): readonly DeploymentAccessUnavailable[] {
  const listed = new Set(snapshot.deployments.map(({ id }) => id));
  return snapshot.unavailable.filter((entry) => !listed.has(entry.deploymentId));
}

export function thisComputerLabel(
  platform: string = typeof navigator === "undefined" ? "" : navigator.platform,
): string {
  return platform.startsWith("Mac") ? "This Mac" : "This computer";
}

function placeRow(
  deployment: DeploymentAccessDeployment,
  selectedDeploymentId: string | null,
  signedIn: boolean,
  context: PlaceRowContext,
  /** The account's list says that it runs on a Cloud Computer. */
  cloud: boolean,
): PlaceRow {
  const current = deployment.id === selectedDeploymentId;
  // An Account place kept on screen through an ended sign-in says what it
  // needs — the sign-in — not the failed attempt that sign-in explains.
  const status =
    deployment.source === "account" && !signedIn
      ? deployment.statusInfo
      : deploymentConnectionStatusInfo(deployment);
  const kind = cloud ? "cloud" : homeKindOf(deployment, context);
  return {
    current,
    facts: context.facts?.get(deployment.id),
    detail: [placeKindWord(deployment, kind, context), placePresence(deployment, status, kind)]
      .filter(Boolean)
      .join(" · "),
    icon: homeIcons[kind],
    id: deployment.id,
    name: deployment.name,
    runsOn: runsOn(
      kind,
      // What it said itself before may be from before a move.
      deployment.computer ?? context.facts?.get(deployment.id)?.homeName,
    ),
    opens: current || deployment.availableActions.includes("select"),
    status,
    appNeedsUpdate: status.label === clientNeedsUpdateLabel,
    updatable: status.label === hostNeedsUpdateLabel,
  };
}

const runsOn = (kind: RowHomeKind | null, computer: string | null | undefined): string | null =>
  kind === "cloud" ? runsOnName("cloud", null).within : (computer ?? null);

type RowHomeKind = "mac" | "cloud" | "server" | "unknown";
const homeIcons: Readonly<Record<RowHomeKind, IconName>> = {
  mac: "laptop",
  cloud: "cloud",
  server: "server",
  unknown: "globe",
};

/**
 * What a row's Home is. A personal Home reached at its own HTTPS address is a Cloud Computer
 * when the Account lists it as one and a server of the person's otherwise; while the Account
 * cannot say, it has no kind rather than a wrong one. A Cloud Computer is never "Your
 * computer" with a laptop.
 */
function homeKindOf(
  deployment: Pick<
    DeploymentAccessDeployment,
    "canonicalOrigin" | "id" | "kind" | "onThisComputer"
  >,
  context: PlaceRowContext,
): RowHomeKind {
  if (deployment.onThisComputer) return "mac";
  if (context.cloud?.has(deployment.id) === true) return "cloud";
  const networked = isNetworkedHome({
    canonicalOrigin: deployment.canonicalOrigin,
    deploymentShape: { kind: deployment.kind },
  } as Parameters<typeof isNetworkedHome>[0]);
  if (!networked) return "mac";
  return context.cloud === null || context.cloud === undefined ? "unknown" : "server";
}

/**
 * Under the Home's own name, what kind of computer runs it: this one, a computer of the person's
 * (which may not be a Mac, so it is not called one), a server, or a Cloud Computer. While that is
 * unknown it says no kind rather than a wrong one.
 */
function placeKindWord(
  deployment: DeploymentAccessDeployment,
  kind: RowHomeKind,
  context: PlaceRowContext,
): string {
  if (deployment.onThisComputer) return context.thisComputer;
  return homeKindWords(kind).label;
}

/**
 * How that computer is, in the words Devices, the footer and the menu bar say it: Awake or Asleep
 * for a person's own, On or Not responding for a server or a Cloud Computer. Anything else (a
 * sign-in, an update, a check that failed) is said in the status's own words.
 */
const notRespondingLabel = placeStatus.notResponding("").label;

function placePresence(
  deployment: DeploymentAccessDeployment,
  status: DeploymentStatusInfo,
  kind: RowHomeKind,
): string {
  const alwaysOn = !deployment.onThisComputer && kind !== "mac";
  if (status.status === "ready") return computerPresence({ awake: true, alwaysOn });
  if (deployment.mainComputerSignedOut === true && status.label === undefined)
    return deviceWords("devices.status.signInAgain");
  const asleep =
    status.label === notRespondingLabel ||
    deployment.mainComputerAsleep === true ||
    (status.status === "offline" && status.label === undefined);
  if (asleep) return computerPresence({ awake: false, alwaysOn });
  return deploymentStatusInfoLabel(status);
}

/**
 * A place the check couldn't reach doesn't answer (a person's own computer is asleep); any other
 * reason names itself.
 */
function unavailableWords(
  reason: DeploymentAccessUnavailable["reason"],
  status: DeploymentStatusInfo,
  kind: RowHomeKind | null,
): string {
  if (reason === "host-unavailable")
    return computerPresence({ awake: false, alwaysOn: kind !== "mac" });
  if (reason === "not-active") return "No longer active";
  return deploymentStatusInfoLabel(status);
}

function placeRank(deployment: DeploymentAccessDeployment): number {
  if (deployment.onThisComputer) return 0;
  return deployment.source === "account" ? 1 : 5;
}

/** What the list says that unreachable record runs on, or what the Cloud Computers read says. */
function unavailableKind(
  entry: DeploymentAccessUnavailable,
  context: PlaceRowContext,
): RowHomeKind | null {
  if (context.cloud?.has(entry.deploymentId) === true) return "cloud";
  return entry.kind ? unavailableKinds[entry.kind] : null;
}

const unavailableKinds = {
  cloud: "cloud",
  computer: "mac",
  server: "server",
} as const satisfies Record<NonNullable<DeploymentAccessUnavailable["kind"]>, RowHomeKind>;

function unavailableRow(entry: DeploymentAccessUnavailable, context: PlaceRowContext): PlaceRow {
  // A Home this app cannot reach is still named what the Account says it is.
  const kind = unavailableKind(entry, context);
  const status = placeStatus.unavailable(
    entry.reason,
    runsOnName(entry.kind ?? "computer", entry.computer).start,
  );
  return {
    current: false,
    detail: [kind ? homeKindWords(kind).label : null, unavailableWords(entry.reason, status, kind)]
      .filter(Boolean)
      .join(" · "),
    icon: kind ? homeIcons[kind] : "server",
    id: entry.deploymentId,
    name: entry.name,
    runsOn: runsOn(kind, entry.computer),
    opens: false,
    status,
    appNeedsUpdate: entry.reason === "client-too-old",
    updatable: false,
  };
}
