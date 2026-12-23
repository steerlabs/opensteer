import { utf8ByteLength } from "@opensteer/core";
import {
  personalResourceKinds,
  personalResourceReadCeilingBytes,
  pluginChangeResources,
  type PersonalResourceKind,
  type PersonalResourceRevisions,
  type PersonalResourceDetailSchema,
} from "@opensteer/protocol/resources";
import type { z } from "zod";
import type { PersonalResourcePort } from "./scoped-personal-stream.js";
import { FencedReads, type FencedRead } from "./fenced-reads.js";

type Detail = z.infer<typeof PersonalResourceDetailSchema>;
type Page =
  | { readonly ok: true; readonly data: Detail }
  | { readonly ok: false; readonly error: { readonly code?: string; readonly message: string } };

/** Kinds whose revision is the whole news: a consumer rereads its own view when it moves. */
const signalKinds: ReadonlySet<PersonalResourceKind> = new Set(pluginChangeResources);
/**
 * A safety net only: the most one read of an inventory may accumulate, as its pages arrive, before
 * it is taken for a runaway. Past it the read installs nothing, the last complete inventory stays,
 * and the kind is reported unreadable, so the screen offers "Couldn't load… Try again". Real
 * inventories are a few KiB an entry; this is far above any of them, and the largest row the Host
 * serves alone.
 */
export const inventoryReadCeilingBytes = personalResourceReadCeilingBytes;
/**
 * The kinds a Runner's connection moves. The Host bumps them on every connect and disconnect; a
 * reread waits this long after the first such push, so a burst of connect/inventory updates or a
 * rapid flap coalesces into one read without adding multi-second startup lag. A first read, a new
 * Host boot and an attach never wait. Tabs, which people change, are read at once.
 */
export const runnerSettleMs = 150;
const runnerKinds: ReadonlySet<PersonalResourceKind> = new Set([
  "machine",
  "environment",
  "harness-catalog",
  "browser-availability",
  "browser-placement",
]);
/** How long a reader that unmounted keeps its kinds watched, so navigating back reads nothing. */
export const readerGraceMs = 5_000;
/** How long a read made outside any reader (an effect, a handler, a controller) keeps its kind watched. */
export const ambientLeaseMs = 30_000;

/** What one reader read: held while it is open, and for a grace after its last close. */
export interface ResourceInterest {
  hold(kind: PersonalResourceKind): void;
  open(): void;
  close(): void;
}

export interface PersonalResourceReadOptions {
  /** The page at `cursor`, or the first: only what changed since the inventory `since` names. */
  read(
    kind: PersonalResourceKind,
    from: { readonly cursor?: string; readonly since?: string },
    signal: AbortSignal,
  ): Promise<Page>;
  /**
   * Install one read as one change: a kind's complete inventory, every page of it, or with
   * `removed` only the rows that changed since the one installed.
   */
  apply(
    pages: readonly Detail["data"][],
    read: {
      readonly revision: string;
      readonly removed: readonly string[] | undefined;
      /** The Host has moved on since; another read is coming. */
      readonly behind: boolean;
    },
  ): void;
  /** The app is in front; a background app reads nothing. */
  canRead(): boolean;
  /** The watched kinds changed. */
  watchChanged(): void;
  /** A kind's first complete read for this viewer landed. */
  loaded?(kind: PersonalResourceKind): void;
  /** The Host moved past what this client installed; its next read is coming. */
  behind?(kind: PersonalResourceKind): void;
  /** Whether a kind's newest read could not be installed (too large, or malformed). */
  unreadable?(kind: PersonalResourceKind, unreadable: boolean): void;
}

/**
 * The Host pushes only `{kind: revision}`; this reads a kind's detail when a
 * surface watches it and the pushed revision differs from the one installed.
 * Reads are fenced (`FencedReads`): one per kind, judged when it lands against
 * the newest push; all of a kind's pages install together, as one change, and
 * only while nothing newer arrived; a failure retries with backoff while the
 * kind is watched. A kind is watched while a reader that read it is mounted.
 */
export class PersonalResourceReads implements PersonalResourcePort {
  readonly #options: PersonalResourceReadOptions;
  readonly #listeners = new Map<PersonalResourceKind, Set<() => void>>();
  readonly #known = new Map<PersonalResourceKind, string>();
  readonly #installed = new Map<PersonalResourceKind, string>();
  /** What the Host calls the inventory installed, for a kind it can tell the changes of. */
  readonly #states = new Map<PersonalResourceKind, string>();
  readonly #installCount = new Map<PersonalResourceKind, number>();
  /** When each ambient lease ends, unless it is read again first. */
  readonly #leases = new Map<PersonalResourceKind, number>();
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  readonly #unreadableKinds = new Set<PersonalResourceKind>();
  /** Each kind's last read that ended in a failure no retry can mend, until another read starts. */
  readonly #failures = new Map<PersonalResourceKind, unknown>();
  /** Each kind's read in flight, settled once it installs or gives up. */
  readonly #inFlight = new Map<PersonalResourceKind, Promise<void>>();
  /** A Runner kind's pending reread, from its first push within the settle window. */
  readonly #settling = new Map<PersonalResourceKind, ReturnType<typeof setTimeout>>();
  /** The older revision a read last answered after a newer push, so it is not reread forever. */
  readonly #behind = new Map<PersonalResourceKind, string>();
  #viewer = 0;
  readonly #reads = new FencedReads({ epoch: () => String(this.#viewer) });

  constructor(options: PersonalResourceReadOptions) {
    this.#options = options;
  }

  watch(kind: PersonalResourceKind, listener: () => void) {
    const listeners = this.#listeners.get(kind) ?? new Set<() => void>();
    const added = listeners.size === 0;
    listeners.add(listener);
    this.#listeners.set(kind, listeners);
    if (added) this.#options.watchChanged();
    this.#read(kind);
    return () => {
      if (!listeners.delete(listener) || listeners.size) return;
      this.#listeners.delete(kind);
      this.#reads.stop(kind);
      this.#options.watchChanged();
    };
  }

  /** The Host's latest revision of a kind this client watches. */
  revision(kind: PersonalResourceKind) {
    return this.#known.get(kind);
  }

  interests() {
    const interests = [...this.#listeners.keys()];
    const installed: PersonalResourceRevisions = {};
    for (const kind of interests) {
      const revision = this.#installed.get(kind);
      if (revision !== undefined) installed[kind] = revision;
    }
    return { interests, installed };
  }

  /**
   * `reply` marks the Host's answer to this client's attach or watch: what moved while it was
   * away, read at once, never held in the settle window. Every other frame is a live push.
   */
  changed(revisions: PersonalResourceRevisions, reply = false) {
    for (const [kind, revision] of Object.entries(revisions) as [PersonalResourceKind, string][]) {
      this.#known.set(kind, revision);
      if (signalKinds.has(kind)) this.#installed.set(kind, revision);
      else if (this.#installed.has(kind) && this.#installed.get(kind) !== revision)
        this.#options.behind?.(kind);
      // What flies is judged when it lands: older than this push, it installs nothing.
      const installed = this.#installed.get(kind);
      // Only a live push of a Runner kind waits; the Host's reply to an attach is read at once.
      if (
        runnerKinds.has(kind) &&
        installed !== undefined &&
        sameBoot(installed, revision) &&
        !reply
      )
        this.#settle(kind);
      else this.#read(kind);
      for (const listener of this.#listeners.get(kind) ?? []) listener();
    }
  }

  /** Read every watched kind that is behind, as after attaching or returning to the front. */
  resume() {
    for (const kind of this.#listeners.keys()) this.#read(kind);
  }

  abort() {
    for (const kind of personalResourceKinds) this.#reads.stop(kind);
  }

  /** A kind whose data lives only with its listeners is read again by the next one. */
  forget(kind: PersonalResourceKind) {
    this.#installed.delete(kind);
  }

  /** Not all of a read could be taken in: the next is of the whole inventory, which tells it again. */
  readWhole(kind: PersonalResourceKind) {
    this.#states.delete(kind);
  }

  /** A reader (a mounted selection, a subscription): what it reads stays watched while it is open. */
  interest(): ResourceInterest {
    const held = new Map<PersonalResourceKind, () => void>();
    let opened = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const disarm = () => {
      if (timer === undefined) return;
      clearTimeout(timer);
      this.#timers.delete(timer);
      timer = undefined;
    };
    const arm = () => {
      disarm();
      timer = setTimeout(() => {
        this.#timers.delete(timer!);
        timer = undefined;
        const releases = [...held.values()];
        held.clear();
        for (const release of releases) release();
      }, readerGraceMs);
      this.#timers.add(timer);
    };
    return {
      hold: (kind) => {
        // Its own registration: a listener shared with another reader would let either end both.
        if (!held.has(kind))
          held.set(
            kind,
            this.watch(kind, () => undefined),
          );
        // Read by a render that never mounted: it lets go after the grace.
        if (opened === 0 && timer === undefined) arm();
      },
      open: () => {
        opened++;
        disarm();
      },
      close: () => {
        if (opened > 0 && --opened === 0) arm();
      },
    };
  }

  /**
   * A read outside any reader: the kind stays watched for a while after the latest such read. Every
   * read of a snapshot field may come here, thousands in one render, so reading again only moves
   * the lease's end: its one timer finds the new end when it fires.
   */
  lease(kind: PersonalResourceKind) {
    const held = this.#leases.has(kind);
    this.#leases.set(kind, Date.now() + ambientLeaseMs);
    if (held) return;
    const release = this.watch(kind, () => undefined);
    const endIn = (ms: number) => {
      const timer = setTimeout(() => {
        this.#timers.delete(timer);
        const left = this.#leases.get(kind)! - Date.now();
        if (left > 0) return endIn(left);
        this.#leases.delete(kind);
        release();
      }, ms);
      this.#timers.add(timer);
    };
    endIn(ambientLeaseMs);
  }

  /** Ends every grace, lease and settle timer; the client is closing. */
  dispose() {
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.#settling.clear();
    this.abort();
  }

  #settle(kind: PersonalResourceKind) {
    if (this.#settling.has(kind)) return;
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      this.#settling.delete(kind);
      this.#read(kind);
    }, runnerSettleMs);
    this.#timers.add(timer);
    this.#settling.set(kind, timer);
  }

  /**
   * Another viewer or history: nothing read or in flight belongs to it. What screens show stays
   * watched, so `resume()` reads it again for whoever is attached next.
   */
  reset() {
    this.#viewer++;
    for (const timer of this.#settling.values()) {
      clearTimeout(timer);
      this.#timers.delete(timer);
    }
    this.#settling.clear();
    this.abort();
    this.#known.clear();
    this.#installed.clear();
    this.#states.clear();
    this.#behind.clear();
    // The next viewer or history reports its own failures.
    this.#unreadableKinds.clear();
    this.#failures.clear();
  }

  #read(kind: PersonalResourceKind) {
    // A read now (a new reader, an attach, the app in front) takes over a settling reread.
    const settling = this.#settling.get(kind);
    if (settling !== undefined) {
      clearTimeout(settling);
      this.#timers.delete(settling);
      this.#settling.delete(kind);
    }
    const known = this.#known.get(kind);
    const installed = this.#installed.get(kind);
    // A kind not read yet is read at once, beside the socket's attach, so a cold start paints it
    // with the shell; the Host's revision push then matches and reads nothing more.
    if (
      signalKinds.has(kind) ||
      (installed !== undefined && installed === known) ||
      // One in flight is judged against the newest push when it lands.
      this.#reads.busy(kind) ||
      !this.#listeners.has(kind) ||
      !this.#options.canRead()
    )
      return;
    void this.#start(kind);
  }

  #start(kind: PersonalResourceKind): Promise<void> {
    const observed = () => this.#listeners.has(kind) && this.#options.canRead();
    this.#failures.delete(kind);
    const flying: Promise<void> = this.#reads
      .request(kind, (read) => this.#job(kind, read), { observed })
      // Only a failure no retry can mend settles the request with an error: kept for a command
      // waiting on the kind, which then stops at once rather than asking again.
      .catch((error: unknown) => {
        this.#failures.set(kind, error);
        // Whatever the cause (too large, malformed, refused by the Host), the screens that read
        // this kind say they could not, instead of showing the last inventory as if current.
        this.#markUnreadable(kind);
      })
      .finally(() => {
        if (this.#inFlight.get(kind) === flying) this.#inFlight.delete(kind);
      });
    this.#inFlight.set(kind, flying);
    return flying;
  }

  /**
   * For a command that needs a kind's current value: settles once the kind holds the newest
   * revision this client has heard of. A read that cannot finish within `boundMs` (failing,
   * retrying, or the app behind) rejects, so the command fails with a clear error instead of
   * waiting on the resource owner. Commands that need no kind never call this.
   */
  async current(kind: PersonalResourceKind, boundMs: number) {
    this.lease(kind);
    const ready = () => {
      const installed = this.#installed.get(kind);
      const known = this.#known.get(kind);
      return installed !== undefined && (known === undefined || known === installed);
    };
    const deadline = Date.now() + boundMs;
    while (!ready()) {
      this.#read(kind);
      const flying = this.#inFlight.get(kind);
      const left = deadline - Date.now();
      if (!flying || left <= 0) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        flying,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, left);
        }),
      ]);
      clearTimeout(timer);
      // The read ended in a failure no retry can mend: the command fails with it, now.
      if (this.#failures.has(kind)) throw this.#failures.get(kind);
      if (Date.now() >= deadline) break;
    }
    if (!ready())
      throw Object.assign(
        new Error("Opensteer couldn't read this information from your computer. Try again."),
        { code: "unavailable" as const },
      );
  }

  /**
   * Reads a kind fresh from the Host and waits until that read has installed.
   * Used by workflows that act on what the Host just committed outside this
   * client's stream (an enrollment, a conflict retry) without waiting on a push
   * or its settle window.
   */
  async refresh(kind: PersonalResourceKind, boundMs: number) {
    if (signalKinds.has(kind)) return;
    const hadSlot = this.#reads.busy(kind);
    const viewer = this.#viewer;
    const installedBefore = this.#installCount.get(kind) ?? 0;
    this.lease(kind);
    const settling = this.#settling.get(kind);
    if (settling !== undefined) {
      clearTimeout(settling);
      this.#timers.delete(settling);
      this.#settling.delete(kind);
    }
    if (!this.#options.canRead())
      throw Object.assign(
        new Error("Opensteer couldn't read this information from your computer. Try again."),
        { code: "unavailable" as const },
      );
    const flying = (!hadSlot ? this.#inFlight.get(kind) : undefined) ?? this.#start(kind);
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      flying.then(() => {
        settled = true;
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, boundMs);
      }),
    ]);
    clearTimeout(timer);
    if (this.#failures.has(kind)) throw this.#failures.get(kind);
    if (
      !settled ||
      this.#viewer !== viewer ||
      (this.#installCount.get(kind) ?? 0) <= installedBefore
    )
      throw Object.assign(
        new Error("Opensteer couldn't read this information from your computer. Try again."),
        { code: "unavailable" as const },
      );
  }

  /** A Host answer no retry can mend: reported, and read again on the kind's next revision. */
  #markUnreadable(kind: PersonalResourceKind) {
    if (this.#unreadableKinds.has(kind)) return;
    this.#unreadableKinds.add(kind);
    this.#options.unreadable?.(kind, true);
  }

  /** Try again, from a screen that said it could not load the kind. */
  retry(kind: PersonalResourceKind) {
    this.#failures.delete(kind);
    this.#read(kind);
  }

  #unreadable(kind: PersonalResourceKind, detail: string) {
    this.#markUnreadable(kind);
    return Object.assign(new Error(`The Host's ${kind} inventory ${detail}.`), {
      code: "invalid-response",
    });
  }

  /**
   * One read of a kind, installed as one change: what changed since the inventory installed, where
   * the Host can tell, or else every page of the inventory. An inventory that later reads build on
   * is installed even once the Host has moved past it, so constant change cannot keep it away; any
   * other only while nothing newer has arrived.
   */
  async #job(kind: PersonalResourceKind, read: FencedRead) {
    const pages: Detail[] = [];
    let cursor: string | undefined;
    let since = this.#installed.has(kind) ? this.#states.get(kind) : undefined;
    let bytes = 0;
    const cursors = new Set<string>();
    for (;;) {
      const from = { ...(cursor ? { cursor } : {}), ...(since ? { since } : {}) };
      const page = await this.#options.read(kind, from, read.signal);
      if (!read.current()) return;
      if (!page.ok) {
        // A Home that moved to an older version knows no `since`: it is asked for everything.
        if (since && page.error.code === "bad_request") {
          since = undefined;
          this.#states.delete(kind);
          continue;
        }
        throw Object.assign(new Error(page.error.message), page.error);
      }
      since = undefined;
      if (page.data.data.kind !== kind)
        throw this.#unreadable(kind, `answered a ${page.data.data.kind}`);
      bytes += utf8ByteLength(JSON.stringify(page.data));
      if (bytes > inventoryReadCeilingBytes)
        throw this.#unreadable(kind, "exceeds the read ceiling");
      if (page.data.next && cursors.has(page.data.next))
        throw this.#unreadable(kind, "repeats a cursor");
      pages.push(page.data);
      if (page.data.next === null) break;
      cursors.add(page.data.next);
      cursor = page.data.next;
    }
    if (!read.current()) return;
    const { removed, revision, state } = pages.at(-1)!;
    const known = this.#known.get(kind);
    // The Host pushed something newer while this read flew: it reads again, once; a second
    // identical answer waits for the next push rather than spin.
    const behind = known !== undefined && newerRevision(known, revision);
    if (!behind) this.#behind.delete(kind);
    else if (this.#behind.get(kind) !== revision) {
      this.#behind.set(kind, revision);
      this.#reads.changed(kind);
    }
    if (behind && state === undefined) return;
    if (state === undefined) this.#states.delete(kind);
    else this.#states.set(kind, state);
    this.#options.apply(
      pages.map((page) => page.data),
      { revision, removed, behind },
    );
    if (this.#unreadableKinds.delete(kind)) this.#options.unreadable?.(kind, false);
    const first = !this.#installed.has(kind);
    this.#installed.set(kind, revision);
    this.#installCount.set(kind, (this.#installCount.get(kind) ?? 0) + 1);
    // Installed with no push since it began, so it is at least as new as anything pushed before.
    if (!behind) this.#known.set(kind, revision);
    if (first) this.#options.loaded?.(kind);
  }
}

/** Whether two revisions come from one Host boot, where a push may be a Runner's flap. */
function sameBoot(a: string, b: string) {
  return a.split(".")[1] === b.split(".")[1];
}

/**
 * Whether `a` is a later revision than `b`. Only revisions of one Host boot compare: the durable
 * sequence, then the boot's runtime counter. Across boots any difference counts as newer, so the
 * client reads again rather than keep what an older boot said.
 */
export function newerRevision(a: string, b: string): boolean {
  if (a === b) return false;
  const [durableA, bootA, countA] = a.split(".");
  const [durableB, bootB, countB] = b.split(".");
  if (bootA !== undefined && bootB !== undefined && bootA !== bootB) return true;
  const durable = BigInt(durableA!) - BigInt(durableB!);
  if (durable !== 0n) return durable > 0n;
  return Number(countA ?? 0) > Number(countB ?? 0);
}
