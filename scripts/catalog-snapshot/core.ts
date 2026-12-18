/**
 * The pure part of the catalog snapshot: turn a feed's raw documents into files that serve as the
 * same feed from any base URL, and check that a set of files is exactly such a snapshot. Nothing
 * here touches the network or the disk.
 *
 * Layout. Documents and icons are addressed by the SHA-256 of their bytes, so a path never changes
 * meaning and an index cached from an earlier release still finds its documents:
 *
 *   index.json                    the feed; each entry's `source` names its document's path
 *   apps/<id>/<sha256>.json       an entry's source document, `{ package, files }`
 *   apps/<id>.json                the same bytes at the path today's catalog client reads
 *   icons/<sha256>.<ext>          the icons the feed refers to
 *   manifest.json                 every other file's hash and size, and counts
 */
import { createHash } from "node:crypto";
import { Schema } from "effect";
import { rewriteUpstreamPackage, rewriteUpstreamSource } from "@opensteer/plugin-engine-catalog";
import { CatalogFeed, CatalogFeedSource } from "@opensteer/plugin-engine-catalog/contracts";
import { PackageName } from "@opensteer/plugin-engine-sdk";
import { iconImageType } from "@opensteer/shared/imageType";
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
  /** Entries the index lists, each id once. */
  readonly entries: number;
  readonly documents: number;
  readonly icons: number;
  /** Bytes of every file except this manifest. */
  readonly totalBytes: number;
  /** Ids the source feed listed more than once with identical entries; listed once here. */
  readonly duplicateIds: readonly string[];
  /** SHA-256 of the rewrite rule file the snapshot was built with. Never its strings. */
  readonly rules: string | null;
  /** Every file except this manifest, by path. */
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
  /** Every file of the snapshot, `manifest.json` included. */
  readonly files: ReadonlyMap<string, Uint8Array>;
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

const decodeFeed = Schema.decodeUnknownResult(CatalogFeed);
const decodeSource = Schema.decodeUnknownResult(CatalogFeedSource);
const isPackageName = Schema.is(PackageName);
const decodeManifestName = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Struct({ name: Schema.String })),
);

/** What the catalog client refuses when it prepares this document, or a name it cannot carry. */
function sourceProblem(value: unknown, listed: string): string | undefined {
  const decoded = decodeSource(value);
  if (decoded._tag === "Failure") return `not a catalog source: ${decoded.failure.message}`;
  const { files, package: name } = decoded.success;
  const manifest = files.find((file) => file.path === "package.json");
  if (manifest === undefined || "encoding" in manifest || "object" in manifest)
    return "package.json is missing or not text";
  const parsed = decodeManifestName(manifest.content);
  if (parsed._tag === "Failure") return "package.json has no name";
  if (parsed.success.name !== name)
    return `package.json names ${parsed.success.name}, the document ${name}`;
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
  const files = new Map<string, Uint8Array>();
  const shared = { packages: 0, files: 0 };
  let ruleFiles = 0;
  const renamed = (name: string) => {
    const to = rewriteUpstreamPackage(name);
    if (to !== name) shared.packages++;
    return to;
  };

  const raw = parse(input.feed);
  const feed = decodeFeed(raw);
  if (feed._tag === "Failure")
    throw new Error(`index.json is not a catalog feed: ${feed.failure.message}`);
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
      const name = iconFile(sha256(bytes), extension.toLowerCase());
      files.set(name, bytes);
      icons.set(path, name);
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
        ? await input.readSource(entry.id)
        : serialize(item.firstParty.document);
    const source = text === undefined ? undefined : parse(text);
    const decoded = decodeSource(source);
    if (decoded._tag === "Failure") {
      failures.push({
        document,
        reason:
          text === undefined
            ? "the feed has no source document for this entry"
            : source === undefined
              ? "not JSON"
              : `not a catalog source: ${decoded.failure.message}`,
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
    files.set(sourcePath(entry.id, hash), bytes);
    files.set(document, bytes);
    apps.push({ ...output, source: sourcePath(entry.id, hash), sha256: hash });
  }

  // Every built catalog must have unique display names and unique package names.
  const names = new Map<string, { readonly id: string; readonly name: string }>();
  const packages = new Map<string, string>();
  for (const [position, app] of apps.entries()) {
    const at = `index.json#/apps/${position}`;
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
    const earlierPackage = packages.get(app.package);
    if (earlierPackage !== undefined)
      failures.push({
        document: at,
        reason: `${app.id} has duplicate package ${app.package} (already used by ${earlierPackage})`,
      });
    else packages.set(app.package, app.id);
  }

  const index = { ...feedFields, apps };
  for (const [position, app] of apps.entries())
    for (const [field, value] of Object.entries(app))
      if (typeof value === "string")
        rewriter.account(app.id, `index.json#/apps/${position}/${field}`, value);
  const indexBytes = encoder.encode(serialize(index));
  files.set("index.json", indexBytes);
  if (decodeFeed(index)._tag === "Failure")
    failures.push({ document: "index.json", reason: "the rewritten index is not a catalog feed" });

  const unaccounted = rewriter.remaining.filter((occurrence) => occurrence.reason === null);
  for (const occurrence of unaccounted)
    failures.push({
      document: occurrence.location,
      reason: "a name remains that no rule rewrites and no preserve entry keeps",
    });

  const sorted = [...files.keys()].sort();
  const records = Object.fromEntries(sorted.map((path) => [path, record(files.get(path)!)]));
  const manifest: Manifest = {
    version: 2,
    feed: records["index.json"]!,
    entries: apps.length,
    documents: apps.length,
    icons: new Set(icons.values()).size,
    totalBytes: Object.values(records).reduce((sum, file) => sum + file.bytes, 0),
    duplicateIds: [...duplicateIds].sort(),
    rules: input.rules?.sha256 ?? null,
    files: records,
  };
  files.set("manifest.json", encoder.encode(serialize(manifest)));
  return {
    files,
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
): "index" | "manifest" | "document" | "legacy" | "icon" | undefined {
  if (path === "index.json") return "index";
  if (path === "manifest.json") return "manifest";
  const parts = path.split("/");
  if (parts[0] === "apps" && parts.length === 3 && servableId(parts[1]!))
    return hex64.test(parts[2]!.replace(/\.json$/u, "")) && parts[2]!.endsWith(".json")
      ? "document"
      : undefined;
  if (parts[0] === "apps" && parts.length === 2 && parts[1]!.endsWith(".json"))
    return servableId(parts[1]!.slice(0, -".json".length)) ? "legacy" : undefined;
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
  { kind: "manifest", source: "/manifest.json", value: revalidated },
  // Today's client reads `apps/<id>.json`, which changes with a release like the index.
  { kind: "legacy", source: "/apps/*.json", value: revalidated },
  // Content-addressed: a path's bytes never change.
  { kind: "document", source: "/apps/*/*.json", value: immutable },
  { kind: "icon", source: "/icons/*", value: immutable },
] as const;
/** The `Cache-Control` a snapshot path is served with. */
export const cacheControlFor = (path: string) =>
  cacheHeaders.find((rule) => rule.kind === snapshotPathKind(path))?.value;

/**
 * Retention. A release holds its own content-addressed files and the live release's, so an index
 * read from the live release still finds its documents after the switch, while one read from the
 * release before that may not. So the next publish must come later than an index can stay cached
 * plus the time an install that read it may still be running.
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

/** What `setProblems` needs of a set of files: hashes and sizes, and a check of one file's content. */
export interface FileSet {
  readonly manifest: Uint8Array;
  readonly index: Uint8Array | undefined;
  /** Hash and size of every file present except `manifest.json`. */
  readonly records: ReadonlyMap<string, FileRecord>;
  /**
   * What is wrong with a present file's content: an icon's type, or a document that the index
   * lists under the package `listed`.
   */
  readonly contentProblem: (path: string, listed: string) => string | undefined;
}

/**
 * Every way a set of files differs from the snapshot its `manifest.json` describes: each file
 * listed with its hash and size and nothing else present; every path one the layout allows; each
 * content-addressed file named by its own hash; every index entry's document present, hashed as
 * the entry says, valid, and the same bytes at its legacy path; every icon an entry names present
 * and of its type. Files with any problem must not be published.
 */
export function snapshotProblems(files: ReadonlyMap<string, Uint8Array>): string[] {
  const records = new Map<string, FileRecord>();
  for (const [path, bytes] of files) if (path !== "manifest.json") records.set(path, record(bytes));
  return setProblems({
    manifest: files.get("manifest.json") ?? new Uint8Array(),
    index: files.get("index.json"),
    records,
    contentProblem: (path, listed) => contentProblem(path, files.get(path)!, listed),
  });
}

/** What is wrong with one file's content for its kind of path, or undefined. */
export function contentProblem(path: string, bytes: Uint8Array, listed: string) {
  const kind = snapshotPathKind(path);
  if (kind === "icon") return iconProblem(path.split(".").pop()!, bytes);
  if (kind === "document") return sourceProblem(parse(new TextDecoder().decode(bytes)), listed);
  return undefined;
}

/** `snapshotProblems` over hashes and sizes, so a caller need not hold every file's bytes. */
export function setProblems(set: FileSet): string[] {
  const problems: string[] = [];
  const manifest = parse(new TextDecoder().decode(set.manifest)) as Manifest | undefined;
  if (!manifest || manifest.version !== 2 || typeof manifest.files !== "object")
    return ["manifest.json is missing or not a version 2 manifest"];
  for (const [path, expected] of Object.entries(manifest.files)) {
    const present = set.records.get(path);
    if (present === undefined) problems.push(`${path} is missing`);
    else if (!isDeepStrictEqualRecord(present, expected))
      problems.push(`${path} differs from the manifest`);
  }
  for (const [path, present] of set.records) {
    if (manifest.files[path] === undefined) problems.push(`${path} is not in the manifest`);
    const kind = snapshotPathKind(path);
    if (kind === undefined) problems.push(`${path} has no place in a snapshot`);
    if (kind === "document" && path.split("/")[2] !== `${present.sha256}.json`)
      problems.push(`${path} is not named by its hash`);
    if (kind === "icon") {
      if (!path.startsWith(`icons/${present.sha256}.`))
        problems.push(`${path} is not named by its hash`);
      const problem = set.contentProblem(path, "");
      if (problem !== undefined) problems.push(`${path}: ${problem}`);
    }
  }
  const index = set.index;
  if (index === undefined) return [...problems, "index.json is missing"];
  if (!isDeepStrictEqualRecord(record(index), manifest.feed))
    problems.push("the manifest's feed is not its index.json");
  const rawIndex = parse(new TextDecoder().decode(index));
  if (decodeFeed(rawIndex)._tag === "Failure")
    return [...problems, "index.json is not a catalog feed"];
  // As written: decoding drops the fields the contract does not name, such as `sha256`.
  const apps = (rawIndex as { apps: (Entry & { source: string; sha256?: unknown })[] }).apps;
  if (manifest.entries !== apps.length)
    problems.push("the manifest's entry count is not the index's");
  const referenced = new Set(["index.json"]);
  const seen = new Set<string>();
  for (const app of apps) {
    if (seen.has(app.id)) problems.push(`${app.id} is listed twice`);
    seen.add(app.id);
    const hash = typeof app.sha256 === "string" ? app.sha256 : "";
    if (app.source !== sourcePath(app.id, hash) || !hex64.test(hash))
      problems.push(`${app.id}: its source is not its document's content address`);
    const document = set.records.get(app.source);
    if (document === undefined || document.sha256 !== hash)
      problems.push(`${app.id}: no document with its hash`);
    else {
      const legacy = set.records.get(legacySourcePath(app.id));
      if (!isDeepStrictEqualRecord(document, legacy))
        problems.push(`${app.id}: ${legacySourcePath(app.id)} is not the same document`);
      const problem = set.contentProblem(app.source, app.package);
      if (problem !== undefined) problems.push(`${app.id}: ${problem}`);
    }
    referenced.add(app.source).add(legacySourcePath(app.id));
    for (const icon of app.icons) {
      if (icon.src.startsWith("data:")) continue;
      if (snapshotPathKind(icon.src) !== "icon" || !set.records.has(icon.src))
        problems.push(`${app.id}: icon ${icon.src} is not a file in the snapshot`);
      referenced.add(icon.src);
    }
  }
  for (const path of set.records.keys())
    if (!referenced.has(path)) problems.push(`${path} is not referenced by the index`);
  return problems;
}

const isDeepStrictEqualRecord = (a: FileRecord, b: FileRecord | undefined) =>
  b !== undefined && a.sha256 === b.sha256 && a.bytes === b.bytes;
