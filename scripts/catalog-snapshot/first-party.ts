/**
 * Pure first-party catalog overlay parsing, package validation and feed composition.
 *
 * A first-party overlay lets Opensteer ship its own plugins (`plugins/<id>/`) in the catalog
 * snapshot without ad-hoc edits to `index.json`, replace legacy upstream entries in place
 * (inheriting their position, category and icons), rename an upstream entry whose ID or name
 * another takes, and remove broken or duplicate upstream entries with a reason. Nothing here
 * touches the network or the disk.
 */
import { Schema } from "effect";
import type { CatalogAppDocument } from "@opensteer/plugin-engine-catalog/feed";
import { SourceFiles } from "@opensteer/plugin-engine-sdk";
import { servableId, type Problem } from "./core.ts";

const CatalogAuth = Schema.Struct({
  method: Schema.NonEmptyString,
  kind: Schema.Literals(["secrets", "oauth2"]),
  label: Schema.optionalKey(Schema.String),
});
type CatalogAuth = typeof CatalogAuth.Type;

export interface FirstPartyAppSpec {
  readonly id: string;
  readonly auth: readonly CatalogAuth[];
  readonly category?: string;
  readonly replaces?: string;
  readonly iconsFrom?: string;
}

export interface FirstPartyRemoval {
  readonly id: string;
  readonly keep?: string;
  readonly reason: string;
}

/** An upstream entry listed under another ID and name, its document as it was. */
export interface FirstPartyRename {
  readonly id: string;
  readonly to: string;
  readonly name: string;
}

export interface FirstPartyConfig {
  readonly version: 1;
  readonly apps: readonly FirstPartyAppSpec[];
  readonly rename: readonly FirstPartyRename[];
  readonly remove: readonly FirstPartyRemoval[];
}

export interface FirstPartyDocument {
  readonly id: string;
  readonly package: string;
  readonly name: string;
  readonly description: string;
  readonly document: CatalogAppDocument;
}

export interface FirstPartyPreparedApp extends FirstPartyAppSpec, FirstPartyDocument {
  readonly id: string;
}

export interface FirstPartyOverlay {
  readonly apps: readonly FirstPartyPreparedApp[];
  readonly rename?: readonly FirstPartyRename[];
  readonly remove: readonly FirstPartyRemoval[];
}

export interface CatalogIconEntry {
  readonly src: string;
  readonly mimeType?: string;
  readonly theme?: "light" | "dark";
  readonly [key: string]: unknown;
}

export interface RawFeedEntry {
  readonly id: string;
  readonly package: string;
  readonly name: string;
  readonly description: string;
  readonly auth: readonly CatalogAuth[];
  readonly category?: string;
  readonly icons: readonly CatalogIconEntry[];
  readonly [key: string]: unknown;
}

export interface ComposedFeedEntry {
  readonly entry: RawFeedEntry;
  readonly location: string;
  readonly firstParty: FirstPartyPreparedApp | undefined;
  /** The upstream ID its document is read by. */
  readonly readId: string;
}

export interface FirstPartySummary {
  readonly added: readonly string[];
  readonly replaced: readonly { readonly id: string; readonly replaces: string }[];
  readonly refreshed: readonly string[];
  readonly renamed: readonly string[];
  readonly removed: readonly string[];
}

const NonEmpty = Schema.String.check(
  Schema.makeFilter((value) => value.trim().length > 0 || "must not be blank"),
);
const ServableIdSchema = Schema.String.check(
  Schema.makeFilter((value) => servableId(value) || "must be a plain catalog entry id"),
);
const FirstPartyAppSchema = Schema.Struct({
  id: ServableIdSchema,
  auth: Schema.Array(CatalogAuth),
  category: Schema.optionalKey(NonEmpty),
  replaces: Schema.optionalKey(ServableIdSchema),
  iconsFrom: Schema.optionalKey(ServableIdSchema),
});
const FirstPartyRemovalSchema = Schema.Struct({
  id: ServableIdSchema,
  keep: Schema.optionalKey(ServableIdSchema),
  reason: NonEmpty,
});
const FirstPartyRenameSchema = Schema.Struct({
  id: ServableIdSchema,
  to: ServableIdSchema,
  name: NonEmpty,
});
const FirstPartyConfigSchema = Schema.Struct({
  version: Schema.Literal(1),
  apps: Schema.Array(FirstPartyAppSchema),
  rename: Schema.Array(FirstPartyRenameSchema),
  remove: Schema.Array(FirstPartyRemovalSchema),
});
const decodeConfig = Schema.decodeUnknownResult(Schema.fromJsonString(FirstPartyConfigSchema), {
  onExcessProperty: "error",
});

const FirstPartyManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    name: NonEmpty,
    private: Schema.Literal(true),
    type: Schema.Literal("module"),
    // `apps` is whatever the Host links; any other package is a range npm resolves.
    dependencies: Schema.StructWithRest(Schema.Struct({ apps: Schema.Literal("*") }), [
      Schema.Record(Schema.String, Schema.String),
    ]),
    pluginEngine: Schema.Struct({
      title: NonEmpty,
      description: NonEmpty,
    }),
  }),
);
const decodeManifest = Schema.decodeUnknownSync(FirstPartyManifestSchema, {
  onExcessProperty: "error",
});
const decodeFiles = Schema.decodeUnknownSync(SourceFiles);

/** Fold a display name consistently for duplicate detection across the catalog. */
export function normalizeCatalogName(name: string): string {
  return name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US");
}

/** Parse a `first-party.json` file. Unknown keys, duplicate IDs, cycles or conflicts are refused. */
export function parseFirstParty(text: string): FirstPartyConfig {
  const decoded = decodeConfig(text);
  if (decoded._tag === "Failure")
    throw new Error(`Not a first-party catalog file: ${decoded.failure.message}`);

  const config = decoded.success;
  const appIds = new Set<string>();
  const appById = new Map<string, FirstPartyAppSpec>();
  const claimedUpstream = new Map<string, string>();
  const removedIds = new Set<string>();

  for (const app of config.apps) {
    if (appIds.has(app.id)) throw new Error(`First-party app id ${app.id} is listed twice`);
    appIds.add(app.id);
    appById.set(app.id, app);
    if (app.replaces !== undefined) {
      const prior = claimedUpstream.get(app.replaces);
      if (prior !== undefined)
        throw new Error(`Upstream id ${app.replaces} is replaced by both ${prior} and ${app.id}`);
      claimedUpstream.set(app.replaces, app.id);
    }
  }
  for (const app of config.apps) {
    if (app.replaces !== undefined && app.replaces !== app.id && appIds.has(app.replaces))
      throw new Error(
        `First-party app ${app.id} cannot replace another first-party app ${app.replaces}`,
      );
    if (app.iconsFrom !== undefined && app.iconsFrom === app.id)
      throw new Error(`First-party app ${app.id} cannot name itself in iconsFrom`);
  }
  // Reject cyclic icon donor chains (including mutual donors across replaced IDs).
  for (const app of config.apps) {
    const seen = new Set<string>([app.id]);
    let current: FirstPartyAppSpec | undefined = app;
    while (current?.iconsFrom !== undefined) {
      const donorAppId = appById.has(current.iconsFrom)
        ? current.iconsFrom
        : claimedUpstream.get(current.iconsFrom);
      if (donorAppId === undefined) break;
      if (seen.has(donorAppId))
        throw new Error(`First-party app ${app.id} has a cyclic iconsFrom reference`);
      seen.add(donorAppId);
      current = appById.get(donorAppId);
    }
  }
  for (const { id, to } of config.rename) {
    if (id === to) throw new Error(`Renamed id ${id} cannot keep its id`);
    if (appIds.has(id) || appIds.has(to) || claimedUpstream.has(id))
      throw new Error(`Id ${id} cannot be both a first-party app and renamed to ${to}`);
    if (config.remove.some((item) => item.id === id))
      throw new Error(`Id ${id} cannot be both renamed and in remove`);
  }
  for (const item of config.remove) {
    if (removedIds.has(item.id)) throw new Error(`Removed id ${item.id} is listed twice`);
    removedIds.add(item.id);
    if (appIds.has(item.id))
      throw new Error(`Id ${item.id} cannot be both a first-party app and in remove`);
    if (claimedUpstream.has(item.id))
      throw new Error(
        `Id ${item.id} cannot be both replaced by ${claimedUpstream.get(item.id)} and in remove`,
      );
    if (item.keep !== undefined && item.keep === item.id)
      throw new Error(`Removed id ${item.id} cannot name itself in keep`);
  }
  for (const item of config.remove) {
    if (item.keep !== undefined && removedIds.has(item.keep))
      throw new Error(`Removed id ${item.id} names ${item.keep} in keep, which is also removed`);
  }
  return config;
}

/** Validate a first-party plugin's package files, any the engine accepts, into a source doc. */
export function firstPartyDocument(
  id: string,
  files: CatalogAppDocument["files"],
): FirstPartyDocument {
  if (!servableId(id)) throw new Error(`First-party app id ${JSON.stringify(id)} is not valid.`);
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  decodeFiles(sorted);
  const manifestFile = sorted.find(({ path }) => path === "package.json");
  if (manifestFile === undefined) throw new Error(`${id} has no package.json.`);
  const manifest = decodeManifest(manifestFile.content);
  if (manifest.name !== `@opensteer-plugins/${id}`)
    throw new Error(`${id} has an inconsistent package name.`);
  return {
    id,
    package: manifest.name,
    name: manifest.pluginEngine.title,
    description: manifest.pluginEngine.description,
    document: { package: manifest.name, files: sorted },
  };
}

/**
 * Compose a first-party overlay onto the deduplicated source feed.
 *
 * Replacements and removals with `keep` compose idempotently across rebuilds from an already
 * composed feed while verifying package identity before refreshing or dropping an existing entry.
 * A removal without `keep` requires its target to be present in the feed so typos and stale
 * entries fail loudly.
 */
export function applyFirstParty(
  sourceEntries: readonly { readonly entry: RawFeedEntry; readonly index: number }[],
  overlay: FirstPartyOverlay,
): {
  readonly entries: readonly ComposedFeedEntry[];
  readonly failures: readonly Problem[];
  readonly summary: FirstPartySummary;
} {
  const failures: Problem[] = [];
  const byId = new Map<string, { readonly entry: RawFeedEntry; readonly index: number }>();
  for (const item of sourceEntries) byId.set(item.entry.id, item);

  const dropIds = new Set<string>();
  const replaceAt = new Map<string, FirstPartyPreparedApp>();
  const prepend: FirstPartyPreparedApp[] = [];
  const added: string[] = [];
  const replaced: { readonly id: string; readonly replaces: string }[] = [];
  const refreshed: string[] = [];
  const renames = new Map((overlay.rename ?? []).map((rename) => [rename.id, rename]));
  const removed: string[] = [];

  for (const app of overlay.apps) {
    const existingSelf = byId.get(app.id);
    if (app.replaces !== undefined) {
      if (
        app.id !== app.replaces &&
        existingSelf !== undefined &&
        existingSelf.entry.package !== app.package
      ) {
        failures.push({
          document: `first-party.json#/apps/${app.id}`,
          reason: `id ${app.id} is already in the feed with package ${existingSelf.entry.package}; refusing to overwrite an unrelated entry`,
        });
        continue;
      }
      const target = byId.get(app.replaces);
      if (target !== undefined) {
        replaceAt.set(app.replaces, app);
        if (app.id !== app.replaces && existingSelf !== undefined) dropIds.add(app.id);
        replaced.push({ id: app.id, replaces: app.replaces });
      } else if (existingSelf !== undefined) {
        replaceAt.set(app.id, app);
        refreshed.push(app.id);
      } else {
        failures.push({
          document: `first-party.json#/apps/${app.id}`,
          reason: `replaces ${app.replaces}, which is not in the feed`,
        });
      }
      continue;
    }
    if (existingSelf !== undefined) {
      if (existingSelf.entry.package === app.package) {
        replaceAt.set(app.id, app);
        refreshed.push(app.id);
      } else {
        failures.push({
          document: `first-party.json#/apps/${app.id}`,
          reason: `id ${app.id} is already in the feed; set "replaces": ${JSON.stringify(app.id)} to replace it`,
        });
      }
    } else {
      prepend.push(app);
      added.push(app.id);
    }
  }

  for (const { id, to } of renames.values())
    if (byId.has(id) === byId.has(to))
      failures.push({
        document: `first-party.json#/rename/${id}`,
        reason: byId.has(id) ? `${to} is already in the feed` : `${id} is not in the feed`,
      });

  for (const item of overlay.remove) {
    if (byId.has(item.id)) {
      dropIds.add(item.id);
      removed.push(item.id);
    } else if (item.keep === undefined) {
      failures.push({
        document: `first-party.json#/remove/${item.id}`,
        reason: `${item.id} is not in the feed`,
      });
    }
  }

  const buildEntry = (
    app: FirstPartyPreparedApp,
    replacedEntry: RawFeedEntry | undefined,
  ): ComposedFeedEntry => {
    let icons: readonly CatalogIconEntry[] = [];
    if (app.iconsFrom !== undefined) {
      const donor =
        byId.get(app.iconsFrom)?.entry ??
        (replacedEntry?.id === app.id ? replacedEntry : undefined);
      if (donor === undefined) {
        failures.push({
          document: `first-party.json#/apps/${app.id}`,
          reason: `iconsFrom ${app.iconsFrom} is not in the feed`,
        });
      } else {
        icons = donor.icons;
      }
    } else if (replacedEntry !== undefined) {
      icons = replacedEntry.icons;
    }
    const category = app.category ?? replacedEntry?.category;
    const entry: RawFeedEntry = {
      id: app.id,
      package: app.package,
      name: app.name,
      description: app.description,
      auth: app.auth,
      ...(category === undefined ? {} : { category }),
      icons,
      source: `apps/${app.id}.json`,
    };
    return {
      entry,
      location: `first-party.json#/apps/${app.id}`,
      firstParty: app,
      readId: app.id,
    };
  };

  const composed: ComposedFeedEntry[] = [];
  for (const app of prepend) composed.push(buildEntry(app, undefined));
  for (const item of sourceEntries) {
    const replacement = replaceAt.get(item.entry.id);
    if (replacement !== undefined) {
      composed.push(buildEntry(replacement, item.entry));
      continue;
    }
    if (dropIds.has(item.entry.id)) continue;
    const rename = renames.get(item.entry.id);
    composed.push({
      entry: rename ? { ...item.entry, id: rename.to, name: rename.name } : item.entry,
      location: `index.json#/apps/${item.index}`,
      firstParty: undefined,
      readId: item.entry.id,
    });
  }

  const finalIds = new Set(composed.map(({ entry }) => entry.id));
  for (const item of overlay.remove) {
    if (item.keep !== undefined && !finalIds.has(item.keep)) {
      failures.push({
        document: `first-party.json#/remove/${item.id}`,
        reason: `kept entry ${item.keep} is not in the composed feed`,
      });
    }
  }

  return {
    entries: composed,
    failures,
    summary: { added, replaced, refreshed, renamed: [...renames.keys()], removed },
  };
}
