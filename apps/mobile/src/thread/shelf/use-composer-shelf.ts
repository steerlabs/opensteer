import { useDraftVersion } from "../use-draft-version.js";
import {
  attachablePlaces,
  composerShelf,
  isInlineImageType,
  namedPlacePart,
  placeItemKey,
  placePartKey,
  readPlacePart,
  withoutPlace,
  withPlace,
  type ComposerShelf,
  type ShelfMediaInput,
  type ShelfPlaceKind,
  type ShelfPlaceState,
  type ShelfTransfer,
} from "@opensteer/client/composer-shelf";
import {
  placeList,
  sameItems,
  type HostClient,
  type HostSnapshot,
  type PlaceIcon,
  type PlaceItem,
} from "@opensteer/client/host";
import { useHostSelectorWhen } from "@opensteer/client/react";
import type { BrowserPageContentPart, PlaceContentPart } from "@opensteer/core";
import { useCallback, useMemo, useRef, useState } from "react";
import { pageIdentity } from "../../browser/surface-route.js";
import type { ThreadDraftQuote, ThreadDraftStore } from "../../client/thread-drafts.js";
import { failureWords } from "../../ui/client-feedback.js";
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
 * Places put on the draft — by Ask, `+`, `@` or the places sheet — are the
 * draft's own: kept on this phone with its words, and sent with them. A page
 * picked from a list is read first (`readPlacePart`), its exact document and
 * address, and Send waits for the read; × cancels it. The page in front of the
 * person (`offered`) is included too, quietly, unless they take it off: that
 * holds for this message and this page only, and another page or the next
 * message brings it back.
 *
 * Agents change tabs all day, and the whole bar is drawn again with what this
 * gives, so it follows only the places the draft holds. Whatever offers the
 * others (`+`, `@`, the sheet) follows them itself.
 */
export interface DraftPlaces {
  readonly hostClient: HostClient | null;
  /** What the shelf shows: the page in front first, then the draft's own, then picks being read. */
  readonly shown: readonly ShelfPlace[];
  /** How many places were chosen for this message, read or still being read. */
  readonly chosen: number;
  /** A pick is still being read; Send waits for it. */
  readonly reading: boolean;
  /** The page in front, while the message includes it. */
  readonly auto: BrowserPageContentPart | null;
  /** Why the last pick could not be added, until dismissed or another is picked. */
  readonly error: string | null;
  /** What Send carries, in order, read at the press. */
  readonly carried: () => readonly PlaceContentPart[];
  readonly includes: (place: PlaceItem) => boolean;
  readonly toggle: (place: PlaceItem) => void;
  readonly add: (places: readonly PlaceItem[]) => void;
  readonly remove: (key: string) => void;
  /** A message handed back: its places join the draft, and a page it left out stays out. */
  readonly restore: (parts: readonly PlaceContentPart[]) => void;
  /** The next message begins: a page taken off the last one comes back. */
  readonly reset: () => void;
  readonly dismissError: () => void;
}

interface Read {
  readonly id: number;
  readonly key: string;
  readonly place: PlaceItem;
}

const noPlaces: readonly PlaceContentPart[] = [];
const noItems: readonly PlaceItem[] = [];
const noReads: readonly Read[] = [];
const addWords = { label: "add this", done: "added", happened: "this was added" } as const;
const selectTabsKnown = (snapshot: HostSnapshot) => snapshot.loadedResources.includes("tab");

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
  const tabsKnown = useHostSelectorWhen(hostClient, true, selectTabsKnown, false);
  const [reads, setReads] = useState<readonly Read[]>(noReads);
  const readsRef = useRef(reads);
  readsRef.current = reads;
  const nextRead = useRef(0);
  const [declined, setDeclined] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const offered = input.offered ?? null;
  const offeredKey = offered === null ? null : placePartKey(offered);
  const auto =
    offered !== null &&
    pageIdentity(offered) !== declined &&
    !chosen.some((part) => placePartKey(part) === offeredKey)
      ? offered
      : null;

  // The tabs the draft's places are, as they stand now.
  const holds = auto !== null || chosen.length > 0;
  const selectHeld = useCallback(
    (snapshot: HostSnapshot) => {
      const keys = new Set((auto === null ? chosen : [auto, ...chosen]).map(placePartKey));
      return attachablePlaces(placeList(snapshot)).filter((place) =>
        keys.has(placeItemKey(place) ?? ""),
      );
    },
    [auto, chosen],
  );
  const held = useHostSelectorWhen(hostClient, holds, selectHeld, noItems, sameItems);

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
  const settleRead = useCallback((id: number) => {
    readsRef.current = readsRef.current.filter((read) => read.id !== id);
    setReads(readsRef.current);
  }, []);

  const add = useCallback(
    (places: readonly PlaceItem[]) => {
      if (!hostClient) return;
      setError(null);
      for (const place of places) {
        const key = placeItemKey(place);
        if (
          key === null ||
          current().some((part) => placePartKey(part) === key) ||
          readsRef.current.some((read) => read.key === key)
        )
          continue;
        if (place.kind !== "page") {
          const part = namedPlacePart(place);
          if (part !== null) write(withPlace(current(), part));
          continue;
        }
        const id = (nextRead.current += 1);
        readsRef.current = [...readsRef.current, { id, key, place }];
        setReads(readsRef.current);
        const stillAsked = () => readsRef.current.some((read) => read.id === id);
        void readPlacePart(hostClient, place).then(
          (part) => {
            if (!stillAsked()) return;
            write(withPlace(current(), part));
            settleRead(id);
          },
          (cause: unknown) => {
            if (!stillAsked()) return;
            settleRead(id);
            setError(failureWords(cause, addWords) ?? `${place.title} couldn’t be added.`);
          },
        );
      }
    },
    [current, hostClient, settleRead, write],
  );

  const remove = useCallback(
    (key: string) => {
      readsRef.current = readsRef.current.filter((read) => read.key !== key);
      setReads(readsRef.current);
      const held = current();
      if (held.some((part) => placePartKey(part) === key)) write(withoutPlace(held, key));
      if (offered !== null && offeredKey === key) setDeclined(pageIdentity(offered));
    },
    [current, offered, offeredKey, write],
  );

  const includes = useCallback(
    (place: PlaceItem) => {
      const key = placeItemKey(place);
      return (
        key !== null &&
        (chosen.some((part) => placePartKey(part) === key) ||
          reads.some((read) => read.key === key) ||
          (auto !== null && offeredKey === key))
      );
    },
    [auto, chosen, offeredKey, reads],
  );

  const toggle = useCallback(
    (place: PlaceItem) => {
      const key = placeItemKey(place);
      if (key === null) return;
      if (includes(place)) remove(key);
      else add([place]);
    },
    [add, includes, remove],
  );

  const restore = useCallback(
    (parts: readonly PlaceContentPart[]) => {
      if (parts.length > 0) write(parts.reduce<readonly PlaceContentPart[]>(withPlace, current()));
      if (offered !== null && !parts.some((part) => placePartKey(part) === offeredKey))
        setDeclined(pageIdentity(offered));
    },
    [current, offered, offeredKey, write],
  );

  const reset = useCallback(() => {
    setDeclined(null);
    setError(null);
  }, []);
  const dismissError = useCallback(() => setError(null), []);
  const carried = useCallback(
    (): readonly PlaceContentPart[] => [...(auto === null ? [] : [auto]), ...current()],
    [auto, current],
  );

  const shown = useMemo((): readonly ShelfPlace[] => {
    const own = new Set(chosen.map(placePartKey));
    const byKey = new Map(held.map((place) => [placeItemKey(place), place]));
    return [
      ...(auto === null ? [] : [shownPart(auto, true, byKey, tabsKnown)]),
      ...chosen.map((part) => shownPart(part, false, byKey, tabsKnown)),
      ...reads.filter((read) => !own.has(read.key)).map((read) => shownRead(read)),
    ];
  }, [auto, chosen, held, reads, tabsKnown]);

  return useMemo(
    () => ({
      add,
      auto,
      carried,
      chosen: chosen.length + reads.length,
      dismissError,
      error,
      hostClient,
      includes,
      reading: reads.length > 0,
      remove,
      reset,
      restore,
      shown,
      toggle,
    }),
    [
      add,
      auto,
      carried,
      chosen.length,
      dismissError,
      error,
      hostClient,
      includes,
      reads.length,
      remove,
      reset,
      restore,
      shown,
      toggle,
    ],
  );
}

/** A place on the draft as the shelf shows it, marked as its tab is now when it still stands. */
function shownPart(
  part: PlaceContentPart,
  auto: boolean,
  byKey: ReadonlyMap<string | null, PlaceItem>,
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

function shownRead(read: Read): ShelfPlace {
  return {
    auto: false,
    // Its address names its site; nothing else is needed while it is read.
    detail: null,
    icon: read.place.icon,
    key: read.key,
    kind: "page",
    state: "reading",
    title: read.place.title,
    url: read.place.tab.url ?? null,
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
 * answers, its places, its files and photos, and why a file or place was not
 * added.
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
  const placeError = places?.error ?? null;
  return useMemo(
    () =>
      composerShelf({
        media: items.map((item) => mediaInput(item, waiting, sending)),
        notice: notice ?? placeError,
        places: (shown ?? []).map((place) => ({ ...place, source: place })),
        reply: quote === null ? null : { attribution: quote.attribution, excerpt: quote.excerpt },
      }),
    [items, notice, placeError, quote, sending, shown, waiting],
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
