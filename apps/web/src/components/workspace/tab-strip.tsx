import { useHostedMark } from "@opensteer/client/react";
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  actingOccupants,
  type HostClient,
  type PlaceItem,
  type TabStrip as TabStripOrder,
  type TabStripEntry,
} from "@opensteer/client/host";
import { usePlace, usePlaceActivity, useTabStrip } from "@opensteer/client/react";
import type { TabGroup, TabId, WorkOwner } from "@opensteer/core";
import { observeResize } from "@opensteer/shared/resizeObserver";
import {
  isCommittedPrimaryPress,
  keepKeyboardOnPress,
  preopenHostedTab,
} from "../browser/preopen-hosted.js";
import { Icon } from "../icon.js";
import { Popover } from "../popover.js";
import { SidebarRestoreButton } from "../sidebar-chrome.js";
import { act, popUpFailure } from "../use-action.js";
import { usePopUps } from "../pop-up.js";
import {
  ProfileAvatar,
  useListedBrowserPresentations,
  type BrowserPresentation,
} from "./identity.js";
import { destinationPlaceKey, ownerPath } from "./navigation.js";
import {
  OccupantMarks,
  occupantThreadIds,
  useFocusRescue,
  useOccupantDirectory,
  usePinWorking,
} from "./occupant-marks.js";
import { PlaceMark } from "./place-mark.js";
import { useNewTab } from "./start-page.js";
import { useTabCloser } from "./tab-closer.js";
import { TabGroupEditor, tabGroupStyle } from "./tab-group.js";
import { TabMenu } from "./tab-menu.js";
import { NEW_TAB, useTabRow } from "./tab-row.js";
import type { TaskDirectory } from "./task-directory.js";
import { TaskState } from "./task-mark.js";
import { useWorkspace } from "./workspace-context.js";

/**
 * The tabs across the top, as a browser draws them, while the sidebar is put
 * away on a wide window: the way back to the sidebar, the pins, always in
 * view, the other tabs in the Host's one order, New tab, a gap that moves the window, All tabs once they
 * overflow, and the conversation's toggle at the far end. It stands in the
 * window's top above the place, a tab tall, and snaps in and out in one
 * layout; inside it a tab unfolds where it opens and folds away where it
 * closes ([the row](./tab-row.ts)).
 */
export function TabStrip({
  directory,
  hostClient,
  trailing,
}: {
  readonly directory: TaskDirectory;
  readonly hostClient: HostClient;
  readonly trailing: ReactNode;
}) {
  const { nav, selection } = useWorkspace();
  // The Host's list lands at once and the address as a transition. Deferred, the list waits for
  // the address: the tab New tab opens and the address moving to it are one commit, so the row
  // never holds both that tab and New tab.
  const strip = useDeferredValue(useTabStrip(hostClient));
  const presentations = useListedBrowserPresentations(hostClient);
  const newTab = useNewTab();
  const popUps = usePopUps();
  const scroller = useRef<HTMLUListElement | null>(null);
  const groupAnchors = useRef(new Map<string, HTMLButtonElement>());
  const [editingGroup, setEditingGroup] = useState<{
    readonly groupId: string;
    readonly at?: { readonly x: number; readonly y: number };
  } | null>(null);
  const [edges, setEdges] = useState({ overflow: false, start: false, end: false });
  const shownKey = selection.kind === "place" ? destinationPlaceKey(selection.destination) : null;
  const launcher = selection.kind === "launcher";
  const { row, settle } = useTabRow(strip, launcher, shownKey);

  // Tabs past either end fade there; All tabs shows only while some are out of view.
  const measure = useCallback(() => {
    const node = scroller.current;
    if (!node) return;
    const overflow = node.scrollWidth > node.clientWidth + 1;
    const start = overflow && node.scrollLeft > 1;
    const end = overflow && node.scrollLeft + node.clientWidth < node.scrollWidth - 1;
    setEdges((held) =>
      held.overflow === overflow && held.start === start && held.end === end
        ? held
        : { overflow, start, end },
    );
  }, []);
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    node.addEventListener("scroll", measure, { passive: true });
    const stop = observeResize(
      [node, ...(node.parentElement ? [node.parentElement] : [])],
      measure,
    );
    return () => {
      node.removeEventListener("scroll", measure);
      stop();
    };
  }, [measure]);
  useLayoutEffect(measure, [measure, row]);

  // Keep the newly selected active tab scrolled into view on selection changes.
  const activeKey = launcher ? NEW_TAB : shownKey;
  const hasActive =
    activeKey !== null && row.seats.includes(activeKey) && !row.leaving.has(activeKey);
  useEffect(() => {
    if (!hasActive) return;
    scroller.current
      ?.querySelector<HTMLElement>(".tab-strip__tab.is-active")
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeKey, hasActive]);

  const toggleGroup = (group: TabGroup) =>
    void act(
      hostClient,
      { label: "change this group", done: "changed", happened: "this group changed" },
      () => hostClient.updateTabGroup({ groupId: group.groupId, collapsed: !group.collapsed }),
    ).catch(popUpFailure(popUps));

  // Each chip's group, and the colour every grouped tab wears.
  const { groups, colors } = useMemo(() => {
    const groups = new Map<string, Extract<TabStripEntry, { kind: "group" }>>();
    const colors = new Map<string, TabGroup["color"]>();
    for (const entry of strip.entries) {
      if (entry.kind !== "group") continue;
      groups.set(entry.group.groupId, entry);
      for (const tabId of entry.tabIds) colors.set(tabId, entry.group.color);
    }
    return { groups, colors };
  }, [strip]);
  const { showPlace, showPlaceWithConversation } = nav;
  const open = useCallback(
    (destination: PlaceItem["destination"], owner?: WorkOwner) =>
      owner === undefined
        ? showPlace(destination, { byPerson: true })
        : showPlaceWithConversation(destination, ownerPath(owner)),
    [showPlace, showPlaceWithConversation],
  );
  const editGroup = useCallback(
    (groupId: string | null) => setEditingGroup(groupId ? { groupId } : null),
    [],
  );
  const tab = (key: string) =>
    key === NEW_TAB ? (
      <NewTabTab
        arrives={row.arriving.has(key)}
        key={key}
        leaving={row.leaving.has(key)}
        onGone={settle}
      />
    ) : (
      <StripTab
        active={key === shownKey && !row.leaving.has(key)}
        arrives={row.arriving.has(key)}
        directory={directory}
        groupColor={colors.get(key)}
        hostClient={hostClient}
        key={key}
        leaving={row.leaving.has(key)}
        onEditGroup={editGroup}
        onGone={settle}
        onOpen={open}
        pinned={row.pins.has(key)}
        placeKey={key as TabId}
        presentation={presentations.byTab.get(key as TabId) ?? null}
        showBadge={presentations.badges}
      />
    );

  return (
    <div className="tab-strip" data-overflow={edges.overflow ? "" : undefined}>
      <SidebarRestoreButton />
      {row.pins.size > 0 ? (
        <ul aria-label="Pinned tabs" className="tab-strip__pins">
          {row.seats.filter((key) => row.pins.has(key)).map(tab)}
        </ul>
      ) : null}
      <ul
        aria-label="Tabs"
        className="tab-strip__tabs"
        data-fade-end={edges.end ? "" : undefined}
        data-fade-start={edges.start ? "" : undefined}
        onAnimationEnd={(event) => {
          if (
            event.target instanceof HTMLElement &&
            event.target.classList.contains("tab-strip__tab") &&
            event.target.classList.contains("is-active")
          ) {
            event.target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
          }
          measure();
        }}
        onWheel={(event) => {
          // A mouse wheel scrolls the tabs sideways, as a browser's strip does.
          const node = event.currentTarget;
          if (event.deltaX === 0 && event.deltaY !== 0) node.scrollLeft += event.deltaY;
        }}
        ref={scroller}
      >
        {row.seats.map((key) => {
          if (row.pins.has(key)) return null;
          const entry = groups.get(key);
          return entry === undefined ? (
            tab(key)
          ) : (
            <li
              className="tab-strip__group"
              data-tab-group-id={entry.group.groupId}
              key={entry.group.groupId}
              style={tabGroupStyle(entry.group.color)}
            >
              <button
                aria-expanded={!entry.group.collapsed}
                aria-haspopup="dialog"
                aria-label={`${entry.group.name}, ${entry.tabIds.length} tabs`}
                className="tab-strip__chip"
                onClick={() => toggleGroup(entry.group)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setEditingGroup({
                    groupId: entry.group.groupId,
                    at: { x: event.clientX, y: event.clientY },
                  });
                }}
                onKeyDown={(event) => {
                  if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
                    event.preventDefault();
                    setEditingGroup({ groupId: entry.group.groupId });
                  }
                }}
                ref={(node) => {
                  if (node) groupAnchors.current.set(entry.group.groupId, node);
                  else groupAnchors.current.delete(entry.group.groupId);
                }}
                title={entry.group.name}
                type="button"
              >
                <span className="tab-strip__chip-name">{entry.group.name}</span>
              </button>
              {editingGroup?.groupId === entry.group.groupId &&
              groupAnchors.current.get(entry.group.groupId) ? (
                <TabGroupEditor
                  anchor={groupAnchors.current.get(entry.group.groupId)!}
                  at={editingGroup.at}
                  group={entry.group}
                  hostClient={hostClient}
                  onClose={() => setEditingGroup(null)}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
      <button
        aria-keyshortcuts="Meta+T"
        aria-label="New tab"
        className="icon-btn tab-strip__new"
        onClick={() => newTab()}
        title="New tab · ⌘T"
        type="button"
      >
        <Icon name="plus" />
      </button>
      <span aria-hidden className="tab-strip__drag" />
      {edges.overflow ? (
        <AllTabs
          hostClient={hostClient}
          onOpen={(place) => open(place.destination)}
          shownKey={shownKey}
          strip={strip}
        />
      ) : null}
      {trailing}
    </div>
  );
}

/** How a tab stands in the row: whether it unfolds into it, and when it folds out of it. */
interface Seat {
  /** It opened into the row: it unfolds, once. */
  readonly arrives: boolean;
  /** Its tab has closed: it folds away, then says it is gone. */
  readonly leaving: boolean;
  readonly onGone: (key: string) => void;
}

/**
 * A seat's element and the fold it is in. A seat folding away gives the
 * keyboard to New tab at once, and is gone when its fold has played: at once
 * where nothing moves.
 */
function useSeat(key: string, { arrives, leaving, onGone }: Seat) {
  const ref = useRef<HTMLLIElement | null>(null);
  const [arriving, setArriving] = useState(arrives);
  const motion = leaving ? "leaving" : arriving ? "arriving" : undefined;
  useLayoutEffect(() => {
    const seat = ref.current;
    if (!motion) return;
    // A seat that never drew has nothing to fold: it is gone at once.
    if (!seat) return motion === "leaving" ? onGone(key) : undefined;
    if (motion === "leaving" && seat.contains(document.activeElement))
      document.querySelector<HTMLElement>(".tab-strip__new")?.focus();
    const animations = seat.getAnimations?.() ?? [];
    if (animations.length === 0) {
      if (motion === "leaving") onGone(key);
      else setArriving(false);
      return;
    }
    let live = true;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (!live) return;
      if (motion === "leaving") onGone(key);
      else setArriving(false);
    });
    return () => {
      live = false;
    };
  }, [key, motion, onGone]);
  return { ref, motion };
}

/** The start page's own tab, at the row's end while it is in the middle. */
function NewTabTab(seat: Seat) {
  const { startPage } = useWorkspace();
  const { ref, motion } = useSeat(NEW_TAB, seat);
  return (
    <li
      className={`tab-strip__tab${seat.leaving ? "" : " is-active"}`}
      data-motion={motion}
      inert={seat.leaving}
      ref={ref}
    >
      <button
        aria-current={seat.leaving ? undefined : "true"}
        className="tab-strip__main"
        type="button"
        title="New tab"
      >
        <Icon name="plus" />
        <span className="tab-strip__title">New tab</span>
      </button>
      <button
        aria-label="Close New tab"
        className="tab-strip__close"
        onClick={() => startPage.leave()}
        title="Close"
        type="button"
      >
        <Icon name="close" />
      </button>
    </li>
  );
}

/**
 * One tab: its site, its name, the agents in it, and its close. A pinned one is its site alone,
 * with the state of whoever is in it, and nothing a stray click closes.
 */
const StripTab = memo(function StripTab({
  active,
  directory,
  groupColor,
  hostClient,
  onEditGroup,
  onOpen,
  pinned,
  placeKey,
  presentation,
  showBadge,
  ...seat
}: Seat & {
  readonly active: boolean;
  readonly directory: TaskDirectory;
  readonly groupColor: TabGroup["color"] | undefined;
  readonly hostClient: HostClient;
  readonly onEditGroup: (groupId: string | null) => void;
  /** Shows the tab, with a task's conversation beside it when one is named. */
  readonly onOpen: (destination: PlaceItem["destination"], owner?: WorkOwner) => void;
  readonly pinned: boolean;
  readonly placeKey: TabId;
  readonly presentation: BrowserPresentation | null;
  /** Two or more identities are in use: site icons wear profile badges. */
  readonly showBadge: boolean;
}) {
  // A tab folding away has left the Host's list: it is drawn as it last stood.
  const open = usePlace(hostClient, placeKey);
  const hosted = useHostedMark(hostClient, placeKey);
  const last = useRef(open);
  if (open) last.current = open;
  const place = last.current;
  const lastGroupColor = useRef(groupColor);
  if (!seat.leaving) lastGroupColor.current = groupColor;
  const color = seat.leaving ? lastGroupColor.current : groupColor;
  const { ref, motion } = useSeat(placeKey, seat);
  const activity = usePlaceActivity(hostClient, placeKey);
  const occupants = useMemo(
    () => (place ? actingOccupants(place.occupants, activity) : []),
    [place, activity],
  );
  const occupantIds = useMemo(() => occupantThreadIds(occupants), [occupants]);
  const marksDirectory = useOccupantDirectory(directory, occupantIds);
  const marksPlaces = useMemo(() => [placeKey], [placeKey]);
  const working = usePinWorking(hostClient, placeKey, occupants);
  const requestClose = useTabCloser();
  const [menuAt, setMenuAt] = useState<{ readonly x: number; readonly y: number } | null>(null);
  const mainRef = useRef<HTMLButtonElement | null>(null);
  const rescue = useRef(() => document.querySelector<HTMLElement>(".tab-strip__new"));
  useFocusRescue(mainRef, rescue);
  if (!place) return null;
  const unavailable = place.availability === "unavailable";
  const tip = place.unavailableReason ? `${place.title} — ${place.unavailableReason}` : place.title;
  const label = [
    tip,
    place.asleep ? "asleep" : null,
    pinned && working ? "an agent is working" : null,
  ]
    .filter(Boolean)
    .join(", ");
  const classes = [
    "tab-strip__tab",
    pinned ? "tab-strip__tab--pin" : "",
    active ? "is-active" : "",
    unavailable ? "is-unavailable" : "",
    color ? "tab-strip__tab--grouped" : "",
  ];
  return (
    <li
      className={classes.filter(Boolean).join(" ")}
      data-kind={place.kind}
      data-motion={motion}
      data-place-key={placeKey}
      inert={seat.leaving}
      onAuxClick={(event) => {
        // The wheel button closes a tab, as on a browser's tab strip.
        if (event.button === 1 && !pinned) requestClose(place);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuAt({ x: event.clientX, y: event.clientY });
      }}
      onMouseDown={(event) => {
        if (event.button === 1) event.preventDefault();
      }}
      ref={ref}
      style={color ? tabGroupStyle(color) : undefined}
    >
      <button
        aria-current={active ? "true" : undefined}
        aria-haspopup="menu"
        aria-label={label}
        className="tab-strip__main"
        onClick={() => onOpen(place.destination)}
        onMouseDown={(event) => {
          if (active) keepKeyboardOnPress(event, place.key);
        }}
        onPointerDown={(event) => {
          if (!active && !unavailable && !place.asleep && isCommittedPrimaryPress(event))
            preopenHostedTab(hostClient, place.key);
        }}
        onKeyDown={(event) => {
          if (!(event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) return;
          event.preventDefault();
          const box = event.currentTarget.getBoundingClientRect();
          setMenuAt({ x: box.left + 12, y: box.bottom });
        }}
        ref={mainRef}
        title={tip}
        type="button"
      >
        <span aria-hidden className="place-mark-badged">
          <PlaceMark hostClient={hostClient} icon={place.icon} />
          {showBadge && place.identity ? (
            <span className="pbadge">
              <ProfileAvatar identity={place.identity} size={14} />
            </span>
          ) : null}
        </span>
        {pinned ? (
          working ? (
            <span className="tab-strip__state">
              <TaskState state="working" />
            </span>
          ) : null
        ) : (
          <span className="tab-strip__title">{place.title}</span>
        )}
        {!active && hosted?.attention ? <span aria-label="Needs attention">●</span> : null}
        {hosted?.audible ? <span aria-label="Playing audio">♪</span> : null}
      </button>
      {pinned ? null : (
        <>
          <OccupantMarks
            className="tab-strip__marks"
            directory={marksDirectory}
            fallbackFocus={() => mainRef.current}
            onOpen={(owner) => onOpen(place.destination, owner)}
            occupants={occupants}
            placeTitle={place.title}
            places={marksPlaces}
            size={16}
          />
          <button
            aria-label={`Close ${place.title}`}
            className="tab-strip__close"
            onClick={() => requestClose(place)}
            title="Close tab"
            type="button"
          >
            <Icon name="close" />
          </button>
        </>
      )}
      {menuAt && !seat.leaving && mainRef.current ? (
        <TabMenu
          anchor={mainRef.current}
          at={menuAt}
          hostClient={hostClient}
          onClose={() => setMenuAt(null)}
          onEditGroup={onEditGroup}
          place={place}
          presentation={presentation}
        />
      ) : null}
    </li>
  );
});

/** Every open tab in one list, offered only while the strip cannot show them all. */
function AllTabs({
  hostClient,
  onOpen,
  shownKey,
  strip,
}: {
  readonly hostClient: HostClient;
  readonly onOpen: (place: PlaceItem) => void;
  readonly shownKey: string | null;
  readonly strip: Pick<TabStripOrder, "ordered" | "pinned">;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label="All tabs"
        className="icon-btn tab-strip__all"
        onClick={() => setOpen((value) => !value)}
        ref={anchor}
        title="All tabs"
        type="button"
      >
        <Icon name="chevron-down" />
      </button>
      {open && anchor.current ? (
        <Popover
          align="end"
          anchor={anchor.current}
          below
          className="popover--all-tabs"
          label="All tabs"
          onClose={() => setOpen(false)}
        >
          {strip.ordered.map((tabId) => (
            <AllTabsRow
              active={tabId === shownKey}
              hostClient={hostClient}
              key={tabId}
              onOpen={(place) => {
                setOpen(false);
                onOpen(place);
              }}
              pinned={strip.pinned.includes(tabId)}
              tabId={tabId}
            />
          ))}
        </Popover>
      ) : null}
    </>
  );
}

function AllTabsRow({
  active,
  hostClient,
  onOpen,
  pinned,
  tabId,
}: {
  readonly active: boolean;
  readonly hostClient: HostClient;
  readonly onOpen: (place: PlaceItem) => void;
  readonly pinned: boolean;
  readonly tabId: TabId;
}) {
  const place = usePlace(hostClient, tabId);
  const requestClose = useTabCloser();
  if (!place) return null;
  return (
    <div className="all-tabs__row">
      <button
        aria-current={active ? "true" : undefined}
        className="picker__row"
        onClick={() => onOpen(place)}
        onPointerDown={(event) => {
          if (!active && !place.asleep && isCommittedPrimaryPress(event))
            preopenHostedTab(hostClient, place.key);
        }}
        role="menuitem"
        title={place.title}
        type="button"
      >
        <span aria-hidden className="picker__glyph">
          <PlaceMark hostClient={hostClient} icon={place.icon} />
        </span>
        <span className="picker__label">{place.title}</span>
      </button>
      {pinned ? (
        <span className="all-tabs__pin">
          <Icon name="pushpin" title="Pinned" />
        </span>
      ) : (
        <button
          aria-label={`Close ${place.title}`}
          className="icon-btn all-tabs__close"
          onClick={() => requestClose(place)}
          title="Close tab"
          type="button"
        >
          <Icon name="close" />
        </button>
      )}
    </div>
  );
}
