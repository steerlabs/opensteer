/**
 * The plugin catalog's feed: what its files hold, who may publish it, and the one reader of it. The
 * Host lists, installs and updates from what this reads, and the publisher checks a site with it.
 *
 *   index.json        every plugin, each with its document's path and SHA-256
 *   index.json.sig    an Ed25519 signature of exactly the index's bytes, in base64
 *   <source>          a document: a plugin's files, or the server a computer runs and its tools
 *   blobs/<sha256>.zip  a Mac plugin's app, which the desktop downloads
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isLoopbackHostname, MacPluginPermissionSchema } from "@opensteer/core";
import { MacAppLaunchSchema } from "@opensteer/integration-core/local-mcp";
import {
  replacePrivateFileAtomically,
  securePrivateDirectory,
} from "@opensteer/shared/atomicPrivateFile";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import { z } from "zod";
import pinnedKeys from "../../../../plugins/catalog-keys.json" with { type: "json" };

export const officialCatalogUrl = "https://catalog.opensteer.com/index.json";
export const catalogSignaturePath = "index.json.sig";
export const catalogBlobPath = (sha256: string) => `blobs/${sha256}.zip`;

const text = z.string().min(1);
const hash = z.string().regex(/^[0-9a-f]{64}$/u);
/** An image beside a plugin, light or dark; `src` is relative to the index or an inline image. */
const CatalogIconSchema = z.object({
  src: text,
  mimeType: z.string().optional(),
  theme: z.enum(["light", "dark"]).optional(),
});
const CatalogAuthSchema = z.object({
  method: text,
  kind: z.enum(["secrets", "oauth2"]),
  label: z.string().optional(),
});
const listed = {
  id: text,
  name: text,
  description: z.string(),
  category: z.string().optional(),
  icons: z.array(CatalogIconSchema),
  /** The document's path, relative to the index and below it. */
  source: text,
  sha256: hash,
};
/** A plugin the Home runs itself. `auth` is each way its accounts connect. */
export const CatalogAppSchema = z.object({
  ...listed,
  package: text,
  auth: z.array(CatalogAuthSchema),
});
export type CatalogApp = z.infer<typeof CatalogAppSchema>;
/** A plugin that runs on a computer: where it runs, what macOS will ask for and its download size. */
export const CatalogLocalSchema = z.object({
  ...listed,
  platforms: z.tuple([z.literal("macos")]),
  minimumOS: z.string().regex(/^\d+(?:\.\d+)*$/u),
  permissions: z.array(MacPluginPermissionSchema),
  size: z.int().positive(),
});
export type CatalogLocal = z.infer<typeof CatalogLocalSchema>;
export type CatalogEntry = CatalogApp | CatalogLocal;
export const CatalogIndexSchema = z.object({
  version: z.literal(1),
  /** Only grows: a Host that has read one index never takes an older one. */
  epoch: z.int().nonnegative(),
  apps: z.array(CatalogAppSchema),
  local: z.array(CatalogLocalSchema),
});
export type CatalogIndex = z.infer<typeof CatalogIndexSchema>;

const path = text;
export const CatalogAppDocumentSchema = z.strictObject({
  package: text,
  files: z
    .array(
      z.union([
        z.strictObject({ path, content: z.string() }),
        z.strictObject({ path, content: z.string(), encoding: z.literal("base64") }),
      ]),
    )
    .min(1),
});
export type CatalogAppDocument = z.infer<typeof CatalogAppDocumentSchema>;
export const CatalogLocalDocumentSchema = z.strictObject({
  package: text,
  server: z.strictObject({
    kind: z.literal("app"),
    platforms: z.tuple([z.literal("macos")]),
    launch: MacAppLaunchSchema,
  }),
  /** The tool definitions as the app's own `tools/list` returns them, `_meta` included. */
  tools: z
    .array(z.looseObject({ name: text, inputSchema: z.record(z.string(), z.unknown()) }))
    .min(1),
});
export type CatalogLocalDocument = z.infer<typeof CatalogLocalDocumentSchema>;
export type CatalogDocument = CatalogAppDocument | CatalogLocalDocument;

/** The feed could not be read, or is not what its publisher signed. Trying again may succeed. */
export class CatalogUnavailable extends Error {}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const decoder = new TextDecoder("utf-8", { fatal: true });
const json = (bytes: Uint8Array): unknown => JSON.parse(decoder.decode(bytes));
/** The name in a package's `package.json`, or undefined when it has none. */
const manifestName = (files: CatalogAppDocument["files"]) => {
  const manifest = files.find((file) => file.path === "package.json");
  if (!manifest || "encoding" in manifest) return undefined;
  return z.object({ name: z.string() }).safeParse(JSON.parse(manifest.content)).data?.name;
};

/** Whether one of `keys` (raw Ed25519 public keys, base64url) signed exactly these bytes. */
export function signedByCatalog(
  bytes: Uint8Array,
  signature: string,
  keys: readonly string[] = pinnedKeys,
): boolean {
  const signed = Buffer.from(signature.trim(), "base64");
  return keys.some((x) =>
    verify(
      null,
      bytes,
      createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" }),
      signed,
    ),
  );
}

/** A document that is what its entry lists: its exact bytes, its package and its archive. */
export function readCatalogDocument(entry: CatalogEntry, bytes: Uint8Array): CatalogDocument {
  if (sha256(bytes) !== entry.sha256)
    throw new CatalogUnavailable(`${entry.id}: its document is not the one the index lists`);
  if ("platforms" in entry) {
    const document = CatalogLocalDocumentSchema.parse(json(bytes));
    const { launch } = document.server;
    if (launch.size !== entry.size || !launch.url.endsWith(`/${catalogBlobPath(launch.sha256)}`))
      throw new CatalogUnavailable(`${entry.id}: its archive is not the one the index lists`);
    return document;
  }
  const document = CatalogAppDocumentSchema.parse(json(bytes));
  if (document.package !== entry.package || manifestName(document.files) !== entry.package)
    throw new CatalogUnavailable(`${entry.id}: its package is not the one the index lists`);
  return document;
}

const maximumIndexBytes = 16 * 1024 * 1024;
/** A document's sources may hold 24 MiB; base64 and JSON escapes make it larger. */
const maximumDocumentBytes = 64 * 1024 * 1024;

const KeptSchema = z.object({
  url: z.string(),
  etag: z.string().nullable(),
  signature: z.string(),
  index: z.string(),
});
interface Kept {
  readonly etag: string | null;
  readonly sha256: string;
  readonly index: CatalogIndex;
}

export interface CatalogFeedOptions {
  readonly url: string;
  /** Ends shared reads when the owner of this feed stops. */
  readonly signal?: AbortSignal;
  /** Where the last index accepted is kept, so a restart asks only whether it changed. */
  readonly directory?: string;
  /** Who may sign the index. Unset: the pinned keys, or nobody for a feed on loopback. */
  readonly keys?: readonly string[];
  /** The oldest signed index to take. The Host passes the epoch of the plugins it carries. */
  readonly minimumEpoch?: number;
}

/**
 * Reads the feed at `url`. Each read asks the site whether the index changed, so one that did not
 * costs one conditional request. An index is taken only when a pinned key signed it and it is no
 * older than the last one taken or than `minimumEpoch`; a document only when it is exactly what the index lists.
 */
export class CatalogFeed {
  readonly #url: string;
  readonly #signal: AbortSignal | undefined;
  readonly #keys: readonly string[] | undefined;
  readonly #file: string | undefined;
  readonly #minimumEpoch: number;
  #kept: Promise<Kept | undefined> | undefined;
  #reading: Promise<CatalogIndex> | undefined;

  constructor(options: CatalogFeedOptions) {
    const url = new URL(options.url);
    this.#url = url.href;
    this.#signal = options.signal;
    this.#keys = options.keys ?? (isLoopbackHostname(url.hostname) ? undefined : pinnedKeys);
    this.#minimumEpoch = options.minimumEpoch ?? 0;
    this.#file = options.directory && join(options.directory, "index.json");
  }

  /** The last index taken, before a restart too, without asking the site. */
  async kept(): Promise<CatalogIndex | undefined> {
    return (await this.#load())?.index;
  }

  /** The site's index now. Reads that start while one is under way share it. */
  read(): Promise<CatalogIndex> {
    this.#reading ??= this.#read().finally(() => {
      this.#reading = undefined;
    });
    return this.#reading;
  }

  async document(entry: CatalogEntry): Promise<CatalogDocument> {
    const base = new URL(".", this.#url);
    const address = new URL(entry.source, base);
    if (address.origin !== base.origin || !address.pathname.startsWith(base.pathname))
      throw new CatalogUnavailable(`${entry.id}: its document is outside the feed`);
    const bytes = await this.#bytes(address.href, maximumDocumentBytes);
    return this.#parsed(() => readCatalogDocument(entry, bytes));
  }

  /** The address of a path the index names, such as an icon's; an inline image is its own. */
  address(path: string): string {
    return new URL(path, this.#url).href;
  }

  #load(): Promise<Kept | undefined> {
    this.#kept ??= (async () => {
      const file = this.#file;
      if (!file) return undefined;
      try {
        const kept = KeptSchema.parse(JSON.parse(await readFile(file, "utf8")));
        const bytes = new TextEncoder().encode(kept.index);
        return kept.url === this.#url
          ? { etag: kept.etag, sha256: sha256(bytes), index: this.#accept(bytes, kept.signature) }
          : undefined;
      } catch {
        // Missing, or not an index this feed would take now: the next read replaces it.
        return undefined;
      }
    })();
    return this.#kept;
  }

  async #read(): Promise<CatalogIndex> {
    const kept = await this.#load();
    const response = await this.#get(this.#url, maximumIndexBytes, kept?.etag);
    if (response === "unchanged") return kept!.index;
    const { bytes, etag } = response;
    const signature = this.#keys
      ? decoder.decode(await this.#bytes(`${this.#url}.sig`, 1_024))
      : "";
    const index = this.#parsed(() => this.#accept(bytes, signature));
    const digest = sha256(bytes);
    if (kept && this.#keys && index.epoch <= kept.index.epoch && digest !== kept.sha256)
      throw new CatalogUnavailable("The catalog's index is older than the last one read");
    this.#kept = Promise.resolve({ etag, sha256: digest, index });
    if (this.#file) {
      await securePrivateDirectory(join(this.#file, ".."));
      await replacePrivateFileAtomically(
        this.#file,
        JSON.stringify({ url: this.#url, etag, signature, index: decoder.decode(bytes) }),
      );
    }
    return index;
  }

  #accept(bytes: Uint8Array, signature: string): CatalogIndex {
    if (this.#keys && !signedByCatalog(bytes, signature, this.#keys))
      throw new CatalogUnavailable("The catalog's index is not signed by Opensteer");
    const index = CatalogIndexSchema.parse(json(bytes));
    if (this.#keys && index.epoch < this.#minimumEpoch)
      throw new CatalogUnavailable("The catalog's index is older than this Opensteer");
    return index;
  }

  #parsed<T>(read: () => T): T {
    try {
      return read();
    } catch (cause) {
      if (cause instanceof CatalogUnavailable) throw cause;
      throw new CatalogUnavailable("The catalog holds a file that is not one of its own", {
        cause,
      });
    }
  }

  async #bytes(url: string, maximumBytes: number) {
    const response = await this.#get(url, maximumBytes);
    if (response === "unchanged") throw new CatalogUnavailable(`${url} was not read`);
    return response.bytes;
  }

  /** One GET, whole and without redirects, or word that the site still has what `etag` names. */
  async #get(url: string, maximumBytes: number, etag?: string | null) {
    try {
      const timeout = AbortSignal.timeout(30_000);
      const signal = this.#signal ? AbortSignal.any([this.#signal, timeout]) : timeout;
      const response = await fetch(url, {
        redirect: "manual",
        signal,
        ...(etag ? { headers: { "if-none-match": etag } } : {}),
      });
      if (response.status === 304 && etag) return "unchanged" as const;
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
      return {
        etag: response.headers.get("etag"),
        bytes: await readBoundedResponse(response, { maximumBytes, signal }),
      };
    } catch (cause) {
      throw new CatalogUnavailable(`${url} could not be read`, { cause });
    }
  }
}
