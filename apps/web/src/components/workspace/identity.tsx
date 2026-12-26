import { placeList } from "@opensteer/client/host";
import { useCallback, useMemo, useRef, type CSSProperties } from "react";
import {
  profileBadgesVisible,
  type HostClient,
  type PlaceBrowserIdentity,
  type browserProfileMark,
  type PlaceItem,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";

/**
 * Who a page browses as, drawn: a profile's initial in its tinted disc, or
 * Guest's empty dashed ring. A lettered disc denotes a person; task marks are the
 * agents in a place — and it always stands beside words that say the same.
 */
export function ProfileAvatar({
  identity,
  size,
}: {
  readonly identity: PlaceBrowserIdentity | ReturnType<typeof browserProfileMark>;
  readonly size: 14 | 16 | 18 | 26;
}) {
  if ("kind" in identity && identity.kind === "guest")
    return (
      <svg aria-hidden className={`pavatar pavatar--guest pavatar--${size}`} viewBox="0 0 14 14">
        <circle className="pavatar__ground" cx="7" cy="7" r="6.4" />
        {/* r 5.6 is 35.2 around: eight even dashes of 2.4 and gaps of 2. */}
        <circle className="pavatar__ring" cx="7" cy="7" r="5.6" />
      </svg>
    );
  return (
    <span
      aria-hidden
      className={`pavatar pavatar--${size}`}
      style={{ "--pavatar-tint": identity.tint } as CSSProperties}
    >
      {identity.initial}
    </span>
  );
}

/** A tab's browsing identity and the computer where it runs. */
export interface BrowserPresentation {
  readonly identity: PlaceBrowserIdentity;
  readonly computer: string;
  readonly computerId: string;
}

export interface BrowserPresentations {
  /** By page tab; only the profile and computer words are shown. */
  readonly byTab: ReadonlyMap<string, BrowserPresentation>;
  /** Two or more identities are in use: site icons wear profile badges. */
  readonly badges: boolean;
}

export function browserPresentation(place: PlaceItem): BrowserPresentation | null {
  return place.identity
    ? {
        identity: place.identity,
        computer: place.device.name,
        computerId: place.device.machineId,
      }
    : null;
}

/** Each listed tab's profile and computer. */
export function browserPresentations(places: readonly PlaceItem[]): BrowserPresentations {
  const byTab = new Map<string, BrowserPresentation>();
  for (const place of places) {
    const presentation = browserPresentation(place);
    if (presentation) byTab.set(place.key, presentation);
  }
  return { byTab, badges: profileBadgesVisible(places) };
}

export function useBrowserPresentations(places: readonly PlaceItem[]): BrowserPresentations {
  const previous = useRef<BrowserPresentations | null>(null);
  return useMemo(() => {
    previous.current = keptPresentations(previous.current, browserPresentations(places));
    return previous.current;
  }, [places]);
}

/**
 * Every listed tab's presentation, read beside a list that arranges slots:
 * a tab's title or loading changes none of it, so the list does not render.
 */
export function useListedBrowserPresentations(hostClient: HostClient): BrowserPresentations {
  const previous = useRef<BrowserPresentations | null>(null);
  const select = useCallback(() => {
    previous.current = keptPresentations(
      previous.current,
      browserPresentations(placeList(hostClient.getSnapshot())),
    );
    return previous.current;
  }, [hostClient]);
  return useHostSelector(hostClient, select);
}

function samePlaceBrowserIdentity(
  left: PlaceBrowserIdentity,
  right: PlaceBrowserIdentity,
): boolean {
  if (left === right) return true;
  if (left.kind !== right.kind) return false;
  if (left.kind === "guest") return true;
  return (
    right.kind === "profile" &&
    left.profileId === right.profileId &&
    left.name === right.name &&
    left.initial === right.initial &&
    left.tint === right.tint &&
    left.available === right.available
  );
}

function sameBrowserPresentation(left: BrowserPresentation, right: BrowserPresentation): boolean {
  return (
    left === right ||
    (left.computer === right.computer &&
      left.computerId === right.computerId &&
      samePlaceBrowserIdentity(left.identity, right.identity))
  );
}

/** Unchanged words keep their objects, so their rows do not re-render. */
function keptPresentations(
  held: BrowserPresentations | null,
  next: BrowserPresentations,
): BrowserPresentations {
  if (!held) return next;
  let changed = held.badges !== next.badges || held.byTab.size !== next.byTab.size;
  const byTab = new Map<string, BrowserPresentation>();
  for (const [tabId, presentation] of next.byTab) {
    const before = held.byTab.get(tabId);
    const kept = before && sameBrowserPresentation(before, presentation) ? before : presentation;
    if (kept !== before) changed = true;
    byTab.set(tabId, kept);
  }
  return changed ? { badges: next.badges, byTab } : held;
}

/**
 * The destination in words, for names and tooltips: "Personal · Mac mini". A
 * reader who says where they are hears the computer only when it is elsewhere.
 */
export function browserWords(presentation: BrowserPresentation, hereId?: string | null): string {
  return presentation.computerId === hereId
    ? presentation.identity.name
    : `${presentation.identity.name} · ${presentation.computer}`;
}
