import type { TabId, UserId } from "@opensteer/core";
import type { TabPlaceActivityNoticeSchema } from "@opensteer/protocol";
import type { z } from "zod";

type PlaceNotice = z.infer<typeof TabPlaceActivityNoticeSchema>;
type ActivityNotice = Extract<PlaceNotice, { type: "host.place-activity" }>;

/** Past this many held records an owner's expired ones are swept as new ones arrive. */
const sweepAt = 256;

/**
 * Where agents are working now, as told to each owner, so a socket that attaches hears it again.
 * Presence goes out only over realtime and a client forgets all of it when its socket drops; an
 * unexpired record is told again, unchanged (its own sequence and expiry), as the socket attaches.
 * A record leaves as the client's would: a clear, the Run acting in another tab, its tab closing,
 * or its expiry.
 */
export class PlacePresence {
  readonly #owners = new Map<UserId, Map<string, ActivityNotice>>();
  readonly #now: () => number;

  constructor(now: () => number) {
    this.#now = now;
  }

  note(ownerId: UserId, notice: PlaceNotice): void {
    let held = this.#owners.get(ownerId);
    if (notice.type === "host.place-activity-cleared") {
      const key = `${notice.tabId}|${notice.runId}`;
      const current = held?.get(key);
      if (current && !newer(current.activity, notice)) held!.delete(key);
      return;
    }
    const activity = notice.activity;
    const key = `${activity.tabId}|${activity.runId}`;
    const current = held?.get(key);
    if (current && !newer(activity, current.activity)) return;
    if (!held) this.#owners.set(ownerId, (held = new Map()));
    for (const [other, value] of held)
      if (other !== key && value.activity.runId === activity.runId) {
        // The Run acts in one place: an older record from the place it left loses to this one.
        if (value.activity.order > activity.order) return;
        held.delete(other);
      }
    held.set(key, notice);
    if (held.size > sweepAt) this.#sweep(held);
  }

  /** The owner's unexpired presence, oldest first, to tell a socket as it attaches. */
  current(ownerId: UserId): ActivityNotice[] {
    const held = this.#owners.get(ownerId);
    if (!held) return [];
    this.#sweep(held);
    if (!held.size) this.#owners.delete(ownerId);
    return [...held.values()].sort((a, b) => a.activity.order - b.activity.order);
  }

  /** A closed tab is nowhere an agent works. */
  forgetTab(ownerId: UserId, tabId: TabId): void {
    const held = this.#owners.get(ownerId);
    for (const [key, value] of held ?? []) if (value.activity.tabId === tabId) held!.delete(key);
  }

  clear(): void {
    this.#owners.clear();
  }

  #sweep(held: Map<string, ActivityNotice>): void {
    const now = this.#now();
    for (const [key, value] of held) if (value.activity.expiresAt <= now) held.delete(key);
  }
}

function newer(
  a: { readonly generation: number; readonly seq: number },
  b: { readonly generation: number; readonly seq: number },
): boolean {
  return a.generation > b.generation || (a.generation === b.generation && a.seq > b.seq);
}
