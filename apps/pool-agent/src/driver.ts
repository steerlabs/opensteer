/**
 * What the agent needs from a hypervisor. The agent owns every decision (identity, journal,
 * single use, expiry); a driver only does physical work and reports physical facts. A driver
 * never reads guest data: the one byte it accepts back from a guest is the helper's fixed
 * acknowledgement, compared and discarded.
 */

import type { BrowserPoolAgentGuestSpec } from "@opensteer/browser-runtime-core/browser-pool-agent-wire";
import type { HostCapacity } from "./capacity.js";
import type { SlotEgressAnswer } from "./slot-egress-fetch.js";

export interface GuestBoot {
  readonly slotId: string;
  /** Unique per VMM process for the life of the host; a jail is never reused. */
  readonly jailId: string;
  readonly vcpus: number;
  readonly memoryMib: number;
  readonly profilePath: string;
  /** Public, non-secret boot parameters for the guest (controller key, sequence floor). */
  readonly parameters: Readonly<Record<string, string>>;
}

/** One saved guest: the driver's own description, opaque to the agent except for its id. */
export interface SavedImage {
  readonly savedStateId: string;
  /** The jail the image was taken in; a restore always uses a new one. */
  readonly sourceJailId: string;
  /** Files as written, with the facts that prove they were not changed since. */
  readonly files: readonly SavedFile[];
  /** The host hardware and software the image can be loaded on. */
  readonly fingerprint: string;
  readonly writtenAt: string;
  /** How long writing and syncing the image took. */
  readonly writeMs?: number;
}

export interface SavedFile {
  readonly name: string;
  readonly size: number;
  readonly inode: number;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  /** SHA-256 of the small device-state file; null for the memory file, which is not hashed. */
  readonly sha256: string | null;
}

/**
 * A write of the driver's own durable state failed, before or after its rename: as for the
 * journal (rule S2), nothing may continue on what memory holds; the agent stops.
 */
export class DriverStateUncertain extends Error {
  override readonly name = "DriverStateUncertain";
}

/** The saved-state array cannot hold this guest's image now; nothing was written. */
export class NoSaveRoom extends Error {
  override readonly name = "NoSaveRoom";
}

/** The saved image could not be read to verify it (an I/O error): the host's trouble. */
export class SavedImageUnreadable extends Error {
  override readonly name = "SavedImageUnreadable";
}

/**
 * A restore failed because of the saved image itself: it changed since it was saved, or is not
 * loadable on this host (`now`: it never will be), or Firecracker refused to load it (counted:
 * the third such wake loses it). Any other restore failure leaves the image parked as it was.
 */
export class SavedImageFault extends Error {
  override readonly name = "SavedImageFault";
  readonly now: boolean;
  constructor(message: string, now: boolean, options?: ErrorOptions) {
    super(message, options);
    this.now = now;
  }
}

export type GuestProcessState = "running" | "paused" | "absent" | "unknown";

export interface HypervisorDriver {
  /**
   * Whether a newly started guest begins with an empty runtime (a real micro-VM), so its
   * install control expects no fence; the loopback stand-in keeps one runtime across starts.
   */
  readonly startsEmpty: boolean;
  /** Changes when the host restarts or its saved-state array is re-keyed. */
  incarnation(): Promise<string>;
  /** The hardware and software a saved image is bound to. */
  fingerprint(): Promise<string>;
  /**
   * Round E, E4: how much the host holds of guests in memory (running or paused there), or null
   * when it sets no bound. The agent admits a start or a wake by it.
   */
  memoryCapacity(): HostCapacity | null;
  /**
   * What is wrong with the profile disk when the host was told to expect it mounted
   * (`driver.profilesMount`), or undefined: it is that mount, or nothing is expected.
   */
  profilesMountProblem(): Promise<string | undefined>;
  /** Round G: the slot's own profile path on this host, derived from its id (profiles.ts). */
  profilePath(slotId: string): string;
  /**
   * Round G: makes the slot's profile (a sparse file of `sizeMib` with an ext4 filesystem) if
   * none is there, and keeps one that is exactly as it is. A failed make leaves no file.
   */
  ensureProfile(
    slotId: string,
    sizeMib: number,
  ): Promise<{ readonly path: string; readonly made: boolean }>;
  /** Round G: removes the profile at `path` (directly under the root); resolves once it is gone. */
  eraseProfile(path: string): Promise<void>;
  /** Round G, B: removes a slot's upstream credential files (under the credentials root). */
  eraseCredentials(files: readonly string[]): Promise<void>;
  /**
   * Round H: this host pulls each slot's upstream credentials (driver.requireEgressUpstream):
   * every proxy requires an upstream, and a slot's credentials live at paths derived from its id.
   */
  readonly pullsEgress: boolean;
  /** Round H: all of the slot's pulled credentials are on this host. */
  hasPulledEgress(slotId: string): Promise<boolean>;
  /** Round H: writes them (temporary names renamed into place; root-owned, 0600, root-only dir). */
  writePulledEgress(slotId: string, egress: SlotEgressAnswer): Promise<boolean>;
  /**
   * Round I, U3: on a pulling host, whether the slot's proxy unit as systemd holds it requires
   * an upstream and loads its credentials from the slot's derived files (or none, when it has
   * none). False for a unit an earlier agent or configuration made.
   */
  proxyRequiresUpstream(slotId: string): Promise<boolean>;
  /**
   * Round I: a pulling slot's credentials removed, files first, then its proxy service stopped,
   * so a proxy a pending connection restarted does not keep them.
   */
  removePulledEgress(slotId: string): Promise<void>;
  /** Round H: the paths a slot's pulled credentials have on this host. */
  pulledEgressFiles(slotId: string): readonly string[];
  /** Re-applies the host's own rules if they are gone; true if it had to. */
  ensureHost(): Promise<boolean>;
  /** Refuses a guest whose host paths are not inside the roots configured for them. */
  confineGuest(guest: BrowserPoolAgentGuestSpec): Promise<void>;
  /**
   * At agent start: learns in bulk which of these slots' networks exist, and makes or repairs
   * none (re-check finding 3). A slot whose network is missing gets it from prepareSlot when it
   * next starts or resumes.
   */
  prepareSlots(
    slots: readonly { readonly slotId: string; readonly egress: SlotEgress | undefined }[],
  ): Promise<void>;
  /**
   * The slot's number, network namespace, TAP and host-side egress. Idempotent, and cheap once
   * the slot is known to be prepared. Only the number and the host user are made under the
   * host-wide lock.
   */
  prepareSlot(slotId: string, egress: SlotEgress | undefined, signal?: AbortSignal): Promise<void>;
  /** The slots whose egress proxy tripped its start limit and is down (round D, D1). */
  proxiesDown(): Promise<readonly string[]>;
  /** Resets a failed or restarting service before a wake activates its socket. */
  prepareProxy(slotId: string, signal: AbortSignal): Promise<void>;
  /** Stops a down proxy and resets its start limit so the next wake can try again. */
  resetProxy(slotId: string, signal: AbortSignal): Promise<void>;
  /** At a start or wake: brings a slot's proxy back if it was down. True if it was. */
  reviveProxy(
    slotId: string,
    egress: SlotEgress | undefined,
    signal?: AbortSignal,
  ): Promise<boolean>;
  /**
   * On a host that requires an upstream (`pullsEgress`), confirms the slot's proxy process is
   * actually serving (not merely socket-activated) within the signal's bound.
   */
  verifyProxy(
    slotId: string,
    signal: AbortSignal,
    mode?: "start" | "wake" | "recheck",
  ): Promise<boolean>;
  /** Every slot that holds a number (and so a namespace and proxy) on this host. */
  slotsKnown(): Promise<readonly string[]>;
  /** Removes everything prepareSlot made. Idempotent. */
  removeSlot(slotId: string): Promise<void>;
  /** Where the relay's user reaches the slot's bridge port (through its namespace). */
  bridgeTarget(slotId: string): { readonly host: string; readonly port: number };
  /** Lets the guest reach its egress proxy (and the bridge seam reach the guest). */
  openNetwork(slotId: string): Promise<void>;
  /** Drops every packet to and from the guest except the agent's helper channel. */
  closeNetwork(slotId: string): Promise<void>;
  /** A cold boot on the profile disk; resolves when the guest helper answers. */
  boot(boot: GuestBoot, signal: AbortSignal): Promise<void>;
  /** Flushes the guest's filesystems to its disks (best effort, bounded by the signal). */
  sync(slotId: string, jailId: string, signal: AbortSignal): Promise<void>;
  pause(slotId: string, jailId: string, signal: AbortSignal): Promise<void>;
  /** Resumes vCPUs of a paused guest in the same process. */
  resume(slotId: string, jailId: string, signal: AbortSignal): Promise<void>;
  /** A full snapshot of a paused guest, written and synced; the guest stays paused. */
  /** Whether the saved-state array has room for this guest's image now (nothing reserved). */
  saveRoom(slotId: string, jailId: string): Promise<boolean>;
  snapshot(
    slotId: string,
    jailId: string,
    savedStateId: string,
    signal: AbortSignal,
  ): Promise<SavedImage>;
  /**
   * A new jailed process loaded from the image with vCPUs paused. The image is left where it
   * was: the agent discards it once the wake has succeeded.
   */
  restore(boot: GuestBoot, image: SavedImage, signal: AbortSignal): Promise<void>;
  /** Steps the guest's wall clock from the host's; vCPUs must be running. */
  stepClock(slotId: string, jailId: string, signal: AbortSignal): Promise<void>;
  /**
   * Closes the guest before it is ended: its browser and every other process end and its
   * profile disk is unmounted, so the disk is clean, not merely synced. Terminal: the guest
   * must be ended next, never resumed. vCPUs must be running.
   */
  close(slotId: string, jailId: string, signal: AbortSignal): Promise<void>;
  /**
   * Gives the guest its bridge token over the helper channel, never the command line
   * (pool-runtime-in-guest.md, decision 3); vCPUs must be running.
   */
  deliverToken(slotId: string, jailId: string, token: string, signal: AbortSignal): Promise<void>;
  /**
   * Whether the image is exactly as written and loadable here: false only when it provably is
   * not (another host fingerprint, a file gone, or one whose facts or hash differ). An error that
   * stops it being read (EIO, EMFILE, EACCES) throws SavedImageUnreadable: host trouble, not the
   * image's.
   */
  verify(slotId: string, image: SavedImage): Promise<boolean>;
  /** Deletes the image's files. Idempotent. */
  discard(slotId: string, savedStateId: string): Promise<void>;
  /** The state of one VMM process, from the process and its API, never from the guest. */
  inspect(slotId: string, jailId: string): Promise<GuestProcessState>;
  /** Ends every process of the slot and waits until none is left, then removes its jails. */
  kill(slotId: string, signal: AbortSignal): Promise<void>;
  /** Ends processes and removes jails and images that no slot record names. */
  sweep(
    known: ReadonlyMap<string, { jailId: string | null; savedStateId: string | null }>,
  ): Promise<readonly string[]>;
}

export interface SlotEgress {
  readonly upstreamUrl: string;
  readonly usernameFile: string;
  readonly passwordFile: string;
  readonly caFile?: string;
}
