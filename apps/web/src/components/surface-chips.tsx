import {
  placeDetail,
  placesCount,
  placesHeading,
  type NamedPlace,
  type TabDestination,
} from "@opensteer/client/host";
import { observeResize } from "@opensteer/shared/resizeObserver";
import {
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Link, useLocation } from "react-router";
import { TranscriptHostClientContext } from "./attachments/message-attachments.js";
import { Popover } from "./popover.js";
import { PlaceMark } from "./workspace/place-mark.js";
import { useOptionalWorkspace } from "./workspace/workspace-context.js";

/** A place in words: its title, its site, and that it can no longer be opened. */
export function placeWords(place: NamedPlace, closed = place.destination === null): string {
  return [place.title, place.site, closed ? closedWord(place) : null].filter(Boolean).join(", ");
}
/** What hovering a place says: all of what it may have cut off, or why it opens nothing. */
export function placeTooltip(place: NamedPlace, closed = place.destination === null): string {
  if (!closed) return [place.title, place.site].filter(Boolean).join(" · ");
  return place.icon.kind === "site"
    ? "This page was closed"
    : `The agent finished with this ${place.icon.kind === "phone" ? "phone" : "app"}`;
}
const closedWord = (place: NamedPlace) => (place.icon.kind === "site" ? "closed" : "finished");

/**
 * One page, app or phone a message names, as a chip that opens exactly it in the stage, its site
 * after its title. A closed one stays, muted, and opens nothing; nothing else is put in its place.
 */
export function PlaceChip({
  closed,
  place,
}: {
  /** Whether it can no longer be opened; false for one that only names what it was. */
  readonly closed?: boolean;
  readonly place: NamedPlace;
}) {
  const hostClient = useContext(TranscriptHostClientContext);
  const chipRef = useRef<HTMLElement | null>(null);
  const site = place.site !== place.title ? place.site : null;
  const siteFits = useSiteFits(chipRef, site, place.title);
  const ended = closed ?? place.destination === null;
  return (
    <SurfaceLink
      className={[
        "surface-chip",
        site ? "surface-chip--with-site" : "",
        ended ? "surface-chip--ended" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      destination={place.destination}
      elementRef={(node) => {
        chipRef.current = node;
      }}
      label={placeWords(place, ended)}
      title={placeTooltip(place, ended)}
    >
      <PlaceMark hostClient={hostClient} icon={place.icon} />
      <span className="surface-chip__title">{place.title}</span>
      {site ? (
        <span
          aria-hidden={!siteFits}
          className={
            siteFits ? "surface-chip__site" : "surface-chip__site surface-chip__site--dropped"
          }
        >
          {site}
        </span>
      ) : null}
    </SurfaceLink>
  );
}

/**
 * Opens exactly this page, app or phone in the stage. With nowhere to go, an
 * ended place or a screen outside a Workspace, the same content stands as a
 * labelled image that opens nothing.
 */
export function SurfaceLink({
  children,
  className,
  destination,
  elementRef,
  label,
  onOpen,
  title,
}: {
  readonly children: ReactNode;
  readonly className: string;
  readonly destination: TabDestination | null;
  readonly elementRef?: (node: HTMLElement | null) => void;
  readonly label: string;
  /** As it opens in the stage, and not in a tab of the browser's own. */
  readonly onOpen?: () => void;
  readonly title: string;
}) {
  const location = useLocation();
  const workspace = useOptionalWorkspace();
  if (!destination || !workspace) {
    return (
      <span aria-label={label} className={className} ref={elementRef} role="img" title={title}>
        {children}
      </span>
    );
  }
  return (
    <Link
      aria-label={`Open ${label}`}
      className={className}
      ref={elementRef}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        onOpen?.();
        workspace.nav.showPlace(destination, { byPerson: true });
      }}
      title={title}
      to={{ pathname: location.pathname, search: workspace.nav.placeSearch(destination) }}
    >
      {children}
    </Link>
  );
}

const droppedSite = "surface-chip__site--dropped";

/**
 * Whether a chip's site fits beside its whole title. Where it does not, the
 * site goes, whole, rather than both being cut. Asked again whenever the room
 * changes, with the site put back for the measurement and taken out again
 * before anything is painted.
 */
function useSiteFits(
  chipRef: RefObject<HTMLElement | null>,
  site: string | null,
  title: string,
): boolean {
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const chip = chipRef.current;
    const room = chip?.parentElement;
    if (!chip || !room || site === null) return;
    const measure = () => {
      const titleNode = chip.querySelector<HTMLElement>(".surface-chip__title");
      const siteNode = chip.querySelector<HTMLElement>(".surface-chip__site");
      if (!titleNode || !siteNode) return;
      const dropped = siteNode.classList.contains(droppedSite);
      if (dropped) siteNode.classList.remove(droppedSite);
      const next = titleNode.scrollWidth - titleNode.clientWidth <= 1;
      if (dropped) siteNode.classList.add(droppedSite);
      setFits(next);
    };
    measure();
    const stopResize = observeResize([room, chip], measure);
    return stopResize;
  }, [chipRef, site, title]);
  return fits;
}

/** A place's icon on a ground of its own, so icons of any shape and colour read as one set. */
function PlaceTile({ place }: { readonly place: NamedPlace }) {
  const hostClient = useContext(TranscriptHostClientContext);
  return (
    <span aria-hidden className="place-tile">
      <PlaceMark hostClient={hostClient} icon={place.icon} name={place.site ?? place.title} />
    </span>
  );
}

const shownIcons = 3;

/**
 * What a finished reply used, as one pill whatever it used: a single place is named and opened by
 * it; several are counted beside their icons, and it lists them.
 */
export function ReplyPlaces({ places }: { readonly places: readonly NamedPlace[] }) {
  const [open, setOpen] = useState(false);
  const pill = useRef<HTMLButtonElement | null>(null);
  const [first] = places;
  if (first === undefined) return null;
  const only = places.length === 1 ? first : null;
  const count = placesCount(places);
  const icons = (
    <span className="reply-places__icons">
      {places.slice(0, shownIcons).map((place) => (
        <PlaceTile key={place.key} place={place} />
      ))}
    </span>
  );
  return (
    <div aria-label="Pages and apps this reply used" className="surface-chips" role="group">
      {only ? (
        <SurfaceLink
          className={`reply-places${only.destination ? "" : " reply-places--ended"}`}
          destination={only.destination}
          label={placeWords(only)}
          title={placeTooltip(only)}
        >
          {icons}
          <span className="reply-places__words">{only.title}</span>
        </SurfaceLink>
      ) : (
        <button
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={`${count} used`}
          className="reply-places"
          onClick={() => setOpen((value) => !value)}
          ref={pill}
          type="button"
        >
          {icons}
          <span className="reply-places__words">{count}</span>
        </button>
      )}
      {open && pill.current ? (
        <Popover
          anchor={pill.current}
          className="popover--places"
          label={placesHeading(places)}
          onClose={() => setOpen(false)}
          role="dialog"
        >
          {places.map((place) => (
            // Opening a place leaves the list behind it.
            <PlaceRow key={place.key} onOpen={() => setOpen(false)} place={place} />
          ))}
        </Popover>
      ) : null}
    </div>
  );
}

/** One place in the list: its icon, its title and where it is, each on a line of its own. */
function PlaceRow({
  onOpen,
  place,
}: {
  readonly onOpen: () => void;
  readonly place: NamedPlace;
}) {
  const detail = placeDetail(place);
  const ended = place.destination === null;
  return (
    <SurfaceLink
      className={`place-row${ended ? " place-row--ended" : ""}`}
      destination={place.destination}
      label={placeWords(place)}
      onOpen={onOpen}
      title={placeTooltip(place)}
    >
      <PlaceTile place={place} />
      <span className="place-row__words">
        <span className="place-row__title">{place.title}</span>
        {detail ? <span className="place-row__detail">{detail}</span> : null}
      </span>
      {ended ? <span className="place-row__state">Closed</span> : null}
    </SurfaceLink>
  );
}
