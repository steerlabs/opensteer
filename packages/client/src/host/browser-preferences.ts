import { z } from "zod";
import { startPagePinLimit, togglePinnedItem } from "./start-page-library.js";
import type { BrowserIdentityChoice } from "./start-page-model.js";
import type { ViewerIdentity } from "./viewer-scope.js";

export interface BrowserPreferencesStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  keys(): readonly string[];
  /**
   * Calls back with the key another window of this app just changed in the same storage, or null
   * when it cleared everything. Absent where nothing else shares the storage.
   */
  subscribe?(listener: (key: string | null) => void): () => void;
}

const startPagePinKeyMax = 400;

/** Device-local preference scoped to the signed-in person and deployment. */
export class BrowserPreferences {
  #scope: ViewerIdentity | null = null;
  #enabled = true;
  #choice: BrowserIdentityChoice | null = null;
  #pinned: readonly string[] | null = null;
  #place: string | null = null;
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
    this.#enabled = true;
    this.#pinned = null;
    this.#place = null;
    this.#notify();
    try {
      const key = this.#key();
      if (key) this.#enabled = this.storage?.getItem(key) !== "false";
    } catch {
      /* Storage can be disabled by the person. */
    }
  }
  #key(): string | null {
    return this.#scope
      ? `opensteer.search-suggestions.v1:${JSON.stringify([this.#scope.deploymentId, this.#scope.userId])}`
      : null;
  }
  #choiceKey(): string | null {
    return this.#scope
      ? `opensteer.browse-with.v1:${encodeURIComponent(this.#scope.deploymentId)}:${encodeURIComponent(this.#scope.userId)}`
      : null;
  }
  get lastBrowsingChoice(): BrowserIdentityChoice | null {
    try {
      const key = this.#choiceKey();
      const raw = key ? this.storage?.getItem(key) : null;
      if (raw && raw.length <= 512)
        return z
          .discriminatedUnion("kind", [
            z.strictObject({ kind: z.literal("profile"), profileId: z.string().min(1).max(200) }),
            z.strictObject({ kind: z.literal("guest") }),
          ])
          .parse(JSON.parse(raw));
    } catch {
      /* A preference never prevents opening. */
    }
    return this.#choice;
  }
  set lastBrowsingChoice(choice: BrowserIdentityChoice | null) {
    this.#choice = choice;
    try {
      const key = this.#choiceKey();
      if (key) {
        if (choice) this.storage?.setItem(key, JSON.stringify(choice));
        else this.storage?.removeItem(key);
      }
    } catch {
      /* The in-memory choice still applies. */
    }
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
   * The New tab items the person pinned, in their order: item keys from
   * `startPageLibrary`, any kind mixed. Kept on this device for this person and
   * this Opensteer, one stored entry per pin so each stays small. Another window
   * of the app shares them: what it writes is read here as it lands.
   */
  get pinnedItems(): readonly string[] {
    if (this.#pinned) return this.#pinned;
    const read = this.#storedPins() ?? [];
    this.#pinned = read;
    return read;
  }
  set pinnedItems(keys: readonly string[]) {
    const next = keys
      .filter((key, index) => key.length <= startPagePinKeyMax && keys.indexOf(key) === index)
      .slice(0, startPagePinLimit);
    this.#pinned = next;
    const prefix = this.#pinPrefix();
    try {
      if (prefix && this.storage) {
        for (const key of this.storage.keys())
          if (key.startsWith(prefix)) this.storage.removeItem(key);
        next.forEach((value, at) => this.storage!.setItem(`${prefix}${at}`, value));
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
  /** Unpins every one of `keys` that is pinned, over the pins as stored now. */
  forgetPinnedItems(keys: readonly string[]): void {
    const current = this.#currentPins();
    if (!keys.some((key) => current.includes(key))) return;
    this.pinnedItems = current.filter((key) => !keys.includes(key));
  }
  /** Calls back whenever `pinnedItems` may read differently: a pin, an unpin, another person. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    // Another window's pins are heard only while someone here is listening; without anyone, the
    // next read goes to storage again.
    if (this.#listeners.size === 1 && this.storage?.subscribe)
      this.#unwatchStorage = this.storage.subscribe((key) => {
        const prefix = this.#pinPrefix();
        if (key !== null && (!prefix || !key.startsWith(prefix))) return;
        this.#pinned = null;
        this.#notify();
      });
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size > 0) return;
      if (this.#unwatchStorage) {
        this.#unwatchStorage();
        this.#unwatchStorage = null;
        // Drop the in-memory copy only when storage can supply it again on the next mount.
        if (this.#storedPins() !== null) this.#pinned = null;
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
    const stored = this.#storedPins();
    if (stored) this.#pinned = stored;
    return this.pinnedItems;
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
  get showSearchSuggestions(): boolean {
    return this.#enabled;
  }
  set showSearchSuggestions(enabled: boolean) {
    this.#enabled = enabled;
    try {
      const key = this.#key();
      if (key) this.storage?.setItem(key, String(enabled));
    } catch {
      /* The in-memory preference still applies for this session. */
    }
  }
}
