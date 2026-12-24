import type { BrowserCookie } from "@opensteer/browser-profile/cookies";
import { siteOf, type SiteStorage } from "@opensteer/browser-runtime-core";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";

/** A browser's own `SiteStorage`, or the frames that reach one on a Mac or a Runner. */
export type StorageEnd = Pick<SiteStorage, "read" | "write" | "close">;
/** The worst last. `nothing`: only the Home's history knew the site, and it keeps nothing there. */
const outcomeOrder = ["nothing", "copied", "may-ask-again", "open", "unknown"] as const;
export type StorageOutcome = (typeof outcomeOrder)[number];
export interface StorageSite {
  readonly addresses: Set<string>;
  /** Its cookies were copied: the source wins here also when it keeps nothing. */
  readonly cookies: boolean;
}

const copyBudgetMs = 5 * 60_000;

/**
 * Nobody lists a browser's addresses, and each host keeps its storage apart: the hosts the site's
 * cookies name, and where the person's tabs were.
 */
export function storageSites(
  entries: readonly { readonly site: string; readonly cookies: readonly BrowserCookie[] }[],
  visited: readonly string[],
): Map<string, StorageSite> {
  const sites = new Map<string, StorageSite>();
  for (const { site, cookies } of entries) {
    const { protocol } = new URL(site);
    const own = cookies
      .map(({ domain }) => URL.parse(`${protocol}//${domain.replace(/^\./u, "")}`)?.origin)
      // A cookie an embedded site keeps here names a host that is not this site's.
      .filter((address) => address !== undefined && siteOf(address) === site) as string[];
    sites.set(site, { addresses: new Set(own), cookies: true });
  }
  for (const address of visited) {
    const site = siteOf(address)!;
    if (!sites.has(site)) sites.set(site, { addresses: new Set(), cookies: false });
    sites.get(site)!.addresses.add(address);
  }
  return sites;
}

/** What is so before anything was carried, and stays so where nothing can be. */
export const notCarried = (sites: ReadonlyMap<string, StorageSite>): Map<string, StorageOutcome> =>
  new Map([...sites].map(([site, { cookies }]) => [site, cookies ? "may-ask-again" : "nothing"]));

/**
 * One address after the other, so one at a time waits in memory. Says into `outcomes` as it goes.
 * Between two sites, never within one, it asks whether the caller still may, and stops if not.
 */
export async function carrySiteStorage(
  from: StorageEnd,
  to: StorageEnd,
  sites: ReadonlyMap<string, StorageSite>,
  outcomes: Map<string, StorageOutcome>,
  assertAllowed: () => Promise<void> = async () => {},
): Promise<void> {
  const end = Date.now() + copyBudgetMs;
  try {
    for (const [site, { addresses, cookies }] of sites) {
      if (Date.now() > end) return;
      await assertAllowed();
      let worst: StorageOutcome = cookies ? "copied" : "nothing";
      outcomes.set(site, worst);
      for (const address of addresses) {
        const outcome = await carryAddress(from, to, address, cookies, end);
        if (outcomeOrder.indexOf(outcome) > outcomeOrder.indexOf(worst)) worst = outcome;
        outcomes.set(site, worst);
      }
    }
  } finally {
    await Promise.all([from.close(), to.close()]);
  }
}

async function carryAddress(
  from: StorageEnd,
  to: StorageEnd,
  address: string,
  cookies: boolean,
  end: number,
): Promise<StorageOutcome> {
  let found = cookies;
  try {
    for (let offset = 0, whole: number | undefined; Date.now() <= end;) {
      const { part, size, partial } = await from.read(address, offset);
      found ||= size > 0 || partial;
      if (!found) return "nothing";
      const next = offset + part.length;
      // A source that breaks its own count could keep both browsers for ever.
      if (size !== (whole ??= size) || next > size || (next < size && !part)) break;
      const written = await to.write(address, { offset, size, part });
      if (written === "written") return partial ? "may-ask-again" : "copied";
      if (written !== "more") return written;
      // The target has every part and asks for more: it may have written.
      if (next === size) return "unknown";
      offset = next;
    }
    return "may-ask-again";
  } catch (error) {
    if (error instanceof OperationOutcomeUnknown) return "unknown";
    return found ? "may-ask-again" : "nothing";
  }
}
