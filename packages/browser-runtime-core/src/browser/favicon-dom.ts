/// <reference lib="dom" />
import { createBoundedResponseReader } from "@opensteer/shared/boundedJson";

export interface FaviconPlan {
  readonly key: string;
  readonly count: number;
}

export type FaviconReadResult =
  | { readonly kind: "icon"; readonly icon: string }
  | { readonly kind: "opaque"; readonly url?: string }
  | { readonly kind: "miss" };

export interface FaviconOwner {
  plan(): FaviconPlan;
  read(index: number): Promise<FaviconReadResult>;
  normalize(source: string): Promise<string | null>;
  abort(): void;
  stop(): void;
}

/**
 * Decodes an image source (`blob:` or `data:`) into a centered 32×32 PNG data URL.
 * Self-contained so it can also be serialized into an isolated world with a
 * favicon-safe CSP when the host document blocks `data:`/`blob:` or inline SVG CSS.
 */
export function normalizeFaviconImage(source: string): Promise<string | null> {
  return new Promise((resolve) => {
    const image = new Image();
    const done = (value: string | null) => {
      clearTimeout(deadline);
      image.onload = image.onerror = null;
      image.src = "";
      resolve(value);
    };
    const deadline = setTimeout(() => done(null), 1500);
    image.onerror = () => done(null);
    image.onload = () => {
      if (
        !image.naturalWidth ||
        !image.naturalHeight ||
        image.naturalWidth > 4096 ||
        image.naturalHeight > 4096
      )
        return done(null);
      try {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 32;
        const scale = 32 / Math.max(image.naturalWidth, image.naturalHeight);
        const width = image.naturalWidth * scale;
        const height = image.naturalHeight * scale;
        const ctx = canvas.getContext("2d");
        if (!ctx) return done(null);
        ctx.drawImage(image, (32 - width) / 2, (32 - height) / 2, width, height);
        done(canvas.toDataURL("image/png"));
      } catch {
        done(null);
      }
    };
    image.src = source;
  });
}

/**
 * Self-contained DOM favicon observer. Runs either compiled directly inside
 * Electron's sandboxed isolated preload world (zero eval, CSP-immune, zero CDP)
 * or serialized via `.toString()` into a CDP isolated world.
 *
 * Candidate URLs stay inside the isolated world for CDP; only a compact plan
 * key and normalized 32×32 PNG data URL cross the boundary (with an optional
 * candidate URL for Electron main-process `session.fetch` on opaque/CSP-blocked icons).
 */
export function installFaviconObserver(
  notify: (event: "changed" | "loaded") => void,
  limit: number,
  readerFactory: typeof createBoundedResponseReader,
  includeOpaqueUrl = false,
  customNormalize?: (source: string, svg: boolean) => Promise<string | null>,
): FaviconOwner {
  const { readBoundedResponse } = readerFactory();
  let urls: string[] = [];
  let signature: string | undefined;
  let queued = false;
  let media: MediaQueryList[] = [];
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const candidates = (): string[] => {
    const distance = (link: HTMLLinkElement): number => {
      if (link.sizes.contains("any")) return 0;
      const sizes = [...link.sizes]
        .map((size) => /^(\d+)x\1$/i.exec(size))
        .filter((match): match is RegExpExecArray => match !== null);
      return sizes.length ? Math.min(...sizes.map((size) => Math.abs(Number(size[1]) - 32))) : 16;
    };
    const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel~="icon" i][href]')]
      .filter(
        (link) =>
          (!link.media || matchMedia(link.media).matches) &&
          /^(https?:|data:image\/|blob:)/i.test(link.href) &&
          link.href.length <= limit * 2,
      )
      .map((link, index) => ({ url: link.href, distance: distance(link), index }))
      .sort((a, b) => a.distance - b.distance || b.index - a.index)
      .slice(0, 8)
      .map((link) => link.url);
    return [...new Set([...links, new URL("/favicon.ico", location.href).href])];
  };

  const key = (list: readonly string[]): string => {
    let hash = 2166136261;
    for (const url of list) {
      for (let i = 0; i < url.length; i++) hash = Math.imul(hash ^ url.charCodeAt(i), 16777619);
      hash = Math.imul(hash ^ 0, 16777619);
    }
    return `${list.length}:${hash >>> 0}:${matchMedia("(prefers-color-scheme: dark)").matches}`;
  };

  const schedule = (): void => {
    if (!queued) {
      queued = true;
      queueMicrotask(() => notifyNow());
    }
  };

  const notifyNow = (force?: boolean): void => {
    queued = false;
    if (document.readyState === "loading") return;
    const next = key(candidates());
    for (const query of media) query.removeEventListener("change", schedule);
    media = [
      ...new Set([
        "(prefers-color-scheme: dark)",
        ...[...document.querySelectorAll<HTMLLinkElement>('link[rel~="icon" i][media]')].map(
          (link) => link.media,
        ),
      ]),
    ].map((value) => matchMedia(value));
    for (const query of media) query.addEventListener("change", schedule);
    if (next !== signature || force === true) {
      signature = next;
      notify("changed");
    }
  };

  const observer = new MutationObserver((mutations) => {
    if (
      mutations.some(
        (mutation) =>
          /^(LINK|BASE)$/.test(mutation.target.nodeName) ||
          [...mutation.addedNodes, ...mutation.removedNodes].some(
            (node) =>
              /^(HEAD|LINK|BASE)$/.test(node.nodeName) ||
              (node instanceof Element && node.querySelector("link,base") !== null),
          ),
      )
    )
      schedule();
  });
  observer.observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["href", "rel", "sizes", "type", "media"],
  });

  const onReady = (): void => notifyNow();
  const onLoad = (): void => notify("loaded");
  document.addEventListener("DOMContentLoaded", onReady, { once: true });
  window.addEventListener("load", onLoad, { once: true });

  const abort = (): void => {
    clearTimeout(timer);
    controller?.abort();
    controller = undefined;
  };

  const normalize = (source: string, svg = false): Promise<string | null> => {
    if (customNormalize) return customNormalize(source, svg);
    return new Promise((resolve) => {
      const image = new Image();
      const done = (value: string | null) => {
        clearTimeout(deadline);
        image.onload = image.onerror = null;
        image.src = "";
        resolve(value);
      };
      const deadline = setTimeout(() => done(null), 1500);
      image.onerror = () => done(null);
      image.onload = () => {
        if (
          !image.naturalWidth ||
          !image.naturalHeight ||
          image.naturalWidth > 4096 ||
          image.naturalHeight > 4096
        )
          return done(null);
        try {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 32;
          const scale = 32 / Math.max(image.naturalWidth, image.naturalHeight);
          const width = image.naturalWidth * scale;
          const height = image.naturalHeight * scale;
          const ctx = canvas.getContext("2d");
          if (!ctx) return done(null);
          ctx.drawImage(image, (32 - width) / 2, (32 - height) / 2, width, height);
          done(canvas.toDataURL("image/png"));
        } catch {
          done(null);
        }
      };
      image.src = source;
    });
  };

  const owner: FaviconOwner = {
    plan() {
      urls = document.readyState === "loading" ? [] : candidates();
      return { key: key(urls), count: urls.length };
    },
    async read(index: number): Promise<FaviconReadResult> {
      abort();
      const reading = new AbortController();
      controller = reading;
      timer = setTimeout(abort, 1500);
      const url = urls[index];
      if (!url) return { kind: "miss" };
      try {
        const response = await fetch(url, {
          mode: "no-cors",
          credentials: "include",
          signal: reading.signal,
        });
        if (response.type === "opaque")
          return includeOpaqueUrl ? { kind: "opaque", url } : { kind: "opaque" };
        if (!response.ok || response.status === 204 || !response.body) return { kind: "miss" };
        const bytes = await readBoundedResponse(response, {
          maximumBytes: limit,
          signal: reading.signal,
        });
        if (bytes.byteLength === 0) return { kind: "miss" };
        const contentType = response.headers.get("content-type") || "";
        const svg =
          /image\/svg\+xml/i.test(contentType) ||
          /^\s*(?:<\?xml[^>]*>\s*|<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(
            new TextDecoder().decode(bytes.subarray(0, 512)),
          );
        const blob = new Blob([bytes.slice()], {
          type: svg ? "image/svg+xml" : contentType,
        });
        const source = URL.createObjectURL(blob);
        try {
          const icon = await normalize(source, svg);
          return icon ? { kind: "icon", icon } : { kind: "miss" };
        } finally {
          URL.revokeObjectURL(source);
        }
      } catch {
        // When a page CSP blocks fetch() in Electron's preload world, hand the
        // HTTP(S) URL back to the browser process so session.fetch can load it.
        if (includeOpaqueUrl && !reading.signal.aborted && /^https?:/i.test(url)) {
          return { kind: "opaque", url };
        }
        return { kind: "miss" };
      }
    },
    normalize,
    abort,
    stop() {
      abort();
      observer.disconnect();
      for (const query of media) query.removeEventListener("change", schedule);
      document.removeEventListener("DOMContentLoaded", onReady);
      window.removeEventListener("load", onLoad);
    },
  };

  notifyNow();
  return owner;
}
