import type { DesktopUpdates } from "../config.js";

const INSIDER_TAG_PATTERN = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-insider)$/u;
const ENTRY_PATTERN = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gu;
const TAG_LINK_PATTERN = /<link\b[^>]*\bhref="[^"]*\/releases\/tag\/([^"?#]+)"/u;
const ENTRY_ID_PATTERN = /<id\b[^>]*>([^<]+)<\/id>/u;

export interface InsiderFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

export type InsiderFetch = (
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
  },
) => Promise<InsiderFetchResponse>;

const DEFAULT_INSIDER_RESOLVE_TIMEOUT_MS = 15_000;

async function readTextWithSignal(
  response: InsiderFetchResponse,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Request aborted.");
  }
  return await new Promise<string>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    response.text().then(
      (body) => {
        signal.removeEventListener("abort", onAbort);
        resolve(body);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export interface ResolvedInsiderRelease {
  /** Newest platform-compatible Insider version strictly greater than `currentVersion`, or null. */
  readonly version: string | null;
  /** Highest Insider version observed on `releases.atom`, for accurate up-to-date / ahead status. */
  readonly latestObservedVersion: string | null;
}

/**
 * The update metadata filename `electron-updater` expects for the `insider` channel on this
 * platform and CPU architecture (mirroring `Provider.getChannelFilePrefix()`).
 */
export function insiderPlatformFeedFile(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === "darwin") return "insider-mac.yml";
  if (platform === "win32") return "insider.yml";
  if (platform === "linux") {
    const suffix = arch === "x64" ? "" : `-${arch}`;
    return `insider-linux${suffix}.yml`;
  }
  return null;
}

function decodeTag(raw: string): string {
  try {
    return decodeURIComponent(raw.trim());
  } catch {
    return raw.trim();
  }
}

/** Extract release tags in document order from GitHub's public `releases.atom` feed. */
export function parseReleasesAtom(xml: string): {
  readonly tags: readonly string[];
  readonly lastTag: string | null;
} {
  const tags: string[] = [];
  for (const match of xml.matchAll(ENTRY_PATTERN)) {
    const entry = match[1] ?? "";
    const linkMatch = TAG_LINK_PATTERN.exec(entry);
    let tag: string | null = linkMatch?.[1] ? decodeTag(linkMatch[1]) : null;
    if (!tag) {
      const idMatch = ENTRY_ID_PATTERN.exec(entry);
      const rawId = idMatch?.[1]?.trim();
      if (rawId) {
        const slash = rawId.lastIndexOf("/");
        tag = decodeTag(slash >= 0 ? rawId.slice(slash + 1) : rawId);
      }
    }
    if (tag) tags.push(tag);
  }
  return { tags, lastTag: tags.at(-1) ?? null };
}

/**
 * Resolve the newest published Beta (`v*-insider`) release on `releases.atom` that carries this
 * platform's update feed file (`insider-mac.yml`, `insider.yml`, or `insider-linux*.yml`).
 *
 * - Reads only public `releases.atom` (up to `maxPages` pages via `?after=`) and public release
 *   download URLs — never `api.github.com` and never sends credentials.
 * - Falls back to an older Insider release ONLY when the platform feed returns HTTP 404.
 *   Any other HTTP status or transport failure fails the check closed.
 * - Never returns a version at or below `currentVersion`.
 */
export async function resolvePlatformInsiderVersion(options: {
  readonly updates: Pick<DesktopUpdates, "owner" | "repo" | "host">;
  readonly currentVersion: string;
  readonly compareSemver: (left: string, right: string) => number | null;
  readonly fetchImpl: InsiderFetch;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly maxPages?: number;
  readonly timeoutMs?: number;
}): Promise<ResolvedInsiderRelease> {
  const feedFile = insiderPlatformFeedFile(options.platform, options.arch);
  if (!feedFile) return { version: null, latestObservedVersion: null };

  const maxPages = options.maxPages ?? 3;
  const timeoutMs = options.timeoutMs ?? DEFAULT_INSIDER_RESOLVE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Timed out resolving Insider release after ${timeoutMs}ms.`));
  }, timeoutMs);
  timer.unref?.();

  const host = options.updates.host ?? "github.com";
  const base = `https://${host}/${options.updates.owner}/${options.updates.repo}`;
  const probed = new Set<string>();
  let cursor: string | null = null;
  let latestObservedVersion: string | null = null;

  try {
    for (let page = 0; page < maxPages; page += 1) {
      const atomUrl =
        cursor === null
          ? `${base}/releases.atom`
          : `${base}/releases.atom?after=${encodeURIComponent(cursor)}`;
      const atomResponse = await options.fetchImpl(atomUrl, {
        method: "GET",
        headers: { accept: "application/atom+xml, application/xml, text/xml" },
        signal: controller.signal,
      });
      if (!atomResponse.ok) {
        throw new Error(`Failed to read releases.atom (HTTP ${atomResponse.status}).`);
      }
      const parsed = parseReleasesAtom(await readTextWithSignal(atomResponse, controller.signal));

      const pageInsiders: string[] = [];
      for (const tag of parsed.tags) {
        const match = INSIDER_TAG_PATTERN.exec(tag);
        if (!match?.[1]) continue;
        const version = match[1];
        if (
          latestObservedVersion === null ||
          (options.compareSemver(version, latestObservedVersion) ?? 0) > 0
        ) {
          latestObservedVersion = version;
        }
        if (!probed.has(version)) pageInsiders.push(version);
      }

      pageInsiders.sort((left, right) => options.compareSemver(right, left) ?? 0);

      let sawAtOrBelowCurrent = false;
      for (const version of pageInsiders) {
        const cmp = options.compareSemver(version, options.currentVersion);
        if (cmp === null || cmp <= 0) {
          sawAtOrBelowCurrent = true;
          continue;
        }
        probed.add(version);
        // GitHub release asset redirects sign pre-signed S3 URLs for GET (HEAD returns 403).
        const feedUrl = `${base}/releases/download/v${version}/${feedFile}`;
        const probe = await options.fetchImpl(feedUrl, {
          method: "GET",
          headers: { accept: "text/yaml, text/plain, */*" },
          signal: controller.signal,
        });
        if (probe.ok) {
          return { version, latestObservedVersion };
        }
        if (probe.status === 404) {
          continue;
        }
        throw new Error(`Failed to probe ${feedFile} for v${version} (HTTP ${probe.status}).`);
      }

      if (sawAtOrBelowCurrent || !parsed.lastTag || parsed.lastTag === cursor) {
        break;
      }
      cursor = parsed.lastTag;
    }

    return { version: null, latestObservedVersion };
  } finally {
    clearTimeout(timer);
  }
}
