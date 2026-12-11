import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import {
  startPagePlaceCount,
  startPagePlaceNotice,
  type StartPageItem,
  type StartPageNoticeSign,
  type StartPagePlace,
  type StartPagePlaceNotice,
} from "@opensteer/client/host";
import { computerNotReadyStatus } from "@opensteer/client/integrations";
import { computerIcon } from "../computers/device-art.js";
import { Icon, type IconName } from "../icon.js";
import { useFocusRescue } from "./occupant-marks.js";

/**
 * Where New tab's apps live, beside what the chosen place holds: the person's own apps, each
 * computer, their phones. Each place says how many it holds, or with a dot that it can't show
 * them now; choosing one draws its apps at once, from what New tab already has.
 *
 * The places are tabs to assistive technology and the keyboard: an arrow key moves to the next
 * place and shows it, and Tab goes on to its apps. A pane too narrow for the list beside the
 * apps lays the places along one line over them instead (styles only; the parts are the same).
 */
export function StartPlaces({
  chosen,
  idBase,
  labelledBy,
  onAllApps,
  onChoose,
  onComputer,
  places,
  renderItem,
  rescue,
}: {
  readonly chosen: StartPagePlace;
  /** Unique on the page: the tabs and the panel are named from it. */
  readonly idBase: string;
  /** The heading that names the places. */
  readonly labelledBy: string;
  readonly onAllApps: () => void;
  readonly onChoose: (key: string) => void;
  /** A computer's own page: its apps are added there, and the steps are when it needs its owner. */
  readonly onComputer: (machineId: string) => void;
  readonly places: readonly StartPagePlace[];
  /** One tile; `detail` is its quiet second line, or null for none. */
  readonly renderItem: (item: StartPageItem, detail: string | null) => ReactNode;
  readonly rescue: { readonly current: () => HTMLElement | null };
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const tabId = (place: StartPagePlace) => `${idBase}-place-${place.key}`;
  const panelId = `${idBase}-place-panel`;
  // A place that goes from under the keyboard hands it to the one now chosen.
  const toChosen = useRef(
    () => listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]') ?? rescue.current(),
  );

  // Laid along one line, the chosen place is kept in the line's view as it is chosen and as the
  // pane narrows into one line; the page itself never moves for it.
  useLayoutEffect(() => revealChosen(listRef.current), [chosen.key]);
  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => revealChosen(list));
    observer.observe(list);
    return () => observer.disconnect();
  }, []);

  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = places.findIndex((place) => place.key === chosen.key);
    const next =
      event.key === "ArrowDown" || event.key === "ArrowRight"
        ? places[(at + 1) % places.length]
        : event.key === "ArrowUp" || event.key === "ArrowLeft"
          ? places[(at - 1 + places.length) % places.length]
          : event.key === "Home"
            ? places[0]
            : event.key === "End"
              ? places.at(-1)
              : undefined;
    if (!next) return;
    event.preventDefault();
    onChoose(next.key);
    document.getElementById(tabId(next))?.focus();
  };

  return (
    <div className="start-places">
      <div
        aria-labelledby={labelledBy}
        className="start-places__list"
        onKeyDown={onListKey}
        ref={listRef}
        role="tablist"
      >
        {places.map((place) => (
          <PlaceTab
            chosen={place.key === chosen.key}
            controls={panelId}
            id={tabId(place)}
            key={place.key}
            onChoose={() => onChoose(place.key)}
            place={place}
            rescue={toChosen}
          />
        ))}
      </div>
      <PlacePanel
        id={panelId}
        key={chosen.key}
        labelledBy={tabId(chosen)}
        onAllApps={onAllApps}
        onComputer={onComputer}
        place={chosen}
        renderItem={renderItem}
        rescue={rescue}
      />
    </div>
  );
}

function PlaceTab({
  chosen,
  controls,
  id,
  onChoose,
  place,
  rescue,
}: {
  readonly chosen: boolean;
  readonly controls: string;
  readonly id: string;
  readonly onChoose: () => void;
  readonly place: StartPagePlace;
  readonly rescue: { readonly current: () => HTMLElement | null };
}) {
  const ref = useRef<HTMLButtonElement | null>(null);
  useFocusRescue(ref, rescue);
  const status = place.readiness ? computerNotReadyStatus(place.readiness) : null;
  const says = status ? status.label : startPagePlaceCount(place);
  return (
    <button
      aria-controls={controls}
      aria-label={`${place.name}, ${says}`}
      aria-selected={chosen}
      className={status ? "start-place is-away" : "start-place"}
      data-place-key={place.key}
      id={id}
      onClick={onChoose}
      ref={ref}
      role="tab"
      tabIndex={chosen ? 0 : -1}
      title={`${place.name}, ${says}`}
      type="button"
    >
      <Icon className="start-place__glyph" name={placeIcon(place)} />
      <span className="start-place__name">{place.name}</span>
      {status ? (
        <span aria-hidden className={`start-place__dot start-place__dot--${status.tone}`} />
      ) : (
        <span aria-hidden className="start-place__count">
          {place.items.length}
        </span>
      )}
    </button>
  );
}

/**
 * What the chosen place holds, under its name and how many, with the one way on from it: All
 * apps for the person's own, Add app for a computer. A computer that can't show its apps shows
 * its notice first, and the apps it last lent stay drawn, dimmed, so the person still sees what
 * is there.
 */
function PlacePanel({
  id,
  labelledBy,
  onAllApps,
  onComputer,
  place,
  renderItem,
  rescue,
}: {
  readonly id: string;
  readonly labelledBy: string;
  readonly onAllApps: () => void;
  readonly onComputer: (machineId: string) => void;
  readonly place: StartPagePlace;
  readonly renderItem: (item: StartPageItem, detail: string | null) => ReactNode;
  readonly rescue: { readonly current: () => HTMLElement | null };
}) {
  const ref = useRef<HTMLElement | null>(null);
  useFocusRescue(ref, rescue);
  const notice = startPagePlaceNotice(place);
  const machineId = place.machineId;
  const action =
    place.kind === "own-apps"
      ? { label: "All apps", icon: "app" as const, run: onAllApps }
      : machineId !== null && notice === null
        ? {
            label: "Add app",
            icon: "plus" as const,
            labelFor: `Add an app on ${place.name}`,
            run: () => onComputer(machineId),
          }
        : null;
  return (
    <div
      aria-labelledby={labelledBy}
      className="start-places__panel"
      id={id}
      ref={(node) => {
        ref.current = node;
      }}
      role="tabpanel"
    >
      <div className="start-places__head">
        <span className="start-places__title">{place.name}</span>
        {notice ? null : <span className="start-places__meta">{startPagePlaceCount(place)}</span>}
        {action ? (
          <PanelButton
            className="start-places__action"
            label={action.labelFor}
            onClick={action.run}
            rescue={rescue}
          >
            <Icon name={action.icon} />
            {action.label}
          </PanelButton>
        ) : null}
      </div>
      {notice ? (
        <PlaceNotice
          notice={notice}
          onOpen={
            notice.tone === "attention" && machineId !== null ? () => onComputer(machineId) : null
          }
          place={place}
          rescue={rescue}
        />
      ) : null}
      {place.items.length > 0 ? (
        <ul className="start-grid">
          {place.items.map((item) =>
            renderItem(
              item,
              // A phone that can't be shown says why on its own tile; a computer says it above.
              item.kind === "phone" && item.result.notReady
                ? computerNotReadyStatus(item.result.notReady).label
                : null,
            ),
          )}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * Why the chosen computer can't show its apps, over the apps it last lent: what kind of trouble,
 * its state in a word or two, and what to do or what it means for its apps. One that waits on its
 * owner is amber and is itself the way to the computer's page, where the steps are; one that is
 * only away is quiet, and nothing to press.
 */
function PlaceNotice({
  notice,
  onOpen,
  place,
  rescue,
}: {
  readonly notice: StartPagePlaceNotice;
  readonly onOpen: (() => void) | null;
  readonly place: StartPagePlace;
  readonly rescue: { readonly current: () => HTMLElement | null };
}) {
  const body = (
    <>
      <span className={`start-notice__sign start-notice__sign--${notice.tone}`}>
        {notice.sign === "waiting" ? (
          <span aria-hidden className="spinner" />
        ) : (
          <Icon name={noticeIcons[notice.sign]} />
        )}
      </span>
      <span className="start-notice__words">
        <span className="start-notice__title">{notice.title}</span>
        <span className="start-notice__detail">{notice.detail}</span>
      </span>
    </>
  );
  return onOpen ? (
    <PanelButton
      className="start-notice start-notice--attention"
      onClick={onOpen}
      rescue={rescue}
      title={`Open ${place.name} in Settings`}
    >
      {body}
      <Icon className="start-notice__go" name="chevron-right" />
    </PanelButton>
  ) : (
    <div className={`start-notice start-notice--${notice.tone}`}>{body}</div>
  );
}

const noticeIcons: Record<Exclude<StartPageNoticeSign, "waiting">, IconName> = {
  asleep: "moon",
  locked: "lock",
  offline: "cloud-off",
  paused: "pause",
  permission: "hand",
  problem: "alert-circle",
  setup: "settings",
  update: "download",
};

/**
 * One of a place's ways on. It comes and goes with the computer's readiness, so one that goes from
 * under the keyboard hands it to the search field, as a tile does.
 */
function PanelButton({
  children,
  className,
  label,
  onClick,
  rescue,
  title,
}: {
  readonly children: ReactNode;
  readonly className: string;
  readonly label?: string | undefined;
  readonly onClick: () => void;
  readonly rescue: { readonly current: () => HTMLElement | null };
  readonly title?: string | undefined;
}) {
  const ref = useRef<HTMLButtonElement | null>(null);
  useFocusRescue(ref, rescue);
  return (
    <button
      aria-label={label}
      className={className}
      onClick={onClick}
      ref={ref}
      title={title}
      type="button"
    >
      {children}
    </button>
  );
}

/** Scrolls a line of places sideways, if it is one, until the chosen place is wholly in view. */
function revealChosen(list: HTMLElement | null) {
  const tab = list?.querySelector<HTMLElement>('[aria-selected="true"]');
  if (!list || !tab || list.scrollWidth <= list.clientWidth) return;
  const style = getComputedStyle(list);
  const before = parseFloat(style.paddingLeft) || 0;
  const after = parseFloat(style.paddingRight) || 0;
  // The line is the tab's offset parent: this is its place along the line, however scrolled.
  const start = tab.offsetLeft;
  const end = start + tab.offsetWidth;
  if (start - before < list.scrollLeft) list.scrollLeft = start - before;
  else if (end + after > list.scrollLeft + list.clientWidth)
    list.scrollLeft = end + after - list.clientWidth;
}

function placeIcon(place: StartPagePlace): IconName {
  return place.glyph === "own-apps" ? "app" : computerIcon(place.glyph);
}
