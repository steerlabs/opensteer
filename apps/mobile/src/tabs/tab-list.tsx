import { useDockFocus } from "../shell/use-dock-focus.js";
import { useWorkspaceItems } from "../voice/workspace-items.js";
import {
  matchSearch,
  placeFilterList,
  placeHasAgents,
  placeSearchFields,
  searchQuery,
  tabGroupOf,
  type HostClient,
  type HostSnapshot,
  type PlaceItem,
  type TabFilter as SharedTabFilter,
  type TabStripEntry,
} from "@opensteer/client/host";
import {
  useHostSelector,
  usePlace,
  usePlaceList,
  useTabDeviceChoice,
  useTabFilterMatches,
  useTabLayout,
  useTabPreview,
  useTabStrip,
  useVoiceOn,
} from "@opensteer/client/react";
import {
  TabGroupColorSchema,
  type TabGroup,
  type TabGroupColor,
  type TabGroupId,
  type TabId,
  type WorkOwner,
} from "@opensteer/core";
import type { TabOrganizeInput } from "@opensteer/protocol";
import type { MenuComponentRef } from "@expo/ui/community/menu";
import * as Haptics from "expo-haptics";
import {
  memo,
  useCallback,
  useEffect,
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
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  useWindowDimensions,
  View,
  type AccessibilityActionEvent,
  type HostInstance,
  type LayoutChangeEvent,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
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
  type,
} from "../theme.js";
import { NativeMenu, type NativeMenuOption } from "../thread/composer-menu.js";
import { PlaceMark } from "../thread/shelf/place-mark.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { HostLine } from "../ui/address-text.js";
import { screenAction, useScreenAction } from "../ui/client-feedback.js";
import { GlassSurface } from "../ui/glass.js";
import { useKeyboardVisible } from "../ui/keyboard.js";
import { pressedScale, usePressScale } from "../ui/press-scale.js";
import { bottomBarHeight, bottomBarRim, useBottomBar } from "../shell/bottom-bar.js";
import { bottomBarGlyph } from "../shell/bottom-bar-glyph.js";
import { useTabDockReserve, useTabDockScroll, useTabDockYield } from "../shell/tab-dock-room.js";
import type { ZoomOrigin } from "../shell/tab-zoom.js";
import { appear, duration, enter, exit } from "../ui/motion.js";
import { AppText, Field, SecondaryButton } from "../ui/primitives.js";
import { ClearSearch } from "../ui/search-field.js";
import { Symbol } from "../ui/symbol.js";
import { HoldMenu, holdMenuChoices, runHoldMenuChoice, type HoldMenuItem } from "./hold-menu.js";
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
  gridCells,
  gridColumns,
  gridEdge,
  rowOfTab,
  type CardSize,
  type GridCell,
  type GridRow,
} from "./tab-grid.js";
import { moveBefore, moveGroupBefore, tabDetail, tabKindNoun, tabTitle } from "./tab-entries.js";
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
  | { readonly kind: "rename"; readonly group: TabGroup }
  | { readonly kind: "new-group"; readonly tabId: TabId };

/** What the scope narrows to: every tab or only those agents use, on every computer or one. */
interface ScopeFilter {
  readonly agents: boolean;
  readonly computerId: string | null;
}
const everyTab: ScopeFilter = { agents: false, computerId: null };

/** A tab just closed, which Undo brings back. */
interface Closed {
  readonly tabId: TabId;
  readonly title: string;
}
/** How long Undo stays offered after a close. */
const undoMs = 5_000;

/** The tabs of the conversation a tab was opened from, as the scope's first choice. */
export interface TaskScope {
  /** Whether the list shows only that conversation's tabs now. */
  readonly only: boolean;
  readonly onChange: (only: boolean) => void;
}

export interface TabListProps {
  readonly hostClient: HostClient;
  /** The tabs the screen lists (a task's, say); the scope and search narrow within them. Null keeps all. */
  readonly matches?: ReadonlySet<string> | null;
  /**
   * The grid is on screen: a card shows its tab's picture, asked of the Home only while it is,
   * and again each time the grid is come back to.
   */
  readonly shown?: boolean;
  /** The grid's own title over its scope; null where the screen's bar has one. */
  readonly title?: string | null;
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
  /** Opens the tab; `from` is where its card's picture stands, for a screen that opens it out of there. */
  readonly onOpen: (tabId: TabId, from?: ZoomOrigin) => void;
  /** A task's conversation or a connected agent's view, from its mark on a card. */
  readonly onOpenAgent: (owner: WorkOwner) => void;
  /** The new-tab page, from `+`; null where nothing can be opened. */
  readonly onNewTab: (() => void) | null;
  /** The new-tab page browsing as Guest, from holding `+`; null where no browser can. */
  readonly onNewGuestTab?: (() => void) | null;
  /**
   * Done, once any search is cleared, where the grid was opened over something to return to;
   * absent on the Tabs root, which has nothing to be done with.
   */
  readonly onDone?: (() => void) | undefined;
  /** The Tabs root: its bar shares its row with the tab dock, and the dock's Tabs returns to the foot. */
  readonly tabDock?: boolean;
  /** A card opens its tab out of itself: it says where its picture stands as it is pressed. */
  readonly openFromCard?: boolean;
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
    ({ viewableItems }: { viewableItems: readonly { item: GridRow }[] }) => {
      lastViewable.current = viewableItems;
      if (onCallRef.current) publishTabs(viewableItems);
    },
    [publishTabs],
  );
  const { hostClient } = props;
  const client = hostClient;
  const strip = useTabStrip(hostClient);
  const layout = useTabLayout(hostClient);
  const spans = useTabListSpans(hostClient);
  const signIns = useHostSelector(hostClient, selectSignIns);
  const bottomBar = useBottomBar();
  const tabDock = props.tabDock === true;
  const reserve = useTabDockReserve(tabDock);
  // While Search tabs is in use the dock steps aside and the field takes the row.
  const dockActive = tabDock && props.shown !== false;
  const search = useDockFocus(dockActive);
  useTabDockYield(dockActive && search.focused);
  const keyboardVisible = useKeyboardVisible();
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
  const [query, setQuery] = useState("");
  const [closed, setClosed] = useState<Closed | null>(null);
  const [plusMenu, setPlusMenu] = useState(false);

  const groups = useMemo(
    () => strip.entries.flatMap((entry) => (entry.kind === "group" ? [entry.group] : [])),
    [strip],
  );
  // The groups a tab's menu offers, by id and name: the same list while tabs open, close and
  // move, so a card's menu, and the card, are built again only when a group itself changes.
  const groupNames = JSON.stringify(groups.map(({ groupId, name }) => [groupId, name]));
  const menuGroups = useMemo(
    () => JSON.parse(groupNames) as readonly (readonly [TabGroupId, string])[],
    [groupNames],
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

  // What the scope, the search and the screen each keep, joined.
  const shared = useMemo<SharedTabFilter>(
    () => ({ agents: filter.agents, device: filter.computerId, profile: null }),
    [filter],
  );
  const scope = props.matches ?? null;
  const scopeMatches = useTabFilterMatches(hostClient, shared);
  const choice = useTabDeviceChoice(hostClient, props.hereId ?? null, null, shared, scope);
  const searchMatches = useSearchMatches(hostClient, query, strip.entries);
  const matches = useMemo(
    () => intersect([scope, scopeMatches, searchMatches]),
    [scope, scopeMatches, searchMatches],
  );
  const agentTabs = useAgentTabCount(hostClient, strip.ordered, scope);
  const narrowed = filter.agents || filter.computerId !== null || searchMatches !== null;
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

  // As many cards across as the grid's own width holds: the window's, until it is measured.
  const window = useWindowDimensions();
  const [viewport, setViewport] = useState<{
    readonly height: number;
    readonly width: number;
  } | null>(null);
  const width = viewport?.width ?? Math.round(window.width);
  const viewportHeight = viewport?.height ?? 0;
  const columns = gridColumns(width);
  // Every card's size is fixed by the grid's width, so a row's height is known before it is drawn.
  const size = useMemo(() => cardSize(width, columns), [columns, width]);
  const measure = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    setViewport((current) =>
      current !== null && current.width === nextWidth && current.height === nextHeight
        ? current
        : { height: nextHeight, width: nextWidth },
    );
  }, []);
  // Each return to the grid asks the Home once more whether a picture is still the newest.
  const shown = props.shown ?? true;
  const [visit, setVisit] = useState(0);
  useEffect(() => {
    if (shown) setVisit((count) => count + 1);
  }, [shown]);
  const signInSet = useMemo(() => new Set(signIns.split("\n")), [signIns]);

  const cells = useMemo(
    () => gridCells(strip.entries, matches, openGroup?.groupId ?? null),
    [matches, openGroup, strip],
  );
  const rows = useMemo(() => cardRows(cells, columns), [cells, columns]);

  const organize = useCallback(
    (input: TabOrganizeInput | null, groupId?: string) => {
      setMoving(null);
      if (input === null) return;
      const work = () => client.organizeTabs(input);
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
        setClosed(null);
        // A Guest leaves no undo entry. A saved profile can use normal Undo once the
        // Host knows about the close, provided it answers while the offer is relevant.
        if (saved && connection === "connected") {
          const deadline = Date.now() + undoMs;
          cancelReceipt.current = onLocalCloseSynced(client, tabId, () => {
            if (Date.now() < deadline) setClosed({ tabId, title });
          });
        }
        void local.catch(() => Alert.alert("Couldn’t finish closing the tab."));
        return;
      }
      act("close", tabId, async () => {
        await closeTabs(client, [tabId]);
        if (tab?.kind !== "page" || tab.profile) setClosed({ tabId, title });
      });
    },
    [act, client],
  );
  const reopen = useScreenAction(
    hostClient,
    tabActionKey("reopenLast", "list"),
    tabActionSpecs.reopenLast,
  );
  const undo = useCallback(() => {
    if (closed === null) return;
    const target = closed;
    setClosed(null);
    void reopen.run(() => client.reopenTab(target.tabId));
  }, [client, closed, reopen]);
  useEffect(() => {
    if (closed === null) return;
    const timer = setTimeout(() => setClosed(null), undoMs);
    return () => clearTimeout(timer);
  }, [closed]);

  // What holding a tab's card offers: where it goes, which group it is in, and closing it.
  const tabActions = useCallback(
    (place: PlaceItem, current: TabGroupId | null): readonly HoldMenuItem[] => {
      const tab = place.tab;
      const others = menuGroups.filter(([groupId]) => groupId !== current);
      const newGroup: HoldMenuItem = {
        icon: "plus.square.on.square",
        id: "new-group",
        label: "New group…",
        onPress: () => setNaming({ kind: "new-group", tabId: tab.tabId }),
      };
      return [
        {
          icon: "arrow.up.left.and.arrow.down.right",
          id: "move",
          label: "Move…",
          onPress: () => setMoving({ kind: "tab", tabId: tab.tabId, title: tabTitle(tab) }),
        },
        // With no other group to choose, a new one is the only place to put it.
        others.length === 0
          ? newGroup
          : {
              choices: [
                ...others.map(([groupId, name]): HoldMenuItem => ({
                  id: `group:${groupId}`,
                  label: name,
                  onPress: () => organize({ group: { groupId }, tabIds: [tab.tabId] }),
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
        {
          destructive: true,
          icon: "xmark.circle",
          id: "close",
          label: "Close tab",
          onPress: () => close(tab.tabId, tabTitle(tab)),
        },
      ];
    },
    [close, menuGroups, organize],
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
                  setOpenGroupId(null);
                  setMoving({ group, kind: "group" });
                },
              },
            ],
      rename: {
        icon: "pencil" as const,
        id: "rename",
        label: "Rename",
        onPress: () => setNaming({ group, kind: "rename" }),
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
    setPlusMenu(false);
    setClosed(null);
    void reopen.run(() => client.reopenTab());
  }, [client, reopen]);
  const newGuestTab = useMemo(
    () =>
      onNewGuestTab === null || onNewGuestTab === undefined
        ? null
        : () => {
            setPlusMenu(false);
            onNewGuestTab();
          },
    [onNewGuestTab],
  );
  const { onDone } = props;
  const done = useMemo(
    () =>
      onDone === undefined
        ? null
        : () => {
            if (query !== "") {
              setQuery("");
              Keyboard.dismiss();
              return;
            }
            onDone();
          },
    [onDone, query],
  );
  const task = props.task ?? null;
  const showAll = useCallback(() => {
    setFilterNow(everyTab);
    setQuery("");
    task?.onChange(false);
  }, [task]);

  // The chrome under the grid: what is said there, and the bar. Its height is the grid's foot.
  const [chromeHeight, setChromeHeight] = useState(touchTarget + space[24]);
  const measureChrome = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height);
    setChromeHeight((current) => (current === next ? current : next));
  }, []);
  const bottomPadding = chromeHeight + space[16];
  const listContentStyle = useMemo(
    () => [styles.content, { paddingBottom: bottomPadding }],
    [bottomPadding],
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
    dockActive
      ? () => {
          // The person's own way to the foot: the grid stays there, not at the ringed tab.
          touched.current = true;
          list.current?.scrollToEnd({ animated: true });
        }
      : null,
  );
  const heldByPerson = useCallback(() => {
    touched.current = true;
  }, []);
  const selectedRow = props.selectedTabId ? rowOfTab(rows, props.selectedTabId) : -1;
  // Another tab came in front, under this grid or over it: the grid finds it again, wherever
  // the person had scrolled to before.
  const inFront = props.selectedTabId ?? null;
  useEffect(() => {
    touched.current = false;
  }, [inFront]);
  useEffect(() => {
    touched.current = false;
    if (narrowed) {
      list.current?.scrollToOffset({ animated: false, offset: 0 });
    }
  }, [filter.agents, filter.computerId, narrowed, openGroupId, query]);
  useEffect(() => {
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

  const renderItem = useCallback(
    ({ item }: { readonly item: GridRow }) => (
      <View style={styles.cards}>
        {item.cells.map((cell) =>
          cell.kind === "group" ? (
            <GroupCard
              cell={cell}
              hostClient={hostClient}
              key={cell.key}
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
              key={cell.key}
              groupId={cell.groupId}
              measure={props.openFromCard === true}
              menu={tabActions}
              moving={moving}
              signInWaiting={signInSet.has(cell.tabId)}
              onClose={close}
              onOpen={moving === null ? onOpen : placeBefore}
              onOpenAgent={props.onOpenAgent}
              selected={props.selectedTabId === cell.tabId}
              showComputer={spans.showComputer}
              showProfile={spans.showProfile}
              shown={shown}
              size={size}
              tabId={cell.tabId}
              visit={visit}
            />
          ),
        )}
      </View>
    ),
    [
      close,
      groupHeld,
      hostClient,
      moving,
      onOpen,
      openGroupCard,
      placeBefore,
      props.onOpenAgent,
      props.openFromCard,
      props.selectedTabId,
      shown,
      signInSet,
      size,
      spans.showComputer,
      spans.showProfile,
      tabActions,
      visit,
    ],
  );

  const empty =
    rows.length > 0 ? null : narrowed ? (
      <View style={styles.empty}>
        <AppText role="bodyMedium">No tabs match</AppText>
        <SecondaryButton compact label="Show all tabs" onPress={showAll} />
      </View>
    ) : (
      (props.empty ?? null)
    );

  const titled = props.title !== undefined && props.title !== null;
  // The scope is there only while there is something to narrow by.
  const scoped = task !== null || agentTabs > 0 || filter.agents || choice.devices.length > 1;
  const header = props.header ?? null;
  return (
    <KeyboardAvoidingView
      automaticOffset
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      style={styles.switcher}
    >
      <View style={styles.flex}>
        {header === null && !titled && !scoped && openGroup === null && !props.topInset ? null : (
          <View
            style={[styles.head, props.topInset ? { paddingTop: space[8] + props.topInset } : null]}
          >
            {header}
            {titled ? (
              <View accessibilityRole="header" style={styles.titleLine}>
                <AppText numberOfLines={1} role="title">
                  {props.title}
                </AppText>
              </View>
            ) : null}
            {openGroup !== null ? (
              <Animated.View entering={appear} style={styles.titleLine}>
                <Pressable
                  accessibilityHint="Shows every tab"
                  accessibilityLabel="Tabs"
                  accessibilityRole="button"
                  hitSlop={space[6]}
                  onPress={() => setOpenGroupId(null)}
                  style={({ pressed }) => [styles.backPill, pressed && styles.pressed]}
                >
                  <Symbol name="chevron.left" size={13} tint={color.textSoft} weight="semibold" />
                  <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="soft">
                    Tabs
                  </AppText>
                </Pressable>
                <View
                  style={[styles.groupDot, { backgroundColor: tabGroupTint[openGroup.color] }]}
                />
                <View accessibilityRole="header" style={styles.flex}>
                  <AppText numberOfLines={1} role="secondaryMedium">
                    {openGroup.name}
                  </AppText>
                </View>
                <AppText role="caption" tone="muted">
                  {tabCountWords(openGroup.tabIds.length)}
                </AppText>
                {moving === null ? (
                  <RowActions
                    busy={false}
                    label={`${openGroup.name} actions`}
                    menu={groupSections(openGroup)}
                  />
                ) : null}
              </Animated.View>
            ) : scoped ? (
              <ScopeBar
                agentTabs={agentTabs}
                devices={choice.devices}
                filter={filter}
                onChange={setFilter}
                task={task}
              />
            ) : null}
          </View>
        )}
        <Animated.View style={[styles.flex, arrive]}>
          <FlatList
            contentContainerStyle={listContentStyle}
            data={rows}
            initialNumToRender={6}
            maxToRenderPerBatch={6}
            onViewableItemsChanged={reportTabs}
            getItemLayout={getItemLayout}
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            keyExtractor={rowKey}
            ListEmptyComponent={empty ?? undefined}
            onLayout={measure}
            // A drag, or a screen reader's scroll, is the person's: the grid stays where they go.
            onMomentumScrollBegin={heldByPerson}
            onScrollBeginDrag={heldByPerson}
            ref={list}
            renderItem={renderItem}
            showsVerticalScrollIndicator={false}
            windowSize={5}
          />
        </Animated.View>
        <View onLayout={measureChrome} pointerEvents="box-none" style={styles.chrome}>
          {closed === null ? null : (
            <Animated.View entering={enter} exiting={exit}>
              <GlassSurface style={styles.toast}>
                <AppText numberOfLines={1} role="caption" style={styles.flex}>
                  {`Closed “${closed.title}”`}
                </AppText>
                <Pressable
                  accessibilityLabel={`Undo closing ${closed.title}`}
                  accessibilityRole="button"
                  hitSlop={space[8]}
                  onPress={undo}
                  style={styles.toastAction}
                >
                  <AppText role="secondaryMedium" tone="ember">
                    Undo
                  </AppText>
                </Pressable>
              </GlassSurface>
            </Animated.View>
          )}
          {moving === null && naming === null && reopen.line === null ? null : (
            <Animated.View entering={enter} exiting={exit} style={styles.dock}>
              {moving === null ? null : (
                <MoveBar
                  moving={moving}
                  onCancel={() => setMoving(null)}
                  onEnd={
                    moving.kind === "tab"
                      ? () => organize({ group: null, tabIds: [moving.tabId] })
                      : null
                  }
                />
              )}
              {naming === null ? null : (
                <NameField
                  initial={naming.kind === "rename" ? naming.group.name : ""}
                  key={naming.kind === "rename" ? naming.group.groupId : naming.tabId}
                  label={naming.kind === "rename" ? "Group name" : "New group name"}
                  onCancel={() => setNaming(null)}
                  onSubmit={submitName}
                />
              )}
              {reopen.line === null ? null : (
                <ActionLine line={reopen.line} onDismiss={reopen.dismiss} />
              )}
            </Animated.View>
          )}
          {plusMenu ? (
            <PlusMenu
              onClose={() => setPlusMenu(false)}
              onGuest={newGuestTab}
              onReopen={reopenLast}
            />
          ) : null}
          <View
            style={[
              styles.bar,
              bottomBar.column,
              {
                paddingBottom: keyboardVisible ? space[8] : bottomBar.bottom,
                paddingLeft: bottomBar.left,
                paddingRight: bottomBar.right,
              },
            ]}
            testID="tabs-bar"
          >
            <GlassSurface interactive shape="capsule" style={styles.round}>
              <Pressable
                accessibilityActions={[
                  { label: "Reopen closed tab", name: "reopen" },
                  ...(newGuestTab === null ? [] : [{ label: "New Guest tab", name: "guest" }]),
                ]}
                accessibilityHint="Opens a new tab. Hold for a closed tab or a Guest tab."
                accessibilityLabel="New tab"
                accessibilityRole="button"
                accessibilityState={{ disabled: props.onNewTab === null }}
                onAccessibilityAction={(event) => {
                  if (event.nativeEvent.actionName === "reopen") reopenLast();
                  else if (event.nativeEvent.actionName === "guest") newGuestTab?.();
                }}
                onLongPress={() => setPlusMenu(true)}
                onPress={() => props.onNewTab?.()}
                style={({ pressed }) => [styles.roundPress, pressed && styles.pressed]}
              >
                <Symbol
                  name="plus"
                  size={bottomBarGlyph.size}
                  tint={props.onNewTab === null ? color.muted : color.text}
                  weight={bottomBarGlyph.weight}
                />
              </Pressable>
            </GlassSurface>
            {/* On the Tabs root the field ends short of the tab dock beside it, and takes the
                room back while the dock is away. */}
            <Animated.View style={[styles.searchSlot, reserve]}>
              <GlassSurface shape="capsule" style={styles.search}>
                <Symbol name="magnifyingglass" size={15} tint={color.muted} />
                <TextInput
                  accessibilityLabel="Search tabs"
                  autoCapitalize="none"
                  autoCorrect={false}
                  clearButtonMode="while-editing"
                  keyboardAppearance="dark"
                  maxFontSizeMultiplier={controlFontScaleLimit}
                  onBlur={search.onBlur}
                  onChangeText={setQuery}
                  onFocus={search.onFocus}
                  placeholder="Search tabs"
                  placeholderTextColor={color.muted}
                  returnKeyType="search"
                  selectionColor={color.ember}
                  style={styles.searchInput}
                  value={query}
                />
                {/* iOS draws its own clear button in the field; elsewhere the field has none,
                    and with Done gone from the root this is the way to empty it. */}
                {Platform.OS === "ios" || query === "" ? null : (
                  <ClearSearch onClear={() => setQuery("")} />
                )}
              </GlassSurface>
            </Animated.View>
            {done === null ? null : (
              <Pressable
                accessibilityHint={query === "" ? undefined : "Clears the search"}
                accessibilityLabel="Done"
                accessibilityRole="button"
                onPress={done}
                style={({ pressed }) => [styles.done, pressed && styles.pressed]}
              >
                <AppText
                  maxFontSizeMultiplier={controlFontScaleLimit}
                  role="secondaryMedium"
                  style={styles.doneText}
                >
                  Done
                </AppText>
              </Pressable>
            )}
          </View>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

const rowKey = (row: GridRow) => row.key;

/** The room the grid keeps over its first row. */
const gridTop = space[8];

function tabCountWords(count: number): string {
  return count === 1 ? "1 tab" : `${count} tabs`;
}

/** The sets that each narrow the list, joined; null while none does. */
function intersect(sets: readonly (ReadonlySet<string> | null)[]): ReadonlySet<string> | null {
  const active = sets.filter((set): set is ReadonlySet<string> => set !== null);
  if (active.length === 0) return null;
  if (active.length === 1) return active[0]!;
  const [first, ...rest] = active;
  return new Set([...first!].filter((key) => rest.every((set) => set.has(key))));
}

/**
 * The tabs a search finds: by title most, then site, group, profile and computer, as every
 * surface finds them. Null while nothing is typed, when the places are not read at all.
 */
function useSearchMatches(
  hostClient: HostClient,
  query: string,
  strip: readonly TabStripEntry[],
): ReadonlySet<string> | null {
  const words = useMemo(() => searchQuery(query), [query]);
  const places = usePlaceList(hostClient, words.length > 0);
  return useMemo(() => {
    if (words.length === 0) return null;
    const groupOf = new Map<string, string>();
    for (const entry of strip)
      if (entry.kind === "group")
        for (const tabId of entry.tabIds) groupOf.set(tabId, entry.group.name);
    return new Set(
      places
        .filter((place) =>
          matchSearch(placeSearchFields(place, groupOf.get(place.key) ?? null), words),
        )
        .map((place) => place.key),
    );
  }, [places, strip, words]);
}

/**
 * How many of the tabs the screen lists agents use: none, and the scope has no Agents to offer.
 * Read as one string, so a title arriving redraws nothing.
 */
function useAgentTabCount(
  hostClient: HostClient,
  ordered: readonly TabId[],
  scope: ReadonlySet<string> | null,
): number {
  const agentKeys = useHostSelector(hostClient, selectAgentTabs);
  return useMemo(() => {
    const listed = scope === null ? ordered : ordered.filter((tabId) => scope.has(tabId));
    const withAgents = new Set(agentKeys.split("\n"));
    return listed.filter((tabId) => withAgents.has(tabId)).length;
  }, [agentKeys, ordered, scope]);
}

function selectAgentTabs(snapshot: HostSnapshot): string {
  return placeFilterList(snapshot)
    .filter(placeHasAgents)
    .map((place) => place.key)
    .join("\n");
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

type ScopeChoice = "task" | "all" | "agents";

/**
 * Which tabs the grid shows, as one small switch: this task's where the list was opened from
 * one, all of them, or those agents use. Beside it, where the tabs are on more than one
 * computer, a menu narrows to one. It draws no counts: the grid under it is the answer.
 */
function ScopeBar(props: {
  readonly agentTabs: number;
  readonly devices: readonly {
    readonly id: string;
    readonly name: string;
    readonly count: number;
  }[];
  readonly filter: ScopeFilter;
  readonly onChange: (filter: ScopeFilter) => void;
  readonly task: TaskScope | null;
}): ReactNode {
  const { filter, onChange, task } = props;
  const current: ScopeChoice = filter.agents ? "agents" : task?.only === true ? "task" : "all";
  const choose = (next: ScopeChoice) => {
    if (next === current) return;
    void Haptics.selectionAsync();
    task?.onChange(next === "task");
    onChange({ ...filter, agents: next === "agents" });
  };
  const segments: readonly { readonly key: ScopeChoice; readonly label: string }[] = [
    ...(task === null ? [] : [{ key: "task" as const, label: "This task" }]),
    { key: "all", label: "All" },
    ...(props.agentTabs > 0 || filter.agents ? [{ key: "agents" as const, label: "Agents" }] : []),
  ];
  const device = props.devices.find(({ id }) => id === filter.computerId) ?? null;
  return (
    // It scrolls where a phone is too narrow for it all, and is never cut off.
    <ScrollView
      contentContainerStyle={styles.scope}
      horizontal
      keyboardShouldPersistTaps="handled"
      showsHorizontalScrollIndicator={false}
    >
      {segments.length < 2 ? (
        <View />
      ) : (
        <Segments
          agentTabs={props.agentTabs}
          current={current}
          onChoose={choose}
          segments={segments}
        />
      )}
      {props.devices.length < 2 ? null : (
        <NativeMenu
          accessibilityHint="Chooses which computer's tabs are shown"
          accessibilityLabel={device === null ? "All computers" : `Only ${device.name}`}
          options={[
            [
              {
                id: "all",
                label: "All computers",
                onPress: () => onChange({ ...filter, computerId: null }),
                selected: device === null,
              },
            ],
            props.devices.map((each): NativeMenuOption => ({
              id: each.id,
              label: each.name,
              onPress: () => onChange({ ...filter, computerId: each.id }),
              selected: each.id === filter.computerId,
            })),
          ]}
          triggerStyle={styles.deviceTarget}
        >
          {/* The chip drawn inside a target the whole height of a touch. */}
          <View style={[styles.deviceChip, device !== null && styles.deviceChipOn]}>
            <Symbol
              name="line.3.horizontal.decrease"
              size={13}
              tint={device === null ? color.textSoft : color.ember}
              weight="medium"
            />
            {device === null ? null : (
              <AppText
                maxFontSizeMultiplier={controlFontScaleLimit}
                numberOfLines={1}
                role="caption"
                style={styles.deviceChipText}
              >
                {device.name}
              </AppText>
            )}
          </View>
        </NativeMenu>
      )}
    </ScrollView>
  );
}

/** The key under the choice in force settles on a spring that stops without a visible bounce. */
const keySpring = { dampingRatio: 0.84, duration: 360 } as const;

/**
 * The scope's switch: its choices in one track, with a raised key under the one in force that
 * slides to the next as it is chosen, as the tab dock's does.
 */
function Segments(props: {
  readonly agentTabs: number;
  readonly current: ScopeChoice;
  readonly onChoose: (choice: ScopeChoice) => void;
  readonly segments: readonly { readonly key: ScopeChoice; readonly label: string }[];
}): ReactNode {
  const { current } = props;
  // Where each choice stands in the track, as it is laid out.
  const [frames, setFrames] = useState<
    Partial<Record<ScopeChoice, { readonly x: number; readonly width: number }>>
  >({});
  const frame = frames[current];
  const x = useSharedValue(0);
  const width = useSharedValue(0);
  const placed = useRef(false);
  const at = frame?.x;
  const wide = frame?.width;
  useLayoutEffect(() => {
    if (at === undefined || wide === undefined) return;
    // The key is under the choice in force as the track is first drawn; from then on it moves.
    if (!placed.current) {
      placed.current = true;
      x.value = at;
      width.value = wide;
      return;
    }
    x.value = withSpring(at, keySpring);
    width.value = withSpring(wide, keySpring);
  }, [at, wide, width, x]);
  const key = useAnimatedStyle(() => ({
    transform: [{ translateX: x.value }],
    width: width.value,
  }));
  return (
    <View accessibilityRole="tablist" style={styles.segments}>
      {frame === undefined ? null : (
        <Animated.View pointerEvents="none" style={[styles.segmentKey, key]} />
      )}
      {props.segments.map((segment) => {
        const on = segment.key === current;
        return (
          <Pressable
            accessibilityLabel={
              segment.key === "agents"
                ? `Agents, ${props.agentTabs}`
                : segment.key === "all"
                  ? "All tabs"
                  : segment.label
            }
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            // Each choice's target is the whole height of a touch, though the key is shorter.
            hitSlop={{ bottom: segmentSlop, top: segmentSlop }}
            key={segment.key}
            onLayout={(event) => {
              const { width: next, x: left } = event.nativeEvent.layout;
              setFrames((held) =>
                held[segment.key]?.x === left && held[segment.key]?.width === next
                  ? held
                  : { ...held, [segment.key]: { width: next, x: left } },
              );
            }}
            onPress={() => props.onChoose(segment.key)}
            style={({ pressed }) => [styles.segment, pressed && !on && styles.pressed]}
          >
            {segment.key === "agents" ? (
              <View style={[styles.segmentDot, !on && styles.segmentDotOff]} />
            ) : null}
            <AppText
              maxFontSizeMultiplier={controlFontScaleLimit}
              numberOfLines={1}
              role="caption"
              style={on ? styles.segmentTextOn : styles.segmentText}
            >
              {segment.label}
            </AppText>
          </Pressable>
        );
      })}
    </View>
  );
}

/** What holding `+` offers: the last closed tab back, or a blank Guest tab. */
function PlusMenu(props: {
  readonly onClose: () => void;
  readonly onGuest: (() => void) | null;
  readonly onReopen: () => void;
}): ReactNode {
  return (
    <>
      <Pressable
        accessibilityLabel="Close menu"
        accessibilityRole="button"
        onPress={props.onClose}
        style={styles.backdrop}
      />
      <Animated.View entering={enter} exiting={exit} style={styles.popover}>
        <GlassSurface style={styles.popoverGlass}>
          <MenuLine icon="clock" label="Reopen closed tab" onPress={props.onReopen} />
          {props.onGuest === null ? null : (
            <MenuLine icon="person.crop.circle" label="New Guest tab" onPress={props.onGuest} />
          )}
        </GlassSurface>
      </Animated.View>
    </>
  );
}

function MenuLine(props: {
  readonly icon: "clock" | "person.crop.circle";
  readonly label: string;
  readonly onPress: () => void;
}): ReactNode {
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="menuitem"
      onPress={props.onPress}
      style={({ pressed }) => [styles.menuLine, pressed && styles.menuLinePressed]}
    >
      <Symbol name={props.icon} size={16} tint={color.textSoft} />
      <AppText role="secondary">{props.label}</AppText>
    </Pressable>
  );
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
  readonly initial: string;
  readonly label: string;
  readonly onCancel: () => void;
  readonly onSubmit: (name: string) => void;
}): ReactNode {
  const [draft, setDraft] = useState(props.initial);
  return (
    <View style={styles.notice}>
      <Field
        input={{
          autoFocus: true,
          maxLength: 80,
          onChangeText: setDraft,
          onSubmitEditing: () => props.onSubmit(draft),
          returnKeyType: "done",
          value: draft,
        }}
        label={props.label}
      />
      <View style={styles.noticeActions}>
        <SecondaryButton
          compact
          disabled={draft.trim() === ""}
          label="Save"
          onPress={() => props.onSubmit(draft)}
        />
        <SecondaryButton compact label="Cancel" onPress={props.onCancel} />
      </View>
    </View>
  );
}

/**
 * What a card needs for the menu holding it opens: the same choices as a screen reader's actions
 * on the card itself, and `hold`, which each of the card's presses hands to its long press on
 * Android, whose menu opens from that handle. iOS lifts the card into its context menu from the
 * hold itself. While the menu is `off` (a move is being placed, or the card's last change is
 * still under way) it offers nothing.
 */
function useHeldMenu(
  items: readonly HoldMenuItem[],
  off: boolean,
): {
  readonly actions: readonly { readonly label: string; readonly name: string }[];
  readonly hold: (() => void) | undefined;
  readonly menuRef: RefObject<MenuComponentRef | null>;
  readonly onAction: (event: AccessibilityActionEvent) => void;
} {
  const menuRef = useRef<MenuComponentRef | null>(null);
  const actions = useMemo(
    () => (off ? [] : holdMenuChoices(items).map(({ id, label }) => ({ label, name: id }))),
    [items, off],
  );
  return {
    actions,
    hold: !off && Platform.OS === "android" ? () => menuRef.current?.show() : undefined,
    menuRef,
    onAction: (event) => {
      if (!off) runHoldMenuChoice(items, event.nativeEvent.actionName);
    },
  };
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
    <Animated.View style={[frame, styles.lift, press.style]}>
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
  /** The group the tab is in, which its menu offers to move it out of. */
  readonly groupId: TabGroupId | null;
  /** The card measures where its picture stands, for the screen to open the tab out of it. */
  readonly measure: boolean;
  readonly menu: (place: PlaceItem, groupId: TabGroupId | null) => readonly HoldMenuItem[];
  readonly moving: Moving | null;
  /** A sign-in in this tab waits on the person. */
  readonly signInWaiting: boolean;
  readonly onClose: (tabId: TabId, title: string) => void;
  readonly onOpen: (tabId: TabId, from?: ZoomOrigin) => void;
  readonly onOpenAgent: (owner: WorkOwner) => void;
  readonly selected: boolean;
  readonly shown: boolean;
  readonly showComputer: boolean;
  readonly showProfile: boolean;
  readonly size: CardSize;
  /** How many times the grid has been come to, so a card asks again for its picture. */
  readonly visit: number;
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
  // The tab's picture: one this device just took, the Home's kept one, or a still asked for
  // again when the tab changed, an agent started or stopped in it, or the grid was come back to.
  const picture = useTabPreview(hostClient, tab, {
    enabled: props.shown,
    stamp: `${tab.updatedAt}|${acting ? "acting" : "idle"}|${props.visit}`,
  });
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
  const open = () => {
    const view = face.current;
    if (!props.measure || placing || view === null) {
      props.onOpen(tab.tabId);
      return;
    }
    view.measureInWindow((x, y, width, height) =>
      props.onOpen(
        tab.tabId,
        width > 0 && height > 0 ? { height, picture: picture ?? null, width, x, y } : undefined,
      ),
    );
  };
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
      ...menu(place, props.groupId),
    ],
    [agents.agents, menu, onOpenAgent, place, props.groupId],
  );
  // Nothing is offered while a move is being placed or the tab's last change is under way.
  const off = props.moving !== null || busy;
  const held = useHeldMenu(items, off);
  const frame = { height: size.picture, width: size.width };
  const card = (
    <View collapsable={false} ref={face} style={frame}>
      <Animated.View style={[frame, styles.lift, motion]}>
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
            {picture ? (
              <TabPicture picture={picture} />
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
            )}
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
            hitSlop={space[10]}
            onLongPress={held.hold}
            onPress={() => props.onClose(tab.tabId, title)}
            style={({ pressed }) => [styles.close, pressed && styles.closePressed]}
          >
            <Symbol name="xmark" size={10} tint={color.text} weight="bold" />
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
        maxFontSizeMultiplier={1}
        numberOfLines={1}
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
/** The scope's switch and the menu beside it: one height, with the track's own room inside it. */
const scopeHeight = 40;
const scopeInset = 3;
/** Above and below each choice of the scope, so its target is a whole touch high. */
const segmentSlop = (touchTarget - (scopeHeight - 2 * scopeInset - 2)) / 2;

const styles = StyleSheet.create({
  backPill: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.full,
    flexDirection: "row",
    gap: space[2],
    minHeight: 30,
    paddingHorizontal: space[10],
  },
  // Under the open menu, over everything else, so a tap anywhere closes it.
  backdrop: { bottom: -2000, left: 0, position: "absolute", right: 0, top: -2000 },
  bar: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[8],
    paddingTop: space[8],
  },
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
  chrome: { bottom: 0, left: 0, position: "absolute", right: 0 },
  // Close, on the picture's corner: small on a scrim that reads over any page.
  close: {
    alignItems: "center",
    backgroundColor: color.scrimBadge,
    borderColor: color.lineStrong,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    height: 26,
    justifyContent: "center",
    position: "absolute",
    right: space[8],
    top: space[8],
    width: 26,
  },
  closePressed: { backgroundColor: color.surfacePressed },
  collage: { flexDirection: "column", gap: space[8], padding: space[10] },
  collageRow: { flex: 1, flexDirection: "row", gap: space[8], minHeight: 0 },
  content: { paddingHorizontal: gridEdge, paddingTop: gridTop },
  deviceChip: {
    ...material.plate,
    alignItems: "center",
    borderRadius: radius.full,
    flexDirection: "row",
    gap: space[6],
    height: scopeHeight,
    justifyContent: "center",
    maxWidth: 168,
    minWidth: scopeHeight + space[8],
    paddingHorizontal: space[12],
  },
  deviceChipOn: { backgroundColor: color.emberWash, borderColor: color.emberLine },
  deviceChipText: { color: color.ember, flexShrink: 1, fontWeight: "500" },
  deviceTarget: { justifyContent: "center", minHeight: touchTarget },
  dimmed: { opacity: 0.45 },
  dock: { gap: space[8], paddingHorizontal: space[12], paddingTop: space[8] },
  done: {
    alignItems: "center",
    backgroundColor: color.ember,
    borderRadius: radius.full,
    height: bottomBarHeight,
    justifyContent: "center",
    paddingHorizontal: space[16],
  },
  doneText: { color: color.inkOnEmber, fontWeight: "600" },
  empty: {
    alignItems: "center",
    gap: space[8],
    paddingHorizontal: space[16],
    paddingVertical: space[48],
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
  head: {
    gap: space[8],
    paddingBottom: space[4],
    paddingHorizontal: gridEdge,
    paddingTop: space[8],
  },
  menu: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: touchTarget,
    minWidth: touchTarget,
  },
  menuLine: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[10],
    minHeight: touchTarget,
    paddingHorizontal: space[14],
  },
  menuLinePressed: { backgroundColor: color.surfacePressed },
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
  popover: { left: space[12], marginBottom: space[8], width: 230 },
  popoverGlass: { overflow: "hidden", paddingVertical: space[4] },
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
  // A card is a thing set down on the grid: a rim, a line of light along its top edge, and
  // (`lift`) the short shadow it casts.
  edge: {
    ...StyleSheet.absoluteFill,
    borderColor: color.lineStrong,
    borderRadius: radius.lg,
    borderWidth: 1,
    boxShadow: [
      { blurRadius: 0, color: "rgba(255, 255, 255, 0.16)", inset: true, offsetX: 0, offsetY: 1 },
    ],
  },
  lift: {
    borderRadius: radius.lg,
    boxShadow: [
      { blurRadius: 18, color: "rgba(0, 0, 0, 0.55)", offsetX: 0, offsetY: 8, spreadDistance: -8 },
    ],
  },
  ring: {
    ...StyleSheet.absoluteFill,
    borderColor: color.ember,
    borderRadius: radius.lg,
    borderWidth: ringWidth,
  },
  // Each piece of the bar is the composer's glass: 48 points inside its hairline rim.
  round: {
    borderColor: color.lineStrong,
    borderWidth: bottomBarRim,
    height: bottomBarHeight,
    width: bottomBarHeight,
  },
  roundPress: { alignItems: "center", flex: 1, justifyContent: "center" },
  // Its switch at the leading end and the computers' menu at the trailing one, while both fit.
  scope: {
    alignItems: "center",
    flexDirection: "row",
    flexGrow: 1,
    gap: space[8],
    justifyContent: "space-between",
    minHeight: touchTarget,
  },
  search: {
    alignItems: "center",
    borderColor: color.lineStrong,
    borderWidth: bottomBarRim,
    flexDirection: "row",
    gap: space[6],
    height: bottomBarHeight,
    paddingHorizontal: space[14],
  },
  searchSlot: { flex: 1, minWidth: 0 },
  searchInput: { ...type.secondary, color: color.text, flex: 1, minWidth: 0, paddingVertical: 0 },
  segment: {
    alignItems: "center",
    borderRadius: radius.full,
    flexDirection: "row",
    gap: space[6],
    height: scopeHeight - 2 * scopeInset - 2,
    justifyContent: "center",
    paddingHorizontal: space[14],
  },
  // What agents are in, in the green an agent at work is drawn with everywhere.
  segmentDot: { backgroundColor: color.green, borderRadius: 3, height: 6, width: 6 },
  segmentDotOff: { opacity: 0.7 },
  segmentText: { color: color.muted, fontWeight: "500" },
  segmentTextOn: { color: color.text, fontWeight: "600" },
  // The raised key under the choice in force: a step lighter than the track and lit from above,
  // never the accent.
  segmentKey: {
    ...material.raised,
    borderRadius: radius.full,
    height: scopeHeight - 2 * scopeInset - 2,
    left: 0,
    position: "absolute",
    top: scopeInset,
  },
  segments: {
    ...material.plate,
    borderRadius: radius.full,
    flexDirection: "row",
    padding: scopeInset,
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
  standingText: { flexShrink: 1, fontSize: 12, fontWeight: "500", lineHeight: 16 },
  switcher: { flex: 1 },
  titleLine: { alignItems: "center", flexDirection: "row", gap: space[8], minHeight: touchTarget },
  toast: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[12],
    marginHorizontal: space[16],
    minHeight: 44,
    paddingLeft: space[14],
    paddingRight: space[6],
  },
  toastAction: { justifyContent: "center", minHeight: touchTarget, paddingHorizontal: space[8] },
  waitingDot: { backgroundColor: color.amber, borderRadius: radius.full, height: 7, width: 7 },
  waitingText: { color: color.amber, paddingRight: space[4] },
  workingText: { color: color.green, paddingRight: space[4] },
});
