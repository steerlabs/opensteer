import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { actingOccupants, type HostClient, type PlaceItem } from "@opensteer/client/host";
import { usePlace, usePlaceActivity, useTabStrip } from "@opensteer/client/react";
import type { TabGroup, TabId } from "@opensteer/core";
import { observeResize } from "@opensteer/shared/resizeObserver";
import { Icon } from "../icon.js";
import { Popover } from "../popover.js";
import { SidebarRestoreButton } from "../sidebar-chrome.js";
import { act, toastFailure } from "../use-action.js";
import { useToast } from "../toast.js";
import {
  ProfileAvatar,
  useListedBrowserPresentations,
  type BrowserPresentation,
} from "./identity.js";
import { destinationPlaceKey } from "./navigation.js";
import { OccupantMarks, useFocusRescue, useOccupantDirectory } from "./occupant-marks.js";
import { PlaceMark } from "./place-mark.js";
import { useNewTab } from "./start-page.js";
import { useTabCloser } from "./tab-closer.js";
import { TabGroupEditor, tabGroupStyle } from "./tab-group.js";
import { TabMenu } from "./tab-menu.js";
import type { TaskDirectory } from "./task-directory.js";
import { useWorkspace } from "./workspace-context.js";

/**
 * The tabs across the top, as a browser draws them, while the sidebar is put
 * away on a wide window: the way back to the sidebar, the tabs in the Host's
 * one order, New tab, a gap that moves the window, All tabs once they
 * overflow, and the conversation's toggle at the far end. It stands in the
 * titlebar's height above the place, so the place's own bar meets the
 * conversation's head on one line, and it snaps in and out in one layout.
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
  const { nav, selection, startPage } = useWorkspace();
  const strip = useTabStrip(hostClient);
  const presentations = useListedBrowserPresentations(hostClient);
  const newTab = useNewTab();
  const toast = useToast();
  const scroller = useRef<HTMLUListElement | null>(null);
  const groupAnchors = useRef(new Map<string, HTMLButtonElement>());
  const [editingGroup, setEditingGroup] = useState<{
    readonly groupId: string;
    readonly at?: { readonly x: number; readonly y: number };
  } | null>(null);
  const [edges, setEdges] = useState({ overflow: false, start: false, end: false });
  const shownKey = selection.kind === "place" ? destinationPlaceKey(selection.destination) : null;
  const launcher = selection.kind === "launcher";

  // Tabs past either end fade there; All tabs shows only while some are out of view.
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const measure = () => {
      const overflow = node.scrollWidth > node.clientWidth + 1;
      const start = overflow && node.scrollLeft > 1;
      const end = overflow && node.scrollLeft + node.clientWidth < node.scrollWidth - 1;
      setEdges((held) =>
        held.overflow === overflow && held.start === start && held.end === end
          ? held
          : { overflow, start, end },
      );
    };
    measure();
    node.addEventListener("scroll", measure, { passive: true });
    const stop = observeResize(
      [node, ...(node.parentElement ? [node.parentElement] : [])],
      measure,
    );
    return () => {
      node.removeEventListener("scroll", measure);
      stop();
    };
  }, [strip, launcher]);

  // The tab in the middle is never out of sight in the strip.
  useEffect(() => {
    scroller.current
      ?.querySelector(".tab-strip__tab.is-active")
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [shownKey, launcher]);

  const toggleGroup = (group: TabGroup) =>
    void act(
      hostClient,
      { label: "change this group", done: "changed", happened: "this group changed" },
      () => hostClient.updateTabGroup({ groupId: group.groupId, collapsed: !group.collapsed }),
    ).catch(toastFailure(toast));

  const tab = (tabId: TabId, color?: TabGroup["color"]) => (
    <StripTab
      active={tabId === shownKey}
      directory={directory}
      groupColor={color}
      hostClient={hostClient}
      key={tabId}
      onEditGroup={(groupId) => setEditingGroup(groupId ? { groupId } : null)}
      placeKey={tabId}
      presentation={presentations.byTab.get(tabId) ?? null}
      showBadge={presentations.badges}
    />
  );

  return (
    <div className="tab-strip" data-overflow={edges.overflow ? "" : undefined}>
      <SidebarRestoreButton />
      <ul
        aria-label="Tabs"
        className="tab-strip__tabs"
        data-fade-end={edges.end ? "" : undefined}
        data-fade-start={edges.start ? "" : undefined}
        onWheel={(event) => {
          // A mouse wheel scrolls the tabs sideways, as a browser's strip does.
          const node = event.currentTarget;
          if (event.deltaX === 0 && event.deltaY !== 0) node.scrollLeft += event.deltaY;
        }}
        ref={scroller}
      >
        {strip.entries.map((entry) =>
          entry.kind === "tab" ? (
            tab(entry.tabId)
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
                {entry.group.name}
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
              {entry.group.collapsed ? null : (
                <ul className="tab-strip__members">
                  {entry.tabIds.map((tabId) => tab(tabId, entry.group.color))}
                </ul>
              )}
            </li>
          ),
        )}
        {launcher ? (
          <li className="tab-strip__tab is-active">
            <button aria-current="true" className="tab-strip__main" type="button" title="New tab">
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
        ) : null}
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
          onOpen={(place) => nav.showPlace(place.destination)}
          shownKey={shownKey}
          tabIds={strip.ordered}
        />
      ) : null}
      {trailing}
    </div>
  );
}

/** One tab: its site, its name, the agents in it, and its close. */
const StripTab = memo(function StripTab({
  active,
  directory,
  groupColor,
  hostClient,
  onEditGroup,
  placeKey,
  presentation,
  showBadge,
}: {
  readonly active: boolean;
  readonly directory: TaskDirectory;
  readonly groupColor: TabGroup["color"] | undefined;
  readonly hostClient: HostClient;
  readonly onEditGroup: (groupId: string | null) => void;
  readonly placeKey: TabId;
  readonly presentation: BrowserPresentation | null;
  /** Two or more identities are in use: site icons wear profile badges. */
  readonly showBadge: boolean;
}) {
  const { nav } = useWorkspace();
  const place = usePlace(hostClient, placeKey);
  const activity = usePlaceActivity(hostClient, placeKey);
  const occupants = useMemo(
    () => (place ? actingOccupants(place.occupants, activity) : []),
    [place, activity],
  );
  const occupantIds = useMemo(() => occupants.map(({ threadId }) => threadId), [occupants]);
  const marksDirectory = useOccupantDirectory(directory, occupantIds);
  const requestClose = useTabCloser();
  const [menuAt, setMenuAt] = useState<{ readonly x: number; readonly y: number } | null>(null);
  const mainRef = useRef<HTMLButtonElement | null>(null);
  const rescue = useRef(() => document.querySelector<HTMLElement>(".tab-strip__new"));
  useFocusRescue(mainRef, rescue);
  if (!place) return null;
  const unavailable = place.availability === "unavailable";
  const tip = place.unavailableReason ? `${place.title} — ${place.unavailableReason}` : place.title;
  const classes = [
    "tab-strip__tab",
    active ? "is-active" : "",
    unavailable ? "is-unavailable" : "",
    groupColor ? "tab-strip__tab--grouped" : "",
  ];
  return (
    <li
      className={classes.filter(Boolean).join(" ")}
      data-kind={place.kind}
      data-place-key={placeKey}
      onAuxClick={(event) => {
        // The wheel button closes a tab, as on a browser's tab strip.
        if (event.button === 1) requestClose(place);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuAt({ x: event.clientX, y: event.clientY });
      }}
      onMouseDown={(event) => {
        if (event.button === 1) event.preventDefault();
      }}
      style={groupColor ? tabGroupStyle(groupColor) : undefined}
    >
      <button
        aria-current={active ? "true" : undefined}
        aria-haspopup="menu"
        aria-label={place.asleep ? `${tip}, asleep` : tip}
        className="tab-strip__main"
        onClick={() => nav.showPlace(place.destination)}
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
        <span className="tab-strip__title">{place.title}</span>
      </button>
      <OccupantMarks
        className="tab-strip__marks"
        directory={marksDirectory}
        fallbackFocus={() => mainRef.current}
        onOpen={(threadId) =>
          nav.showPlaceWithConversation(place.destination, nav.threadPath(threadId))
        }
        occupants={occupants}
        placeTitle={place.title}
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
      {menuAt && mainRef.current ? (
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
  tabIds,
}: {
  readonly hostClient: HostClient;
  readonly onOpen: (place: PlaceItem) => void;
  readonly shownKey: string | null;
  readonly tabIds: readonly TabId[];
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        className="tab-strip__all"
        onClick={() => setOpen((value) => !value)}
        ref={anchor}
        title="All tabs"
        type="button"
      >
        <span>All tabs</span>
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
          {tabIds.map((tabId) => (
            <AllTabsRow
              active={tabId === shownKey}
              hostClient={hostClient}
              key={tabId}
              onOpen={(place) => {
                setOpen(false);
                onOpen(place);
              }}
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
  tabId,
}: {
  readonly active: boolean;
  readonly hostClient: HostClient;
  readonly onOpen: (place: PlaceItem) => void;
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
        role="menuitem"
        title={place.title}
        type="button"
      >
        <span aria-hidden className="picker__glyph">
          <PlaceMark hostClient={hostClient} icon={place.icon} />
        </span>
        <span className="picker__label">{place.title}</span>
      </button>
      <button
        aria-label={`Close ${place.title}`}
        className="icon-btn all-tabs__close"
        onClick={() => requestClose(place)}
        title="Close tab"
        type="button"
      >
        <Icon name="close" />
      </button>
    </div>
  );
}
