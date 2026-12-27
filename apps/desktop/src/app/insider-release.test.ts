import { describe, expect, it, vi } from "vitest";
import {
  insiderPlatformFeedFile,
  parseReleasesAtom,
  resolvePlatformInsiderVersion,
  type InsiderFetch,
} from "./insider-release.js";

function compareSemver(left: string, right: string): number | null {
  const parse = (raw: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([a-z0-9.-]+))?$/u.exec(raw.trim());
    if (!match) return null;
    return {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      pre: match[4] ?? "",
    };
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre === b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  return a.pre < b.pre ? -1 : 1;
}

function atomFeed(tags: readonly string[]): string {
  return `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${tags
    .map(
      (tag) =>
        `<entry><id>tag:github.com,2008:Repository/1/${tag}</id><link rel="alternate" href="https://github.com/steerlabs/opensteer/releases/tag/${encodeURIComponent(tag)}"/></entry>`,
    )
    .join("")}</feed>`;
}

const updates = { owner: "steerlabs", repo: "opensteer" } as const;

describe("insider-release", () => {
  it("maps each supported desktop platform to its electron-updater insider metadata file", () => {
    expect(insiderPlatformFeedFile("darwin", "arm64")).toBe("insider-mac.yml");
    expect(insiderPlatformFeedFile("win32", "x64")).toBe("insider.yml");
    expect(insiderPlatformFeedFile("linux", "x64")).toBe("insider-linux.yml");
    expect(insiderPlatformFeedFile("linux", "arm64")).toBe("insider-linux-arm64.yml");
  });

  it("parses release tags in order from releases.atom including URL-encoded slashes", () => {
    const parsed = parseReleasesAtom(
      atomFeed(["mobile-ios-update/beta/0.1.969/abc/123", "v0.1.970-insider", "desktop-v0.1.960"]),
    );
    expect(parsed.tags).toEqual([
      "mobile-ios-update/beta/0.1.969/abc/123",
      "v0.1.970-insider",
      "desktop-v0.1.960",
    ]);
    expect(parsed.lastTag).toBe("desktop-v0.1.960");
  });

  it("finds the Mac Beta on page one behind eight Homes and a phone update", async () => {
    const tags = [
      ...Array.from({ length: 8 }, (_, i) => `home-v0.1.${978 - i}`),
      "mobile-3",
      "v0.1.970-insider",
    ];
    const fetchImpl = vi.fn<InsiderFetch>(async (url) => {
      if (url.endsWith("/releases.atom"))
        return { ok: true, status: 200, text: async () => atomFeed(tags) };
      if (url.endsWith("/v0.1.970-insider/insider-mac.yml"))
        return { ok: true, status: 200, text: async () => "version: 0.1.970-insider\n" };
      throw Error("Unexpected request " + url);
    });
    const resolved = await resolvePlatformInsiderVersion({
      updates,
      currentVersion: "0.1.969-insider",
      compareSemver,
      fetchImpl,
      platform: "darwin",
      arch: "arm64",
      maxPages: 1,
    });
    expect(resolved.version).toBe("0.1.970-insider");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("paginates releases.atom up to 3 pages via ?after= when newer Homes crowd page 1 on a Mac", async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn<InsiderFetch>(async (url) => {
      urls.push(url);
      if (url === "https://github.com/steerlabs/opensteer/releases.atom") {
        return {
          ok: true,
          status: 200,
          text: async () => atomFeed(["home-v0.1.972", "home-v0.1.971"]),
        };
      }
      if (url === "https://github.com/steerlabs/opensteer/releases.atom?after=home-v0.1.971") {
        return {
          ok: true,
          status: 200,
          text: async () => atomFeed(["mobile-3", "v0.1.970-insider"]),
        };
      }
      if (
        url ===
        "https://github.com/steerlabs/opensteer/releases/download/v0.1.970-insider/insider-mac.yml"
      ) {
        return { ok: true, status: 200, text: async () => "version: 0.1.970-insider\n" };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const resolved = await resolvePlatformInsiderVersion({
      updates,
      currentVersion: "0.1.969-insider",
      compareSemver,
      fetchImpl,
      platform: "darwin",
      arch: "arm64",
    });

    expect(resolved).toEqual({
      version: "0.1.970-insider",
      latestObservedVersion: "0.1.970-insider",
    });
    expect(urls.every((u) => !u.includes("api.github.com"))).toBe(true);
  });

  it("falls back to an older Insider release only on HTTP 404 for the platform feed", async () => {
    const fetchImpl = vi.fn<InsiderFetch>(async (url) => {
      if (url === "https://github.com/steerlabs/opensteer/releases.atom") {
        return {
          ok: true,
          status: 200,
          text: async () => atomFeed(["v0.1.971-insider", "v0.1.970-insider"]),
        };
      }
      if (url.endsWith("/v0.1.971-insider/insider.yml")) {
        return { ok: false, status: 404, text: async () => "Not Found" };
      }
      if (url.endsWith("/v0.1.970-insider/insider.yml")) {
        return { ok: true, status: 200, text: async () => "version: 0.1.970-insider\n" };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const resolved = await resolvePlatformInsiderVersion({
      updates,
      currentVersion: "0.1.969-insider",
      compareSemver,
      fetchImpl,
      platform: "win32",
      arch: "x64",
    });
    expect(resolved).toEqual({
      version: "0.1.970-insider",
      latestObservedVersion: "0.1.971-insider",
    });
  });

  it("fails closed on non-404 probe errors instead of falling back to an older release", async () => {
    const fetchImpl = vi.fn<InsiderFetch>(async (url) => {
      if (url === "https://github.com/steerlabs/opensteer/releases.atom") {
        return {
          ok: true,
          status: 200,
          text: async () => atomFeed(["v0.1.971-insider", "v0.1.970-insider"]),
        };
      }
      if (url.endsWith("/v0.1.971-insider/insider.yml")) {
        return { ok: false, status: 503, text: async () => "Service Unavailable" };
      }
      throw new Error(`Should not probe older release after 503: ${url}`);
    });

    await expect(
      resolvePlatformInsiderVersion({
        updates,
        currentVersion: "0.1.969-insider",
        compareSemver,
        fetchImpl,
        platform: "win32",
        arch: "x64",
      }),
    ).rejects.toThrow(/HTTP 503/u);
  });

  it("never offers a version at or below the installed version and stops paging once reached", async () => {
    const fetchImpl = vi.fn<InsiderFetch>(async (url) => {
      if (url === "https://github.com/steerlabs/opensteer/releases.atom") {
        return {
          ok: true,
          status: 200,
          text: async () => atomFeed(["v0.1.970-insider", "v0.1.969-insider"]),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const upToDate = await resolvePlatformInsiderVersion({
      updates,
      currentVersion: "0.1.970-insider",
      compareSemver,
      fetchImpl,
      platform: "win32",
      arch: "x64",
    });
    expect(upToDate).toEqual({ version: null, latestObservedVersion: "0.1.970-insider" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("aborts stalled Atom body reads when the bounded deadline expires", async () => {
    let seenSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn<InsiderFetch>(async (_url, init) => {
      seenSignal = init?.signal;
      return {
        ok: true,
        status: 200,
        text: () => new Promise<string>(() => undefined),
      };
    });

    await expect(
      resolvePlatformInsiderVersion({
        updates,
        currentVersion: "0.1.969-insider",
        compareSemver,
        fetchImpl,
        platform: "win32",
        arch: "x64",
        timeoutMs: 25,
      }),
    ).rejects.toThrow(/Timed out resolving Insider release/u);
    expect(seenSignal?.aborted).toBe(true);
  });
});
