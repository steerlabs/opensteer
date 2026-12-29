import { z } from "zod";
import type { MessageOutboxScope } from "./message-outbox.js";
import { startPagePinLimit, togglePinnedItem } from "./start-page-library.js";
import type { BrowserIdentityChoice } from "./start-page-model.js";
import type { ViewerIdentity } from "./viewer-scope.js";

export interface BrowserPreferencesStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  keys(): readonly string[];
  /** Remove a whole sign-out scope in one replacement where storage supports it. */
  removeWhere?(matches: (key: string) => boolean): void;
  /** Until the first read, hold additions by value. Null means numbered slots are ready. */
  pendingPins?(prefix: string, next?: readonly string[]): readonly string[] | null;
  /**
   * Calls back with the key another window of this app just changed in the same storage, or null
   * when it cleared everything. Absent where nothing else shares the storage.
   */
  subscribe?(listener: (key: string | null) => void): () => void;
}

const startPagePinKeyMax = 400;

/** Removes saved browsing choices belonging to `scope`. */
export function clearBrowserPreferences(
  storage: BrowserPreferencesStorage,
  scope: MessageOutboxScope,
): void {
  // Deployment ids (`dep_…`) are unchanged by URI and JSON encoding, and every key delimits them.
  const hasId = (key: string, id: string) => key.includes(`:${id}:`) || key.includes(`["${id}",`);
  try {
    const matches = (key: string) =>
      "only" in scope ? hasId(key, scope.only) : ![...scope.except].some((id) => hasId(key, id));
    if (storage.removeWhere) storage.removeWhere(matches);
    else for (const key of storage.keys()) if (matches(key)) storage.removeItem(key);
  } catch {
    /* Storage may be unavailable; in-memory preferences reset when the client detaches. */
  }
}

const browserIdentityChoiceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("profile"), profileId: z.string().min(1).max(200) }),
  z.strictObject({ kind: z.literal("guest") }),
]);

function sameBrowserChoice(
  a: BrowserIdentityChoice | null,
  b: BrowserIdentityChoice | null,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind === "guest" || a.profileId === (b as typeof a).profileId;
}

/** Device-local preference scoped to the signed-in person and deployment. */
export class BrowserPreferences {
  #scope: ViewerIdentity | null = null;
  /** Null until a stored answer is read, since a phone may not be able to read it yet. */
  #suggesting: boolean | null = null;
  #choice: BrowserIdentityChoice | null = null;
  #choiceLoaded = false;
  #pinned: readonly string[] | null = null;
  #place: string | null = null;
  /** Null until it is chosen here or read. */
  #suggestsManager: boolean | null = null;
  readonly #listeners = new Set<() => void>();
  #unwatchStorage: (() => void) | null = null;
  readonly storage: BrowserPreferencesStorage | undefined;
  constructor(storage?: BrowserPreferencesStorage) {
    this.storage = storage;
    try {
      for (const key of storage?.keys() ?? [])
        if (
          [
            "opensteer.browsing-history.v2",
            "opensteer.browsing-history.v1",
            "opensteer.recent-sites.v1",
          ].some((prefix) => key.startsWith(prefix))
        )
          storage?.removeItem(key);
    } catch {
      /* Storage can be disabled. */
    }
  }
  setScope(scope: ViewerIdentity | null): void {
    if (scope?.deploymentId === this.#scope?.deploymentId && scope?.userId === this.#scope?.userId)
      return;
    this.#scope = scope;
    this.#choice = null;
    this.#choiceLoaded = false;
    this.#suggesting = null;
    this.#pinned = null;
    this.#place = null;
    this.#suggestsManager = null;
    this.#notify();
  }
  #key(): string | null {
    return this.#scope
      ? `opensteer.search-suggestions.v1:${JSON.stringify([this.#scope.deploymentId, this.#scope.userId])}`
      : null;
  }
  #choiceKey(): string | null {
    return this.#scope
      ? `opensteer.browse-with.v2:${encodeURIComponent(this.#scope.deploymentId)}:${encodeURIComponent(this.#scope.userId)}`
      : null;
  }
  #legacyChoiceKey(): string | null {
    return this.#scope
      ? `opensteer.browse-with.v1:${encodeURIComponent(this.#scope.deploymentId)}:${encodeURIComponent(this.#scope.userId)}`
      : null;
  }
  #readStoredChoice(): BrowserIdentityChoice | null | undefined {
    const key = this.#choiceKey();
    if (!key || !this.storage) return undefined;
    try {
      const raw = this.storage.getItem(key);
      if (raw !== null) {
        const legacyKey = this.#legacyChoiceKey();
        if (legacyKey && this.storage.getItem(legacyKey) !== null) {
          this.storage.removeItem(legacyKey);
        }
        if (raw.length <= 512) {
          const parsed = browserIdentityChoiceSchema.safeParse(JSON.parse(raw));
          if (parsed.success) return parsed.data;
        }
        return null;
      }
      // Migrate v1: save v2 before removing v1; if saving fails, retain v1 and keep the choice in memory.
      const legacyKey = this.#legacyChoiceKey();
      const legacyRaw = legacyKey ? this.storage.getItem(legacyKey) : null;
      if (legacyRaw !== null && legacyKey) {
        if (legacyRaw.length <= 512) {
          const parsed = browserIdentityChoiceSchema.safeParse(JSON.parse(legacyRaw));
          if (parsed.success && parsed.data.kind === "profile") {
            try {
              this.storage.setItem(key, JSON.stringify(parsed.data));
              this.storage.removeItem(legacyKey);
            } catch {
              /* Storage may be full: keep v1 intact and retain the parsed choice in memory. */
            }
            return parsed.data;
          }
        }
        try {
          this.storage.removeItem(legacyKey);
        } catch {
          /* Ignore cleanup failures for discarded v1 Guests or corrupt entries. */
        }
      }
      return null;
    } catch {
      /* A preference never prevents opening. */
      return undefined;
    }
  }
  /** The person's explicitly chosen browser identity on this device, cached for React subscriptions. */
  get browserChoice(): BrowserIdentityChoice | null {
    if (this.#choiceLoaded) return this.#choice;
    const stored = this.#readStoredChoice();
    if (stored !== undefined) {
      if (!sameBrowserChoice(this.#choice, stored)) this.#choice = stored;
      // Only cache non-null reads: mobile file storage returns null while temporarily unreadable,
      // and returning null directly is already referentially stable for React subscriptions.
      if (stored !== null) this.#choiceLoaded = true;
    }
    return this.#choice;
  }
  /**
   * Records an explicit browser identity pick on this device and notifies subscribers. Each pick is
   * its own object, so one made again is still told from the one before (`createLocalProfile`).
   */
  pickBrowser(choice: BrowserIdentityChoice): void {
    const normalized: BrowserIdentityChoice =
      choice.kind === "guest"
        ? { kind: "guest" }
        : { kind: "profile", profileId: choice.profileId };
    const changed = !this.#choiceLoaded || !sameBrowserChoice(this.#choice, normalized);
    this.#choice = normalized;
    this.#choiceLoaded = true;
    try {
      const key = this.#choiceKey();
      if (key) this.storage?.setItem(key, JSON.stringify(normalized));
      const legacyKey = this.#legacyChoiceKey();
      if (legacyKey) this.storage?.removeItem(legacyKey);
    } catch {
      /* The in-memory choice still applies. */
    }
    if (changed) this.#notify();
  }
  /** Clears the saved preference only if it currently names `profileId`. */
  forgetBrowser(profileId: string): void {
    const current = this.browserChoice;
    if (current?.kind !== "profile" || current.profileId !== profileId) return;
    this.#choice = null;
    this.#choiceLoaded = false;
    try {
      const key = this.#choiceKey();
      if (key) this.storage?.removeItem(key);
      const legacyKey = this.#legacyChoiceKey();
      if (legacyKey) this.storage?.removeItem(legacyKey);
    } catch {
      /* The in-memory change still applies. */
    }
    this.#notify();
  }
  /**
   * The place New tab last showed the apps of because the person chose it (`StartPagePlace.key`),
   * so the next New tab opens on it. Kept on this device for this person and this Opensteer.
   */
  get lastStartPagePlace(): string | null {
    try {
      const key = this.#placeKey();
      const raw = key ? this.storage?.getItem(key) : null;
      if (raw && raw.length <= startPagePinKeyMax) return raw;
    } catch {
      /* A preference never prevents opening. */
    }
    return this.#place;
  }
  set lastStartPagePlace(place: string | null) {
    this.#place = place;
    try {
      const key = this.#placeKey();
      if (key) {
        if (place) this.storage?.setItem(key, place);
        else this.storage?.removeItem(key);
      }
    } catch {
      /* The in-memory choice still applies. */
    }
  }
  #placeKey(): string | null {
    return this.#scope
      ? `opensteer.new-tab-place.v1:${encodeURIComponent(this.#scope.deploymentId)}:${encodeURIComponent(this.#scope.userId)}`
      : null;
  }
  /**
   * New tab's Favorites, in the person's order: item keys from
   * `startPageLibrary`, any kind mixed. Kept on this device for this person and
   * this Opensteer, one stored entry each so each stays small. Another window
   * of the app shares them: what it writes is read here as it lands.
   */
  get pinnedItems(): readonly string[] {
    if (this.#pinned) return this.#pinned;
    const pending = this.#pendingPins();
    if (pending) return pending;
    const read = this.#storedPins() ?? [];
    this.#pinned = read;
    return read;
  }
  set pinnedItems(keys: readonly string[]) {
    const next = keys
      .filter((key, index) => key.length <= startPagePinKeyMax && keys.indexOf(key) === index)
      .slice(0, startPagePinLimit);
    if (this.#pendingPins(next)) {
      this.#pinned = null;
      this.#notify();
      return;
    }
    this.#pinned = next;
    const prefix = this.#pinPrefix();
    try {
      if (prefix && this.storage) {
        // Write changed slots first so a refused addition leaves the saved list in place.
        const previous = new Map<string, string | null>();
        for (const key of this.storage.keys())
          if (key.startsWith(prefix)) previous.set(key, this.storage.getItem(key));
        for (const [at, value] of next.entries()) {
          const key = `${prefix}${at}`;
          if (previous.get(key) !== value) this.storage.setItem(key, value);
          previous.delete(key);
        }
        // Another window may already have reused a trailing slot for a new Favorite.
        for (const [key, value] of previous)
          if (this.storage.getItem(key) === value) this.storage.removeItem(key);
      }
    } catch {
      /* The in-memory pins still apply for this session. */
    }
    this.#notify();
  }
  /** Pins `key` at the end, or unpins it, over the pins as stored now; a full set takes no more. */
  togglePinnedItem(key: string): void {
    this.pinnedItems = togglePinnedItem(this.#currentPins(), key);
  }
  /** Apply the action offered by a menu, even if the list changed. False means the list is full. */
  setPinnedItem(key: string, pinned: boolean): boolean {
    const current = this.#currentPins();
    const next = current.includes(key) === pinned ? current : togglePinnedItem(current, key);
    // The first successful read can itself change the list the person sees.
    if (next === current) this.#notify();
    else this.pinnedItems = next;
    return next.includes(key) === pinned;
  }
  /** Unpins every one of `keys` that is pinned, over the pins as stored now. */
  forgetPinnedItems(keys: readonly string[]): void {
    const current = this.#currentPins();
    if (!keys.some((key) => current.includes(key))) return;
    this.pinnedItems = current.filter((key) => !keys.includes(key));
  }
  /** Calls back whenever pins, browser choice, search suggestions or manager suggestions change. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    // Another window's preferences are heard only while someone here is listening; without anyone,
    // the next read goes to storage again.
    if (this.#listeners.size === 1 && this.storage?.subscribe)
      this.#unwatchStorage = this.storage.subscribe((key) => {
        const pinPrefix = this.#pinPrefix();
        const choiceKey = this.#choiceKey();
        const legacyChoiceKey = this.#legacyChoiceKey();
        const suggestionsKey = this.#key();
        const pinsChanged = key === null || (pinPrefix !== null && key.startsWith(pinPrefix));
        const choiceChanged =
          key === null ||
          (choiceKey !== null && key === choiceKey) ||
          (legacyChoiceKey !== null && key === legacyChoiceKey);
        const managerChanged = key === null || key === this.#managerKey();
        const suggestionsChanged =
          key === null || (suggestionsKey !== null && key === suggestionsKey);
        if (!pinsChanged && !choiceChanged && !managerChanged && !suggestionsChanged) return;
        if (pinsChanged) this.#pinned = null;
        if (managerChanged) this.#suggestsManager = null;
        if (choiceChanged) this.#choiceLoaded = false;
        if (suggestionsChanged) this.#suggesting = null;
        this.#notify();
      });
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size > 0) return;
      if (this.#unwatchStorage) {
        this.#unwatchStorage();
        this.#unwatchStorage = null;
        // Drop the in-memory copies only when storage can supply them again on the next mount.
        if (this.#storedPins() !== null) this.#pinned = null;
        if (this.#readStoredChoice() !== undefined) this.#choiceLoaded = false;
        if (this.#readStoredSuggesting() !== undefined) this.#suggesting = null;
      }
    };
  };
  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
  /**
   * The pins as storage holds them now, so a change builds on what another window wrote since
   * this one last read; the pins held here when storage can't be read.
   */
  #currentPins(): readonly string[] {
    const pending = this.#pendingPins();
    if (pending) return pending;
    const stored = this.#storedPins();
    if (stored) this.#pinned = stored;
    return this.pinnedItems;
  }
  #pendingPins(next?: readonly string[]): readonly string[] | null {
    const prefix = this.#pinPrefix();
    return prefix ? (this.storage?.pendingPins?.(prefix, next) ?? null) : null;
  }
  #storedPins(): readonly string[] | null {
    const prefix = this.#pinPrefix();
    if (!prefix || !this.storage) return null;
    try {
      return this.storage
        .keys()
        .flatMap((key) => {
          if (!key.startsWith(prefix)) return [];
          const at = Number(key.slice(prefix.length));
          const value = this.storage!.getItem(key);
          return Number.isInteger(at) && value && value.length <= startPagePinKeyMax
            ? [{ at, value }]
            : [];
        })
        .sort((a, b) => a.at - b.at)
        .map(({ value }) => value)
        .filter((value, index, all) => all.indexOf(value) === index)
        .slice(0, startPagePinLimit);
    } catch {
      /* Without storage pins last for this session. */
      return null;
    }
  }
  #pinPrefix(): string | null {
    return this.#scope
      ? `opensteer.pinned.v1:${encodeURIComponent(this.#scope.deploymentId)}:${encodeURIComponent(this.#scope.userId)}:`
      : null;
  }
  #readStoredSuggesting(): boolean | null | undefined {
    const key = this.#key();
    if (!key || !this.storage) return undefined;
    try {
      const stored = this.storage.getItem(key);
      return stored === null ? null : stored !== "false";
    } catch {
      /* Storage can be disabled by the person. */
      return undefined;
    }
  }
  get showSearchSuggestions(): boolean {
    if (this.#suggesting === null) {
      const stored = this.#readStoredSuggesting();
      if (stored !== null && stored !== undefined) this.#suggesting = stored;
    }
    return this.#suggesting ?? true;
  }
  set showSearchSuggestions(enabled: boolean) {
    this.#suggesting = enabled;
    try {
      const key = this.#key();
      if (key) this.storage?.setItem(key, String(enabled));
    } catch {
      /* The in-memory preference still applies for this session. */
    }
    this.#notify();
  }
  #managerKey(): string | null {
    return this.#scope
      ? `opensteer.suggest-manager.v1:${encodeURIComponent(this.#scope.deploymentId)}:${encodeURIComponent(this.#scope.userId)}`
      : null;
  }
  /** Whether this device suggests a personal manager, until it has seen one (`useSuggestsManager`). */
  get suggestsManager(): boolean {
    if (this.#suggestsManager === null)
      try {
        const key = this.#managerKey();
        const stored = key ? this.storage?.getItem(key) : null;
        if (stored != null) this.#suggestsManager = stored !== "false";
      } catch {
        /* Storage can be disabled by the person. */
      }
    return this.#suggestsManager ?? true;
  }
  set suggestsManager(on: boolean) {
    this.#suggestsManager = on;
    try {
      const key = this.#managerKey();
      if (key) this.storage?.setItem(key, String(on));
    } catch {
      /* The in-memory preference still applies for this session. */
    }
    this.#notify();
  }
}
