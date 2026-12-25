import { createHash } from "node:crypto";
import {
  companyPluginKey,
  notAllowedByCompany,
  OpensteerError,
  raisedBeforeEffect,
} from "@opensteer/core";
import { defaultPlugins, type DefaultPlugin } from "@opensteer/plugin-engine-catalog/defaults";
import {
  CatalogUnavailable,
  type CatalogDocument,
  type CatalogEntry,
  type CatalogFeed,
  type CatalogIndex,
} from "@opensteer/plugin-engine-catalog/feed";
import type { PluginCatalogEntryView } from "@opensteer/protocol";
import type { CompanyPlugin } from "@opensteer/core";
import {
  ownPluginsRefused,
  waitsForCompany,
  type Company,
  type InstalledSource,
} from "@opensteer/database";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { z } from "zod";
import { companyCatalogId, companyKeyOfCatalogId, companyRelease } from "./company-release.js";
import type { SandboxSource } from "./parts/sandbox-part.js";
import { pluginIconRefOf, pluginIconSources } from "./plugin-icons.js";

/** What a release installs: a catalog document, the company's own files, or an address to wrap. */
export type ReleaseDocument =
  | CatalogDocument
  | Pick<Extract<CatalogDocument, { files: unknown }>, "files">
  | { readonly source: SandboxSource };

/** One plugin's document as the catalog lists it now, or this Host carries it, or the company gives it. */
export interface CatalogRelease {
  /** The catalog's ID, or for a plugin that is only the company's, its key in the rules. */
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
  readonly document: () => Promise<ReleaseDocument>;
  /** The company gives it, by this key in its rules; required ones install by themselves. */
  readonly company?: { readonly key: string; readonly required: boolean };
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
/** How long a company's Home waits for the catalog's site, which has thirty seconds otherwise. */
const companyWaitMs = 3_000;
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
  /** The second source: what a company gives this Home, in place of ours of the same kind. */
  readonly #company: Pick<Company, "current" | "policy"> | undefined;

  /** Until when a company's Home waits for the read of the site that is under way. */
  #waitsUntil: number | undefined;

  constructor(
    feed: CatalogFeed,
    carried: readonly DefaultPlugin[] = defaultPlugins,
    company?: Pick<Company, "current" | "policy">,
  ) {
    this.#feed = feed;
    this.#company = company;
    this.#carried = new Map(carried.map((plugin) => [plugin.entry.id, plugin]));
  }

  /** Asks the site whether its index changed. One that did not costs one conditional request. */
  async refresh(): Promise<void> {
    await this.#ask();
  }

  /**
   * The site's index now. With a company it is waited for only briefly: its network may let nothing
   * through to the catalog, and then no answer comes at all. The read goes on for whoever asks next.
   */
  #ask(): Promise<CatalogIndex> {
    const answer = this.#feed.read();
    if (!this.#company?.current) return answer;
    this.#waitsUntil ??= Date.now() + companyWaitMs;
    const answered = () => void (this.#waitsUntil = undefined);
    answer.then(answered, answered);
    return withTimeout(answer, Math.max(0, this.#waitsUntil - Date.now()), {
      timeoutError: () => new CatalogUnavailable("The catalog has not answered yet"),
    });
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

  /**
   * The same of a plugin the company gives, by its key. `unknown`: one of the catalog's that this
   * Home has no list to find it in yet; `unlisted`: the list has none of that ID.
   */
  async company(): Promise<
    (key: string, plugin: CompanyPlugin) => CatalogRelease | "unknown" | "unlisted"
  > {
    const index = await this.#feed.kept();
    return (key, plugin) =>
      companyRelease(key, plugin, (id) => this.#release(index, id)) ??
      (index ? "unlisted" : "unknown");
  }

  /** The newest release of a plugin that is here: what the company gives of it now, or ours. */
  async newestOf(): Promise<(source: InstalledSource) => CatalogRelease | undefined> {
    const [newest, given] = await Promise.all([this.newest(), this.company()]);
    return (source) => {
      const key = companyPluginKey(source);
      const plugin = this.#companyPlugin(key);
      const release = plugin && given(key!, plugin);
      if (typeof release === "object") return release;
      return source.origin === "catalog" ? newest(source.id) : undefined;
    };
  }

  /** What an install of `id` gets now; one this Host carries needs no network. */
  async release(id: string): Promise<CatalogRelease> {
    const index = await this.#indexFor(id);
    const key = companyKeyOfCatalogId(id);
    this.#assertOffered(key);
    const plugin = this.#companyPlugin(key);
    if (key !== null && !plugin) throw notListed();
    const release = plugin
      ? companyRelease(key!, plugin, (listed) => this.#release(index, listed))
      : this.#release(index, id);
    if (release) return release;
    throw index ? notListed() : catalogUnavailable();
  }

  #companyPlugin(key: string | null): CompanyPlugin | undefined {
    return key === null ? undefined : this.#company?.current?.rules?.plugins.get(key);
  }
  /** The site's index as `id` needs it: the company's own files and servers need none. */
  #indexFor(id: string): Promise<CatalogIndex | undefined> {
    const plugin = this.#companyPlugin(companyKeyOfCatalogId(id));
    return plugin && plugin.from.kind !== "catalog" ? Promise.resolve(undefined) : this.#read();
  }

  /** Refuses ours where only the company's own may be, and those while the company is suspended. */
  #assertOffered(key: string | null) {
    if (!this.#company) return;
    const { current, policy } = this.#company;
    const waits = current?.suspended ? waitsForCompany(policy) : null;
    const refused = key === null ? ownPluginsRefused(this.#company) : waits;
    if (refused !== null) throw raisedBeforeEffect(notAllowedByCompany(refused));
  }

  /** The company's entries, as the list shows them. None can be had while it is suspended. */
  #given(index: CatalogIndex | undefined): CatalogListing[] {
    const { rules, suspended } = this.#company?.current ?? {};
    return [...((!suspended && rules?.plugins) || [])].flatMap(([key, plugin]) => {
      const { from } = plugin;
      const listed =
        from.kind === "catalog"
          ? this.#entries(index).find((entry) => entry.id === from.id)
          : undefined;
      const release = companyRelease(key, plugin, (id) => this.#release(index, id));
      if (!release) return [];
      return [
        {
          ...(listed ? this.#view(listed) : { iconRef: null, auth: [], runsOn: null }),
          id: companyCatalogId(key),
          company: { required: plugin.required },
          name: release.name.slice(0, 240),
          description: release.description.slice(0, 1_000),
        },
      ];
    });
  }

  /** Ours, but for the ones the company gives, and none where only the company's may be here. */
  #ours(index: CatalogIndex | undefined): Listed[] {
    const given = new Set(
      [...(this.#company?.current?.rules?.plugins.values() ?? [])].flatMap(({ from }) =>
        from.kind === "catalog" ? [from.id] : [],
      ),
    );
    if (this.#company && ownPluginsRefused(this.#company) !== null) return [];
    return this.#entries(index).filter(({ id }) => !given.has(id));
  }

  async list(input: {
    readonly search?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: number | undefined;
  }) {
    const index = await this.#read();
    const catalog = index ? ("listed" as const) : ("unavailable" as const);
    const search = input.search?.trim().toLowerCase() ?? "";
    const found = (...values: readonly string[]) =>
      values.some((value) => value.toLowerCase().includes(search));
    const given = this.#given(index).filter((view) => found(view.id, view.name, view.description));
    const matched = this.#ours(index).filter((entry) =>
      found(entry.id, entry.name, "package" in entry ? entry.package : "", entry.description),
    );
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          search,
          matched.map(({ id, sha256 }) => [id, sha256]),
          ...(given.length ? [given.map(({ id, name }) => [id, name])] : []),
        ]),
      )
      .digest("base64url");
    const offset = input.cursor === undefined ? 0 : cursorOffset(input.cursor, fingerprint);
    if (offset === undefined) {
      // A page after one read from the feed cannot continue without it.
      if (!index) return { items: [], cursor: null, catalog };
      throw new OpensteerError({
        code: "bad_request",
        message: "Catalog changed or cursor is invalid; restart the listing",
      });
    }
    const all = [...given, ...matched];
    const items = all.slice(offset, offset + (input.limit ?? 30));
    const next = offset + items.length;
    return {
      items: items.map((entry) => ("sha256" in entry ? this.#view(entry) : entry)),
      cursor:
        next < all.length
          ? Buffer.from(JSON.stringify({ offset: next, fingerprint })).toString("base64url")
          : null,
      catalog,
    };
  }

  async get(id: string): Promise<CatalogListing> {
    const index = await this.#indexFor(id);
    const given = this.#given(index).find((candidate) => candidate.id === id);
    if (given) return given;
    this.#assertOffered(companyKeyOfCatalogId(id));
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
    return this.#ask().catch((error: unknown) => {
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

/** Where a cursor of this very listing goes on; undefined for one of any other. */
function cursorOffset(cursor: string, fingerprint: string): number | undefined {
  try {
    const read = cursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
    return read.fingerprint === fingerprint ? read.offset : undefined;
  } catch {
    // Not a cursor this list made.
    return undefined;
  }
}
