import { createHash } from "node:crypto";
import { OpensteerError, raisedBeforeEffect } from "@opensteer/core";
import { defaultPlugins, type DefaultPlugin } from "@opensteer/plugin-engine-catalog/defaults";
import {
  CatalogUnavailable,
  type CatalogDocument,
  type CatalogEntry,
  type CatalogFeed,
  type CatalogIndex,
} from "@opensteer/plugin-engine-catalog/feed";
import type { PluginCatalogEntryView } from "@opensteer/protocol";
import { z } from "zod";
import { pluginIconRefOf, pluginIconSources } from "./plugin-icons.js";

/** One plugin's document as the catalog lists it now, or as this Host carries it. */
export interface CatalogRelease {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** The SHA-256 of its document: another one is a newer release. */
  readonly digest: string;
  /** A plugin every Home gets. */
  readonly default: boolean;
  /** The systems of the computers it runs on; absent for one the Home runs itself. */
  readonly platforms?: readonly string[];
  /** What macOS will ask the person to allow it. */
  readonly permissions?: readonly string[];
  readonly iconRef: string | null;
  /** Read from the site once, whoever asks this release for it. */
  readonly document: () => Promise<CatalogDocument>;
}
type Listed = DefaultPlugin["entry"];
/** An entry as clients read it, without which of the person's plugins it is. */
type CatalogListing = Omit<PluginCatalogEntryView, "pluginId">;

const cursorSchema = z.strictObject({
  offset: z.number().int().nonnegative(),
  fingerprint: z.string(),
});

/** The catalog could not be read, or what it serves is not what its publisher signed. */
export const catalogUnavailable = (cause?: unknown) =>
  raisedBeforeEffect(
    new OpensteerError({
      code: "conflict",
      reason: "plugin-catalog-unavailable",
      message: "The plugin catalog can't be reached right now. Try again shortly.",
      retryable: true,
      cause,
    }),
  );
const notListed = () =>
  raisedBeforeEffect(
    new OpensteerError({ code: "not_found", message: "That plugin is not in the catalog." }),
  );

/**
 * Every plugin the person can install: what the catalog lists, and the ones this Host carries
 * itself, which the catalog need not list and a Home without a network can still have. Reading it
 * never starts the plugin engine.
 */
export class PluginCatalog {
  readonly #feed: CatalogFeed;
  readonly #carried: ReadonlyMap<string, DefaultPlugin>;

  constructor(feed: CatalogFeed, carried: readonly DefaultPlugin[] = defaultPlugins) {
    this.#feed = feed;
    this.#carried = new Map(carried.map((plugin) => [plugin.entry.id, plugin]));
  }

  /** Asks the site whether its index changed. One that did not costs one conditional request. */
  async refresh(): Promise<void> {
    await this.#feed.read();
  }

  /**
   * The plugins every Home gets, each from the document this Host carries: installing one needs
   * no network. What the site has since is an update of it.
   */
  defaults(): readonly CatalogRelease[] {
    return [...this.#carried.keys()].flatMap((id) => this.#release(undefined, id) ?? []);
  }

  /**
   * Looks up the newest release of a plugin this Home knows of, without asking the site. A plugin
   * for a computer is always in the catalog: the one this Host carries may be older than the one
   * the Home has, so it is never an update.
   */
  async newest(): Promise<(id: string) => CatalogRelease | undefined> {
    const index = await this.#feed.kept();
    return (id) => {
      const release = this.#release(index, id);
      return release?.platforms && !index ? undefined : release;
    };
  }

  /** What an install of `id` gets now; one this Host carries needs no network. */
  async release(id: string): Promise<CatalogRelease> {
    const index = await this.#read();
    const release = this.#release(index, id);
    if (release) return release;
    throw index ? notListed() : catalogUnavailable();
  }

  async list(input: {
    readonly search?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: number | undefined;
  }) {
    const index = await this.#read();
    const catalog = index ? ("listed" as const) : ("unavailable" as const);
    // A page after one read from the feed cannot continue without it.
    if (!index && input.cursor) return { items: [], cursor: null, catalog };
    const search = input.search?.trim().toLowerCase() ?? "";
    const matched = this.#entries(index).filter((entry) =>
      [entry.id, entry.name, "package" in entry ? entry.package : "", entry.description].some(
        (value) => value.toLowerCase().includes(search),
      ),
    );
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([search, matched.map(({ id, sha256 }) => [id, sha256])]))
      .digest("base64url");
    const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, fingerprint);
    const items = matched.slice(offset, offset + (input.limit ?? 30));
    const next = offset + items.length;
    return {
      items: items.map((entry) => this.#view(entry)),
      cursor:
        next < matched.length
          ? Buffer.from(JSON.stringify({ offset: next, fingerprint })).toString("base64url")
          : null,
      catalog,
    };
  }

  async get(id: string): Promise<CatalogListing> {
    const index = await this.#read();
    const entry = this.#entries(index).find((candidate) => candidate.id === id);
    if (entry) return this.#view(entry);
    throw index ? notListed() : catalogUnavailable();
  }

  /** Where the catalog icons among `refs` are read from. */
  async icons(refs: readonly string[]): Promise<Record<string, string>> {
    const declared = this.#entries(await this.#feed.kept()).map((entry) => this.#icons(entry));
    return Object.fromEntries(
      [...pluginIconSources(refs, declared, "catalog")].map(([ref, { src }]) => [ref, src]),
    );
  }

  #read(): Promise<CatalogIndex | undefined> {
    return this.#feed.read().catch((error: unknown) => {
      if (error instanceof CatalogUnavailable) return undefined;
      throw error;
    });
  }

  /** The Host's own first, then the ones a computer runs, then the feed's order. */
  #entries(index: CatalogIndex | undefined): Listed[] {
    const listed = index ? [...index.local, ...index.apps] : [];
    const ids = new Set(listed.map(({ id }) => id));
    return [
      ...[...this.#carried.values()].map(({ entry }) => entry).filter(({ id }) => !ids.has(id)),
      ...listed,
    ];
  }

  #release(index: CatalogIndex | undefined, id: string): CatalogRelease | undefined {
    const carried = this.#carried.get(id);
    const entry: CatalogEntry | undefined =
      index?.local.find((candidate) => candidate.id === id) ??
      index?.apps.find((candidate) => candidate.id === id);
    const listed = entry ?? carried?.entry;
    if (!listed) return undefined;
    let document: Promise<CatalogDocument> | undefined;
    return {
      id,
      name: listed.name,
      description: listed.description,
      digest: listed.sha256,
      default: carried !== undefined,
      ...("platforms" in listed
        ? { platforms: listed.platforms, permissions: listed.permissions }
        : {}),
      iconRef: pluginIconRefOf(this.#icons(listed), "catalog"),
      document: () =>
        (document ??=
          !entry || carried?.entry.sha256 === entry.sha256
            ? Promise.resolve(carried!.document)
            : this.#feed.document(entry).catch((error: unknown) => {
                throw error instanceof CatalogUnavailable ? catalogUnavailable(error) : error;
              })),
    };
  }

  #icons = (entry: Listed) =>
    entry.icons.map((icon) => ({ ...icon, src: this.#feed.address(icon.src) }));

  #view(entry: Listed): CatalogListing {
    return {
      id: entry.id.slice(0, 240),
      name: entry.name.slice(0, 240),
      description: entry.description.slice(0, 1_000),
      iconRef: pluginIconRefOf(this.#icons(entry), "catalog"),
      auth: ("auth" in entry ? entry.auth : []).slice(0, 8).map(({ method, kind, label }) => ({
        method: method.slice(0, 240),
        kind,
        label: (label || (kind === "secrets" ? "API key" : "Sign in")).slice(0, 240),
      })),
      runsOn:
        "platforms" in entry
          ? {
              platforms: entry.platforms,
              minimumOS: entry.minimumOS,
              permissions: entry.permissions,
              downloadBytes: entry.size,
            }
          : null,
    };
  }
}

function readCursor(cursor: string, fingerprint: string): number {
  try {
    const read = cursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
    if (read.fingerprint === fingerprint) return read.offset;
  } catch {
    // Not a cursor this list made.
  }
  throw new OpensteerError({
    code: "bad_request",
    message: "Catalog changed or cursor is invalid; restart the listing",
  });
}
