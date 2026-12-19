import { useWorkspaceItems } from "../voice/workspace-items.js";
import {
  workspaceBrowsers,
  isTabPinned,
  pinRefusal,
  pinTabInput,
  placeFilterList,
  placeHasAgents,
  tabGroupOf,
  tabTakesPin,
  unpinTabInput,
  type HostClient,
  type HostSnapshot,
  type PlaceItem,
  type TabFilter as SharedTabFilter,
  type TabPreviewSource,
} from "@opensteer/client/host";
import {
  useHostSelector,
  usePlace,
  useTabDeviceChoice,
  useTabFilterMatches,
  useTabLayout,
  useTabPreviewImage,
  useTabStrip,
  useVoiceOn,
} from "@opensteer/client/react";
import {
  tabPosition,
  TabGroupColorSchema,
  type TabGroup,
  type TabGroupColor,
  type TabGroupId,
  type TabId,
  type WorkOwner,
} from "@opensteer/core";
import type { TabOrganizeInput } from "@opensteer/protocol";
import * as Haptics from "expo-haptics";
import {
  createContext,
  memo,
  use,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Alert,
  FlatList,
  I18nManager,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type HostInstance,
  type LayoutChangeEvent,
} from "react-native";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { closeOnPhone, onLocalCloseSynced } from "../browser/local-tabs.js";
import { ActingDot } from "../browser/acting-dot.js";
import { AgentMarks } from "../browser/agent-marks.js";
import { standingWords, useRankedPlaceAgents } from "../browser/place-agents.js";
import { tabSiteLabel } from "../browser/site-label.js";
import { TabPicture } from "../screens/tab-picture.js";
import {
  color,
  controlFontScaleLimit,
  material,
  plateFill,
  radius,
  space,
  touchTarget,
} from "../theme.js";
import { NativeMenu, type NativeMenuOption } from "../thread/composer-menu.js";
import { PlaceMark } from "../thread/shelf/place-mark.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { HostLine } from "../ui/address-text.js";
import { EdgeFade } from "../ui/edge-fade.js";
import { screenAction, useScreenAction } from "../ui/client-feedback.js";
import { pressedScale, usePressScale } from "../ui/press-scale.js";
import { useBottomBar } from "../shell/bottom-bar.js";
import { useTabDockScroll } from "../shell/tab-dock-room.js";
import type { ReadCard, ZoomOrigin } from "../shell/tab-zoom.js";
import { duration, enter, exit } from "../ui/motion.js";
import { useContentInsets } from "../ui/pane.js";
import { physicalPadding } from "../ui/physical-edges.js";
import { AppText, Field, SecondaryButton } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { FloatingToast, toastGap, type ToastNotice } from "../ui/toast.js";
import { HoldMenu, type HoldMenuItem } from "../ui/hold-menu.js";
import { pinPlate } from "./pin-plate.js";
import { PinnedShelf, PinOutcome } from "./pinned-shelf.js";
import { selectTabPins } from "./pins.js";
import {
  closeTabGroup,
  closeTabs,
  tabActionKey,
  tabActionSpecs,
  type TabActionKind,
} from "./tab-actions.js";
import {
  captionHeight,
  cardGap,
  cardRows,
  cardSize,
  firstGridRow,
  gridCells,
  gridColumns,
  gridEdge,
  removedCell,
  rowOfTab,
  type CardSize,
  type GridCell,
  type GridRow,
} from "./tab-grid.js";
import {
  TabHeading,
  tabFilterHeading,
  type SetTabHeader,
  type ScopeFilter,
  type TaskScope,
} from "./tab-heading.js";
import {
  listedTabCount,
  moveBefore,
  moveGroupBefore,
  tabDetail,
  tabKindNoun,
  tabTitle,
} from "./tab-entries.js";
import { TabsBar, type TabsBarOverlayState } from "./tabs-bar.js";
import { useHeldMenu } from "../ui/use-held-menu.js";
import { useTabListSpans } from "./use-tabs.js";

/** Chrome's group tints, as the web draws them. */
export const tabGroupTint: Record<TabGroupColor, string> = {
  blue: "#8ab4f8",
  cyan: "#78d9ec",
  green: "#81c995",
  grey: "#9aa0a6",
  orange: "#fcad70",
  pink: "#ff8bcb",
  purple: "#c58af9",
  red: "#f28b82",
  yellow: "#fdd663",
};

/** What is being moved, while the person picks where it goes. */
type Moving =
  | { readonly kind: "tab"; readonly tabId: TabId; readonly title: string }
  | { readonly kind: "group"; readonly group: TabGroup };

/** A name being typed: a group's new name, or a new group for one tab. */
type Naming =
  | {
      readonly draft: string;
      readonly focus: boolean;
      readonly group: TabGroup;
      readonly kind: "rename";
    }
  | {
      readonly draft: string;
      readonly focus: boolean;
      readonly kind: "new-group";
      readonly tabId: TabId;
    };

const everyTab: ScopeFilter = { agents: false, computerId: null };

// Only pictures observe focus changes. Menus, labels and gestures stay mounted and
// memoized while the page and grid hand off, including on a large tablet.
const PreviewVisit = createContext<number | null>(null);

/** What just happened to a tab, said over the bar, with its way back. */
interface Said {
  readonly id: number;
  readonly message: string;
  readonly undo: { readonly label: string; readonly run: () => void } | null;
}
/** How long it stays, and its Undo is offered. */
const undoMs = 5_000;

/** How the person chose a tab: tapping a card (zooming from its picture) or through the omnibox bar. */
export type TabOpenVia =
  { readonly kind: "card"; readonly from?: ZoomOrigin } | { readonly kind: "bar" };

export interface TabListProps {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  /** The tabs the screen lists (a task's, say); the scope narrows within them. Null keeps all. */
  readonly matches?: ReadonlySet<string> | null;
  /**
   * The grid is on screen: a card shows its tab's picture, asked of the Home only while it is,
   * and again each time the grid is come back to.
   */
  readonly shown?: boolean;
  /** Where the stack already provides a bar, put the title and filter in it. */
  readonly onHeaderChange?: SetTabHeader | undefined;
  /** How far the grid's head keeps from the top, where no bar over it clears the status bar. */
  readonly topInset?: number;
  /** The conversation the list was opened from, which the scope can narrow to; null for none. */
  readonly task?: TaskScope | null;
  /** Notices that stand over the grid, such as a list that could not be refreshed. */
  readonly header?: ReactElement | null;
  /** What the grid says when there are no tabs at all, before any narrowing. */
  readonly empty?: ReactElement | null;
  /** This device's id, so the computers' menu leads with it. */
  readonly hereId?: string | null;
  /** Opens the tab, either out of a card or through the bottom omnibox bar. */
  readonly onOpen: (tabId: TabId, via: TabOpenVia) => void;
  /** A task's conversation or a connected agent's view, from its mark on a card. */
  readonly onOpenAgent: (owner: WorkOwner) => void;
  /** The new-tab page, from `+`; null where nothing can be opened. */
  readonly onNewTab: (() => void) | null;
  /** The new-tab page browsing as Guest, from holding `+`; null where no browser can. */
  readonly onNewGuestTab?: (() => void) | null;
  /**
   * Done, where the grid was opened over something to return to;
   * absent on the Tabs root, which has nothing to be done with.
   */
  readonly onDone?: (() => void) | undefined;
  /** True when mounted inside `BrowserTabsScreen`'s form sheet. */
  readonly sheet?: boolean;
  /** The Tabs root: its bar shares its row with the tab dock, and the dock's Tabs returns to the foot. */
  readonly tabDock?: boolean;
  /** Opens a tab out of its card, where the stack pushes the tab over this screen. */
  readonly selectedCard?: RefObject<ReadCard | null>;
  /** The tab this phone is showing, or showed last: ringed, and where the grid opens. */
  readonly selectedTabId?: TabId | null;
}

/**
 * The one tab switcher, as a phone's browser shows its tabs: every page, Mac window, phone and
 * app as a card in the Host's one layout, and each group as one card of its tabs' marks that
 * opens onto them. A card is its tab's picture with its mark and title under it, and nothing
 * else: a picture where one is held (a still, never a stream), else its mark. Only what the
 * person needs to act on is added to it: a ring on the tab this phone showed last, and at the
 * picture's foot who is in the tab, with "Working" while an agent acts there and "Needs you"
 * while one waits on the person.
 *
 * It opens at the tab shown last, or at its foot, where the newest tabs are under the thumb. A
 * scope over it narrows to the tabs agents use or to one computer, and is there only when there
 * is something to narrow by; the floating bar below opens a new tab, searches and closes it.
 * Close is on the picture's corner. Everything else a tab or group can do is in the menu holding
 * its card opens: touch has no drag, so Move is there (then tap where it goes), with group,
 * ungroup and close.
 */
export function TabList(props: TabListProps): ReactNode {
  const publish = useWorkspaceItems();
  const onCall = useVoiceOn();
  const onCallRef = useRef(onCall);
  onCallRef.current = onCall;
  const lastViewable = useRef<readonly { item: GridRow }[]>([]);
  const [visible, setVisible] = useState<{ first: number; last: number } | null>(null);
  const publishTabs = useCallback(
    (viewableItems: readonly { item: GridRow }[]) => {
      const visible = viewableItems.flatMap(({ item }) => item.cells);
      // A collapsed group occupies a position but has no tab ID. Do not renumber the remaining cards.
      publish(
        visible.every((cell) => cell.kind === "tab") ? visible.map((cell) => cell.tabId) : [],
      );
    },
    [publish],
  );
  useEffect(() => {
    if (onCall) publishTabs(lastViewable.current);
  }, [onCall, publishTabs]);
  const reportTabs = useCallback(
    ({
      viewableItems,
    }: {
      viewableItems: readonly { item: GridRow; index?: number | undefined }[];
    }) => {
      lastViewable.current = viewableItems;
      const first = viewableItems[0]?.index;
      const last = viewableItems.at(-1)?.index;
      if (first != null && last != null) {
        setVisible((previous) =>
          previous?.first === first && previous.last === last ? previous : { first, last },
        );
      }
      if (onCallRef.current) publishTabs(viewableItems);
    },
    [publishTabs],
  );
  const { deploymentId, hostClient } = props;
  const client = hostClient;
  const strip = useTabStrip(hostClient);
  const layout = useTabLayout(hostClient);
  const spans = useTabListSpans(hostClient);
  const signIns = useHostSelector(hostClient, selectSignIns);
  const tabDock = props.tabDock === true;
  const reduceMotion = useReducedMotion();
  // What the scope now keeps arrives with a short fade, so a switch reads as one change.
  const arriving = useSharedValue(1);
  const arrive = useAnimatedStyle(() => ({ opacity: arriving.value }));
  // Each tab's and group's own action: the card says how it went, after the menu is gone.
  const act = useCallback(
    (kind: TabActionKind, id: string, work: () => Promise<unknown>) =>
      void screenAction(client, tabActionKey(kind, id), tabActionSpecs[kind]).run(work),
    [client],
  );
  const [moving, setMoving] = useState<Moving | null>(null);
  const [naming, setNaming] = useState<Naming | null>(null);
  // Over a tab in a group, the grid opens inside that group, where the tab is.
  const [openGroupId, setOpenGroupId] = useState<TabGroupId | null>(() =>
    props.selectedTabId && (props.matches ?? null) === null
      ? (tabGroupOf(layout, props.selectedTabId)?.groupId ?? null)
      : null,
  );
  const [filter, setFilterNow] = useState<ScopeFilter>(everyTab);
  const setFilter = useCallback(
    (next: ScopeFilter) => {
      if (!reduceMotion) {
        arriving.value = 0;
        arriving.value = withTiming(1, { duration: duration.enter });
      }
      setFilterNow(next);
    },
    [arriving, reduceMotion],
  );
  const [said, setSaid] = useState<Said | null>(null);
  const saySeq = useRef(0);
  const say = useCallback((message: string, undo: Said["undo"] = null) => {
    setSaid({ id: ++saySeq.current, message, undo });
  }, []);
  const bottomBar = useBottomBar();
  const [overlayTyping, setOverlayTyping] = useState(false);
  const [containerHeight, setContainerHeight] = useState(0);
  const [headHeight, setHeadHeight] = useState(0);
  const handleOverlay = useCallback((next: TabsBarOverlayState) => {
    if (next.engaged) {
      setMoving(null);
      setSaid(null);
      // Returning from search restores any unsaved rename draft without reclaiming keyboard focus.
      setNaming((current) => (current && current.focus ? { ...current, focus: false } : current));
    }
    setOverlayTyping(next.typing);
  }, []);
  const measureRoot = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height);
    setContainerHeight((current) => (current === next ? current : next));
  }, []);
  const measureHead = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height);
    setHeadHeight((current) => (current === next ? current : next));
  }, []);

  const groups = useMemo(
    () => strip.entries.flatMap((entry) => (entry.kind === "group" ? [entry.group] : [])),
    [strip],
  );
  // A group closed or emptied elsewhere takes the grid back out of it.
  const openGroup = groups.find((group) => group.groupId === openGroupId) ?? null;
  const shownGroupKey = openGroup?.groupId ?? "all";
  const lastGroupKey = useRef(shownGroupKey);
  useEffect(() => {
    if (lastGroupKey.current === shownGroupKey) return;
    lastGroupKey.current = shownGroupKey;
    if (!reduceMotion) {
      arriving.value = 0;
      arriving.value = withTiming(1, { duration: duration.enter });
    }
  }, [arriving, reduceMotion, shownGroupKey]);
  useEffect(() => {
    if (openGroupId !== null && openGroup === null) setOpenGroupId(null);
  }, [openGroup, openGroupId]);

  // What the scope and the screen each keep, joined.
  const shared = useMemo<SharedTabFilter>(
    () => ({ agents: filter.agents, device: filter.computerId, profile: null }),
    [filter],
  );
  const scope = props.matches ?? null;
  const scopeMatches = useTabFilterMatches(hostClient, shared);
  const choice = useTabDeviceChoice(hostClient, props.hereId ?? null, null, shared, scope);
  const matches = useMemo(() => intersect([scope, scopeMatches]), [scope, scopeMatches]);
  const hasAgents = useHostSelector(hostClient, selectHasAgents);
  const narrowed = filter.agents || filter.computerId !== null;
  useEffect(() => {
    if (
      filter.computerId !== null &&
      !choice.devices.some((device) => device.id === filter.computerId)
    ) {
      setFilterNow((current) =>
        current.computerId === null ? current : { ...current, computerId: null },
      );
    }
  }, [choice.devices, filter.computerId]);

  // As many cards across as the usable grid width holds (clear of any physical vertical rail).
  const window = useWindowDimensions();
  const insets = useContentInsets();
  const rtl = I18nManager?.isRTL === true;
  const [viewport, setViewport] = useState<{
    readonly height: number;
    readonly width: number;
  } | null>(null);
  const width = viewport?.width ?? Math.round(window.width);
  const usableWidth = Math.max(0, width - insets.left - insets.right);
  const viewportHeight = viewport?.height ?? 0;
  const columns = gridColumns(usableWidth);
  // Every card's size is fixed by the usable width, so a row's height is known before it is drawn.
  const size = useMemo(() => cardSize(usableWidth, columns), [columns, usableWidth]);
  const measure = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    setViewport((current) =>
      current !== null && current.width === nextWidth && current.height === nextHeight
        ? current
        : { height: nextHeight, width: nextWidth },
    );
  }, []);
  // Change the stamp on the way out so the next visit starts with one read, not two.
  const shown = props.shown ?? true;
  const visit = useRef(0);
  useEffect(() => {
    if (!shown) visit.current++;
  }, [shown]);
  const signInSet = useMemo(() => new Set(signIns.split("\n")), [signIns]);

  const cells = useMemo(
    () => gridCells(strip.entries, matches, openGroup?.groupId ?? null),
    [matches, openGroup, strip],
  );
  const rows = useMemo(() => cardRows(cells, columns), [cells, columns]);

  const organize = useCallback(
    (input: TabOrganizeInput | null, groupId?: string, done?: () => void) => {
      setMoving(null);
      if (input === null) return;
      const work = async () => {
        await workspaceBrowsers(client).organizeTabs(input);
        done?.();
      };
      const tabId = input.tabIds[0];
      if (groupId !== undefined) act("changeGroup", groupId, work);
      else if (tabId !== undefined) act("move", tabId, work);
    },
    [act, client],
  );
  const placeBefore = useCallback(
    (anchorId: TabId) => {
      if (moving === null) return;
      if (moving.kind === "tab") {
        if (moving.tabId !== anchorId) organize(moveBefore(layout, moving.tabId, anchorId));
        return;
      }
      organize(moveGroupBefore(moving.group, anchorId), moving.group.groupId);
    },
    [layout, moving, organize],
  );
  // The tile goes to the grid's foot, or a card to the pins: said, with the way back to where it was.
  const setPinned = useCallback(
    (tabId: TabId, title: string, pinned: boolean) => {
      setSaid(null);
      const { tabs } = client.getSnapshot();
      const tab = tabs.get(tabId);
      const refusal = pinned && tab ? pinRefusal(tabs.layout, tab) : null;
      if (refusal !== null) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
        say(refusal);
        return;
      }
      const was = tabPosition(tabs.layout.items, tabId);
      organize(
        pinned ? pinTabInput(tabId) : unpinTabInput(tabs.layout, tabId, "foot"),
        undefined,
        () =>
          say(`${pinned ? "Pinned" : "Unpinned"} “${title}”`, {
            label: `Undo ${pinned ? "pinning" : "unpinning"} ${title}`,
            run: () =>
              organize({
                group: was.groupId === null ? null : { groupId: was.groupId },
                pinned: was.pinned === true,
                tabIds: [tabId],
                ...(was.beforeTabId === null ? {} : { beforeTabId: was.beforeTabId }),
              }),
          }),
      );
    },
    [client, organize, say],
  );
  const reopen = useScreenAction(
    hostClient,
    tabActionKey("reopenLast", "list"),
    tabActionSpecs.reopenLast,
  );
  const { run: runReopen } = reopen;
  const sayClosed = useCallback(
    (tabId: TabId, title: string) =>
      say(`Closed “${title}”`, {
        label: `Undo closing ${title}`,
        run: () => void runReopen(() => workspaceBrowsers(client).reopenTab(tabId)),
      }),
    [client, runReopen, say],
  );
  const cancelReceipt = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => cancelReceipt.current?.(), [client]);
  const close = useCallback(
    (tabId: TabId, title: string) => {
      cancelReceipt.current?.();
      const { tabs, connection } = client.getSnapshot();
      const tab = tabs.get(tabId);
      const saved = tab?.kind === "page" && tab.profile && !tabs.isLocalProvisional(tabId);
      const local = closeOnPhone(client, tabId);
      if (local) {
        setSaid(null);
        // A Guest leaves no undo entry. A saved profile can use normal Undo once the
        // Host knows about the close, provided it answers while the offer is relevant.
        if (saved && connection === "connected") {
          const deadline = Date.now() + undoMs;
          cancelReceipt.current = onLocalCloseSynced(client, tabId, () => {
            if (Date.now() < deadline) sayClosed(tabId, title);
          });
        }
        void local.catch(() => Alert.alert("Couldn’t finish closing the tab."));
        return;
      }
      act("close", tabId, async () => {
        await closeTabs(client, [tabId]);
        if (tab?.kind !== "page" || tab.profile) sayClosed(tabId, title);
      });
    },
    [act, client, sayClosed],
  );
  useEffect(() => {
    if (said === null) return;
    const timer = setTimeout(() => setSaid(null), undoMs);
    return () => clearTimeout(timer);
  }, [said]);
  useEffect(() => {
    if (!shown) setSaid(null);
  }, [shown]);

  // What holding a tab's card or its pin offers: pinning it, where it goes, which group it is in,
  // and closing it.
  const canPin = useHostSelector(hostClient, selectTabPins);
  const tabActions = useCallback(
    (place: PlaceItem): readonly HoldMenuItem[] => {
      const tab = place.tab;
      const title = tabTitle(tab);
      const pinned = isTabPinned(layout, tab.tabId);
      const moveItem: HoldMenuItem = {
        icon: "arrow.up.left.and.arrow.down.right",
        id: "move",
        label: "Move…",
        onPress: () => {
          setSaid(null);
          setMoving({ kind: "tab", tabId: tab.tabId, title });
        },
      };
      const closeItem: HoldMenuItem = {
        destructive: true,
        icon: "xmark.circle",
        id: "close",
        label: "Close tab",
        onPress: () => close(tab.tabId, title),
      };
      const pinItems: readonly HoldMenuItem[] = tabTakesPin({ tabPinsAvailable: canPin }, tab)
        ? [
            {
              icon: pinned ? "pin.slash" : "pin",
              id: "pin",
              label: pinned ? "Unpin tab" : "Pin tab",
              onPress: () => setPinned(tab.tabId, title, !pinned),
            },
          ]
        : [];
      if (pinned) return [...pinItems, moveItem, closeItem];
      const current = tabGroupOf(layout, tab.tabId);
      const others = groups.filter((group) => group.groupId !== current?.groupId);
      const newGroup: HoldMenuItem = {
        icon: "plus.square.on.square",
        id: "new-group",
        label: "New group…",
        onPress: () => {
          setSaid(null);
          setNaming({ draft: "", focus: true, kind: "new-group", tabId: tab.tabId });
        },
      };
      return [
        ...pinItems,
        moveItem,
        // With no other group to choose, a new one is the only place to put it.
        others.length === 0
          ? newGroup
          : {
              choices: [
                ...others.map((group): HoldMenuItem => ({
                  id: `group:${group.groupId}`,
                  label: group.name,
                  onPress: () =>
                    organize({ group: { groupId: group.groupId }, tabIds: [tab.tabId] }),
                })),
                newGroup,
              ],
              id: "group",
              label: current === null ? "Add to group" : "Move to group",
            },
        ...(current === null
          ? []
          : [
              {
                id: "ungroup",
                label: "Remove from group",
                onPress: () => organize({ group: null, tabIds: [tab.tabId] }),
              },
            ]),
        closeItem,
      ];
    },
    [canPin, close, groups, layout, organize, setPinned],
  );
  // What a group can do, for the menu its card opens when held and the one over its own tabs.
  const groupChoices = useCallback(
    (group: TabGroup) => ({
      close: {
        destructive: true,
        icon: "xmark.circle" as const,
        id: "close",
        label: "Close tabs in group",
        onPress: () => act("closeGroup", group.groupId, () => closeTabGroup(client, group.groupId)),
      },
      colors: TabGroupColorSchema.options.map((hue): NativeMenuOption => ({
        id: `color:${hue}`,
        label: hue[0]!.toUpperCase() + hue.slice(1),
        onPress: () =>
          act("changeGroup", group.groupId, () =>
            client.updateTabGroup({ color: hue, groupId: group.groupId }),
          ),
        selected: group.color === hue,
      })),
      move:
        group.tabIds.length === 0
          ? []
          : [
              {
                icon: "arrow.up.left.and.arrow.down.right" as const,
                id: "move",
                label: "Move group…",
                onPress: () => {
                  setSaid(null);
                  setOpenGroupId(null);
                  setMoving({ group, kind: "group" });
                },
              },
            ],
      rename: {
        icon: "pencil" as const,
        id: "rename",
        label: "Rename",
        onPress: () => {
          setSaid(null);
          setNaming({ draft: group.name, focus: true, group, kind: "rename" });
        },
      },
      ungroup: {
        id: "ungroup",
        label: "Ungroup",
        onPress: () =>
          act("changeGroup", group.groupId, () => client.deleteTabGroup(group.groupId)),
      },
    }),
    [act, client],
  );
  const groupHeld = useCallback(
    (group: TabGroup): readonly HoldMenuItem[] => {
      const choices = groupChoices(group);
      return [
        choices.rename,
        ...choices.move,
        { choices: choices.colors, id: "color", label: "Color" },
        choices.ungroup,
        choices.close,
      ];
    },
    [groupChoices],
  );
  const groupSections = useCallback(
    (group: TabGroup): readonly (readonly NativeMenuOption[])[] => {
      const choices = groupChoices(group);
      return [[choices.rename, ...choices.move], choices.colors, [choices.ungroup, choices.close]];
    },
    [groupChoices],
  );
  const submitName = useCallback(
    (name: string) => {
      const target = naming;
      setNaming(null);
      if (target === null || name.trim() === "") return;
      if (target.kind === "rename")
        act("changeGroup", target.group.groupId, () =>
          client.updateTabGroup({ groupId: target.group.groupId, name: name.trim() }),
        );
      else
        organize({
          group: { color: nextGroupColor(groups), name: name.trim() },
          tabIds: [target.tabId],
        });
    },
    [act, client, groups, naming, organize],
  );
  const openGroupCard = useCallback(
    (group: TabGroup) => {
      // A group being moved goes before this one; anything else steps inside it.
      if (moving?.kind === "group") {
        const first = group.tabIds[0];
        if (first !== undefined) placeBefore(first);
        return;
      }
      setOpenGroupId(group.groupId);
    },
    [moving, placeBefore],
  );

  const { onNewGuestTab, onOpen } = props;
  const reopenLast = useCallback(() => {
    setSaid(null);
    void runReopen(() => workspaceBrowsers(client).reopenTab());
  }, [client, runReopen]);
  const task = props.task ?? null;
  const showAll = useCallback(() => {
    setFilter(everyTab);
    task?.onChange(false);
  }, [setFilter, task]);
  const tapped = useRef<TabId | null>(null);
  const openFromCard = useCallback(
    (tabId: TabId, from?: ZoomOrigin) => {
      tapped.current = tabId;
      onOpen(tabId, { kind: "card", ...(from === undefined ? {} : { from }) });
    },
    [onOpen],
  );
  // Reconcile a new destination regardless of how it was selected. Changing the
  // filter or opening a group by hand must not take us back to the last tab.
  const revealTab = useCallback(
    (tabId: TabId) => {
      if (scope !== null && !scope.has(tabId)) task?.onChange(false);
      if (scopeMatches !== null && !scopeMatches.has(tabId)) setFilterNow(everyTab);
      if (openGroup && !openGroup.tabIds.includes(tabId)) setOpenGroupId(null);
    },
    [openGroup, scope, scopeMatches, task],
  );
  const lastSelection = useRef(props.selectedTabId);
  useLayoutEffect(() => {
    const id = props.selectedTabId;
    if (id === lastSelection.current) return;
    lastSelection.current = id;
    if (id) revealTab(id);
  }, [props.selectedTabId, revealTab]);
  const openFromBar = useCallback(
    (tabId: TabId) => {
      revealTab(tabId);
      onOpen(tabId, { kind: "bar" });
    },
    [onOpen, revealTab],
  );
  const preferredPlaceKeys = task?.only === true ? scope : null;

  // The chrome under the grid: what is said there, and the bar. Its height is the grid's foot.
  const [chromeHeight, setChromeHeight] = useState(touchTarget + space[24]);
  const measureChrome = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height);
    setChromeHeight((current) => (current === next ? current : next));
  }, []);
  const bottomPadding = chromeHeight + space[16];
  const gridPad = useMemo(
    () => physicalPadding(gridEdge + insets.left, gridEdge + insets.right, rtl),
    [insets.left, insets.right, rtl],
  );
  const dockPad = useMemo(
    () => physicalPadding(space[12] + insets.left, space[12] + insets.right, rtl),
    [insets.left, insets.right, rtl],
  );
  const listContentStyle = useMemo(
    () => [styles.content, gridPad, { paddingBottom: bottomPadding }],
    [bottomPadding, gridPad],
  );

  // Every row is one height, so initial anchoring hits its row or the exact bottom of the list
  // without waiting for progressive layout passes.
  const rowHeight = size.row;
  const getItemLayout = useCallback(
    (_data: ArrayLike<GridRow> | null | undefined, index: number) => ({
      index,
      length: rowHeight,
      offset: gridTop + rowHeight * index,
    }),
    [rowHeight],
  );

  // Opened at the tab shown last, or at its foot, where the newest tabs are; held there while
  // the rows and chrome settle, until the person scrolls. A narrowed grid reads from its top.
  const list = useRef<FlatList<GridRow>>(null);
  const touched = useRef(false);
  // Tabs in the dock, pressed again here, goes back to the foot, where the newest tabs are.
  useTabDockScroll(
    "Tabs",
    tabDock && shown ? () => list.current?.scrollToEnd({ animated: true }) : null,
  );
  const selectedRow = props.selectedTabId ? rowOfTab(rows, props.selectedTabId) : -1;
  const pageRows = Math.max(2, Math.ceil((viewportHeight || window.height) / rowHeight) + 1);
  const initialRow = firstGridRow(rows.length, selectedRow, pageRows);
  // Load visible cards first, plus one row either side. Mounted overscan alone must not start reads.
  const firstPreview = (visible?.first ?? initialRow) - 1;
  const lastPreview = (visible?.last ?? initialRow + pageRows - 1) + 1;
  // A tapped card already has the right position. Keep it there for the trip back.
  // A different tab in front (for example after a swipe) needs to be found again.
  const inFront = props.selectedTabId ?? null;
  useLayoutEffect(() => {
    touched.current = inFront !== null && tapped.current === inFront;
    tapped.current = null;
  }, [inFront, columns, usableWidth]);
  useLayoutEffect(() => {
    touched.current = false;
    if (narrowed) {
      list.current?.scrollToOffset({ animated: false, offset: 0 });
    }
  }, [filter.agents, filter.computerId, narrowed, openGroupId]);
  useLayoutEffect(() => {
    if (touched.current || narrowed || rows.length === 0) return;
    if (viewportHeight <= 0) return;
    const totalHeight = gridTop + rows.length * rowHeight + bottomPadding;
    const maxOffset = Math.max(0, totalHeight - viewportHeight);
    if (selectedRow >= 0) {
      const rowTop = gridTop + selectedRow * rowHeight;
      const visibleHeight = Math.max(rowHeight, viewportHeight - chromeHeight);
      const desired = rowTop - Math.max(0, (visibleHeight - rowHeight) / 2);
      list.current?.scrollToOffset({
        animated: false,
        offset: Math.min(maxOffset, Math.max(0, desired)),
      });
      return;
    }
    list.current?.scrollToOffset({ animated: false, offset: maxOffset });
  }, [
    bottomPadding,
    chromeHeight,
    inFront,
    narrowed,
    openGroupId,
    rowHeight,
    rows.length,
    selectedRow,
    viewportHeight,
  ]);

  // A close changes row parents. Animate from the previous grid position, even for a
  // newly mounted cell. A card wrapping from the next line comes up at the row end.
  const previous = useRef({ cells, columns, filter, scope, openGroupId });
  const hole = useMemo(() => {
    const before = previous.current;
    return !shown ||
      reduceMotion ||
      columns !== before.columns ||
      filter !== before.filter ||
      scope !== before.scope ||
      openGroupId !== before.openGroupId
      ? -1
      : removedCell(before.cells, cells);
  }, [cells, columns, filter, openGroupId, reduceMotion, scope, shown]);
  const shift = useSharedValue(0);
  useLayoutEffect(() => {
    previous.current = { cells, columns, filter, scope, openGroupId };
    if (hole < 0) return;
    shift.value = 1;
    shift.value = withTiming(0, { duration: duration.enter });
  }, [cells, columns, filter, hole, openGroupId, scope, shift]);
  const step = (size.width + cardGap) * (rtl ? -1 : 1);
  const across = useAnimatedStyle(() => ({ transform: [{ translateX: step * shift.value }] }));
  const wrap = useAnimatedStyle(() => ({
    opacity: 1 - shift.value,
    transform: [{ translateY: space[16] * shift.value }],
  }));
  const renderItem = useCallback(
    ({ item, index }: { readonly item: GridRow; readonly index: number }) => (
      <View style={styles.cards}>
        {item.cells.map((cell, column) => (
          <Animated.View
            key={cell.key}
            style={
              hole < 0 || index * columns + column < hole
                ? undefined
                : column === columns - 1
                  ? wrap
                  : across
            }
          >
            {cell.kind === "group" ? (
              <GroupCard
                cell={cell}
                hostClient={hostClient}
                menu={groupHeld}
                moving={moving}
                onOpen={openGroupCard}
                selected={
                  props.selectedTabId !== undefined &&
                  props.selectedTabId !== null &&
                  cell.tabIds.includes(props.selectedTabId)
                }
                size={size}
              />
            ) : (
              <KeyedTabCard
                hostClient={hostClient}
                measure={props.selectedCard !== undefined}
                selectedCard={props.selectedTabId === cell.tabId ? props.selectedCard : undefined}
                menu={tabActions}
                moving={moving}
                signInWaiting={signInSet.has(cell.tabId)}
                onClose={close}
                onOpen={moving === null ? openFromCard : placeBefore}
                onOpenAgent={props.onOpenAgent}
                selected={props.selectedTabId === cell.tabId}
                showComputer={spans.showComputer}
                showProfile={spans.showProfile}
                inView={index >= firstPreview && index <= lastPreview}
                size={size}
                tabId={cell.tabId}
              />
            )}
          </Animated.View>
        ))}
      </View>
    ),
    [
      across,
      columns,
      firstPreview,
      hole,
      lastPreview,
      wrap,
      close,
      groupHeld,
      hostClient,
      moving,
      openFromCard,
      openGroupCard,
      placeBefore,
      props.onOpenAgent,
      props.selectedCard,
      props.selectedTabId,
      signInSet,
      size,
      spans.showComputer,
      spans.showProfile,
      tabActions,
    ],
  );

  // The pins stand under an empty grid, so it never says there are no tabs when one is pinned.
  const pinsMatch = strip.pinned.some((tabId) => matches === null || matches.has(tabId));
  const empty =
    rows.length > 0 ? null : narrowed ? (
      <EmptyTabs title={pinsMatch ? "No other tabs match" : "No tabs match"}>
        <SecondaryButton compact label="Show all tabs" onPress={showAll} />
      </EmptyTabs>
    ) : pinsMatch ? (
      <EmptyTabs title="No other tabs open">
        {props.onNewTab === null ? null : (
          <SecondaryButton compact label="New tab" onPress={props.onNewTab} />
        )}
      </EmptyTabs>
    ) : (
      (props.empty ?? null)
    );

  const exitGroup = useCallback(() => setOpenGroupId(null), []);
  const heading = useMemo(
    () =>
      openGroup === null
        ? tabFilterHeading({
            hasAgents,
            devices: choice.devices,
            filter,
            onChange: setFilter,
            task,
            onReset: showAll,
          })
        : {
            label: openGroup.name,
            groupColor: tabGroupTint[openGroup.color],
            onBack: exitGroup,
            action:
              moving === null ? (
                <RowActions
                  busy={false}
                  label={`${openGroup.name} actions`}
                  menu={groupSections(openGroup)}
                />
              ) : null,
          },
    [
      hasAgents,
      choice.devices,
      exitGroup,
      filter,
      groupSections,
      moving,
      openGroup,
      setFilter,
      showAll,
      task,
    ],
  );
  const count = useMemo(
    () => (openGroup ? cells.length : listedTabCount(strip.ordered, matches)),
    [cells.length, matches, openGroup, strip.ordered],
  );
  const title = <TabHeading {...heading} count={count} onHeaderChange={props.onHeaderChange} />;
  const header = props.header ?? null;
  const hasHead = header !== null || !props.onHeaderChange || Boolean(props.topInset);
  const banner =
    moving === null && naming === null && reopen.line === null ? null : (
      <Animated.View entering={enter} exiting={exit} style={[styles.dock, dockPad]}>
        {moving === null ? null : (
          <MoveBar
            moving={moving}
            onCancel={() => setMoving(null)}
            onEnd={
              moving.kind === "tab"
                ? () =>
                    organize(
                      isTabPinned(layout, moving.tabId)
                        ? pinTabInput(moving.tabId)
                        : { group: null, tabIds: [moving.tabId] },
                    )
                : null
            }
          />
        )}
        {naming === null ? null : (
          <NameField
            autoFocus={naming.focus}
            draft={naming.draft}
            key={naming.kind === "rename" ? naming.group.groupId : naming.tabId}
            label={naming.kind === "rename" ? "Group name" : "New group name"}
            onCancel={() => setNaming(null)}
            onChangeDraft={(draft) =>
              setNaming((current) => (current ? { ...current, draft } : null))
            }
            onSubmit={submitName}
          />
        )}
        {reopen.line === null ? null : <ActionLine line={reopen.line} onDismiss={reopen.dismiss} />}
      </Animated.View>
    );
  // The pins, over the bar wherever the grid is scrolled. They give way to a name being typed.
  const movingPins = useMemo(() => {
    if (moving === null) return null;
    const tab = moving.kind === "tab" ? client.getSnapshot().tabs.get(moving.tabId) : undefined;
    const refused = tab === undefined || pinRefusal(layout, tab) !== null || !canPin;
    return (tabId: TabId) =>
      tab?.tabId === tabId ? ("moving" as const) : refused ? ("refused" as const) : null;
  }, [canPin, client, layout, moving]);
  const pinsShown = strip.pinned.length > 0 && naming === null;
  const barPad = useMemo(
    () => physicalPadding(bottomBar.left, bottomBar.right, rtl),
    [bottomBar.left, bottomBar.right, rtl],
  );
  const { onOpenAgent } = props;
  const selectedTabId = props.selectedTabId ?? null;
  const shelf = useMemo(
    () =>
      pinsShown ? (
        <View key="pins" pointerEvents="box-none" style={[styles.pins, bottomBar.column, barPad]}>
          {strip.pinned.map((tabId) => (
            <PinOutcome hostClient={hostClient} key={tabId} tabId={tabId} />
          ))}
          <PinnedShelf
            hostClient={hostClient}
            matches={matches}
            menu={tabActions}
            moving={movingPins}
            onOpen={movingPins === null ? openFromBar : placeBefore}
            onOpenAgent={onOpenAgent}
            pinned={strip.pinned}
            room={bottomBar.width}
            selectedTabId={selectedTabId}
            showProfile={spans.showProfile}
          />
        </View>
      ) : null,
    [
      barPad,
      bottomBar.column,
      bottomBar.width,
      hostClient,
      matches,
      movingPins,
      onOpenAgent,
      openFromBar,
      pinsShown,
      placeBefore,
      selectedTabId,
      spans.showProfile,
      strip.pinned,
      tabActions,
    ],
  );
  const aboveBar = useMemo(
    () =>
      banner === null && shelf === null ? null : (
        <>
          {banner}
          {shelf}
        </>
      ),
    [banner, shelf],
  );
  const toast = useMemo<ToastNotice | null>(
    () =>
      said === null || overlayTyping || moving !== null || naming !== null || reopen.line !== null
        ? null
        : {
            action:
              said.undo === null
                ? null
                : {
                    accessibilityLabel: said.undo.label,
                    label: "Undo",
                    onPress: () => {
                      setSaid(null);
                      said.undo?.run();
                    },
                  },
            key: String(said.id),
            message: said.message,
          },
    [moving, naming, overlayTyping, reopen.line, said],
  );
  const toastBottom =
    bottomBar.bottom +
    bottomBar.height +
    toastGap +
    (pinsShown ? pinPlate(strip.pinned.length, bottomBar.width).height + space[8] : 0);
  return (
    <View onLayout={measureRoot} style={styles.switcher}>
      <View
        accessibilityElementsHidden={overlayTyping}
        importantForAccessibility={overlayTyping ? "no-hide-descendants" : "auto"}
        style={styles.flex}
      >
        {hasHead ? (
          <View
            onLayout={measureHead}
            style={[styles.head, gridPad, { paddingTop: props.topInset ?? 0 }]}
          >
            {title}
            {header}
          </View>
        ) : (
          title
        )}
        <Animated.View style={[styles.flex, arrive]}>
          <PreviewVisit value={shown ? visit.current : null}>
            <FlatList
              contentContainerStyle={listContentStyle}
              data={rows}
              getItemLayout={getItemLayout}
              initialNumToRender={pageRows}
              initialScrollIndex={initialRow}
              keyboardDismissMode="on-drag"
              keyboardShouldPersistTaps="handled"
              keyExtractor={rowKey}
              ListEmptyComponent={empty ?? undefined}
              maxToRenderPerBatch={pageRows}
              onLayout={measure}
              onScrollBeginDrag={() => {
                touched.current = true;
              }}
              onViewableItemsChanged={reportTabs}
              ref={list}
              renderItem={renderItem}
              showsVerticalScrollIndicator={false}
              testID="tabs-grid"
              windowSize={3}
            />
          </PreviewVisit>
          <EdgeFade edge="bottom" height={bottomPadding} />
        </Animated.View>
      </View>
      <FloatingToast
        bottom={toastBottom}
        column={bottomBar.column}
        left={bottomBar.left}
        notice={toast}
        right={bottomBar.right}
        testID="tabs-closed-toast"
      />
      <TabsBar
        aboveBar={aboveBar}
        containerHeight={containerHeight}
        deploymentId={deploymentId}
        headHeight={hasHead ? headHeight : 0}
        hostClient={hostClient}
        onChromeLayout={measureChrome}
        onDone={props.onDone ?? null}
        onNewGuestTab={onNewGuestTab ?? null}
        onNewTab={props.onNewTab}
        onOpen={openFromBar}
        onOverlay={handleOverlay}
        onReopenLast={reopenLast}
        preferredPlaceKeys={preferredPlaceKeys}
        sheet={props.sheet === true}
        shown={shown}
        tabDock={tabDock}
        topInset={props.topInset ?? 0}
      />
    </View>
  );
}

/** Keep each action whole and centered, including when larger text needs another line. */
export function EmptyTabs(props: {
  readonly title: string;
  readonly detail?: string;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <View style={styles.empty}>
      <AppText
        role="bodyMedium"
        maxFontSizeMultiplier={controlFontScaleLimit}
        style={styles.centred}
      >
        {props.title}
      </AppText>
      {props.detail ? (
        <AppText
          balanced
          role="secondary"
          maxFontSizeMultiplier={controlFontScaleLimit}
          style={styles.centred}
          tone="muted"
        >
          {props.detail}
        </AppText>
      ) : null}
      <View style={styles.emptyActions}>{props.children}</View>
    </View>
  );
}

const rowKey = (row: GridRow) => row.key;

/** The room the grid keeps over its first row. */
const gridTop = space[8];

/** The sets that each narrow the list, joined; null while none does. */
function intersect(sets: readonly (ReadonlySet<string> | null)[]): ReadonlySet<string> | null {
  const active = sets.filter((set): set is ReadonlySet<string> => set !== null);
  if (active.length === 0) return null;
  if (active.length === 1) return active[0]!;
  const [first, ...rest] = active;
  return new Set([...first!].filter((key) => rest.every((set) => set.has(key))));
}

/** Only membership matters to the filter. Changes to a title or an agent's activity need no new menu. */
function selectHasAgents(snapshot: HostSnapshot): boolean {
  return placeFilterList(snapshot).some(placeHasAgents);
}

/** A new group takes the first tint no group has yet, as Chrome does. */
function nextGroupColor(groups: readonly TabGroup[]): TabGroupColor {
  const used = new Set(groups.map((group) => group.color));
  return TabGroupColorSchema.options.find((hue) => !used.has(hue)) ?? "grey";
}

/**
 * The tabs a pending sign-in Request names, by tabId. A string, so a streamed
 * token, which leaves it equal, redraws nothing.
 */
function selectSignIns(snapshot: HostSnapshot): string {
  return snapshot.waitingRequests
    .flatMap(({ request: { payload } }) =>
      payload.kind === "browser.sign-in" && payload.tabId !== undefined ? [payload.tabId] : [],
    )
    .sort()
    .join("\n");
}

function MoveBar(props: {
  readonly moving: Moving;
  readonly onCancel: () => void;
  readonly onEnd: (() => void) | null;
}): ReactNode {
  const name = props.moving.kind === "tab" ? props.moving.title : props.moving.group.name;
  return (
    <View accessibilityLiveRegion="polite" style={styles.notice}>
      <AppText role="secondaryMedium">{`Tap a tab to move “${name}” before it`}</AppText>
      <View style={styles.noticeActions}>
        {props.onEnd === null ? null : (
          <SecondaryButton compact label="Move to end" onPress={props.onEnd} />
        )}
        <SecondaryButton compact label="Cancel" onPress={props.onCancel} />
      </View>
    </View>
  );
}

function NameField(props: {
  readonly autoFocus: boolean;
  readonly draft: string;
  readonly label: string;
  readonly onCancel: () => void;
  readonly onChangeDraft: (draft: string) => void;
  readonly onSubmit: (name: string) => void;
}): ReactNode {
  return (
    <View style={styles.notice}>
      <Field
        input={{
          autoFocus: props.autoFocus,
          maxLength: 80,
          onChangeText: props.onChangeDraft,
          onSubmitEditing: () => props.onSubmit(props.draft),
          returnKeyType: "done",
          value: props.draft,
        }}
        label={props.label}
      />
      <View style={styles.noticeActions}>
        <SecondaryButton
          compact
          disabled={props.draft.trim() === ""}
          label="Save"
          onPress={() => props.onSubmit(props.draft)}
        />
        <SecondaryButton compact label="Cancel" onPress={props.onCancel} />
      </View>
    </View>
  );
}

/**
 * A group as one card: a 2×2 of its tabs' marks where a tab's picture would be, the fourth
 * saying how many more there are, with its colour, name and size under it. It opens onto the
 * group's own tabs.
 */
const GroupCard = memo(function GroupCard(props: {
  readonly cell: Extract<GridCell, { kind: "group" }>;
  readonly hostClient: HostClient;
  readonly menu: (group: TabGroup) => readonly HoldMenuItem[];
  readonly moving: Moving | null;
  readonly onOpen: (group: TabGroup) => void;
  /** The tab this phone showed last is one of the group's. */
  readonly selected: boolean;
  readonly size: CardSize;
}): ReactNode {
  const { cell, hostClient, size } = props;
  const { group } = cell;
  const count = cell.tabIds.length;
  const change = useScreenAction(
    hostClient,
    tabActionKey("changeGroup", group.groupId),
    tabActionSpecs.changeGroup,
  );
  const closing = useScreenAction(
    hostClient,
    tabActionKey("closeGroup", group.groupId),
    tabActionSpecs.closeGroup,
  );
  const busy = change.running || closing.running;
  const line = change.line ?? closing.line;
  const movingThis = props.moving?.kind === "group" && props.moving.group.groupId === group.groupId;
  const shown = count > 4 ? cell.tabIds.slice(0, 3) : cell.tabIds.slice(0, 4);
  const more = count - shown.length;
  const tint = tabGroupTint[group.color];
  const { menu } = props;
  const items = useMemo(() => menu(group), [group, menu]);
  // Nothing is offered while a move is being placed or the group's last change is under way.
  const off = props.moving !== null || busy;
  const held = useHeldMenu(items, off);
  const tiles: ReactElement[] = shown.map((tabId) => (
    <GroupMini hostClient={hostClient} key={tabId} tabId={tabId} />
  ));
  if (more > 0)
    tiles.push(
      <View key="more" style={styles.mini}>
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="secondaryMedium" tone="soft">
          {`+${more}`}
        </AppText>
      </View>,
    );
  const press = usePressScale();
  const frame = { height: size.picture, width: size.width };
  const picture = (
    <Animated.View style={[frame, press.style]}>
      <Pressable
        accessibilityActions={held.actions}
        accessibilityHint={
          props.moving?.kind === "group"
            ? "Puts the group being moved before this one"
            : "Shows its tabs"
        }
        accessibilityLabel={`${group.name}, group of ${count} ${count === 1 ? "tab" : "tabs"}`}
        accessibilityRole="button"
        accessibilityState={{ disabled: busy || movingThis, selected: props.selected }}
        disabled={busy || movingThis}
        onAccessibilityAction={held.onAction}
        onLongPress={held.hold}
        onPress={() => props.onOpen(group)}
        onPressIn={press.onPressIn}
        onPressOut={press.onPressOut}
        style={[styles.picture, styles.collage, frame, movingThis && styles.dimmed]}
        testID="group-card"
      >
        <View style={styles.collageRow}>
          {tiles.slice(0, 2)}
          {tiles.length === 1 ? <View style={styles.miniSpacer} /> : null}
        </View>
        <View style={styles.collageRow}>
          {tiles.slice(2, 4)}
          {Array.from({ length: Math.max(0, Math.min(2, 4 - tiles.length)) }, (_, index) => (
            <View key={`space:${index}`} style={styles.miniSpacer} />
          ))}
        </View>
      </Pressable>
      <View pointerEvents="none" style={styles.edge} />
      {props.selected ? <View pointerEvents="none" style={styles.ring} /> : null}
      {line === null ? null : <Outcome line={line} />}
    </Animated.View>
  );
  return (
    <View style={{ width: size.width }}>
      {/* Always the same tree, so a move being placed rebuilds no card's native menu. */}
      <HoldMenu disabled={off} items={items} menuRef={held.menuRef} title={group.name}>
        {picture}
      </HoldMenu>
      <View style={styles.caption}>
        <View style={[styles.groupDot, { backgroundColor: tint }]} />
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.captionTitle}
        >
          {group.name}
        </AppText>
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="muted">
          {String(count)}
        </AppText>
      </View>
    </View>
  );
});

/** One tab in a group's collage: its mark alone, as a folder shows what it holds. */
const GroupMini = memo(function GroupMini(props: {
  readonly hostClient: HostClient;
  readonly tabId: TabId;
}): ReactNode {
  const place = usePlace(props.hostClient, props.tabId);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.mini}
    >
      {place ? <PlaceMark hostClient={props.hostClient} icon={place.icon} size={24} /> : null}
    </View>
  );
});

interface TabCardProps {
  readonly hostClient: HostClient;
  /** The card measures where its picture stands, for the screen to open the tab out of it. */
  readonly measure: boolean;
  readonly selectedCard: RefObject<ReadCard | null> | undefined;
  readonly menu: (place: PlaceItem) => readonly HoldMenuItem[];
  readonly moving: Moving | null;
  /** A sign-in in this tab waits on the person. */
  readonly signInWaiting: boolean;
  readonly onClose: (tabId: TabId, title: string) => void;
  readonly onOpen: (tabId: TabId, from?: ZoomOrigin) => void;
  readonly onOpenAgent: (owner: WorkOwner) => void;
  readonly selected: boolean;
  readonly inView: boolean;
  readonly showComputer: boolean;
  readonly showProfile: boolean;
  readonly size: CardSize;
}

function CardPreview(props: {
  readonly hostClient: HostClient;
  readonly tab: PlaceItem["tab"];
  readonly acting: boolean;
  readonly inView: boolean;
  readonly ref: RefObject<TabPreviewSource | null>;
  readonly fallback: ReactNode;
}): ReactNode {
  const visit = use(PreviewVisit);
  const { picture, onError } = useTabPreviewImage(props.hostClient, props.tab, {
    enabled: props.inView && visit !== null,
    stamp: `${props.tab.updatedAt}|${props.acting ? "acting" : "idle"}|${visit}`,
  });
  useImperativeHandle<typeof picture, typeof picture>(props.ref, () => picture, [picture]);
  return picture ? (
    <TabPicture picture={picture} fallback={props.fallback} onError={onError} />
  ) : (
    props.fallback
  );
}

/** A card reads its own tab, so a title or usage change repaints only it. */
const KeyedTabCard = memo(function KeyedTabCard({
  tabId,
  ...props
}: TabCardProps & { readonly tabId: TabId }): ReactNode {
  const place = usePlace(props.hostClient, tabId);
  // A tab gone between two reads keeps its place in the row, empty, until the row is rebuilt.
  return place ? (
    <TabCard {...props} place={place} />
  ) : (
    <View style={{ width: props.size.width }} />
  );
});

const TabCard = memo(function TabCard(
  props: TabCardProps & { readonly place: PlaceItem },
): ReactNode {
  const { hostClient, place, size } = props;
  const tab = place.tab;
  // Who uses the tab, each working while the Host reports its Run acting in this very tab, and
  // waiting while a question of theirs waits on the person.
  const agents = useRankedPlaceAgents(hostClient, place.key);
  const lead = agents.agents[0];
  const acting = lead?.standing === "acting" || agents.unnamedActing;
  // What the tab waits on the person for, in the plain words a task row would use.
  const asking = props.signInWaiting
    ? "Waiting for you to sign in"
    : lead?.standing === "needs-you"
      ? "Waiting for your answer"
      : null;
  // The same, in the two words a card has room for.
  const standing = props.signInWaiting
    ? "Sign in"
    : lead?.standing === "needs-you"
      ? "Needs you"
      : acting
        ? "Working"
        : null;
  const picture = useRef<TabPreviewSource | null>(null);
  const detail = tabDetail(tab, props);
  const unavailable = tab.state === "unavailable";
  const movingThis =
    props.moving !== null &&
    (props.moving.kind === "tab"
      ? props.moving.tabId === tab.tabId
      : props.moving.group.tabIds.includes(tab.tabId));
  const title = tabTitle(tab);
  const closing = useScreenAction(
    hostClient,
    tabActionKey("close", tab.tabId),
    tabActionSpecs.close,
  );
  const moved = useScreenAction(hostClient, tabActionKey("move", tab.tabId), tabActionSpecs.move);
  const reopened = useScreenAction(
    hostClient,
    tabActionKey("reopen", tab.tabId),
    tabActionSpecs.reopen,
  );
  const busy = closing.running || moved.running;
  // An action on this tab answers under its picture, where its title was.
  const line = closing.line ?? moved.line ?? reopened.line;
  const marks = agents.agents.slice(0, shownMarks);
  const site = tab.kind === "page" ? tabSiteLabel(tab.url ?? null) : null;
  // Where the picture stands in the window, so the screen that opens the tab can open it out of
  // its card. Never while a move is being placed, when a press places rather than opens.
  const face = useRef<HostInstance>(null);
  const placing = props.moving !== null;
  // A covered native screen may be detached. In that case only the card actually
  // pressed, still the same size, can use the position measured on the way in.
  const lastPosition = useRef<{ x: number; y: number; width: number; height: number } | null>(null);
  const readCard = useCallback((): ZoomOrigin | null => {
    const view = face.current;
    if (!view || placing) return null;
    view.measureInWindow((x, y, width, height) => {
      if (width > 0 && height > 0 && (x !== 0 || y !== 0))
        lastPosition.current = { x, y, width, height };
    });
    const rect = lastPosition.current;
    if (!rect || Math.abs(rect.width - size.width) > 1 || Math.abs(rect.height - size.picture) > 1)
      return null;
    return { ...rect, picture: picture.current, tabId: tab.tabId, page: tab.kind === "page" };
  }, [placing, size, tab.kind, tab.tabId]);
  useImperativeHandle(props.selectedCard, () => readCard, [readCard]);
  const open = () => props.onOpen(tab.tabId, props.measure ? (readCard() ?? undefined) : undefined);
  const press = usePressScale();
  // A tab being closed starts to go at once, before the Home answers; one that could not close
  // comes back.
  const leaving = useSharedValue(0);
  const going = closing.running;
  useEffect(() => {
    leaving.value = withTiming(going ? 1 : 0, { duration: duration.exit });
  }, [going, leaving]);
  // Pressed and leaving in one transform: two styles' transforms on one view do not combine.
  const { pressed } = press;
  const motion = useAnimatedStyle(() => ({
    opacity: 1 - 0.8 * leaving.value,
    transform: [{ scale: (1 - (1 - pressedScale) * pressed.value) * (1 - 0.06 * leaving.value) }],
  }));
  const { menu, onOpenAgent } = props;
  // The chip over the picture opens whoever leads the tab; with several in it, each is in the
  // menu holding the card opens, so none is out of reach.
  const items = useMemo(
    (): readonly HoldMenuItem[] => [
      ...(agents.agents.length < 2
        ? []
        : agents.agents.map((agent): HoldMenuItem => ({
            icon: "bubble.left",
            id: `agent:${agent.key}`,
            label: `Open ${agent.title}`,
            onPress: () => onOpenAgent(agent.owner),
          }))),
      ...menu(place),
    ],
    [agents.agents, menu, onOpenAgent, place],
  );
  // Nothing is offered while a move is being placed or the tab's last change is under way.
  const off = props.moving !== null || busy;
  const held = useHeldMenu(items, off);
  const frame = { height: size.picture, width: size.width };
  const guest = tab.kind === "page" && !tab.profile && !unavailable;
  const fallback = guest ? (
    <View style={styles.fallback}>
      <Symbol name="lock" size={24} tint={color.muted} weight="medium" />
      <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="muted">
        Guest tab
      </AppText>
    </View>
  ) : (
    <View style={styles.fallback}>
      <View style={styles.fallbackTile}>
        <PlaceMark hostClient={hostClient} icon={place.icon} size={32} />
      </View>
      {unavailable ? (
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={3}
          role="caption"
          style={styles.fallbackWords}
          tone="muted"
        >
          {tab.unavailableReason ?? "Unavailable"}
        </AppText>
      ) : site !== null ? (
        <HostLine
          host={site}
          maxFontSizeMultiplier={controlFontScaleLimit}
          oneLine
          role="caption"
          tone="muted"
        />
      ) : (
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={2}
          role="caption"
          style={styles.fallbackWords}
          tone="muted"
        >
          {detail[0] ?? ""}
        </AppText>
      )}
    </View>
  );
  const card = (
    <View collapsable={false} ref={face} style={frame}>
      <Animated.View style={[frame, motion]}>
        <Pressable
          accessibilityActions={held.actions}
          accessibilityHint={
            props.moving === null
              ? `Opens this ${tabKindNoun[tab.kind].toLowerCase()}`
              : "Puts the tab being moved before this one"
          }
          accessibilityLabel={[title, ...detail, asking?.toLocaleLowerCase() ?? null]
            .filter((part) => part !== null)
            .join(", ")}
          accessibilityRole="button"
          accessibilityState={{ disabled: movingThis, selected: props.selected }}
          disabled={movingThis}
          onAccessibilityAction={held.onAction}
          onLongPress={held.hold}
          onPress={open}
          onPressIn={press.onPressIn}
          onPressOut={press.onPressOut}
          style={[styles.picture, frame]}
          testID={`tab:${tab.kind}:${tab.state}`}
        >
          <View style={[styles.fill, (unavailable || movingThis) && styles.dimmed]}>
            <CardPreview
              ref={picture}
              hostClient={hostClient}
              tab={tab}
              acting={acting}
              inView={props.inView}
              fallback={fallback}
            />
          </View>
        </Pressable>
        {/* The card's own edge, lit from above, over whatever page it shows. */}
        <View pointerEvents="none" style={styles.edge} />
        {/* The tab this phone showed last: the one ring a card ever wears. */}
        {props.selected ? <View pointerEvents="none" style={styles.ring} /> : null}
        {props.moving !== null ? null : (
          <Pressable
            accessibilityLabel={`Close ${title}`}
            accessibilityRole="button"
            accessibilityState={{ disabled: busy }}
            disabled={busy}
            onLongPress={held.hold}
            onPress={() => props.onClose(tab.tabId, title)}
            style={({ pressed }) => [styles.closeTarget, pressed && styles.pressed]}
          >
            <View style={styles.close}>
              <Symbol name="xmark" size={11} tint={color.text} weight="bold" />
            </View>
          </Pressable>
        )}
        {/* An action on this tab answers over its picture's foot, in place of who is in it. */}
        {line !== null ? (
          <Outcome line={line} />
        ) : marks.length === 0 && standing === null ? null : (
          // Beside the picture's press, so an agent is a target of its own; with no agent to
          // open, a touch on the words is the picture's.
          <View pointerEvents={lead === undefined ? "none" : "box-none"} style={styles.foot}>
            {lead === undefined ? (
              <View
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                style={styles.standing}
              >
                <StandingWords acting={acting && !props.signInWaiting} dot words={standing} />
              </View>
            ) : (
              <Pressable
                accessibilityHint={lead.kind === "task" ? "Opens its task" : "Opens this agent"}
                accessibilityLabel={`${lead.title}, ${standingWords(lead.standing)}`}
                accessibilityRole="button"
                hitSlop={space[8]}
                onLongPress={held.hold}
                onPress={() => onOpenAgent(lead.owner)}
                style={({ pressed }) => [styles.standing, pressed && styles.pressed]}
              >
                <AgentMarks agents={marks} size={16} />
                <StandingWords acting={standing === "Working"} dot={false} words={standing} />
              </Pressable>
            )}
          </View>
        )}
      </Animated.View>
    </View>
  );
  return (
    <View style={{ width: size.width }}>
      {/* Always the same tree, so a move being placed rebuilds no card's native menu. */}
      <HoldMenu disabled={off} items={items} menuRef={held.menuRef} title={title}>
        {card}
      </HoldMenu>
      <View style={styles.caption}>
        {/* The title opens the tab as its picture does; the picture is what a reader is told. */}
        <Pressable
          accessibilityElementsHidden
          accessible={false}
          disabled={movingThis}
          importantForAccessibility="no-hide-descendants"
          onLongPress={held.hold}
          onPress={open}
          style={styles.captionPress}
        >
          <PlaceMark hostClient={hostClient} icon={place.icon} size={16} />
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={styles.captionTitle}
            tone={unavailable ? "muted" : "default"}
          >
            {title}
          </AppText>
        </Pressable>
      </View>
    </View>
  );
});

/**
 * How an action on a card went, over its picture's foot: it wraps whole, as every outcome does,
 * where the picture has the room a one-line caption does not.
 */
function Outcome(props: { readonly line: ActionLineValue }): ReactNode {
  return (
    <View style={styles.outcome}>
      <ActionLine line={props.line} />
    </View>
  );
}

/** What an agent is doing in a tab, in the two words a card has room for; nothing while it only holds it. */
function StandingWords(props: {
  readonly acting: boolean;
  /** Leads the words with their colour as a dot, where no agent's mark does. */
  readonly dot: boolean;
  readonly words: string | null;
}): ReactNode {
  if (props.words === null) return null;
  return (
    <>
      {!props.dot ? null : props.acting ? (
        <ActingDot grouped />
      ) : (
        <View style={styles.waitingDot} />
      )}
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={2}
        role="caption"
        style={[styles.standingText, props.acting ? styles.workingText : styles.waitingText]}
      >
        {props.words}
      </AppText>
    </>
  );
}

/**
 * A group's ⋯ over its own tabs: its glyph alone is drawn, and the whole target around it is the
 * control a finger and a screen reader reach, not the glyph's own size.
 */
export function RowActions(props: {
  readonly busy: boolean;
  readonly label: string;
  readonly menu: readonly (readonly NativeMenuOption[])[];
}): ReactNode {
  return (
    <NativeMenu
      accessibilityLabel={props.label}
      disabledReason={props.busy ? "Wait for the last change to finish." : null}
      options={props.menu}
      style={styles.menu}
      triggerStyle={styles.menu}
    >
      <Symbol name="ellipsis" size={15} tint={color.muted} />
    </NativeMenu>
  );
}

/** Agents' marks a card has room for; the rest are in the tab's own sheet. */
const shownMarks = 3;
/** The ring on the tab this phone showed last. */
const ringWidth = 2.5;
const styles = StyleSheet.create({
  // The one line under a picture, centred on it as a phone's browser has it.
  caption: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[6],
    height: captionHeight,
    justifyContent: "center",
    paddingHorizontal: space[4],
  },
  captionPress: {
    alignItems: "center",
    alignSelf: "stretch",
    flexDirection: "row",
    flexShrink: 1,
    gap: space[6],
    justifyContent: "center",
    minWidth: 0,
  },
  captionTitle: { flexShrink: 1, fontWeight: "500" },
  cards: { flexDirection: "row", gap: cardGap, paddingBottom: cardGap },
  // Close, on the picture's corner: small on a scrim that reads over any page.
  closeTarget: {
    alignItems: "center",
    justifyContent: "center",
    position: "absolute",
    end: 0,
    top: 0,
    height: 48,
    width: 48,
  },
  close: {
    alignItems: "center",
    backgroundColor: color.scrimBadge,
    borderColor: color.lineStrong,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    height: 26,
    justifyContent: "center",
    width: 26,
  },
  collage: { flexDirection: "column", gap: space[8], padding: space[10] },
  collageRow: { flex: 1, flexDirection: "row", gap: space[8], minHeight: 0 },
  content: { paddingTop: gridTop },
  dimmed: { opacity: 0.45 },
  dock: { gap: space[8], paddingTop: space[8] },
  centred: { textAlign: "center" },
  empty: {
    alignItems: "center",
    gap: space[8],
    paddingHorizontal: space[16],
    paddingVertical: space[48],
  },
  emptyActions: {
    alignSelf: "stretch",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space[8],
    justifyContent: "center",
    paddingTop: space[4],
  },
  fallback: {
    alignItems: "center",
    flex: 1,
    gap: space[10],
    justifyContent: "center",
    padding: space[12],
  },
  fallbackTile: {
    ...material.raised,
    alignItems: "center",
    borderRadius: radius.lg,
    height: 56,
    justifyContent: "center",
    width: 56,
  },
  fallbackWords: { textAlign: "center" },
  fill: { flex: 1 },
  flex: { flex: 1, minWidth: 0 },
  // What stands over a picture's foot: who is in the tab, and what they are doing there.
  foot: {
    bottom: space[8],
    flexDirection: "row",
    left: space[8],
    position: "absolute",
    right: space[8],
  },
  groupDot: { borderRadius: 5, height: 10, width: 10 },
  head: { gap: space[8] },
  menu: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: touchTarget,
    minWidth: touchTarget,
  },
  mini: {
    ...material.raised,
    alignItems: "center",
    borderRadius: radius.md,
    flex: 1,
    justifyContent: "center",
    minHeight: 0,
    minWidth: 0,
    overflow: "hidden",
  },
  miniSpacer: { flex: 1, minHeight: 0, minWidth: 0 },
  notice: {
    backgroundColor: color.surfaceRaised,
    borderColor: color.lineStrong,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: space[8],
    padding: space[12],
  },
  noticeActions: { flexDirection: "row", gap: space[8] },
  // A tab's picture, or what stands for one: the whole card but its caption. Its edge is drawn
  // over it (`edge`), since a picture would cover a rim of its own.
  picture: { backgroundColor: plateFill, borderRadius: radius.lg, overflow: "hidden" },
  pins: { alignItems: "flex-end", gap: space[6], paddingTop: space[8] },
  outcome: {
    backgroundColor: color.scrimBadge,
    borderColor: color.lineStrong,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    bottom: space[8],
    left: space[8],
    paddingHorizontal: space[8],
    paddingVertical: space[6],
    position: "absolute",
    right: space[8],
  },
  pressed: { opacity: 0.72 },
  // Keep a fine rim legible over both light and dark page captures.
  edge: {
    ...StyleSheet.absoluteFill,
    borderColor: color.lineStrong,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ring: {
    ...StyleSheet.absoluteFill,
    borderColor: color.ember,
    borderRadius: radius.lg,
    borderWidth: ringWidth,
  },
  // Who is in the tab and what they are doing, on a scrim that reads over any page.
  standing: {
    alignItems: "center",
    backgroundColor: color.scrimBadge,
    borderColor: color.lineStrong,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    flexShrink: 1,
    gap: space[6],
    minHeight: 28,
    paddingHorizontal: space[6],
  },
  standingText: {
    flexShrink: 1,
    textAlign: "center",
    fontSize: 12,
    fontWeight: "500",
    lineHeight: 16,
  },
  switcher: { flex: 1 },
  waitingDot: { backgroundColor: color.amber, borderRadius: radius.full, height: 7, width: 7 },
  waitingText: { color: color.amber, paddingRight: space[4] },
  workingText: { color: color.green, paddingRight: space[4] },
});
