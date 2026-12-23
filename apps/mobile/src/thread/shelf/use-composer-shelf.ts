import { useDraftVersion } from "../use-draft-version.js";
import {
  attachablePlaces,
  composerShelf,
  isInlineImageType,
  listedPlacePart,
  pickablePlaces,
  placeItemKey,
  placePartKey,
  withoutPlace,
  withPlace,
  type ComposerShelf,
  type ShelfMediaInput,
  type ShelfPlaceKind,
  type ShelfPlaceState,
  type ShelfTransfer,
} from "@opensteer/client/composer-shelf";
import type { HostClient, HostSnapshot, PlaceIcon, PlaceItem } from "@opensteer/client/host";
import { useHostSelectorWhen, usePlaceList } from "@opensteer/client/react";
import type { BrowserPageContentPart, PlaceContentPart } from "@opensteer/core";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { pageIdentity } from "../../browser/surface-route.js";
import type { ThreadDraftQuote, ThreadDraftStore } from "../../client/thread-drafts.js";
import {
  attachmentKey,
  type ComposerAttachment,
  type DraftAttachments,
} from "../draft-attachments.js";

/** One place as the shelf draws it: what it is, what it is called, and where it stands. */
export interface ShelfPlace {
  readonly key: string;
  readonly kind: ShelfPlaceKind;
  /** The place's own title, raw; the piece cleans it. */
  readonly title: string;
  readonly url: string | null;
  /** The computer an app or phone is on; a page's site comes from its address. */
  readonly detail: string | null;
  /** The page beside the bar, which the message includes unless it is taken off. */
  readonly auto: boolean;
  readonly state: ShelfPlaceState;
  readonly icon: PlaceIcon;
}

/**
 * The places a draft carries beside its words, and how they change.
 *
 * Places put on the draft — by Ask, Tabs on `+`, or `@` — are the
 * draft's own: kept on this phone with its words, and sent with them, each
 * named as it was listed then. The page in front of the person (`offered`) is
 * included too, quietly, unless they take it off: that holds for this message
 * and this page only, and another page or the next message brings it back.
 */
export interface DraftPlaces {
  readonly hostClient: HostClient | null;
  /** Every place a message can carry now, in the sidebar's order. */
  readonly listed: readonly PlaceItem[];
  /** What the shelf shows: the page in front first, then the draft's own. */
  readonly shown: readonly ShelfPlace[];
  /** How many places were chosen for this message. */
  readonly chosen: number;
  /** The page in front, while the message includes it. */
  readonly auto: BrowserPageContentPart | null;
  /** What Send carries, in order, read at the press. */
  readonly carried: () => readonly PlaceContentPart[];
  readonly includes: (place: PlaceItem) => boolean;
  readonly add: (places: readonly PlaceItem[]) => void;
  readonly remove: (key: string) => void;
  /** A message handed back: its places join the draft, and a page it left out stays out. */
  readonly restore: (parts: readonly PlaceContentPart[]) => void;
  /** The next message begins: a page taken off the last one comes back. */
  readonly reset: () => void;
}

const noPlaces: readonly PlaceContentPart[] = [];
/** An older Home knows a page only by its session, which a list does not tell. */
const selectPagesNamed = (snapshot: HostSnapshot) => snapshot.pageByTabAvailable !== false;
const selectTabsKnown = (snapshot: HostSnapshot) => snapshot.loadedResources.includes("tab");

interface DeclinedPages {
  readonly byDraft: Map<string, string>;
  readonly listeners: Set<() => void>;
}
const declinedPages = new WeakMap<ThreadDraftStore, DeclinedPages>();

/**
 * The page in front that a draft leaves out, until its next message. Kept beside the drafts and
 * not in the composer, because Add tabs, which stands over it, takes that page off too.
 */
function useDeclinedPage(
  drafts: ThreadDraftStore,
  draft: string,
): readonly [string | null, (page: string | null) => void] {
  let pages = declinedPages.get(drafts);
  if (pages === undefined) {
    pages = { byDraft: new Map(), listeners: new Set() };
    declinedPages.set(drafts, pages);
  }
  const { byDraft, listeners } = pages;
  const subscribe = useCallback(
    (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    [listeners],
  );
  const read = () => byDraft.get(draft) ?? null;
  const decline = useCallback(
    (page: string | null) => {
      if (page === null) byDraft.delete(draft);
      else byDraft.set(draft, page);
      for (const listener of listeners) listener();
    },
    [byDraft, draft, listeners],
  );
  return [useSyncExternalStore(subscribe, read, read), decline];
}

export function useDraftPlaces(input: {
  readonly hostClient: HostClient | null;
  readonly drafts: ThreadDraftStore;
  readonly deploymentId: string;
  readonly userId: string;
  readonly draftKey: string;
  /** The page in front of the person, offered with the message. */
  readonly offered?: BrowserPageContentPart | null;
}): DraftPlaces {
  const { deploymentId, draftKey, drafts, hostClient, userId } = input;
  useDraftVersion(drafts, deploymentId, userId, draftKey);
  const chosen = drafts.readDraft(deploymentId, userId, draftKey)?.places ?? noPlaces;
  const all = usePlaceList(hostClient);
  const pagesNamed = useHostSelectorWhen(hostClient, true, selectPagesNamed, true);
  const listed = useMemo(
    () =>
      pickablePlaces(all, "").filter(
        (place) => (place.kind !== "page" || pagesNamed) && listedPlacePart(place) !== null,
      ),
    [all, pagesNamed],
  );
  const byKey = useMemo(
    () =>
      new Map(
        attachablePlaces(all).flatMap((place) => {
          const key = placeItemKey(place);
          return key === null ? [] : [[key, place] as const];
        }),
      ),
    [all],
  );
  const tabsKnown = useHostSelectorWhen(hostClient, true, selectTabsKnown, false);
  const [declined, setDeclined] = useDeclinedPage(
    drafts,
    JSON.stringify([deploymentId, userId, draftKey]),
  );

  const offered = input.offered ?? null;
  const offeredKey = offered === null ? null : placePartKey(offered);
  const auto =
    offered !== null &&
    pageIdentity(offered) !== declined &&
    !chosen.some((part) => placePartKey(part) === offeredKey)
      ? offered
      : null;

  const current = useCallback(
    () => drafts.readDraft(deploymentId, userId, draftKey)?.places ?? noPlaces,
    [deploymentId, draftKey, drafts, userId],
  );
  const write = useCallback(
    (next: readonly PlaceContentPart[]) => {
      // A refused save stays on screen; the store says the draft is unsaved.
      void drafts.writeDraftPlaces(deploymentId, userId, draftKey, next).catch(() => undefined);
    },
    [deploymentId, draftKey, drafts, userId],
  );
  const add = useCallback(
    (places: readonly PlaceItem[]) =>
      write(
        places.reduce<readonly PlaceContentPart[]>((held, place) => {
          const part = listedPlacePart(place);
          const key = part && placePartKey(part);
          return part === null || held.some((other) => placePartKey(other) === key)
            ? held
            : withPlace(held, part);
        }, current()),
      ),
    [current, write],
  );

  const remove = useCallback(
    (key: string) => {
      const held = current();
      if (held.some((part) => placePartKey(part) === key)) write(withoutPlace(held, key));
      if (offered !== null && offeredKey === key) setDeclined(pageIdentity(offered));
    },
    [current, offered, offeredKey, setDeclined, write],
  );

  const includes = useCallback(
    (place: PlaceItem) => {
      const key = placeItemKey(place);
      return (
        key !== null &&
        (chosen.some((part) => placePartKey(part) === key) || (auto !== null && offeredKey === key))
      );
    },
    [auto, chosen, offeredKey],
  );

  const restore = useCallback(
    (parts: readonly PlaceContentPart[]) => {
      if (parts.length > 0) write(parts.reduce<readonly PlaceContentPart[]>(withPlace, current()));
      if (offered !== null && !parts.some((part) => placePartKey(part) === offeredKey))
        setDeclined(pageIdentity(offered));
    },
    [current, offered, offeredKey, setDeclined, write],
  );

  const reset = useCallback(() => setDeclined(null), [setDeclined]);
  const carried = useCallback(
    (): readonly PlaceContentPart[] => [...(auto === null ? [] : [auto]), ...current()],
    [auto, current],
  );

  const shown = useMemo(
    (): readonly ShelfPlace[] => [
      ...(auto === null ? [] : [shownPart(auto, true, byKey, tabsKnown)]),
      ...chosen.map((part) => shownPart(part, false, byKey, tabsKnown)),
    ],
    [auto, byKey, chosen, tabsKnown],
  );

  return useMemo(
    () => ({
      add,
      auto,
      carried,
      chosen: chosen.length,
      hostClient,
      includes,
      listed,
      remove,
      reset,
      restore,
      shown,
    }),
    [
      add,
      auto,
      carried,
      chosen.length,
      hostClient,
      includes,
      listed,
      remove,
      reset,
      restore,
      shown,
    ],
  );
}

/** A place on the draft as the shelf shows it, marked as its tab is now when it still stands. */
function shownPart(
  part: PlaceContentPart,
  auto: boolean,
  byKey: ReadonlyMap<string, PlaceItem>,
  tabsKnown: boolean,
): ShelfPlace {
  const key = placePartKey(part);
  const place = byKey.get(key);
  // Only a place proven gone greys out: before the tabs are read, nothing is.
  const state: ShelfPlaceState = !auto && tabsKnown && place === undefined ? "gone" : "ready";
  if (part.type === "browser-page")
    return {
      auto,
      detail: null,
      icon:
        place !== undefined && sameSite(place.tab.url, part.url)
          ? place.icon
          : { kind: "site", ref: null, tabId: part.tabId, url: part.url },
      key,
      kind: "page",
      state,
      title: part.title,
      url: part.url,
    };
  return {
    auto,
    detail: place?.device.name ?? null,
    icon:
      part.type === "computer-app"
        ? {
            bundleId: part.app.bundleId,
            kind: "app",
            machineId: part.machineId,
            name: part.app.displayName,
          }
        : { kind: "phone" },
    key,
    kind: part.type === "computer-app" ? "app" : "phone",
    state,
    title: part.name,
    url: null,
  };
}

/** Whether a tab still shows the site a page was read from, so its icon is that page's. */
function sameSite(shown: string | undefined, read: string): boolean {
  try {
    return shown !== undefined && new URL(shown).origin === new URL(read).origin;
  } catch {
    return false;
  }
}

/** The shelf a phone's composer draws: its places, its files as staged, its quote. */
/** A shelf of a message's files or an answer's: it draws a file by what it is, never by whose. */
export type MobileComposerShelf = ComposerShelf<ShelfPlace, unknown>;

/**
 * Everything a draft carries beside its words, as one shelf: the update it
 * answers, its places, its files and photos, and why a file was not added.
 */
export function useComposerShelf(input: {
  readonly places: DraftPlaces | null;
  readonly quote: ThreadDraftQuote | null;
  /** The message is on its way: its files can no longer be taken out. */
  readonly sending: boolean;
  readonly staged: DraftAttachments;
}): ComposerShelf<ShelfPlace, ComposerAttachment> {
  const { places, quote, sending, staged } = input;
  const { items, notice, waiting } = staged;
  const shown = places?.shown;
  return useMemo(
    () =>
      composerShelf({
        media: items.map((item) => mediaInput(item, waiting, sending)),
        notice,
        places: (shown ?? []).map((place) => ({ ...place, source: place })),
        reply: quote === null ? null : { attribution: quote.attribution, excerpt: quote.excerpt },
      }),
    [items, notice, quote, sending, shown, waiting],
  );
}

function mediaInput(
  item: ComposerAttachment,
  waiting: boolean,
  sending: boolean,
): ShelfMediaInput<ComposerAttachment> {
  return {
    error: item.error,
    key: attachmentKey(item),
    mediaType: item.mediaType,
    name: item.name,
    preview: item.localUri !== null && isInlineImageType(item.mediaType) ? item.localUri : null,
    retryable: item.retryable,
    sizeBytes: item.sizeBytes,
    source: item,
    transfer: sending ? "sending" : transfer(item, waiting),
  };
}

function transfer(item: ComposerAttachment, waiting: boolean): ShelfTransfer {
  switch (item.status) {
    case "ready":
      return "ready";
    case "error":
      return "failed";
    case "staged":
    case "uploading":
      // A file that can't go now waits; one the Host already holds is only confirmed.
      return waiting ? "paused" : item.localUri === null ? "checking" : "uploading";
  }
}
