import { randomUUID } from "node:crypto";
import { furtherBrowserMark } from "@opensteer/control-plane-protocol/browser-exit";
import { sql, type RawBuilder } from "kysely";

/**
 * Which browser service runs a browser stands in the browser's ID from its birth, so there is no
 * lookup that could fail and no setting that could move one. An ID without a mark, as all were
 * before, is the first service's. Invited browsers use "s-", and public signups use "p-".
 * Further browsers use "x-s-" or "x-p-": every ID that begins "x-" is a
 * further one's, and no other (`cloud_browser_mark`).
 */
export type BrowserFleet = string | null;
export const firstFleet = null;
export const secondFleet = "s";
export const publicFleet = "p";

export const newBrowserId = (fleet: BrowserFleet, main: boolean) =>
  (main ? "" : furtherBrowserMark) + (fleet === null ? "" : `${fleet}-`) + randomUUID();

/** The mark, or null for the first service. A mark nobody knows belongs to neither. No UUID has one:
 * its first dash comes after eight characters. */
export function fleetOf(browserId: string): BrowserFleet {
  const own = browserId.startsWith(furtherBrowserMark)
    ? browserId.slice(furtherBrowserMark.length)
    : browserId;
  return /^([a-z])-/u.exec(own)?.[1] ?? null;
}

/** `fleetOf` in the database. The check on a claim (browser-fleet-migration.ts) reads an ID the same way. */
const markOf = (browser: RawBuilder<unknown>) =>
  sql<string | null>`substring(regexp_replace(${browser}, '^x-', '') from '^([a-z])-')`;
export const isOfFleet = (column: string, fleet: BrowserFleet) =>
  sql<boolean>`${markOf(sql.ref(column))} is not distinct from ${fleet}::text`;

/** What stands in place of an Opensteer's ID for people who have none. */
const noOpensteer = "browser-only:";
export const publicDeploymentPrefix = noOpensteer + publicFleet + "-";
export const newBrowserOnlyDeployment = (
  fleet: typeof secondFleet | typeof publicFleet = secondFleet,
) => (fleet === publicFleet ? publicDeploymentPrefix : noOpensteer) + randomUUID();
/** Where the main browser of this Opensteer is, or of somebody without one. */
export const fleetOfMain = (deploymentId: string): BrowserFleet =>
  deploymentId.startsWith(noOpensteer)
    ? (fleetOf(deploymentId.slice(noOpensteer.length)) ?? secondFleet)
    : firstFleet;

/**
 * The name of a claim on a browser, which precedes every call about it. On a marked one it is a
 * UUID of version 8, and the database takes no other there. An Account from before the marks names
 * every claim with version 4, so it claims no marked one.
 */
export function newClaim(fleet: BrowserFleet) {
  const id = randomUUID();
  return fleet === null ? id : `${id.slice(0, 14)}8${id.slice(15)}`;
}
