import type { BrowserProfileId } from "@opensteer/core";
import {
  browserHistoryIconsMaxRefs,
  type BrowserHistory,
  type BrowserHistoryEntry,
  type BrowserHistoryIcons,
} from "@opensteer/protocol";
import type { ViewerIdentity } from "./viewer-scope.js";

/**
 * The person's newest pages across every profile they own, each naming its own: what New tab
 * reads, so its Recent and its matches never depend on the profile chosen for typing.
 */
export const everyProfile = "every-profile";

/**
 * Which history a surface reads: one profile's id, `everyProfile`, or null for Guest, which keeps
 * none. A profile's own view holds all it keeps; the view across profiles holds the newest pages
 * of them all, so the two are read and held apart.
 */
export type BrowserHistoryScope = string | null;

/** A page as the client holds it: naming its profile always, where an older Home left it implied. */
export type BrowserHistoryPage = BrowserHistoryEntry & { readonly profileId: BrowserProfileId };
type HeldIcon = BrowserHistory["icons"][number] & { readonly profileId: BrowserProfileId };
/** A scope's history as held: every page and icon naming its profile. */
interface HeldValue {
  readonly entries: readonly BrowserHistoryPage[];
  readonly icons: readonly HeldIcon[];
}

/**
 * The Host's answer for `scope`, each row naming its profile. An older Home reads one profile at a
 * time and names none: its rows are the profile asked for.
 */
function heldValue(value: BrowserHistory, scope: string): HeldValue {
  const implied = scope === everyProfile ? undefined : (scope as BrowserProfileId);
  const named = <Row extends { readonly profileId?: BrowserProfileId | undefined }>(
    rows: readonly Row[],
  ) =>
    rows.flatMap((row) => {
      const profileId = row.profileId ?? implied;
      return profileId ? [{ ...row, profileId }] : [];
    });
  return { entries: named(value.entries), icons: named(value.icons) };
}

interface HeldHistory {
  value: HeldValue;
  version: number;
  stale: boolean;
  /** The last read failed while connected; what is shown may not be the Host's history. */
  failed: boolean;
  /** A read succeeded, so an empty value is the Host's answer rather than nothing yet. */
  loaded: boolean;
  pending?: Promise<void>;
  mutations: Set<Promise<void>>;
}
const empty = (): HeldValue => ({ entries: [], icons: [] });
const emptyEntries: readonly BrowserHistoryPage[] = [];
const iconCacheLimit = 512;

/** A raster source, or a neutral mark when no image is available. */
export type BrowserFavicon = string | null;

interface IconIndex {
  /** Each profile's site's icon ref. */
  readonly bySite: ReadonlyMap<string, string>;
  /** Each ref, under a profile that keeps it: what reading its bytes asks the Host for. */
  readonly refs: ReadonlyMap<string, BrowserProfileId>;
}
/** A held history's icons, indexed once per value: tiles ask on every draw. */
const iconIndexes = new WeakMap<HeldValue, IconIndex>();
function iconIndex(value: HeldValue): IconIndex {
  let index = iconIndexes.get(value);
  if (!index) {
    index = {
      bySite: new Map(
        value.icons.map((icon) => [siteKey(icon.profileId, icon.origin), icon.iconRef]),
      ),
      refs: new Map(value.icons.map((icon) => [icon.iconRef, icon.profileId])),
    };
    iconIndexes.set(value, index);
  }
  return index;
}
function siteKey(profileId: string, origin: string): string {
  return `${profileId}\n${origin}`;
}

/** `value` without what `keep` leaves out, and without the icons of sites no page uses now. */
function keeping(value: HeldValue, keep: (entry: BrowserHistoryPage) => boolean): HeldValue {
  const entries = value.entries.filter(keep);
  const sites = new Set(
    entries.map((entry) => siteKey(entry.profileId, new URL(entry.url).origin)),
  );
  return {
    entries,
    icons: value.icons.filter((icon) => sites.has(siteKey(icon.profileId, icon.origin))),
  };
}

/**
 * Host-owned history, fetched only by the surfaces that display it. Each scope is held apart; a
 * change to one profile is a change to the view across profiles too, so both follow it.
 */
export class BrowserHistoryClient {
  readonly #held = new Map<string, HeldHistory>();
  // Undefined reserves an in-flight read; null is a completed miss, retried on history refresh.
  readonly #icons = new Map<string, BrowserFavicon | undefined>();
  /** Refs to read at the next microtask, each under a profile that keeps it. */
  #queued: Map<string, string> | null = null;
  readonly #listeners = new Set<() => void>();
  #viewer = "";
  #generation = 0;
  #revision = 0;
  #connected = false;
  readonly ports: {
    /** One profile's history, or with no profile the person's across every profile. */
    get(profileId: string | undefined): Promise<BrowserHistory>;
    /** Icons by ref, as `profileId` keeps them: every Home answers a read that names its profile. */
    icons(profileId: string, iconRefs: string[]): Promise<BrowserHistoryIcons>;
    remove(profileId: string, url: string): Promise<void>;
    clear(profileId: string): Promise<void>;
  };
  constructor(ports: BrowserHistoryClient["ports"]) {
    this.ports = ports;
  }
  readonly getRevision = () => this.#revision;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  #publish(): void {
    this.#revision++;
    for (const listener of this.#listeners) listener();
  }
  #hold(scope: string): HeldHistory {
    let state = this.#held.get(scope);
    if (!state) {
      state = {
        value: empty(),
        version: 0,
        stale: false,
        failed: false,
        loaded: false,
        mutations: new Set(),
      };
      this.#held.set(scope, state);
    }
    return state;
  }
  /** The held scopes a change to `profileId` reaches: its own, and the view across profiles. */
  #reaching(profileId: string): string[] {
    return [profileId, everyProfile].filter((scope) => this.#held.has(scope));
  }
  setScope(viewer: ViewerIdentity | null): void {
    const key = viewer ? JSON.stringify([viewer.deploymentId, viewer.userId]) : "";
    if (key === this.#viewer) return;
    this.#viewer = key;
    this.#generation++;
    this.#held.clear();
    this.#icons.clear();
    this.#queued = null;
    this.#publish();
  }
  setConnected(connected: boolean): void {
    const reconnected = connected && !this.#connected;
    if (!connected && this.#connected)
      for (const state of this.#held.values()) {
        state.version++;
        delete state.pending;
      }
    this.#connected = connected;
    if (reconnected) for (const scope of this.#held.keys()) void this.load(scope);
  }
  failed(scope: BrowserHistoryScope): boolean {
    return (scope && this.#held.get(scope)?.failed) || false;
  }
  loaded(scope: BrowserHistoryScope): boolean {
    return (scope && this.#held.get(scope)?.loaded) || false;
  }
  /** The scope's pages, newest first; each names the profile it was loaded in. */
  entries(scope: BrowserHistoryScope): readonly BrowserHistoryPage[] {
    return (scope && this.#held.get(scope)?.value.entries) || emptyEntries;
  }
  /** The ref of the icon `profileId` keeps for `url`'s site, from whichever scope holds it. */
  iconRef(profileId: string | null, url: string): string | null {
    if (!profileId) return null;
    const key = siteKey(profileId, new URL(url).origin);
    for (const state of this.#held.values()) {
      const ref = iconIndex(state.value).bySite.get(key);
      if (ref) return ref;
    }
    return null;
  }
  changed(profileId: string): void {
    for (const scope of this.#reaching(profileId)) {
      this.#held.get(scope)!.stale = true;
      if (this.#listeners.size > 0) void this.load(scope);
    }
  }
  /** A change that could not name its profile may be to any held here. */
  changedAll(): void {
    for (const [scope, state] of this.#held) {
      state.stale = true;
      if (this.#listeners.size > 0) void this.load(scope);
    }
  }
  load(scope: BrowserHistoryScope): Promise<void> {
    if (!this.#viewer || !scope) return Promise.resolve();
    const state = this.#hold(scope);
    if (state.pending) return state.pending;
    state.stale = false;
    const version = state.version;
    const current = () => this.#held.get(scope) === state && state.version === version;
    const pending = Promise.allSettled(state.mutations)
      .then(() =>
        current() ? this.ports.get(scope === everyProfile ? undefined : scope) : undefined,
      )
      .then((value) => {
        if (!value || !current()) return;
        state.value = heldValue(value, scope);
        state.failed = false;
        state.loaded = true;
        for (const { iconRef } of state.value.icons)
          if (this.#icons.get(iconRef) === null) this.#icons.delete(iconRef);
        this.#publish();
      })
      .catch(() => {
        // While disconnected the connection explains it, and reconnecting rereads.
        if (!current() || state.failed || !this.#connected) return;
        state.failed = true;
        this.#publish();
      })
      .finally(() => {
        if (state.pending !== pending) return;
        delete state.pending;
        // A notice received during this read may describe data it did not include.
        if (this.#held.get(scope) === state && state.stale && this.#listeners.size > 0)
          void this.load(scope);
      });
    state.pending = pending;
    return pending;
  }
  /**
   * The icon `iconRef` names, once read; null while it is read, and for a ref no held history
   * keeps. A ref names the icon's bytes, so one read serves it in every profile.
   */
  icon(iconRef: string | null): BrowserFavicon {
    if (!this.#viewer || !iconRef) return null;
    let profileId: string | undefined;
    for (const state of this.#held.values()) {
      profileId = iconIndex(state.value).refs.get(iconRef);
      if (profileId) break;
    }
    if (!profileId) return null;
    if (this.#icons.has(iconRef)) return this.#icons.get(iconRef) ?? null;
    this.#icons.set(iconRef, undefined);
    if (this.#queued) this.#queued.set(iconRef, profileId);
    else {
      const queued = new Map([[iconRef, profileId]]);
      this.#queued = queued;
      queueMicrotask(() => {
        if (this.#queued !== queued) return;
        this.#queued = null;
        const byProfile = new Map<string, string[]>();
        for (const [ref, profile] of queued) {
          const refs = byProfile.get(profile);
          if (refs) refs.push(ref);
          else byProfile.set(profile, [ref]);
        }
        for (const [profile, refs] of byProfile)
          for (let i = 0; i < refs.length; i += browserHistoryIconsMaxRefs)
            void this.#fetchIcons(profile, refs.slice(i, i + browserHistoryIconsMaxRefs));
      });
    }
    return null;
  }
  async #fetchIcons(profileId: string, refs: string[]): Promise<void> {
    const generation = this.#generation;
    let icons: BrowserHistoryIcons["icons"] = [];
    try {
      ({ icons } = await this.ports.icons(profileId, refs));
    } catch {
      // Cache misses too, until a history refresh or cache eviction.
    }
    if (generation !== this.#generation) return;
    for (const ref of refs) this.#icons.set(ref, null);
    for (const { iconRef, favicon } of icons) this.#icons.set(iconRef, favicon);
    const settled = [...this.#icons].filter(([, favicon]) => favicon !== undefined);
    for (const [ref] of settled.slice(0, -iconCacheLimit)) this.#icons.delete(ref);
    this.#publish();
  }
  /** Forgets `url` from `profileId`'s history, here at once and then on the Host. */
  remove(profileId: string | null, url: string): Promise<void> {
    return this.#mutate(
      profileId,
      (entry) => entry.profileId !== profileId || entry.url !== url,
      () => this.ports.remove(profileId!, url),
    );
  }
  /** Forgets `profileId`'s whole history, here at once and then on the Host. */
  clear(profileId: string | null): Promise<void> {
    return this.#mutate(
      profileId,
      (entry) => entry.profileId !== profileId,
      () => this.ports.clear(profileId!),
    );
  }
  async #mutate(
    profileId: string | null,
    keep: (entry: BrowserHistoryPage) => boolean,
    dispatch: () => Promise<void>,
  ): Promise<void> {
    if (!this.#viewer || !profileId) return;
    // The profile's own view is held even unread, so a read that starts meanwhile waits for this.
    this.#hold(profileId);
    const states = this.#reaching(profileId).map(
      (scope) => [scope, this.#held.get(scope)!] as const,
    );
    for (const [, state] of states) {
      state.value = keeping(state.value, keep);
      state.version++;
      delete state.pending;
    }
    const [, own] = states[0]!;
    const mutation = Promise.resolve().then(() =>
      this.#held.get(profileId) === own ? dispatch() : undefined,
    );
    for (const [, state] of states) state.mutations.add(mutation);
    this.#publish();
    try {
      await mutation;
    } catch (error) {
      const reset = states.filter(([scope, state]) => this.#held.get(scope) === state);
      if (!reset.length) throw error;
      for (const [, state] of reset) state.value = empty();
      this.#publish();
      for (const [scope] of reset) void this.load(scope);
      throw error;
    } finally {
      for (const [, state] of states) state.mutations.delete(mutation);
    }
  }
  /** The profile is gone: its own view goes, and its pages leave the view across profiles. */
  drop(profileId: string): void {
    this.#held.delete(profileId);
    const every = this.#held.get(everyProfile);
    if (every) {
      every.value = keeping(every.value, (entry) => entry.profileId !== profileId);
      every.version++;
      delete every.pending;
      every.stale = true;
      if (this.#listeners.size > 0) void this.load(everyProfile);
    }
    this.#publish();
  }
  dispose(): void {
    this.setScope(null);
    this.#listeners.clear();
  }
}
