import {
  TabPlaceActivityNoticeSchema,
  type TabPlaceActivity as WireActivity,
} from "@opensteer/protocol";
import type { WorkOwner } from "@opensteer/core";
import type { BrowserPictureGeometry } from "./client.js";
export interface PlaceActivity extends WireActivity {
  readonly placeKey: string;
}
const empty: readonly PlaceActivity[] = [];
/** Every Run brings new keys; the oldest are forgotten first. */
const ledgerLimit = 4096;

/**
 * Whether a place's presence may stand: `true` listed and ready, `false` listed and not, or
 * `undefined` not listed (yet).
 */
export type PlaceActivityAllowed = (key: string) => boolean | undefined;

/**
 * Agents present in each tab, keyed by tab ID. A record stays until a clear notice, a newer
 * record for its thread there, the same Run acting in another place,
 * `reconcile` or `clear`: an agent that is thinking is still there. High-
 * frequency presence has no dependency on HostSnapshot or its subscribers.
 */
export class PlaceActivityStore {
  readonly #values = new Map<string, readonly PlaceActivity[]>();
  readonly #listeners = new Map<string, Set<() => void>>();
  readonly #anyListeners = new Set<() => void>();
  readonly #taskOrders = new Map<string, number>();
  readonly #marks = new Map<string, { generation: number; seq: number }>();
  /**
   * Where each Run acted last. Runs, not threads: an unlisted delegated Run
   * carries its ancestor's thread id while it works in a place of its own.
   */
  readonly #runPlaces = new Map<string, { placeKey: string; order: number }>();
  /**
   * Until when (this device's clock) each record waits for its tab to be listed. A notice can
   * outrun the tab list that names its new tab; it is held for its own acting window, then let go
   * only if the tab is still not listed.
   */
  readonly #listedBy = new WeakMap<PlaceActivity, number>();
  readonly #now: () => number;
  constructor(now: () => number = Date.now) {
    this.#now = now;
  }
  readonly get = (key: string): readonly PlaceActivity[] => this.#values.get(key) ?? empty;
  readonly subscribe = (key: string, listener: () => void): (() => void) => {
    const listeners = this.#listeners.get(key) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.#listeners.delete(key);
    };
  };
  /** Every place an agent is present in now: the few there are, however many tabs are open. */
  readonly places = (): Iterable<string> => this.#values.keys();
  /** Told when any place's presence changes. */
  readonly subscribeAny = (listener: () => void): (() => void) => {
    this.#anyListeners.add(listener);
    return () => this.#anyListeners.delete(listener);
  };
  apply(input: unknown): void {
    const notice = TabPlaceActivityNoticeSchema.safeParse(input);
    if (!notice.success) return;
    const message = notice.data;
    const value = message.type === "host.place-activity" ? message.activity : message;
    const key: string = value.tabId;
    const elsewhere = this.#runPlaces.get(value.runId);
    // Places flush on separate timers, so a Run's older record from the place
    // it left can arrive after its newer one from the place it is in now.
    if (
      message.type === "host.place-activity" &&
      elsewhere &&
      elsewhere.placeKey !== key &&
      message.activity.order <= elsewhere.order
    )
      return;
    const actor = `${key}:${value.runId}`;
    const previous = this.#marks.get(actor);
    if (
      previous &&
      (value.generation < previous.generation ||
        (value.generation === previous.generation && value.seq <= previous.seq))
    )
      return;
    remember(this.#marks, actor, { generation: value.generation, seq: value.seq });
    if (message.type === "host.place-activity") {
      const taskKey = `${key}:${message.activity.threadId}`;
      const order = this.#taskOrders.get(taskKey);
      if (order !== undefined && message.activity.order <= order) return;
      remember(this.#taskOrders, taskKey, message.activity.order);
      remember(this.#runPlaces, value.runId, { placeKey: key, order: message.activity.order });
      if (elsewhere && elsewhere.placeKey !== key)
        this.#set(
          elsewhere.placeKey,
          this.get(elsewhere.placeKey).filter((activity) => activity.runId !== value.runId),
        );
    }
    const held = this.get(key).filter(
      (activity) =>
        activity.runId !== value.runId &&
        (message.type !== "host.place-activity" || activity.threadId !== message.activity.threadId),
    );
    if (message.type === "host.place-activity") {
      const record = { ...message.activity, placeKey: key };
      this.#listedBy.set(
        record,
        this.#now() + Math.max(0, message.activity.expiresAt - message.activity.at),
      );
      held.push(record);
    }
    this.#set(key, held);
  }
  /**
   * Drops presence in places that are unavailable, and in places still not listed once each
   * record's wait for its tab is over; a record whose tab is not listed yet stays.
   */
  reconcile(allowedPlaces: ReadonlySet<string> | PlaceActivityAllowed): void {
    const allowed: PlaceActivityAllowed =
      typeof allowedPlaces === "function" ? allowedPlaces : (key: string) => allowedPlaces.has(key);
    const now = this.#now();
    for (const [key, records] of this.#values) {
      const verdict = allowed(key);
      if (verdict === true) continue;
      this.#set(
        key,
        verdict === false
          ? []
          : records.filter((record) => (this.#listedBy.get(record) ?? 0) > now),
      );
    }
  }
  clear(): void {
    for (const key of this.#values.keys()) this.#set(key, []);
    this.#marks.clear();
    this.#taskOrders.clear();
    this.#runPlaces.clear();
  }
  dispose(): void {
    this.clear();
    this.#listeners.clear();
    this.#anyListeners.clear();
  }
  #set(key: string, values: readonly PlaceActivity[]): void {
    const current = this.#values.get(key);
    if (!values.length && !current) return;
    if (current && values.length === current.length && values.every((v, i) => v === current[i]))
      return;
    if (values.length) this.#values.set(key, values);
    else this.#values.delete(key);
    for (const listener of this.#listeners.get(key) ?? []) listener();
    for (const listener of this.#anyListeners) listener();
  }
}

function remember<V>(ledger: Map<string, V>, key: string, value: V): void {
  ledger.delete(key);
  ledger.set(key, value);
  if (ledger.size > ledgerLimit) ledger.delete(ledger.keys().next().value!);
}

/** Where one record puts its agent's cursor on a drawn picture. */
export type PlaceActivityPoint =
  | { readonly kind: "point"; readonly x: number; readonly y: number }
  | { readonly kind: "hidden" }
  | { readonly kind: "unknown" };

/** The geometry a picture is drawn in: a media picture's, or a native page's placement. */
export type PlaceActivityGeometry = Pick<
  BrowserPictureGeometry,
  "capture" | "surfaceId" | "viewportHeight" | "viewportWidth"
> & { readonly geometryRevision?: number | undefined };

const unknownPoint: PlaceActivityPoint = { kind: "unknown" };
const hiddenPoint: PlaceActivityPoint = { kind: "hidden" };

/**
 * A pointer is a fraction of the page's view, valid only against the exact
 * geometry it was measured in. It is re-normalised into the captured region,
 * and a point outside that region is hidden. A record without a valid pointer
 * says nothing about where the cursor is: `unknown` keeps it where it was.
 */
export function placeActivityPoint(
  activity: WireActivity,
  geometry: PlaceActivityGeometry,
): PlaceActivityPoint {
  if (
    activity.tabId !== geometry.surfaceId ||
    activity.geometryRevision !== geometry.geometryRevision ||
    !activity.pointer
  )
    return unknownPoint;
  const region = geometry.capture;
  if (!region) return { kind: "point", x: activity.pointer.x, y: activity.pointer.y };
  const x = (activity.pointer.x * geometry.viewportWidth) / region.width;
  const y = (activity.pointer.y * geometry.viewportHeight) / region.height;
  return x <= 1 && y <= 1 ? { kind: "point", x, y } : hiddenPoint;
}

/**
 * A tab's occupants, each task marked acting while the Host reports its Run acting there now. A
 * connected agent has no Run: whether it acts is its live record's word (`placeAgents`).
 */
export function actingOccupants<
  Occupant extends { readonly owner: WorkOwner; readonly acting: boolean },
>(
  occupants: readonly Occupant[],
  activity: readonly Pick<PlaceActivity, "threadId">[],
): readonly Occupant[] {
  if (activity.length === 0) return occupants;
  const acting = new Set(activity.map((record) => record.threadId as string));
  return occupants.map((occupant) =>
    occupant.owner.kind === "task" && acting.has(occupant.owner.threadId) && !occupant.acting
      ? { ...occupant, acting: true }
      : occupant,
  );
}
