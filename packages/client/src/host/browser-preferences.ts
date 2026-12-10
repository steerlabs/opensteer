import { z } from "zod";
import type { BrowserIdentityChoice } from "./start-page-model.js";
import type { ViewerIdentity } from "./viewer-scope.js";

export interface BrowserPreferencesStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  keys(): readonly string[];
}

/** At most two rows of six on New tab. */
export const startPagePinLimit = 12;
const startPagePinKeyMax = 400;

/** Device-local preference scoped to the signed-in person and deployment. */
export class BrowserPreferences {
  #scope: ViewerIdentity | null = null;
  #enabled = true;
  #choice: BrowserIdentityChoice | null = null;
  #pinned: readonly string[] | null = null;
  readonly #listeners = new Set<() => void>();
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
    for (const listener of this.#listeners) listener();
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
   * The New tab items the person pinned, in their order: item keys from
   * `startPageLibrary`, any kind mixed. Kept on this device for this person and
   * this Opensteer, one stored entry per pin so each stays small.
   */
  get pinnedItems(): readonly string[] {
    if (this.#pinned) return this.#pinned;
    const prefix = this.#pinPrefix();
    let read: string[] = [];
    try {
      if (prefix && this.storage)
        read = this.storage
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
    }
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
    for (const listener of this.#listeners) listener();
  }
  /** Calls back whenever `pinnedItems` may read differently: a pin, an unpin, another person. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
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
