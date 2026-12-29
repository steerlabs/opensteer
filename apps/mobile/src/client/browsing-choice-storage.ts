import { z } from "zod";
import { startPagePinLimit, type BrowserPreferencesStorage } from "@opensteer/client/host";
import { isMissingDocument } from "../platform/private-filesystem.js";

const maxBytes = 64 * 1024;
const byteLength = (value: string) => new TextEncoder().encode(value).byteLength;
const prefixes = [
  "opensteer.browse-with.v2:",
  // Read once more, to carry an explicit pick over and then be removed.
  "opensteer.browse-with.v1:",
  "opensteer.pinned.v1:",
  "opensteer.new-tab-place.v1:",
  "opensteer.search-suggestions.v1:",
  "opensteer.suggest-manager.v1:",
] as const;
const schema = z.record(z.string().max(255), z.string().max(512));

/**
 * Only explicit choices persist here: the profile new tabs browse with, what the person pinned in
 * search, the place whose apps they last chose to see there, and whether searches and a personal
 * manager are suggested. Recent-site history has a separate owner.
 */
export function createBrowsingChoiceStorage(file: {
  readonly exists: boolean;
  readonly size: number;
  textSync(): string;
  create(options: { intermediates: boolean; overwrite: boolean }): void;
  writeSync(value: string): void;
}): BrowserPreferencesStorage {
  let confirmed: Record<string, string> | undefined;
  let needsCreation = false;
  let oversized = false;
  const edits = new Map<string, string | null>();
  const additions = new Map<string, readonly string[]>();
  const empty: readonly string[] = [];

  const load = () => {
    if (confirmed !== undefined) return;
    let raw: string;
    try {
      if (file.size > maxBytes) {
        confirmed = {};
        oversized = true;
        return;
      }
      raw = file.textSync();
    } catch (error) {
      if (isMissingDocument(error)) {
        confirmed = {};
        needsCreation = true;
      }
      return;
    }
    if (byteLength(raw) > maxBytes) {
      confirmed = {};
      oversized = true;
      return;
    }
    try {
      confirmed = schema.parse(JSON.parse(raw));
    } catch {
      confirmed = {};
    }
  };

  const visible = () => {
    const value = { ...confirmed };
    for (const [key, choice] of edits) {
      if (choice === null) delete value[key];
      else value[key] = choice;
    }
    return value;
  };

  const persist = (signOut?: (key: string) => boolean) => {
    if (confirmed === undefined || oversized || (!edits.size && !additions.size)) return;
    let value = visible();
    // An unseen Favorite keeps its place, including when the person picked it again.
    for (const [prefix, items] of additions) {
      const saved = new Set<string>();
      let slot = 0;
      for (const [key, item] of Object.entries(value)) {
        if (!key.startsWith(prefix)) continue;
        const index = Number(key.slice(prefix.length));
        if (!Number.isInteger(index)) continue;
        saved.add(item);
        slot = Math.max(index + 1, slot);
      }
      for (const item of items) {
        if (saved.size >= startPagePinLimit) break;
        if (saved.has(item)) continue;
        const key = prefix + slot++;
        if (!supported(key)) continue;
        value[key] = item;
        saved.add(item);
      }
    }
    let encoded = JSON.stringify(value);
    const overLimit = byteLength(encoded) > maxBytes;
    if (needsCreation && overLimit) return;
    try {
      if (needsCreation) {
        // Another file may have appeared. Read it on the next access if creation fails.
        confirmed = undefined;
        needsCreation = false;
        file.create({ intermediates: true, overwrite: false });
        confirmed = {};
      }
      // After creation has succeeded, a refused write can retry the resolved slots.
      if (additions.size) {
        for (const [key, item] of Object.entries(value))
          if (item !== confirmed[key]) edits.set(key, item);
        additions.clear();
      }
      if (overLimit) {
        // Sign-out alone takes priority. Every other edit waits for room in the same save.
        if (!signOut) return;
        value = { ...confirmed };
        for (const key of Object.keys(value)) if (supported(key) && signOut(key)) delete value[key];
        encoded = JSON.stringify(value);
        if (encoded === JSON.stringify(confirmed) || byteLength(encoded) > maxBytes) return;
      }
      file.writeSync(encoded);
    } catch {
      // Keep collecting edits for the next save.
      return;
    }
    confirmed = value;
    // Edits that need more space remain visible and can join a later save.
    for (const [key, item] of edits) if ((value[key] ?? null) === item) edits.delete(key);
  };

  const read = () => {
    if (confirmed === undefined) {
      load();
      persist();
    }
    return edits.size === 0 ? (confirmed ?? {}) : visible();
  };

  const supported = (key: string) =>
    prefixes.some((prefix) => key.startsWith(prefix)) && key.length <= 255;
  const update = (key: string, value: string | null) => {
    edits.set(key, value);
    load();
    persist();
  };

  return {
    removeWhere(matches) {
      load();
      for (const prefix of additions.keys()) if (matches(prefix)) additions.delete(prefix);
      for (const key of Object.keys(visible()))
        if (supported(key) && matches(key)) edits.set(key, null);
      persist(matches);
    },
    pendingPins(prefix, next) {
      if (!next) read();
      if (confirmed !== undefined && !needsCreation) return null;
      if (!next) return additions.get(prefix) ?? empty;
      additions.set(prefix, next);
      load();
      persist();
      return next;
    },
    keys: () => Object.keys(read()).filter(supported),
    getItem: (key) => (supported(key) ? (read()[key] ?? null) : null),
    setItem: (key, value) => {
      if (supported(key) && value.length <= 512) update(key, value);
    },
    removeItem: (key) => {
      if (supported(key)) update(key, null);
    },
  };
}
