import { z } from "zod";
import type { BrowserPreferencesStorage } from "@opensteer/client/host";
import { isMissingDocument } from "../platform/private-filesystem.js";

const maxBytes = 64 * 1024;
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
    if (new TextEncoder().encode(raw).byteLength > maxBytes) {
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

  const persist = () => {
    if (confirmed === undefined || oversized || edits.size === 0) return;
    const value = visible();
    const encoded = JSON.stringify(value);
    if (new TextEncoder().encode(encoded).byteLength > maxBytes) return;
    if (needsCreation) {
      // A file may have appeared since the read. If the claim fails, try reading it
      // on the next access while keeping these edits in memory.
      confirmed = undefined;
      needsCreation = false;
      file.create({ intermediates: true, overwrite: false });
      confirmed = {};
    }
    file.writeSync(encoded);
    confirmed = value;
    edits.clear();
  };

  const read = () => {
    if (confirmed === undefined) {
      load();
      try {
        persist();
      } catch {
        // A recovered read may still have a refused write. Keep its choices in memory.
      }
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
