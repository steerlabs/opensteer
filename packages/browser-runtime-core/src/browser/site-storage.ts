import { browserSiteFromUrl } from "@opensteer/browser-profile/source-state";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { BrowserRuntimeError } from "../errors.js";
import { siteStorageInPage } from "./site-storage-dom.js";

/** A page nobody is shown or told of, lent at `about:blank` until it is closed. */
export interface StoragePage {
  send(method: string, parameters?: Record<string, unknown>): Promise<unknown>;
  on(method: string, listener: (parameters: Record<string, unknown>) => void): void;
  close(): Promise<unknown>;
}

export interface SiteStorageHost {
  openStoragePage(): Promise<StoragePage>;
  /** Where every tab of this profile is now, the lent page left out. */
  openAddresses(): readonly string[] | Promise<readonly string[]>;
}

export interface SiteStoragePart {
  readonly part: string;
  readonly size: number;
  /** Something of this address cannot be carried. */
  readonly partial: boolean;
}

/** `unknown`: this address was emptied here, and nobody can say what of the new data is in. */
export type SiteStorageWritten = "more" | "written" | "open" | "unknown";

/** A Runtime takes commands of 1.1 MB. */
export const siteStoragePartLength = 1_000_000;
/**
 * What may wait in memory for one address, in the page at either end; nothing waits elsewhere but
 * one part. A page needs several times this while it packs, beside the person's own tabs.
 */
export const siteStorageMaxLength = 96_000_000;
/**
 * Chromium connects ahead to the address a navigation starts at, whatever becomes of the request.
 * Ours starts at a name that is nowhere and we redirect it, so a site gets not even a connection.
 */
const nowhere = "http://storage.invalid/";
const maxDatabaseBytes = 64 * 1_024 * 1_024;
/** What the packed text may become: a source that lies must not exhaust the target's page. */
const maxUnpackedBytes = 200_000_000;
export const siteStorageStepTimeoutMs = 60_000;

interface Current {
  readonly origin: string;
  readonly page: StoragePage;
  readonly call: (name: string, ...input: unknown[]) => Promise<unknown>;
  offset: number;
  packed: Omit<SiteStoragePart, "part">;
}

/**
 * Carries what one site address keeps in localStorage and IndexedDB, in parts, without loading the
 * site: an unseen page goes to the address, and we answer that request with an empty document. One
 * address at a time; a part at offset 0 starts anew.
 */
export class SiteStorage {
  #current: Current | undefined;
  #idle: NodeJS.Timeout | undefined;

  readonly #host: SiteStorageHost;

  constructor(host: SiteStorageHost) {
    this.#host = host;
  }

  read(origin: string, offset: number): Promise<SiteStoragePart> {
    return this.#step(origin, offset, async (current) => {
      if (offset === 0)
        current.packed = (await current.call("pack", maxDatabaseBytes)) as typeof current.packed;
      if (current.packed.size > siteStorageMaxLength)
        throw new BrowserRuntimeError("conflict", "This site keeps too much to carry.");
      const part = (await current.call("part", offset, siteStoragePartLength)) as string;
      current.offset += part.length;
      if (current.offset >= current.packed.size) await this.close();
      return { part, ...current.packed };
    });
  }

  /** Empties the address and writes only with the last part, and only when no tab is at its site. */
  write(
    origin: string,
    { offset, size, part }: Omit<SiteStoragePart, "partial"> & { readonly offset: number },
  ): Promise<SiteStorageWritten> {
    let emptying = false;
    return this.#step<SiteStorageWritten>(origin, offset, async (current) => {
      await current.call("add", part);
      current.offset += part.length;
      if (current.offset < size) return "more";
      await current.call("prepare");
      const open = await this.#isOpen(origin);
      if (!open) {
        // From here until the second look a tab that comes to this site could write beside us.
        emptying = true;
        const storageTypes = "local_storage,indexeddb";
        await current.page.send("Storage.clearDataForOrigin", { origin, storageTypes });
        await current.call("store");
      }
      const written = open ? "open" : (await this.#isOpen(origin)) ? "unknown" : "written";
      await this.close();
      return written;
    }).catch((error: unknown) => {
      if (emptying) return "unknown";
      throw error;
    });
  }

  /** Lets go of the page and what waits in it. */
  async close(): Promise<void> {
    clearTimeout(this.#idle);
    const current = this.#current;
    this.#current = undefined;
    await current?.page.close().catch(() => {});
  }

  async #isOpen(origin: string): Promise<boolean> {
    const site = siteOf(origin) ?? `${origin}/`;
    const open = await this.#host.openAddresses();
    return open.some((address) => (siteOf(address) ?? address) === site);
  }

  async #step<T>(
    origin: string,
    offset: number,
    run: (current: Current) => Promise<T>,
  ): Promise<T> {
    clearTimeout(this.#idle);
    try {
      return await withTimeout(
        (async () => {
          if (offset === 0) await this.#open(origin);
          const current = this.#current;
          if (current?.origin !== origin || current.offset !== offset)
            throw new BrowserRuntimeError("conflict", "The site's storage has to start again.");
          return run(current);
        })(),
        siteStorageStepTimeoutMs,
        { timeoutError: () => new BrowserRuntimeError("conflict", "The site's page is too slow.") },
      );
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      if (this.#current) {
        this.#idle = setTimeout(() => void this.close(), siteStorageStepTimeoutMs);
        this.#idle.unref();
      }
    }
  }

  async #open(origin: string): Promise<void> {
    await this.close();
    const page = await this.#host.openStoragePage();
    const loaded = Promise.withResolvers<void>();
    let answered = false;
    // The page may still be telling of what it showed before.
    page.on("Page.loadEventFired", () => answered && loaded.resolve());
    page.on("Fetch.requestPaused", ({ requestId, request }) => {
      const starts = (request as { url: string }).url === nowhere;
      answered ||= !starts;
      const header = starts
        ? { name: "location", value: `${origin}/` }
        : { name: "content-type", value: "text/html" };
      const answer = { requestId, responseCode: starts ? 302 : 200, responseHeaders: [header] };
      page.send("Fetch.fulfillRequest", { ...answer, body: "" }).catch(() => {});
    });
    let contextId: number | undefined;
    // A failure names no detail: an error's words can hold a value of the site.
    const evaluate = async (expression: string) => {
      const { exceptionDetails, result } = (await page.send("Runtime.evaluate", {
        awaitPromise: true,
        contextId,
        expression,
        returnByValue: true,
      })) as { exceptionDetails?: unknown; result: { value?: unknown } };
      if (exceptionDetails) throw new BrowserRuntimeError("conflict", "The site's page failed.");
      return result.value;
    };
    this.#current = {
      origin,
      page,
      call: (name, ...input) => evaluate(`opensteerStorage.${name}(...${JSON.stringify(input)})`),
      offset: 0,
      packed: { size: 0, partial: false },
    };
    await page.send("Page.enable");
    await page.send("Network.enable");
    await page.send("Network.setBypassServiceWorker", { bypass: true });
    await page.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    const { frameId } = (await page.send("Page.navigate", { url: nowhere })) as {
      frameId: string;
    };
    await loaded.promise;
    // A world of its own: an extension's script in this page sees nothing of ours.
    const world = await page.send("Page.createIsolatedWorld", { frameId, worldName: "storage" });
    contextId = (world as { executionContextId: number }).executionContextId;
    // tsx and esbuild's --keep-names write __name(...) into functions; a page does not have it.
    const install = `(() => {
      const __name = (target, value) => Object.defineProperty(target, "name", { value, configurable: true });
      return (${siteStorageInPage.toString()})(${maxUnpackedBytes});
    })()`;
    // Chromium may have made the address another one, https for http.
    if ((await evaluate(`globalThis.opensteerStorage = ${install}; location.origin`)) !== origin)
      throw new BrowserRuntimeError("conflict", "The site's page came to another address.");
  }
}

/** Null for what is no website: a page of the browser's own, a bare address, a shared suffix. */
export function siteOf(address: string): string | null {
  try {
    return browserSiteFromUrl(address);
  } catch {
    return null;
  }
}
