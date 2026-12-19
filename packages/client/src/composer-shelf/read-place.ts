import { hostedIdentity } from "../host/hosted-browser-home.js";
import { workspaceBrowsers } from "../host/browser-controller.js";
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
    const candidate = await readPageCandidate(hostClient, target);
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
  if (hostedIdentity(place.key)) {
    const sessionId = workspaceBrowsers(hostClient)
      .forTab(place.key)
      .hosted?.contextSession(place.key);
    return sessionId ? { sessionId, tabId: place.key } : null;
  }
  const viewer = hostClient.tabViewer(place.key);
  return viewer?.kind === "page" ? { sessionId: viewer.sessionId, tabId: place.key } : null;
}

async function bindPage(
  hostClient: HostClient,
  place: PlaceItem,
): Promise<{ readonly sessionId: string; readonly tabId: string }> {
  if (hostedIdentity(place.key)) throw new Error("Open this page before including it.");
  const viewer = await hostClient.activateTab(place.tab.tabId);
  if (viewer.kind !== "page") throw new Error("This page is unavailable.");
  return { sessionId: viewer.sessionId, tabId: place.key };
}

/** A same-URL reload or a changed Home binding invalidates an outstanding read. */
export async function readPageCandidate(
  hostClient: HostClient,
  target: { sessionId: string; tabId: string },
) {
  const hosted = hostedIdentity(target.tabId)
    ? workspaceBrowsers(hostClient).forTab(target.tabId).hosted
    : undefined;
  const documentId = hosted?.document(target.tabId)?.documentId;
  if (
    hostedIdentity(target.tabId) &&
    (!hosted || !documentId || hosted.contextSession(target.tabId) !== target.sessionId)
  )
    throw new Error("Open this page before including it.");
  const candidate = await hostClient.readBrowserContextCandidate(target.sessionId, target.tabId);
  if (
    hosted &&
    (!documentId ||
      candidate.documentId !== documentId ||
      candidate.tabId !== target.tabId ||
      candidate.sessionId !== target.sessionId ||
      hosted.contextSession(target.tabId) !== target.sessionId ||
      hosted.document(target.tabId)?.documentId !== documentId)
  )
    throw new Error("The page changed. Choose it again.");
  return candidate;
}
