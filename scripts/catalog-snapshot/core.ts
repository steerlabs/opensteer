/**
 * The pure part of the catalog snapshot: turn a feed's raw documents into files that serve as the
 * same feed from any base URL, and check that a set of files is exactly such a snapshot. Nothing
 * here touches the network or the disk.
 *
 * Layout. Documents and icons are addressed by the SHA-256 of their bytes, so a path never changes
 * meaning and an index cached from an earlier release still finds its documents:
 *
 *   index.json                    the feed; each entry's `source` names its document's path
 *   index.json.sig                its signature, which `catalog:sign` adds to a finished snapshot
 *   apps/<id>/<sha256>.json       an entry's source document, `{ package, files }`
 *   apps/<id>.json                the same bytes at the path earlier catalog clients read
 *   local/<id>/<sha256>.json      a computer plugin's document, `{ package, server, tools }`
 *   blobs/<sha256>.zip            the signed app such a document names, or one named before
 *   icons/<sha256>.<ext>          the icons the feed refers to
 *   manifest.json                 every other file's hash and size but the signature's, and counts
 *
 * No step holds every file: a build hands each one to its writer and keeps its hash and size, and a
 * check reads one at a time.
 */
import { createHash } from "node:crypto";
import { Schema } from "effect";
import { rewriteUpstreamPackage, rewriteUpstreamSource } from "@opensteer/plugin-engine-catalog";
import type { DefaultPlugin } from "@opensteer/plugin-engine-catalog/defaults";
import {
  catalogBlobPath,
  CatalogAppDocumentSchema,
  CatalogAppSchema,
  CatalogIndexSchema,
  catalogSignaturePath,
  readCatalogDocument,
  signedByCatalog,
  type CatalogEntry,
} from "@opensteer/plugin-engine-catalog/feed";
import { PackageName, SourceFiles } from "@opensteer/plugin-engine-sdk";
import { iconImageType } from "@opensteer/shared/imageType";
import { z } from "zod";
import {
  applyFirstParty,
  normalizeCatalogName,
  type FirstPartyOverlay,
  type FirstPartySummary,
  type RawFeedEntry,
} from "./first-party.ts";
import {
  Rewriter,
  rewriteProblems,
  type RewriteRules,
  type Occurrence,
  type Source,
} from "./rewrite.ts";

export interface Problem {
  readonly document: string;
  readonly reason: string;
}
export interface FileRecord {
  readonly sha256: string;
  readonly bytes: number;
}
export interface Manifest {
  readonly version: 2;
  /** The feed document `index.json`. */
  readonly feed: FileRecord;
  /** Entries the index lists, the ones for a computer included, each id once. */
  readonly entries: number;
  readonly documents: number;
  readonly icons: number;
  /** Bytes of every file except this manifest. */
  readonly totalBytes: number;
  /** Ids the source feed listed more than once with identical entries; listed once here. */
  readonly duplicateIds: readonly string[];
  /** SHA-256 of the rewrite rule file the snapshot was built with. Never its strings. */
  readonly rules: string | null;
  /** Every file except this manifest and the index's signature, by path. */
  readonly files: Readonly<Record<string, FileRecord>>;
  /** When the release serving it was published: added by the publisher, never in a snapshot. */
  readonly published?: string;
}

export interface SnapshotInput {
  /** The feed's `index.json`, as served. */
  readonly feed: string;
  /** An entry's source document as served, or undefined when the feed has none. */
  readonly readSource: (id: string) => Promise<string | undefined>;
  /** A relative icon's bytes, or undefined when the feed has none. */
  readonly readIcon: (path: string) => Promise<Uint8Array | undefined>;
  /** The catalog's own rules, and the SHA-256 of the file they came from. */
  readonly rules?: { readonly rules: RewriteRules; readonly sha256: string };
  /** First-party entries and upstream removals composed into the snapshot. */
  readonly firstParty?: FirstPartyOverlay;
  /** The plugins that run on a computer, each with its icon's bytes. */
  readonly local?: readonly LocalPlugin[];
  /** The index's place in time: later than every index published before it. */
  readonly epoch: number;
  /** Takes each file of the snapshot as it is finished. */
  readonly write: (path: string, bytes: Uint8Array) => Promise<void>;
  /** Copies the app a document names to `path` and says what was copied. */
  readonly copyApp?: (id: string, path: string) => Promise<FileRecord>;
  /** Every app of the live release by its path, each with what copies it here. */
  readonly shipped?: readonly (readonly [path: string, copy: () => Promise<FileRecord>])[];
}
export interface LocalPlugin {
  readonly plugin: Extract<DefaultPlugin, { entry: { platforms: unknown } }>;
  readonly icon: { readonly extension: string; readonly bytes: Uint8Array } | undefined;
}

/**
 * The private account of a rewrite: what the engine's shared rewrite changed (index entries' and
 * documents' package names, and files), how many files the catalog's rules then changed, counts
 * per rule, and every remaining name with its reason.
 */
export interface RewriteReport {
  readonly shared: { readonly packages: number; readonly files: number };
  readonly ruleFiles: number;
  readonly rules: ReadonlyArray<{ id: string; scope: string; count: number }>;
  readonly remaining: readonly Occurrence[];
}

export interface SnapshotResult {
  readonly manifest: Manifest;
  /** Problems that make the snapshot unusable. */
  readonly failures: readonly Problem[];
  readonly report: RewriteReport;
  readonly firstParty?: FirstPartySummary;
}

const segment = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/u;
const hex64 = /^[0-9a-f]{64}$/u;
const inlineIcon = /^data:image\/(?:svg\+xml|png|webp|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/u;
/** Whether an id can name its files: one plain path segment that cannot collide with another's. */
export const servableId = (id: string) => segment.test(id) && !id.endsWith(".json");
export const sourcePath = (id: string, sha256: string) => `apps/${id}/${sha256}.json`;
export const localPath = (id: string, sha256: string) => `local/${id}/${sha256}.json`;
export const legacySourcePath = (id: string) => `apps/${id}.json`;
export const iconFile = (sha256: string, extension: string) => `icons/${sha256}.${extension}`;

/** The image types the feed's icons use, by extension; anything else fails the build. */
const iconTypes = { svg: "image/svg+xml", png: "image/png", webp: "image/webp" } as const;
const iconNames = { svg: "an SVG image (no <svg> root)", png: "a PNG image", webp: "a WebP image" };

/** Why these bytes are not an icon of this type (by its extension), or undefined when they are. */
export function iconProblem(extension: string, bytes: Uint8Array): string | undefined {
  if (!Object.hasOwn(iconTypes, extension))
    return `icons are ${Object.keys(iconTypes).join(", ")}, not .${extension}`;
  const type = extension as keyof typeof iconTypes;
  return iconImageType(bytes) === iconTypes[type] ? undefined : `not ${iconNames[type]}`;
}

/**
 * Where a relative icon lives in the source feed, or undefined for an address outside it. The
 * client resolves icons against the feed's URL, so only plain paths that stay below it are copied.
 */
export function iconPath(src: string): string | undefined {
  const base = new URL("https://feed.invalid/catalog/index.json");
  if (!URL.canParse(src, base)) return undefined;
  const url = new URL(src, base);
  if (url.origin !== base.origin || url.search || url.hash) return undefined;
  if (!url.pathname.startsWith("/catalog/")) return undefined;
  const path = url.pathname.slice("/catalog/".length);
  const plain = path.split("/").every((part) => segment.test(part));
  return plain && path !== "index.json" ? path : undefined;
}

/** Stable text for a JSON value: keys sorted, two-space indentation, one trailing newline. */
export function serialize(value: unknown): string {
  const sorted = (item: unknown): unknown =>
    Array.isArray(item)
      ? item.map(sorted)
      : item !== null && typeof item === "object"
        ? Object.fromEntries(
            Object.keys(item)
              .sort()
              .map((key) => [key, sorted((item as Record<string, unknown>)[key])]),
          )
        : item;
  return JSON.stringify(sorted(value), null, 2) + "\n";
}

export const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
const record = (bytes: Uint8Array): FileRecord => ({
  sha256: sha256(bytes),
  bytes: bytes.byteLength,
});

/** A feed a snapshot copies: another publisher's index, which lists no hashes and no epoch. */
const SourceFeedSchema = z.object({
  version: z.literal(1),
  apps: z.array(CatalogAppSchema.partial({ sha256: true })),
});
const problemOf = ({ issues: [issue] }: z.ZodError) =>
  `${issue!.path.join(".")}: ${issue!.message}`;
/** A release from before the index had an epoch reads as the oldest, with nothing for a computer. */
export const SnapshotIndexSchema = CatalogIndexSchema.extend({
  epoch: CatalogIndexSchema.shape.epoch.default(0),
  local: CatalogIndexSchema.shape.local.default([]),
});
const sourceFilesProblem = (files: unknown) => {
  const decoded = Schema.decodeUnknownResult(SourceFiles)(files);
  return decoded._tag === "Failure" ? decoded.failure.message : undefined;
};
const isPackageName = Schema.is(PackageName);
const manifestNameSchema = z.object({ name: z.string() });

/** What the engine or the Host refuses in this document, or a name the catalog cannot carry. */
function sourceProblem(value: unknown, listed: string): string | undefined {
  const decoded = CatalogAppDocumentSchema.safeParse(value);
  if (!decoded.success) return `not a catalog source: ${problemOf(decoded.error)}`;
  const { files, package: name } = decoded.data;
  const invalid = sourceFilesProblem(files);
  if (invalid !== undefined) return `not a catalog source: ${invalid}`;
  const manifest = files.find((file) => file.path === "package.json");
  if (manifest === undefined || "encoding" in manifest)
    return "package.json is missing or not text";
  const parsed = manifestNameSchema.safeParse(parse(manifest.content));
  if (!parsed.success) return "package.json has no name";
  if (parsed.data.name !== name)
    return `package.json names ${parsed.data.name}, the document ${name}`;
  if (name !== listed) return `the index lists ${listed}, the document ${name}`;
  if (!isPackageName(name)) return `${name} is not a valid package name`;
  return undefined;
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};
const encoder = new TextEncoder();
type Entry = {
  id: string;
  name: string;
  package: string;
  icons: { src: string; theme?: string }[];
  [key: string]: unknown;
};

/**
 * Rewrite, validate, lay out and hash a feed. Every package name and source file goes through the
 * engine's shared rewrite first, as the Host rewrites what it installs, then the catalog's own
 * rules; each document is hashed last, over its final bytes. Every problem is collected rather
 * than thrown, so one run lists them all; the caller decides whether the result is usable.
 */
export async function buildSnapshot(input: SnapshotInput): Promise<SnapshotResult> {
  const rewriter = new Rewriter(
    input.rules?.rules ?? { version: 1, names: [], rules: [], preserve: [] },
  );
  const failures: Problem[] = [];
  const written = new Map<string, FileRecord>();
  const write = async (path: string, bytes: Uint8Array) => {
    if (written.has(path)) return;
    written.set(path, record(bytes));
    await input.write(path, bytes);
  };
  const shared = { packages: 0, files: 0 };
  let ruleFiles = 0;
  const renamed = (name: string) => {
    const to = rewriteUpstreamPackage(name);
    if (to !== name) shared.packages++;
    return to;
  };

  const raw = parse(input.feed);
  const feed = SourceFeedSchema.safeParse(raw);
  if (!feed.success) throw new Error(`index.json is not a catalog feed: ${problemOf(feed.error)}`);
  const { apps: rawApps, ...feedFields } = raw as { apps: Entry[] };

  // One listing per id: an identical repeat is dropped, a different one is a failure.
  const listed = new Map<string, string>();
  const duplicateIds = new Set<string>();
  const unique: { entry: Entry; index: number }[] = [];
  for (const [index, entry] of rawApps.entries()) {
    const text = serialize(entry);
    const earlier = listed.get(entry.id);
    if (earlier === undefined) {
      listed.set(entry.id, text);
      unique.push({ entry, index });
    } else if (earlier === text) duplicateIds.add(entry.id);
    else
      failures.push({
        document: `index.json#/apps/${index}`,
        reason: `${entry.id} is listed again with different fields`,
      });
  }

  const composed =
    input.firstParty === undefined
      ? {
          entries: unique.map(({ entry, index }) => ({
            entry: entry as unknown as RawFeedEntry,
            location: `index.json#/apps/${index}`,
            firstParty: undefined,
            readId: entry.id,
          })),
          failures: [] as readonly Problem[],
          summary: undefined,
        }
      : applyFirstParty(
          unique as unknown as { entry: RawFeedEntry; index: number }[],
          input.firstParty,
        );
  failures.push(...composed.failures);

  const icons = new Map<string, string>();
  const saveIcon = async (extension: string, bytes: Uint8Array) => {
    const name = iconFile(sha256(bytes), extension);
    await write(name, bytes);
    return name;
  };
  const iconFor = async (src: string, document: string) => {
    if (src.startsWith("data:")) {
      if (!inlineIcon.test(src))
        failures.push({ document, reason: `icon ${src} is not a supported inline image` });
      return src;
    }
    const path = iconPath(src);
    const extension = path === undefined ? undefined : /\.([A-Za-z0-9]{1,8})$/u.exec(path)?.[1];
    if (path === undefined || extension === undefined) {
      failures.push({ document, reason: `icon ${src} is not a file inside the feed` });
      return src;
    }
    if (!icons.has(path)) {
      const bytes = await input.readIcon(path);
      if (bytes === undefined) {
        failures.push({ document, reason: `the feed has no icon ${path}` });
        return src;
      }
      const problem = iconProblem(extension.toLowerCase(), bytes);
      if (problem !== undefined) {
        failures.push({ document, reason: `icon ${path}: ${problem}` });
        return src;
      }
      icons.set(path, await saveIcon(extension.toLowerCase(), bytes));
    }
    return icons.get(path)!;
  };

  const apps: Entry[] = [];
  for (const item of composed.entries) {
    const entry = item.entry as unknown as Entry;
    const at = item.location;
    if (!servableId(entry.id)) {
      failures.push({ document: at, reason: `id ${JSON.stringify(entry.id)} cannot name a file` });
      continue;
    }
    const output: Entry = { ...entry, package: renamed(entry.package) };
    output.icons = [];
    let validLightIcon = false;
    for (const icon of entry.icons) {
      const priorFailures = failures.length;
      const resolvedSrc = await iconFor(icon.src, at);
      output.icons.push({ ...icon, src: resolvedSrc });
      if (failures.length === priorFailures && (icon.theme === undefined || icon.theme === "light"))
        validLightIcon = true;
    }
    if (item.firstParty !== undefined && !validLightIcon)
      failures.push({
        document: at,
        reason: `${entry.id} must have at least one valid light or unthemed icon`,
      });
    const document = legacySourcePath(entry.id);
    const text =
      item.firstParty === undefined
        ? await input.readSource(item.readId)
        : serialize(item.firstParty.document);
    const source = text === undefined ? undefined : parse(text);
    const decoded = CatalogAppDocumentSchema.safeParse(source);
    if (!decoded.success) {
      failures.push({
        document,
        reason:
          text === undefined
            ? "the feed has no source document for this entry"
            : source === undefined
              ? "not JSON"
              : `not a catalog source: ${problemOf(decoded.error)}`,
      });
      continue;
    }
    const original = source as Source;
    const upstream = rewriteUpstreamSource(original.files);
    const sharedOutput: Source = {
      ...original,
      package: renamed(original.package),
      files: upstream.files,
    };
    const rewritten = rewriter.document(entry.id, sharedOutput);
    const sharedChanged = upstream.files.filter((file, idx) => file !== original.files[idx]).length;
    const ruleChanged = rewritten.source.files.filter(
      (file, idx) => file !== upstream.files[idx],
    ).length;
    shared.files += sharedChanged;
    ruleFiles += ruleChanged;
    if (
      item.firstParty !== undefined &&
      (output.package !== entry.package ||
        sharedOutput.package !== original.package ||
        sharedChanged > 0 ||
        ruleChanged > 0)
    )
      failures.push({
        document,
        reason:
          "first-party source was modified by upstream rewrite rules; fix the source in the repository instead",
      });
    // The catalog's rules are audited against the shared rewrite's output: what it renamed stands.
    for (const reason of [
      ...upstream.problems,
      ...rewritten.problems,
      ...rewriteProblems(sharedOutput, rewritten.source),
      sourceProblem(rewritten.source, output.package) ?? [],
    ].flat())
      failures.push({ document, reason });
    rewriter.accountSource(entry.id, document, rewritten.source);
    const bytes = encoder.encode(serialize(rewritten.source));
    const hash = sha256(bytes);
    await write(sourcePath(entry.id, hash), bytes);
    await write(document, bytes);
    apps.push({ ...output, source: sourcePath(entry.id, hash), sha256: hash });
  }

  const local = [];
  for (const { plugin, icon } of input.local ?? []) {
    const { entry, document } = plugin;
    const at = `defaults.lock.json#/${entry.id}`;
    const { launch } = document.server;
    const blob = catalogBlobPath(launch.sha256);
    const problem =
      plugin.fixture === true
        ? "its app was never built (pnpm plugins:lock --artifacts)"
        : icon === undefined
          ? "it has no icon.svg or icon.png"
          : iconProblem(icon.extension, icon.bytes);
    if (problem !== undefined || icon === undefined) {
      failures.push({ document: at, reason: `${entry.id}: ${problem}` });
      continue;
    }
    if (!written.has(blob)) {
      const copied = await input.copyApp?.(entry.id, blob);
      if (copied?.sha256 !== launch.sha256 || copied.bytes !== launch.size) {
        failures.push({ document: at, reason: `${entry.id}: its app is not the one it names` });
        continue;
      }
      written.set(blob, copied);
    }
    const bytes = encoder.encode(serialize(document));
    const source = localPath(entry.id, sha256(bytes));
    await write(source, bytes);
    const src = await saveIcon(icon.extension, icon.bytes);
    local.push({ ...entry, icons: [{ src }], source, sha256: sha256(bytes) });
  }

  // A person may go back to a version from any release, so an app once served always is.
  for (const [path, copy] of input.shipped ?? [])
    if (!written.has(path)) written.set(path, await copy());

  // Every built catalog must have unique IDs, display names and package names.
  const names = new Map<string, { readonly id: string; readonly name: string }>();
  const packages = new Map<string, string>();
  for (const [position, entry] of local.entries())
    if (apps.some((app) => app.id === entry.id))
      failures.push({
        document: `index.json#/local/${position}`,
        reason: `${entry.id} is also the id of an app; rename one in scripts/catalog-snapshot/first-party.json`,
      });
  for (const [position, app] of [...apps, ...local].entries()) {
    const at =
      position < apps.length
        ? `index.json#/apps/${position}`
        : `index.json#/local/${position - apps.length}`;
    const normalizedName = normalizeCatalogName(app.name);
    if (normalizedName === "") {
      failures.push({ document: at, reason: `${app.id} has a blank display name` });
    } else {
      const earlier = names.get(normalizedName);
      if (earlier !== undefined)
        failures.push({
          document: at,
          reason: `${app.id} has duplicate display name ${JSON.stringify(app.name)} (already used by ${earlier.id}); replace or remove one in scripts/catalog-snapshot/first-party.json`,
        });
      else names.set(normalizedName, { id: app.id, name: app.name });
    }
    if (!("package" in app)) continue;
    const earlierPackage = packages.get(app.package);
    if (earlierPackage !== undefined)
      failures.push({
        document: at,
        reason: `${app.id} has duplicate package ${app.package} (already used by ${earlierPackage})`,
      });
    else packages.set(app.package, app.id);
  }

  const index = { ...feedFields, epoch: input.epoch, apps, local };
  for (const [position, app] of apps.entries())
    for (const [field, value] of Object.entries(app))
      if (typeof value === "string")
        rewriter.account(app.id, `index.json#/apps/${position}/${field}`, value);
  const indexBytes = encoder.encode(serialize(index));
  await write("index.json", indexBytes);
  if (!CatalogIndexSchema.safeParse(index).success)
    failures.push({ document: "index.json", reason: "the rewritten index is not a catalog feed" });

  const unaccounted = rewriter.remaining.filter((occurrence) => occurrence.reason === null);
  for (const occurrence of unaccounted)
    failures.push({
      document: occurrence.location,
      reason: "a name remains that no rule rewrites and no preserve entry keeps",
    });

  const records = Object.fromEntries([...written].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const manifest: Manifest = {
    version: 2,
    feed: records["index.json"]!,
    entries: apps.length + local.length,
    documents: apps.length + local.length,
    icons: [...written.keys()].filter((path) => path.startsWith("icons/")).length,
    totalBytes: Object.values(records).reduce((sum, file) => sum + file.bytes, 0),
    duplicateIds: [...duplicateIds].sort(),
    rules: input.rules?.sha256 ?? null,
    files: records,
  };
  await input.write("manifest.json", encoder.encode(serialize(manifest)));
  return {
    manifest,
    failures,
    report: {
      shared,
      ruleFiles,
      rules: (input.rules?.rules.rules ?? []).map((rule) => ({
        id: rule.id,
        scope: rule.scope,
        count: rewriter.counts.get(rule.id)!,
      })),
      remaining: rewriter.remaining,
    },
    ...(composed.summary === undefined ? {} : { firstParty: composed.summary }),
  };
}

/** The kind of path a snapshot file has, or undefined for one that has no place in a snapshot. */
export function snapshotPathKind(
  path: string,
): "index" | "signature" | "manifest" | "document" | "legacy" | "icon" | "blob" | undefined {
  if (path === "index.json") return "index";
  if (path === catalogSignaturePath) return "signature";
  if (path === "manifest.json") return "manifest";
  const parts = path.split("/");
  if ((parts[0] === "apps" || parts[0] === "local") && parts.length === 3 && servableId(parts[1]!))
    return hex64.test(parts[2]!.replace(/\.json$/u, "")) && parts[2]!.endsWith(".json")
      ? "document"
      : undefined;
  if (parts[0] === "apps" && parts.length === 2 && parts[1]!.endsWith(".json"))
    return servableId(parts[1]!.slice(0, -".json".length)) ? "legacy" : undefined;
  if (parts[0] === "blobs") return /^blobs\/[0-9a-f]{64}\.zip$/u.test(path) ? "blob" : undefined;
  if (parts[0] === "icons" && parts.length === 2) {
    const [hash, extension, ...rest] = parts[1]!.split(".");
    return hex64.test(hash!) && Object.hasOwn(iconTypes, extension ?? "") && rest.length === 0
      ? "icon"
      : undefined;
  }
  return undefined;
}

/**
 * How long each kind of path may be cached: the one source for the Hosting configuration the
 * publisher deploys and the headers the verifier expects.
 */
export const indexLifetimeSeconds = 300;
const revalidated = `public, max-age=${indexLifetimeSeconds}, must-revalidate`;
const immutable = "public, max-age=31536000, immutable";
export const cacheHeaders = [
  // The feed and its manifest change with every release: short, and revalidated.
  { kind: "index", source: "/index.json", value: revalidated },
  { kind: "signature", source: `/${catalogSignaturePath}`, value: revalidated },
  { kind: "manifest", source: "/manifest.json", value: revalidated },
  // Earlier clients read `apps/<id>.json`, which changes with a release like the index.
  { kind: "legacy", source: "/apps/*.json", value: revalidated },
  // Content-addressed: a path's bytes never change.
  { kind: "document", source: "/apps/*/*.json", value: immutable },
  { kind: "document", source: "/local/*/*.json", value: immutable },
  { kind: "icon", source: "/icons/*", value: immutable },
  { kind: "blob", source: "/blobs/*", value: immutable },
] as const;
/** The `Cache-Control` a snapshot path is served with. */
export const cacheControlFor = (path: string) =>
  cacheHeaders.find((rule) => rule.kind === snapshotPathKind(path))?.value;

/**
 * Retention. A release holds its own content-addressed files and the live release's, so an index
 * read from the live release still finds its documents after the switch, while one read from the
 * release before that may not. So the next publish must come later than an index can stay cached
 * plus the time an install that read it may still be running. Apps are different: a snapshot holds
 * every one its predecessors held, and its manifest lists them, because a Home keeps old versions.
 */
export const installAllowanceSeconds = 3600;
export const releaseIntervalSeconds = indexLifetimeSeconds + installAllowanceSeconds;

/** The publisher's `--previous` (the snapshot the site serves now), or undefined for `--first`. */
export function previousChoice(previous: string | undefined, first: boolean): string | undefined {
  if (previous !== undefined && previous.trim() === "")
    throw new Error("--previous is blank: pass the snapshot the site serves now");
  if (first === (previous !== undefined))
    throw new Error(
      "Pass --previous <the snapshot the site serves now>, so its documents stay reachable, or --first for the first release",
    );
  return previous;
}

/**
 * Check a publish against the live site: `--first` only when it serves no manifest; otherwise the
 * snapshot given as previous must be exactly the live one, published at least the release
 * interval ago unless `ignoreInterval`. Returns what was found, or throws why the publish would
 * break an install.
 */
export function checkLive(input: {
  /** The site's `manifest.json`, or undefined when it serves none. */
  readonly live: Uint8Array | undefined;
  /** The previous snapshot's `manifest.json`; undefined for a first release. */
  readonly previous: Uint8Array | undefined;
  readonly now: Date;
  readonly ignoreInterval: boolean;
}): string {
  if (input.previous === undefined) {
    if (input.live !== undefined)
      throw new Error("--first, but the site already serves a manifest: pass --previous");
    return "the site serves no manifest yet";
  }
  if (input.live === undefined)
    throw new Error("--previous, but the site serves no manifest: pass --first");
  const published = publishedAt(input.live, input.previous);
  if (published === undefined)
    throw new Error(
      "--previous is not the live release: the site's manifest.json is not that snapshot's manifest as published",
    );
  const age = (input.now.getTime() - Date.parse(published)) / 1000;
  if (age < releaseIntervalSeconds && !input.ignoreInterval)
    throw new Error(
      `The live release was published ${Math.max(0, Math.round(age / 60))} minutes ago; wait until ${releaseIntervalSeconds / 60} minutes have passed, so installs that read the index before it finish, or pass --ignore-interval`,
    );
  return `the live release is --previous, published ${published}`;
}

/**
 * The manifest a release serves: the snapshot's, plus when it was published (an ISO time), so the
 * next publish can tell how long the live release has been out.
 */
export const publishedManifest = (snapshot: Uint8Array, published: string) =>
  encoder.encode(
    serialize({ ...(JSON.parse(new TextDecoder().decode(snapshot)) as object), published }),
  );

/** The publish time a served manifest records, if it is exactly `snapshot`'s manifest published. */
export function publishedAt(served: Uint8Array, snapshot: Uint8Array): string | undefined {
  const published = (parse(new TextDecoder().decode(served)) as { published?: unknown } | undefined)
    ?.published;
  return typeof published === "string" &&
    !Number.isNaN(Date.parse(published)) &&
    Buffer.from(served).equals(publishedManifest(snapshot, published))
    ? published
    : undefined;
}

/** Whether a release keeps this file of the one before it, for whoever still holds its index. */
export const retained = (path: string) =>
  ["document", "icon", "blob"].includes(snapshotPathKind(path) ?? "");

/** A set of files by hash and size, and a check of one file's content, so none need be held. */
export interface FileSet {
  readonly manifest: Uint8Array;
  readonly index: Uint8Array | undefined;
  /** Hash and size of every file present except `manifest.json` and the index's signature. */
  readonly records: ReadonlyMap<string, FileRecord>;
  /** `checkContent` of a present icon, or of the document `entry` lists. */
  readonly content: (path: string, entry?: CatalogEntry) => Promise<Content> | Content;
}
export interface Content {
  readonly problem?: string | undefined;
  /** The app a computer plugin's document names. */
  readonly blob?: { readonly path: string; readonly bytes: number };
}

/** What is wrong with one file's content for its kind of path, and what it names. */
export function checkContent(path: string, bytes: Uint8Array, entry?: CatalogEntry): Content {
  const kind = snapshotPathKind(path);
  if (kind === "icon") return { problem: iconProblem(path.split(".").pop()!, bytes) };
  if (kind !== "document" || entry === undefined) return {};
  if (!("platforms" in entry))
    return { problem: sourceProblem(parse(new TextDecoder().decode(bytes)), entry.package) };
  try {
    const document = readCatalogDocument(entry, bytes);
    if (!("server" in document)) return {};
    const { sha256, size } = document.server.launch;
    return { blob: { path: catalogBlobPath(sha256), bytes: size } };
  } catch (error) {
    return { problem: error instanceof z.ZodError ? problemOf(error) : String(error) };
  }
}

/** Whether a pinned key signed the index; a release without that is one no Host would read. */
export function signatureProblem(
  index: Uint8Array,
  signature: Uint8Array | undefined,
  keys?: readonly string[],
): string | undefined {
  if (signature === undefined) return `${catalogSignaturePath} is missing (pnpm catalog:sign)`;
  return signedByCatalog(index, new TextDecoder().decode(signature), keys)
    ? undefined
    : `${catalogSignaturePath} is not a signature of index.json by a pinned key`;
}

/**
 * Every way a set of files differs from the snapshot its `manifest.json` describes: each file
 * listed with its hash and size and nothing else present; every path one the layout allows; each
 * content-addressed file named by its own hash; every index entry's document present, hashed as
 * the entry says, valid, and an app's the same bytes at its legacy path; every icon an entry names
 * present and of its type; every app a computer plugin's document names present. An app no
 * document names any more stays. Files with any problem must not be published.
 */
export async function setProblems(set: FileSet): Promise<string[]> {
  const problems: string[] = [];
  const manifest = parse(new TextDecoder().decode(set.manifest)) as Manifest | undefined;
  if (!manifest || manifest.version !== 2 || typeof manifest.files !== "object")
    return ["manifest.json is missing or not a version 2 manifest"];
  for (const [path, expected] of Object.entries(manifest.files)) {
    const present = set.records.get(path);
    if (present === undefined) problems.push(`${path} is missing`);
    else if (!sameRecord(present, expected)) problems.push(`${path} differs from the manifest`);
  }
  for (const [path, present] of set.records) {
    if (manifest.files[path] === undefined) problems.push(`${path} is not in the manifest`);
    const kind = snapshotPathKind(path);
    if (kind === undefined) problems.push(`${path} has no place in a snapshot`);
    else if (retained(path) && !path.split("/").at(-1)!.startsWith(`${present.sha256}.`))
      problems.push(`${path} is not named by its hash`);
    if (kind === "icon") {
      const { problem } = await set.content(path);
      if (problem !== undefined) problems.push(`${path}: ${problem}`);
    }
  }
  if (set.index === undefined) return [...problems, "index.json is missing"];
  if (!sameRecord(record(set.index), manifest.feed))
    problems.push("the manifest's feed is not its index.json");
  const index = SnapshotIndexSchema.safeParse(parse(new TextDecoder().decode(set.index)));
  if (!index.success) return [...problems, "index.json is not a catalog feed"];
  const entries: CatalogEntry[] = [...index.data.apps, ...index.data.local];
  if (manifest.entries !== entries.length)
    problems.push("the manifest's entry count is not the index's");
  const referenced = new Set(["index.json"]);
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) problems.push(`${entry.id} is listed twice`);
    seen.add(entry.id);
    const local = "platforms" in entry;
    if (entry.source !== (local ? localPath : sourcePath)(entry.id, entry.sha256))
      problems.push(`${entry.id}: its source is not its document's content address`);
    const document = set.records.get(entry.source);
    if (document === undefined || document.sha256 !== entry.sha256)
      problems.push(`${entry.id}: no document with its hash`);
    else {
      if (!local && !sameRecord(document, set.records.get(legacySourcePath(entry.id))))
        problems.push(`${entry.id}: ${legacySourcePath(entry.id)} is not the same document`);
      const { problem, blob } = await set.content(entry.source, entry);
      if (problem !== undefined) problems.push(`${entry.id}: ${problem}`);
      if (blob !== undefined && set.records.get(blob.path)?.bytes !== blob.bytes)
        problems.push(`${entry.id}: its app is not in the snapshot`);
    }
    referenced.add(entry.source);
    if (!local) referenced.add(legacySourcePath(entry.id));
    for (const icon of entry.icons) {
      if (icon.src.startsWith("data:")) continue;
      if (snapshotPathKind(icon.src) !== "icon" || !set.records.has(icon.src))
        problems.push(`${entry.id}: icon ${icon.src} is not a file in the snapshot`);
      referenced.add(icon.src);
    }
  }
  for (const path of set.records.keys())
    if (!referenced.has(path) && snapshotPathKind(path) !== "blob")
      problems.push(`${path} is not referenced by the index`);
  return problems;
}

const sameRecord = (a: FileRecord, b: FileRecord | undefined) =>
  b !== undefined && a.sha256 === b.sha256 && a.bytes === b.bytes;
