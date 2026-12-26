import {
  AccountDeploymentSchema,
  isCanonicalPersonalHome,
  type AccountDeploymentDirectoryEntry,
} from "./account-deployments.js";
import type { CloudComputerView } from "./cloud-computers.js";

/**
 * Where a signed-in person goes, from the account's Opensteers. One account runs one Opensteer
 * on one computer; an account from before that rule may still list more until they move to one,
 * so this reads every record, leaves out the ones that can never be opened, and decides from
 * what is left. The web portal, the desktop app and the phone app all answer from here; each
 * says it in its own words.
 */

/** Why an Opensteer that can be opened can't be opened right now. */
export type CantOpenReason =
  /** A computer that answered before and doesn't now: asleep, off, or offline. */
  | "asleep"
  /** Opensteer was signed out on that computer. */
  | "paused"
  /** Nothing can reach it: a computer with no way in from elsewhere, or a server that's down. */
  | "unreachable"
  /** A Cloud Computer that should be on and doesn't answer. */
  | "not-responding"
  /** A Cloud Computer that is suspended, or that needs something done on its own page. */
  | "cloud-stopped";

export interface Opensteer {
  /** `entry.name` is the Opensteer's own name: it keeps that of its first computer after a move. */
  readonly entry: AccountDeploymentDirectoryEntry;
  /** The computer it runs on now, by the name that one told the Account; null until it did. */
  readonly computer: string | null;
  /** What it runs on. Kept when it can't be opened, so the words fit the computer. */
  readonly kind: "cloud" | "computer" | "server";
  /** How it opens now, or why it can't. */
  readonly reach:
    | { readonly open: "route" }
    | { readonly open: "origin"; readonly origin: string }
    | { readonly cant: CantOpenReason };
}

/**
 * What an app learned by trying an Opensteer itself: it answered, or it didn't. An answer is
 * stronger evidence than the account's last-seen time, so it wins over that guess.
 */
export type OpensteerProbe = "answers" | "silent";

export type OpensteerDestination =
  | { readonly kind: "where" }
  | {
      readonly kind: "cloud-setup";
      readonly computer: Extract<
        CloudComputerView,
        { status: "preparing" | "waiting-for-opensteer" | "ready" }
      >;
    }
  | {
      readonly kind: "cloud-stopped";
      readonly computer: Extract<CloudComputerView, { status: "suspended" | "needs_attention" }>;
    }
  | { readonly kind: "open"; readonly opensteer: Opensteer }
  | { readonly kind: "cant-open"; readonly opensteer: Opensteer }
  | { readonly kind: "choose"; readonly opensteers: readonly Opensteer[] };

/**
 * The account's Opensteers that can be opened, now or once their computer is back: the one
 * definition every app shares. A record that can't be read, or a retired team server's, can
 * never be opened and is left out. So is a computer that never set up a way to reach it,
 * such as an old install on the same computer, whenever anything else is left. With nothing
 * else, the first (newest) one stays, so the person learns why it can't open instead of being
 * asked to set up a new one.
 *
 * `computers` is the account's Cloud Computers; null when that read failed or the app doesn't
 * read them, when a Cloud Computer is told only by what its record says of itself.
 * `deployments` comes newest first. `probes` holds what the app learned by trying each one.
 */
export function openableOpensteers(
  deployments: readonly AccountDeploymentDirectoryEntry[],
  computers: readonly CloudComputerView[] | null,
  now: Date = new Date(),
  probes?: ReadonlyMap<string, OpensteerProbe>,
): Opensteer[] {
  const opensteers = deployments.flatMap((entry): Opensteer[] => {
    if (entry.lifecycle !== "active" || !readable(entry)) return [];
    const origin = entry.reachability === "canonical" ? httpsOrigin(entry.canonicalOrigin) : "";
    // A retired team server's row says no personal shape; it has nothing left to open.
    if (origin === null || (entry.reachability === "canonical" && !isCanonicalPersonalHome(entry)))
      return [];
    const computer = runningCloudComputer(entry, computers);
    const kind = opensteerKind(entry, computers);
    const cloud = kind === "cloud";
    const name = entry.mainComputer?.name ?? null;
    const one = (reach: Opensteer["reach"]): Opensteer[] => [
      { entry, computer: name, kind, reach },
    ];
    // Before anything else: a stopped Cloud Computer answers nowhere, at its address or not.
    if (computer?.status === "suspended" || computer?.status === "needs_attention")
      return one({ cant: "cloud-stopped" });
    const probe = probes?.get(entry.id);
    if (entry.reachability === "canonical") {
      if (probe === "silent") return one({ cant: cloud ? "not-responding" : "unreachable" });
      return one({ open: "origin", origin });
    }
    if (!cloud && entry.mainComputer?.signedOut) return one({ cant: "paused" });
    // Same rule as `deploymentStatusFromPersonalConnect`: ready while the route's liveness
    // hasn't run out, with no grace window.
    const answers =
      probe === undefined
        ? entry.connectRoute !== null &&
          entry.lastSeenAt !== null &&
          Date.parse(entry.lastSeenAt.expiresAt) > now.getTime()
        : probe === "answers";
    if (answers) return one({ open: "route" });
    if (cloud) return one({ cant: "not-responding" });
    return one({ cant: entry.connectRoute === null ? "unreachable" : "asleep" });
  });
  const reachable = opensteers.filter(
    ({ entry, kind, reach }) =>
      kind !== "computer" ||
      "open" in reach ||
      entry.reachability === "canonical" ||
      entry.connectRoute !== null,
  );
  return reachable.length > 0 ? reachable : opensteers.slice(0, 1);
}

/**
 * What an Opensteer runs on: a Cloud Computer when one runs it or its record says so, a server
 * when it is listed at its own address, and otherwise a computer. Apps name a record they
 * couldn't reach by it too, so a Cloud Computer that doesn't answer is never called asleep.
 */
export function opensteerKind(
  entry: Pick<AccountDeploymentDirectoryEntry, "id" | "mainComputer" | "reachability">,
  computers: readonly CloudComputerView[] | null,
): Opensteer["kind"] {
  if (runningCloudComputer(entry, computers) || entry.mainComputer?.kind === "cloud-computer")
    return "cloud";
  return entry.reachability === "canonical" ? "server" : "computer";
}

/** The Cloud Computer that runs this Opensteer; one still being set up for it doesn't yet. */
function runningCloudComputer(
  entry: Pick<AccountDeploymentDirectoryEntry, "id">,
  computers: readonly CloudComputerView[] | null,
): CloudComputerView | undefined {
  return computers?.find(
    (candidate) =>
      candidate.deploymentId === entry.id &&
      candidate.status !== "preparing" &&
      candidate.status !== "waiting-for-opensteer" &&
      candidate.status !== "deleted",
  );
}

/** Where a signed-in person goes, from their Opensteers and their Cloud Computer. */
export function opensteerDestination(
  opensteers: readonly Opensteer[],
  computers: readonly CloudComputerView[] | null,
): OpensteerDestination {
  const [only] = opensteers;
  if (opensteers.length > 1) return { kind: "choose", opensteers };
  if (only) {
    if ("open" in only.reach) return { kind: "open", opensteer: only };
    // Claimed, and not heard at its address yet: it is still starting.
    const starting = computers?.find(
      (candidate): candidate is Extract<CloudComputerView, { status: "preparing" }> =>
        candidate.status === "preparing" && candidate.deploymentId === only.entry.id,
    );
    return starting
      ? { kind: "cloud-setup", computer: starting }
      : { kind: "cant-open", opensteer: only };
  }
  // No Opensteer yet: one being set up on a Cloud Computer says where it stands.
  const computer = computers?.find((candidate) => candidate.status !== "deleted");
  if (!computer) return { kind: "where" };
  if (computer.status === "suspended" || computer.status === "needs_attention")
    return { kind: "cloud-stopped", computer };
  return { kind: "cloud-setup", computer };
}

/** True once the destination would open Opensteer, or let the person choose one to open. */
export function destinationReady(destination: OpensteerDestination): boolean {
  return destination.kind === "open" || destination.kind === "choose";
}

/** Whether this code can read the record's signed connection material at all. */
function readable(entry: AccountDeploymentDirectoryEntry): boolean {
  const { authority: _authority, ...current } = entry;
  return AccountDeploymentSchema.safeParse(current).success;
}

function httpsOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash &&
      url.origin === value
      ? url.origin
      : null;
  } catch {
    return null;
  }
}
