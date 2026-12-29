import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, utimes } from "node:fs/promises";
import { archivedTreeDeletions } from "../../transfer/archived-tree-deletions.js";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  hiddenTarget,
  OpensteerError,
  appBundleMaxBytes,
  appBundleMaxFileBytes,
  appBundleMaxFiles,
  appMaxBytes,
  raisedBeforeEffect,
  type AppBundleManifest,
} from "@opensteer/core";
import type { PluginStaticPages } from "@opensteer/database";
import type { AppArchiveEntry } from "@opensteer/shared/appArchive";
import { appFrameHeaders, prepareAppHtml, type AppTheme } from "@opensteer/shared/appFrame";
import { createPrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import type { AgentHomeFiles } from "../../threads/agent-home-files.js";
import { staticBundleFiles } from "../../threads/static-bundle-files.js";
import {
  appCorsHeaders,
  appOriginHeaders,
  appRequestPath,
  type AppHttpResponse,
  type AppOriginMode,
} from "../plugin-tunnel.js";

/** The pages part of a plugin version: one HTML file, or a folder of static files. */
export type StoredPages = {
  readonly bundle?: AppBundleManifest | null | undefined;
  readonly sha256?: string | null | undefined;
  readonly sizeBytes: number | null;
};

export interface PageRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: { readonly accept?: string | undefined };
  readonly theme: AppTheme;
  /** Set when the page is served at its own origin, where the bridge is available. */
  readonly originMode?: AppOriginMode | undefined;
}

const unavailable = () => hiddenTarget("App content is unavailable", "not_found");
const blobGcGraceMs = 10 * 60 * 1_000;
const bundleMaxDepth = 10;
const htmlPath = /\.html?$/iu;
const digestName = /^[0-9a-f]{64}$/u;

const bundleMimeTypes: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".wasm": "application/wasm",
};

function bundleContentType(relativePath: string): string | null {
  const dot = relativePath.lastIndexOf(".");
  if (dot < 0 || dot < relativePath.lastIndexOf("/")) return null;
  return bundleMimeTypes[relativePath.slice(dot).toLowerCase()] ?? null;
}

function decodeUtf8(bytes: Uint8Array, message: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new OpensteerError({ code: "bad_request", message });
  }
}

/**
 * Reads a plugin's static pages out of Agent home into content-addressed files, and serves them.
 * It holds no rows: a version's `pages` descriptor names the digests, and the registry says which
 * digests are still referenced when garbage is collected.
 */
export class PagesPart {
  readonly #directory: string;
  readonly #blobsDirectory: string;
  readonly #files: Pick<AgentHomeFiles, "list" | "download">;

  constructor(options: {
    readonly dataDirectory: string;
    readonly files: Pick<AgentHomeFiles, "list" | "download">;
  }) {
    this.#directory = join(options.dataDirectory, "apps");
    this.#blobsDirectory = join(this.#directory, "blobs");
    this.#files = options.files;
  }

  /** An `.html` or `.htm` path is one page; any other path is a static folder. */
  prepare(
    input: { readonly path: string; readonly static?: boolean | undefined },
    signal?: AbortSignal,
  ): Promise<PluginStaticPages> {
    return (
      input.static || !htmlPath.test(input.path)
        ? this.#readBundle(input.path, signal)
        : this.#readHtml(input.path, signal)
    ).catch((error: unknown) => {
      throw error instanceof Error ? raisedBeforeEffect(error) : error;
    });
  }

  async #download(
    file: { readonly key: string; readonly revision: string },
    maximumBytes: number,
    tooLarge: string,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    const sizeError = () => new OpensteerError({ code: "bad_request", message: tooLarge });
    const response = await this.#files
      .download(file.key, signal, "app-html", file.revision)
      .catch((error) => {
        if (error instanceof OpensteerError && error.reason === "file-too-large") throw sizeError();
        throw error;
      });
    if (!response.ok) {
      await response.body?.cancel();
      throw unavailable();
    }
    return readBoundedResponse(response, { maximumBytes, signal, sizeError });
  }

  async #readHtml(path: string, lifetime?: AbortSignal): Promise<PluginStaticPages> {
    // The file service resolves these opaque path segments inside Agent home.
    const segments = path.replace(/^\.\//u, "").split("/");
    if (
      segments.some(
        (part) =>
          !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0"),
      )
    )
      throw new OpensteerError({
        code: "bad_request",
        message: "Use an HTML file path inside Agent home",
      });
    const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(lifetime ? [lifetime] : [])]);
    let key = "";
    let revision: string | undefined;
    let rootScope: string | undefined;
    for (const [index, name] of segments.entries()) {
      let cursor: string | undefined;
      let found = false;
      do {
        const page = await this.#files.list(
          {
            parentKey: key,
            limit: 500,
            ...(cursor ? { cursor } : {}),
            ...(rootScope ? { expectedRootScope: rootScope } : {}),
          },
          signal,
        );
        rootScope ??= page.rootScope;
        const entry = page.entries.find((candidate) => candidate.name === name);
        if (entry) {
          if (entry.kind !== (index === segments.length - 1 ? "file" : "directory"))
            throw unavailable();
          key = entry.key;
          revision = entry.revision;
          found = true;
          break;
        }
        cursor = page.cursor ?? undefined;
      } while (cursor);
      if (!found) throw unavailable();
    }
    if (!revision)
      throw new OpensteerError({
        code: "conflict",
        reason: "unsupported-runner",
        message: "Update the hosting computer to publish apps from Agent home.",
      });
    const bytes = await this.#download(
      { key, revision },
      appMaxBytes,
      "App HTML exceeds the 5 MiB limit",
      signal,
    );
    if (!bytes.byteLength)
      throw new OpensteerError({ code: "bad_request", message: "App HTML is empty" });
    const html = decodeUtf8(bytes, "App HTML must be UTF-8");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    // A digest names complete immutable bytes; interrupted writes cannot replace another version.
    await createPrivateFileAtomically(join(this.#directory, sha256), html);
    return { sha256, sizeBytes: bytes.byteLength };
  }

  async #readBundle(path: string, lifetime?: AbortSignal): Promise<PluginStaticPages> {
    const signal = AbortSignal.any([AbortSignal.timeout(60_000), ...(lifetime ? [lifetime] : [])]);
    const collected = await staticBundleFiles(this.#files, path, {
      signal,
      maximumDepth: bundleMaxDepth,
      maximumFiles: appBundleMaxFiles,
      include(entry, relPath, depth) {
        if (entry.name.startsWith(".")) return false;
        if (entry.name === "node_modules" || (depth === 0 && entry.name === "package.json"))
          throw new OpensteerError({
            code: "bad_request",
            message:
              "Publish the built static output folder (such as dist/), not a source project containing package.json or node_modules",
          });
        if (entry.kind === "file" && !bundleContentType(relPath))
          throw new OpensteerError({
            code: "bad_request",
            message: `Unsupported file type in static bundle: ${relPath}`,
          });
        return true;
      },
    });
    if (!collected.some((file) => file.relPath === "index.html"))
      throw new OpensteerError({
        code: "bad_request",
        message: "Static bundle folder must contain index.html at its root",
      });

    const bundle: Record<string, AppBundleManifest[string]> = {};
    let sizeBytes = 0;
    for (const file of collected) {
      const bytes = await this.#download(
        file,
        appBundleMaxFileBytes,
        `File ${file.relPath} exceeds the 5 MiB per-file limit`,
        signal,
      );
      sizeBytes += bytes.byteLength;
      if (sizeBytes > appBundleMaxBytes)
        throw new OpensteerError({
          code: "bad_request",
          message: "Static bundle exceeds the 20 MiB total limit",
        });
      if (file.relPath === "index.html") {
        if (bytes.byteLength === 0)
          throw new OpensteerError({ code: "bad_request", message: "Bundle index.html is empty" });
        decodeUtf8(bytes, "Bundle index.html must be UTF-8");
      }
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const blobPath = join(this.#blobsDirectory, sha256);
      await createPrivateFileAtomically(blobPath, bytes);
      // A blob another version already stored is young again, so the collector's grace covers it.
      const touched = new Date();
      await utimes(blobPath, touched, touched).catch(() => undefined);
      bundle[file.relPath] = {
        sha256,
        sizeBytes: bytes.byteLength,
        contentType: bundleContentType(file.relPath)!,
      };
    }
    return { bundle, sizeBytes };
  }

  /** Deletes HTML files and bundle blobs no version references, once they are older than the grace. */
  async collectGarbage(
    referenced: {
      readonly html: () => Promise<readonly string[]>;
      readonly blobs: () => Promise<readonly string[]>;
    },
    graceMs = blobGcGraceMs,
  ): Promise<void> {
    const cutoff = Date.now() - graceMs;
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const sweep = async (directory: string, names: string[], kept: readonly string[]) => {
      const keep = new Set(kept);
      for (const name of names) {
        if (!digestName.test(name) || keep.has(name)) continue;
        const target = join(directory, name);
        const info = await stat(target).catch(() => null);
        if (info && info.mtimeMs <= cutoff)
          await archivedTreeDeletions.delete(() => rm(target, { force: true }));
      }
    };
    await sweep(this.#directory, await readdir(this.#directory), await referenced.html());
    const blobNames = await readdir(this.#blobsDirectory).catch(() => []);
    if (blobNames.length > 0)
      await sweep(this.#blobsDirectory, blobNames, await referenced.blobs());
  }

  /** One request for a static page, at the page's own origin or inside the owner's frame. */
  async response(
    input: PageRequest,
    pages: StoredPages,
    bridgeToken?: string,
  ): Promise<AppHttpResponse> {
    if (!["GET", "HEAD"].includes(input.method)) throw unavailable();
    const file = pages.bundle
      ? await this.#bundleFile(pages.bundle, input.path, input.headers.accept)
      : await this.#htmlFile(pages, input.originMode ? input.path.split("?")[0]! : input.path);
    const payload = file.contentType.startsWith("text/html")
      ? Buffer.from(
          prepareAppHtml(
            decodeUtf8(file.bytes, "App HTML must be UTF-8"),
            input.theme,
            !!input.originMode,
            {
              bridgeAvailable: !!input.originMode,
              ...(bridgeToken ? { bridgeToken } : {}),
            },
          ),
          "utf8",
        )
      : file.bytes;
    return {
      status: 200,
      headers: {
        ...pageHeaders(input.originMode),
        "content-type": file.contentType,
        ...(pages.bundle ? { "x-content-type-options": "nosniff" } : {}),
        "content-length": String(payload.byteLength),
      },
      body: Readable.from(input.method === "HEAD" ? [] : [payload]),
    };
  }

  /** A version's files as a hosted copy's visitors receive them: light theme, no bridge. */
  async entries(pages: StoredPages): Promise<AppArchiveEntry[]> {
    const files = pages.bundle
      ? await Promise.all(
          Object.entries(pages.bundle).map(async ([path, entry]) => ({
            path,
            contentType: entry.contentType,
            bytes: await this.#verified(this.#blobsDirectory, entry),
          })),
        )
      : [{ path: "index.html", ...(await this.#htmlFile(pages, "/")) }];
    return files.map((file) => ({
      path: file.path,
      mode: 0o644,
      content: file.contentType.startsWith("text/html")
        ? Buffer.from(
            prepareAppHtml(decodeUtf8(file.bytes, "App HTML must be UTF-8"), "light", true, {
              bridgeAvailable: false,
            }),
            "utf8",
          )
        : file.bytes,
    }));
  }

  /** A themed error page or plain message, with the headers the page itself would carry. */
  errorResponse(
    status: number,
    message: string,
    theme: AppTheme,
    html: boolean,
    originMode?: AppOriginMode,
  ): AppHttpResponse {
    const body = html
      ? prepareAppHtml(
          `<title>App unavailable</title><style>body{background:var(--os-bg);color:var(--os-text);font:1rem/1.5 var(--os-font-sans);margin:1rem}</style><body><p>${message}</p></body>`,
          theme,
          !!originMode,
          { bridgeAvailable: false },
        )
      : message;
    return {
      status,
      headers: {
        ...pageHeaders(originMode),
        "content-type": html ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
        "content-length": String(Buffer.byteLength(body)),
      },
      body: Readable.from([body]),
    };
  }

  async #htmlFile(pages: StoredPages, path: string) {
    if (path !== "/" || !pages.sha256 || !pages.sizeBytes) throw unavailable();
    return {
      contentType: "text/html; charset=utf-8",
      bytes: await this.#verified(this.#directory, {
        sha256: pages.sha256,
        sizeBytes: pages.sizeBytes,
      }),
    };
  }

  async #bundleFile(bundle: AppBundleManifest, path: string, accept: string | undefined) {
    const clean = appRequestPath(path.split("?")[0] || "/");
    let decoded: string;
    try {
      decoded = decodeURIComponent(clean);
    } catch {
      throw unavailable();
    }
    const normalized = decoded.replace(/^\/+/u, "");
    if (normalized.split("/").some((segment) => segment === "." || segment === ".."))
      throw unavailable();
    const key =
      normalized === "" || normalized.endsWith("/") ? `${normalized}index.html` : normalized;
    let entry = Object.hasOwn(bundle, key) ? bundle[key] : undefined;
    // A route of a single-page app: a path without an extension that asks for HTML.
    if (
      !entry &&
      accept?.includes("text/html") &&
      !normalized.slice(normalized.lastIndexOf("/") + 1).includes(".") &&
      Object.hasOwn(bundle, "index.html")
    )
      entry = bundle["index.html"];
    if (!entry) throw unavailable();
    return {
      contentType: entry.contentType,
      bytes: await this.#verified(this.#blobsDirectory, entry),
    };
  }

  /** The stored bytes, only when they still are what the version recorded. */
  async #verified(
    directory: string,
    expected: { readonly sha256: string; readonly sizeBytes: number },
  ): Promise<Buffer> {
    if (!digestName.test(expected.sha256)) throw unavailable();
    const path = join(directory, expected.sha256);
    const info = await stat(path).catch(() => null);
    if (!info || info.size !== expected.sizeBytes) throw unavailable();
    const bytes = await readFile(path).catch(() => null);
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== expected.sha256)
      throw unavailable();
    return bytes;
  }
}

function pageHeaders(originMode: AppOriginMode | undefined): Record<string, string> {
  return originMode
    ? { ...appOriginHeaders(originMode), "cache-control": "private, no-store" }
    : { ...appFrameHeaders(), ...appCorsHeaders };
}
