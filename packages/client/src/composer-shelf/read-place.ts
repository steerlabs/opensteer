import type { PlaceContentPart } from "@opensteer/core";
import type { HostClient } from "../host/client.js";
import { browserPagePart } from "../host/pending-send.js";
import type { PlaceItem } from "../host/places.js";
import { namedPlacePart } from "./places.js";

/**
 * The exact reference a picked place sends. A browser tab is read through the
 * authorized candidate read — its full address and document — never assembled
 * from the origin-only catalog. A page not shown on this device yet is bound to
 * this device's view first, so it can be read. An app or phone is named by the
 * place itself.
 */
export async function readPlacePart(
  hostClient: HostClient,
  place: PlaceItem,
): Promise<PlaceContentPart> {
  if (place.kind === "page") {
    const target = shownPage(hostClient, place) ?? (await bindPage(hostClient, place));
    const candidate = await hostClient.readBrowserContextCandidate(target.sessionId, target.tabId);
    return browserPagePart({
      auto: false,
      documentId: candidate.documentId,
      sessionId: candidate.sessionId,
      tabId: candidate.tabId,
      title: candidate.title,
      url: candidate.url,
    });
  }
  const part = namedPlacePart(place);
  if (part === null) throw new Error("This can't be included with a message.");
  return part;
}

/** The page session this device's view of a page tab is bound to, once it has been shown here. */
export function shownPage(
  hostClient: HostClient,
  place: PlaceItem,
): { readonly sessionId: string; readonly tabId: string } | null {
  if (place.kind !== "page") return null;
  const viewer = hostClient.tabViewer(place.key);
  return viewer?.kind === "page" ? { sessionId: viewer.sessionId, tabId: place.key } : null;
}

async function bindPage(
  hostClient: HostClient,
  place: PlaceItem,
): Promise<{ readonly sessionId: string; readonly tabId: string }> {
  const viewer = await hostClient.activateTab(place.tab.tabId);
  if (viewer.kind !== "page") throw new Error("This page is unavailable.");
  return { sessionId: viewer.sessionId, tabId: place.key };
}
