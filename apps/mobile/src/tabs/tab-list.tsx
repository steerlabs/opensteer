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
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
  type LayoutChangeEvent,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { ActingDot } from "../browser/acting-dot.js";
import { AgentMarks } from "../browser/agent-marks.js";
import {
  standingWords,
  useRankedPlaceAgents,
  type StandingAgent,
} from "../browser/place-agents.js";
import { tabSiteLabel } from "../browser/site-label.js";
import { TabPicture } from "../screens/tab-picture.js";
import { color, controlFontScaleLimit, radius, space, touchTarget, type } from "../theme.js";
import { NativeMenu, type NativeMenuOption } from "../thread/composer-menu.js";
import { PlaceMark } from "../thread/shelf/place-mark.js";
import { ActionLine, RowSubtitle } from "../ui/action-line.js";
import { HostLine } from "../ui/address-text.js";
import { screenAction, useScreenAction } from "../ui/client-feedback.js";
import { GlassSurface } from "../ui/glass.js";
import { useKeyboardVisible } from "../ui/keyboard.js";
import { bottomBarHeight, bottomBarRim, useBottomBar } from "../shell/bottom-bar.js";
import { bottomBarGlyph } from "../shell/bottom-bar-glyph.js";
import { useTabDockReserve, useTabDockScroll, useTabDockYield } from "../shell/tab-dock-room.js";
import { appear, enter, exit } from "../ui/motion.js";
import { AppText, Field, SecondaryButton } from "../ui/primitives.js";
import { ClearSearch } from "../ui/search-field.js";
import { Symbol } from "../ui/symbol.js";
import {
  closeTabGroup,
  closeTabs,
  tabActionKey,
  tabActionSpecs,
  type TabActionKind,
} from "./tab-actions.js";
import {
  cardGap,
  cardRows,
  gridCells,
  gridColumns,
  gridEdge,
  rowOfTab,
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

/** The narrowing the pills choose: every tab or only those agents use, on every computer or one. */
interface PillFilter {
  readonly agents: boolean;
  readonly computerId: string | null;
}
const everyTab: PillFilter = { agents: false, computerId: null };

/** A tab just closed, which Undo brings back. */
interface Closed {
  readonly tabId: TabId;
  readonly title: string;
}
/** How long Undo stays offered after a close. */
const undoMs = 5_000;

export interface TabListProps {
  readonly hostClient: HostClient;
  /** The tabs the screen lists (a task's, say); the pills and search narrow within them. Null keeps all. */
  readonly matches?: ReadonlySet<string> | null;
  /**
   * The grid is on screen: a card shows its tab's picture, asked of the Home only while it is,
   * and again each time the grid is come back to.
   */
  readonly shown?: boolean;
  /** The grid's own title over the pills, with its count; null where the screen's bar has one. */
  readonly title?: string | null;
  /** How far the grid's head keeps from the top, where no bar over it clears the status bar. */
  readonly topInset?: number;
  /** The screen's own controls beside the title, such as which tabs a sheet lists. */
  readonly scope?: ReactElement | null;
  /** Notices that stand over the grid, such as a list that could not be refreshed. */
  readonly header?: ReactElement | null;
  /** What the grid says when there are no tabs at all, before any narrowing. */
  readonly empty?: ReactElement | null;
  /** This device's id, so a card says which other computer its tab is on. */
  readonly hereId?: string | null;
  readonly onOpen: (tabId: TabId) => void;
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
  /** The tab this device is showing, marked as selected and scrolled to. */
  readonly selectedTabId?: TabId | null;
}

/**
 * The one tab switcher, as a phone's browser shows its tabs: every page, Mac window, phone and
 * app as a card in the Host's one layout, and each group as one card of its tabs' marks that
 * opens onto them. It opens at its foot, or at the tab being shown, so the newest tabs are under
 * the thumb; pills above narrow it to agents' tabs or one computer, and the floating bar below
 * opens a new tab, searches and closes it. A card is its tab's picture where one is held (a
 * still, never a stream), else its mark, and says by its edge whether it is shown, an agent works
 * in it, or one waits on the person. Touch has no drag, so each card and group has a menu: Move
 * (then tap where it goes), group, ungroup, close.
 */
export function TabList(props: TabListProps): ReactNode {
  const publish = useWorkspaceItems();
  const reportTabs = useCallback(
    ({ viewableItems }: { viewableItems: readonly { item: GridRow }[] }) => {
      const visible = viewableItems.flatMap(({ item }) => item.cells);
      // A collapsed group occupies a position but has no tab ID. Do not renumber the remaining cards.
      publish(
        visible.every((cell) => cell.kind === "tab") ? visible.map((cell) => cell.tabId) : [],
      );
    },
    [publish],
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
  const [searching, setSearching] = useState(false);
  useTabDockYield(tabDock && searching);
  const keyboardVisible = useKeyboardVisible();
  const reduceMotion = useReducedMotion();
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
  const [filter, setFilter] = useState<PillFilter>(everyTab);
  const [query, setQuery] = useState("");
  const [closed, setClosed] = useState<Closed | null>(null);
  const [plusMenu, setPlusMenu] = useState(false);

  const groups = useMemo(
    () => strip.entries.flatMap((entry) => (entry.kind === "group" ? [entry.group] : [])),
    [strip],
  );
  // A group closed or emptied elsewhere takes the grid back out of it.
  const openGroup = groups.find((group) => group.groupId === openGroupId) ?? null;
  useEffect(() => {
    if (openGroupId !== null && openGroup === null) setOpenGroupId(null);
  }, [openGroup, openGroupId]);

  // What the pills, the search and the screen each keep, joined.
  const shared = useMemo<SharedTabFilter>(
    () => ({ agents: filter.agents, device: filter.computerId, profile: null }),
    [filter],
  );
  const scope = props.matches ?? null;
  const pillMatches = useTabFilterMatches(hostClient, shared);
  const choice = useTabDeviceChoice(hostClient, props.hereId ?? null, null, shared, scope);
  const searchMatches = useSearchMatches(hostClient, query, strip.entries);
  const matches = useMemo(
    () => intersect([scope, pillMatches, searchMatches]),
    [pillMatches, scope, searchMatches],
  );
  const counts = usePillCounts(hostClient, strip.ordered, scope);
  const narrowed = filter.agents || filter.computerId !== null || searchMatches !== null;
  useEffect(() => {
    if (
      filter.computerId !== null &&
      !choice.devices.some((device) => device.id === filter.computerId)
    ) {
      setFilter((current) =>
        current.computerId === null ? current : { ...current, computerId: null },
      );
    }
  }, [choice.devices, filter.computerId]);

  // As many cards across as the grid's own width holds; two before it is measured.
  const [viewport, setViewport] = useState<{
    readonly height: number;
    readonly width: number;
  } | null>(null);
  const width = viewport?.width ?? null;
  const viewportHeight = viewport?.height ?? 0;
  const columns = width === null ? 2 : gridColumns(width);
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
  const close = useCallback(
    (tabId: TabId, title: string) =>
      act("close", tabId, async () => {
        await closeTabs(client, [tabId]);
        setClosed({ tabId, title });
      }),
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

  const tabActions = useCallback(
    (place: PlaceItem): readonly (readonly NativeMenuOption[])[] => {
      const tab = place.tab;
      const current = tabGroupOf(layout, tab.tabId);
      return [
        [
          {
            icon: "arrow.up.left.and.arrow.down.right",
            id: "move",
            label: "Move…",
            onPress: () => setMoving({ kind: "tab", tabId: tab.tabId, title: tabTitle(tab) }),
          },
        ],
        [
          ...groups
            .filter((group) => group.groupId !== current?.groupId)
            .map((group): NativeMenuOption => ({
              id: `group:${group.groupId}`,
              label: `Move to ${group.name}`,
              onPress: () => organize({ group: { groupId: group.groupId }, tabIds: [tab.tabId] }),
            })),
          {
            icon: "plus.square.on.square",
            id: "new-group",
            label: "New group",
            onPress: () => setNaming({ kind: "new-group", tabId: tab.tabId }),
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
        ],
        [
          {
            destructive: true,
            icon: "xmark.circle",
            id: "close",
            label: "Close tab",
            onPress: () => close(tab.tabId, tabTitle(tab)),
          },
        ],
      ];
    },
    [close, groups, layout, organize],
  );
  const groupActions = useCallback(
    (group: TabGroup): readonly (readonly NativeMenuOption[])[] => [
      [
        {
          icon: "pencil",
          id: "rename",
          label: "Rename",
          onPress: () => setNaming({ group, kind: "rename" }),
        },
        ...(group.tabIds.length === 0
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
            ]),
      ],
      TabGroupColorSchema.options.map((hue): NativeMenuOption => ({
        id: `color:${hue}`,
        label: hue[0]!.toUpperCase() + hue.slice(1),
        onPress: () =>
          act("changeGroup", group.groupId, () =>
            client.updateTabGroup({ color: hue, groupId: group.groupId }),
          ),
        selected: group.color === hue,
      })),
      [
        {
          id: "ungroup",
          label: "Ungroup",
          onPress: () =>
            act("changeGroup", group.groupId, () => client.deleteTabGroup(group.groupId)),
        },
        {
          destructive: true,
          icon: "xmark.circle" as const,
          id: "close",
          label: "Close tabs in group",
          onPress: () =>
            act("closeGroup", group.groupId, () => closeTabGroup(client, group.groupId)),
        },
      ],
    ],
    [act, client],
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
  const showAll = useCallback(() => {
    setFilter(everyTab);
    setQuery("");
  }, []);

  // The chrome under the grid: what is said there, and the bar. Its height is the grid's foot.
  const [chromeHeight, setChromeHeight] = useState(touchTarget + space[24]);
  const measureChrome = useCallback(
    (event: LayoutChangeEvent) => setChromeHeight(Math.round(event.nativeEvent.layout.height)),
    [],
  );

  // Every row's height is fixed by the grid's measured width, so initial anchoring hits its row
  // or the exact bottom of the list without waiting for progressive layout passes.
  const rowHeight = useMemo(() => {
    if (width === null || width <= 0) return null;
    const cardWidth = (width - 2 * gridEdge - (columns - 1) * cardGap) / columns;
    const bodyHeight = Math.max(0, (cardWidth - cardEdge * 2) / pictureShape);
    return cardEdge * 2 + cardHeadHeight + bodyHeight + cardGap;
  }, [columns, width]);
  const getItemLayout = useMemo(
    () =>
      rowHeight === null
        ? undefined
        : (_data: ArrayLike<GridRow> | null | undefined, index: number) => ({
            index,
            length: rowHeight,
            offset: space[8] + rowHeight * index,
          }),
    [rowHeight],
  );

  // Opened at its foot, where the newest tabs are, or at the tab being shown; held there while
  // the rows and chrome settle, until the person scrolls. A narrowed grid reads from its top.
  const list = useRef<FlatList<GridRow>>(null);
  const touched = useRef(false);
  // Tabs in the dock, pressed again here, goes back to the foot, where the newest tabs are.
  useTabDockScroll("Tabs", tabDock ? () => list.current?.scrollToEnd({ animated: true }) : null);
  const [contentHeight, setContentHeight] = useState(0);
  const measureContent = useCallback((_width: number, height: number) => {
    const next = Math.round(height);
    setContentHeight((current) => (current === next ? current : next));
  }, []);
  const selectedRow = props.selectedTabId ? rowOfTab(rows, props.selectedTabId) : -1;
  useEffect(() => {
    touched.current = false;
    if (narrowed) {
      list.current?.scrollToOffset({ animated: false, offset: 0 });
    }
  }, [filter.agents, filter.computerId, narrowed, openGroupId, query]);
  useEffect(() => {
    if (touched.current || narrowed || rows.length === 0) return;
    if (viewportHeight <= 0 || contentHeight <= 0 || rowHeight === null) return;
    const maxOffset = Math.max(0, contentHeight - viewportHeight);
    if (selectedRow >= 0) {
      const rowTop = space[8] + selectedRow * rowHeight;
      const visibleHeight = Math.max(rowHeight, viewportHeight - chromeHeight);
      const desired = rowTop - Math.max(0, (visibleHeight - rowHeight) / 2);
      list.current?.scrollToOffset({
        animated: false,
        offset: Math.min(maxOffset, Math.max(0, desired)),
      });
      return;
    }
    list.current?.scrollToOffset({ animated: false, offset: maxOffset });
  }, [chromeHeight, contentHeight, narrowed, rowHeight, rows.length, selectedRow, viewportHeight]);

  const renderItem = useCallback(
    ({ item }: { readonly item: GridRow }) => (
      <View style={styles.cards}>
        {item.cells.map((cell) =>
          cell.kind === "group" ? (
            <GroupCard
              cell={cell}
              hostClient={hostClient}
              key={cell.key}
              menu={groupActions(cell.group)}
              moving={moving}
              onOpen={openGroupCard}
            />
          ) : (
            <KeyedTabCard
              hereId={props.hereId ?? null}
              hostClient={hostClient}
              key={cell.key}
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
              tabId={cell.tabId}
              visit={visit}
            />
          ),
        )}
        {/* A short last row keeps its cards the width of every other row's. */}
        {Array.from({ length: columns - item.cells.length }, (_, index) => (
          <View key={`space:${index}`} style={styles.card} />
        ))}
      </View>
    ),
    [
      close,
      columns,
      groupActions,
      hostClient,
      moving,
      onOpen,
      openGroupCard,
      placeBefore,
      props.hereId,
      props.onOpenAgent,
      props.selectedTabId,
      shown,
      signInSet,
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

  return (
    <KeyboardAvoidingView
      automaticOffset
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      style={styles.switcher}
    >
      <View style={styles.flex}>
        <View
          style={[styles.head, props.topInset ? { paddingTop: space[8] + props.topInset } : null]}
        >
          {props.header ?? null}
          {props.title === undefined || props.title === null ? null : (
            <View style={styles.titleLine}>
              <View accessibilityRole="header">
                <AppText numberOfLines={1} role="title">
                  {props.title}
                </AppText>
              </View>
              {props.scope ?? null}
            </View>
          )}
          {(props.title === undefined || props.title === null) && props.scope ? props.scope : null}
          {openGroup === null ? (
            <Pills counts={counts} devices={choice.devices} filter={filter} onChange={setFilter} />
          ) : (
            <Animated.View entering={appear} style={styles.titleLine}>
              <Pressable
                accessibilityHint="Shows every tab"
                accessibilityLabel="Tabs"
                accessibilityRole="button"
                hitSlop={space[6]}
                onPress={() => setOpenGroupId(null)}
                style={({ pressed }) => [styles.backPill, pressed && styles.pressed]}
              >
                <Symbol name="chevron.left" size={13} tint={color.ember} weight="semibold" />
                <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="ember">
                  Tabs
                </AppText>
              </Pressable>
              <View style={[styles.groupDot, { backgroundColor: tabGroupTint[openGroup.color] }]} />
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
                  menu={groupActions(openGroup)}
                />
              ) : null}
            </Animated.View>
          )}
        </View>
        <Animated.View
          {...(reduceMotion ? {} : { entering: appear })}
          key={openGroup?.groupId ?? "all"}
          style={styles.flex}
        >
          <FlatList
            contentContainerStyle={[styles.content, { paddingBottom: chromeHeight + space[16] }]}
            data={rows}
            onViewableItemsChanged={reportTabs}
            getItemLayout={getItemLayout}
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            keyExtractor={rowKey}
            ListEmptyComponent={empty ?? undefined}
            onContentSizeChange={measureContent}
            onLayout={measure}
            onScrollBeginDrag={() => {
              touched.current = true;
            }}
            ref={list}
            renderItem={renderItem}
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
                  onBlur={() => setSearching(false)}
                  onChangeText={setQuery}
                  onFocus={() => setSearching(true)}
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
 * How many tabs All and Agents would show, within what the screen lists. Read as one string, so
 * a title arriving redraws nothing.
 */
function usePillCounts(
  hostClient: HostClient,
  ordered: readonly TabId[],
  scope: ReadonlySet<string> | null,
): { readonly all: number; readonly agents: number } {
  const agentKeys = useHostSelector(hostClient, selectAgentTabs);
  return useMemo(() => {
    const listed = scope === null ? ordered : ordered.filter((tabId) => scope.has(tabId));
    const withAgents = new Set(agentKeys.split("\n"));
    return {
      agents: listed.filter((tabId) => withAgents.has(tabId)).length,
      all: listed.length,
    };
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

/** All, Agents and, across more than one computer, each computer, with what each would show. */
function Pills(props: {
  readonly counts: { readonly all: number; readonly agents: number };
  readonly devices: readonly {
    readonly id: string;
    readonly name: string;
    readonly count: number;
  }[];
  readonly filter: PillFilter;
  readonly onChange: (filter: PillFilter) => void;
}): ReactNode {
  const { filter, onChange } = props;
  return (
    <ScrollView
      contentContainerStyle={styles.pills}
      horizontal
      keyboardShouldPersistTaps="handled"
      showsHorizontalScrollIndicator={false}
    >
      <Pill
        count={props.counts.all}
        label="All"
        on={!filter.agents && filter.computerId === null}
        onPress={() => onChange(everyTab)}
      />
      <Pill
        count={props.counts.agents}
        dot={color.green}
        label="Agents"
        on={filter.agents}
        onPress={() => onChange({ ...filter, agents: !filter.agents })}
      />
      {props.devices.length < 2
        ? null
        : props.devices.map((device) => (
            <Pill
              count={device.count}
              key={device.id}
              label={device.name}
              on={filter.computerId === device.id}
              onPress={() =>
                onChange({
                  ...filter,
                  computerId: filter.computerId === device.id ? null : device.id,
                })
              }
            />
          ))}
    </ScrollView>
  );
}

function Pill(props: {
  readonly count: number;
  readonly dot?: string;
  readonly label: string;
  readonly on: boolean;
  readonly onPress: () => void;
}): ReactNode {
  return (
    <Pressable
      accessibilityLabel={`${props.label}, ${props.count}`}
      accessibilityRole="button"
      accessibilityState={{ selected: props.on }}
      hitSlop={space[6]}
      onPress={props.onPress}
      style={({ pressed }) => [styles.pill, props.on && styles.pillOn, pressed && styles.pressed]}
    >
      {props.dot === undefined ? null : (
        <View style={[styles.pillDot, { backgroundColor: props.dot }]} />
      )}
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        role="caption"
        style={props.on ? styles.pillTextOn : styles.pillText}
      >
        {props.label}
      </AppText>
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        role="caption"
        style={[props.on ? styles.pillTextOn : styles.pillText, styles.pillCount]}
      >
        {String(props.count)}
      </AppText>
    </Pressable>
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
      <AppText role="secondaryMedium">{`Tap the tab to put “${name}” before`}</AppText>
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
 * A group as one card: its colour, name and size over a 2×2 of its tabs' marks, the fourth
 * saying how many more there are. It opens onto the group's own tabs.
 */
const GroupCard = memo(function GroupCard(props: {
  readonly cell: Extract<GridCell, { kind: "group" }>;
  readonly hostClient: HostClient;
  readonly menu: readonly (readonly NativeMenuOption[])[];
  readonly moving: Moving | null;
  readonly onOpen: (group: TabGroup) => void;
}): ReactNode {
  const { cell, hostClient } = props;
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
  return (
    <View style={[styles.card, styles.cardFrame, movingThis && styles.dimmed]}>
      <View style={styles.cardHead}>
        <View style={[styles.groupDot, { backgroundColor: tint }]} />
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={[styles.flex, styles.cardTitle]}
        >
          {group.name}
        </AppText>
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="muted">
          {String(count)}
        </AppText>
        {props.moving === null ? (
          <RowActions busy={busy} compact label={`${group.name} actions`} menu={props.menu} />
        ) : null}
      </View>
      <Pressable
        accessibilityHint={
          props.moving?.kind === "group"
            ? "Puts the group being moved before this one"
            : "Shows its tabs"
        }
        accessibilityLabel={`${group.name}, group of ${count} ${count === 1 ? "tab" : "tabs"}`}
        accessibilityRole="button"
        accessibilityState={{ disabled: busy || movingThis }}
        disabled={busy || movingThis}
        onPress={() => props.onOpen(group)}
        style={({ pressed }) => [styles.body, styles.collage, pressed && styles.pressed]}
        testID="group-card"
      >
        {(() => {
          const tiles: ReactElement[] = shown.map((tabId) => (
            <GroupMini hostClient={hostClient} key={tabId} tabId={tabId} />
          ));
          if (more > 0) {
            tiles.push(
              <View key="more" style={styles.mini}>
                <AppText
                  maxFontSizeMultiplier={controlFontScaleLimit}
                  role="secondaryMedium"
                  tone="soft"
                >
                  {`+${more}`}
                </AppText>
              </View>,
            );
          }
          if (tiles.length <= 2) {
            return <View style={styles.collageRow}>{tiles}</View>;
          }
          return (
            <>
              <View style={styles.collageRow}>{tiles.slice(0, 2)}</View>
              <View style={styles.collageRow}>
                {tiles.slice(2, 4)}
                {tiles.length === 3 ? <View style={styles.miniSpacer} /> : null}
              </View>
            </>
          );
        })()}
      </Pressable>
      {line === null ? null : (
        <View style={styles.cardLine}>
          <RowSubtitle line={line} subtitle={null} />
        </View>
      )}
    </View>
  );
});

/** One tab in a group's collage: its mark and, under it, its title. */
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
      {place ? (
        <>
          <PlaceMark hostClient={props.hostClient} icon={place.icon} size={20} />
          <AppText
            maxFontSizeMultiplier={1}
            numberOfLines={1}
            role="caption"
            style={styles.miniTitle}
            tone="muted"
          >
            {tabTitle(place.tab)}
          </AppText>
        </>
      ) : null}
    </View>
  );
});

interface TabCardProps {
  readonly hereId: string | null;
  readonly hostClient: HostClient;
  readonly menu: (place: PlaceItem) => readonly (readonly NativeMenuOption[])[];
  readonly moving: Moving | null;
  /** A sign-in in this tab waits on the person. */
  readonly signInWaiting: boolean;
  readonly onClose: (tabId: TabId, title: string) => void;
  readonly onOpen: (tabId: TabId) => void;
  readonly onOpenAgent: (owner: WorkOwner) => void;
  readonly selected: boolean;
  readonly shown: boolean;
  readonly showComputer: boolean;
  readonly showProfile: boolean;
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
  return place ? <TabCard {...props} place={place} /> : <View style={styles.card} />;
});

const TabCard = memo(function TabCard(
  props: TabCardProps & { readonly place: PlaceItem },
): ReactNode {
  const { hostClient, place } = props;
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
  const waiting = asking !== null;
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
  // An action on this tab answers under its picture, so the card says how it went.
  const line = closing.line ?? moved.line ?? reopened.line;
  const marks = agents.agents.slice(0, shownMarks);
  // Which computer, where the grid spans several and it is not this one.
  const elsewhere =
    props.showComputer && tab.computer.computerId !== props.hereId ? tab.computer.name : null;
  const site = tab.kind === "page" ? tabSiteLabel(tab.url ?? null) : null;
  const open = () => props.onOpen(tab.tabId);
  return (
    <View
      style={[
        styles.card,
        styles.cardFrame,
        props.selected && styles.cardSelected,
        acting && styles.cardActing,
        waiting && styles.cardWaiting,
      ]}
    >
      <View style={styles.cardHead}>
        {/* The title opens the tab as its picture does; the picture is what a reader is told. */}
        <Pressable
          accessibilityElementsHidden
          accessible={false}
          disabled={movingThis}
          importantForAccessibility="no-hide-descendants"
          onPress={open}
          style={styles.headPress}
        >
          <PlaceMark hostClient={hostClient} icon={place.icon} size={16} />
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={[styles.flex, styles.cardTitle]}
            tone={unavailable ? "muted" : "default"}
          >
            {title}
          </AppText>
        </Pressable>
        {props.moving === null ? (
          <>
            <RowActions busy={busy} compact label={`${title} actions`} menu={props.menu(place)} />
            <Pressable
              accessibilityLabel={`Close ${title}`}
              accessibilityRole="button"
              accessibilityState={{ disabled: busy }}
              disabled={busy}
              hitSlop={space[6]}
              onPress={() => props.onClose(tab.tabId, title)}
              style={({ pressed }) => [styles.closeButton, pressed && styles.closePressed]}
            >
              <Symbol name="xmark" size={10} tint={color.muted} weight="bold" />
            </Pressable>
          </>
        ) : null}
      </View>
      <View>
        <Pressable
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
          onPress={open}
          style={({ pressed }) => [styles.body, pressed && styles.pressed]}
          testID={`tab:${tab.kind}:${tab.state}`}
        >
          <View style={[styles.fill, (unavailable || movingThis) && styles.dimmed]}>
            {picture ? (
              <TabPicture picture={picture} />
            ) : (
              <View style={styles.fallback}>
                <View style={styles.fallbackTile}>
                  <PlaceMark hostClient={hostClient} icon={place.icon} size={28} />
                </View>
                {unavailable ? (
                  <AppText
                    maxFontSizeMultiplier={controlFontScaleLimit}
                    numberOfLines={2}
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
        {elsewhere === null ? null : (
          <View pointerEvents="none" style={styles.deviceChip}>
            <AppText
              maxFontSizeMultiplier={1}
              numberOfLines={1}
              role="caption"
              style={styles.chipText}
            >
              {elsewhere}
            </AppText>
          </View>
        )}
        {/* Over the picture and beside its press, so each mark is its own target. */}
        {marks.length === 0 && asking === null && !agents.unnamedActing ? null : (
          <View pointerEvents="box-none" style={styles.onPicture}>
            <View style={styles.marks}>
              {marks.map((agent) => (
                <AgentMarkButton agent={agent} key={agent.key} onOpen={props.onOpenAgent} />
              ))}
              {marks.length === 0 && agents.unnamedActing ? <ActingDot grouped /> : null}
            </View>
            {asking === null ? null : (
              <View
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                style={styles.asking}
              >
                <View style={styles.askingDot} />
                <AppText
                  maxFontSizeMultiplier={1}
                  numberOfLines={1}
                  role="caption"
                  style={styles.askingText}
                >
                  {asking}
                </AppText>
              </View>
            )}
          </View>
        )}
      </View>
      {line === null ? null : (
        <View style={styles.cardLine}>
          <RowSubtitle line={line} subtitle={null} />
        </View>
      )}
    </View>
  );
});

/**
 * A card's or group's ⋯: its glyph alone is drawn, and the whole target around it is the
 * control a finger and a screen reader reach, not the glyph's own size.
 */
export function RowActions(props: {
  readonly busy: boolean;
  /** Drawn in a card's head, where it keeps to the head's height. */
  readonly compact?: boolean;
  readonly label: string;
  readonly menu: readonly (readonly NativeMenuOption[])[];
}): ReactNode {
  const style = props.compact === true ? styles.menuCompact : styles.menu;
  return (
    <NativeMenu
      accessibilityLabel={props.label}
      disabledReason={props.busy ? "Wait for the last change to finish." : null}
      options={props.menu}
      style={style}
      triggerStyle={style}
    >
      <Symbol name="ellipsis" size={15} tint={color.muted} />
    </NativeMenu>
  );
}

/** Agents' marks a card has room for; the rest are in the tab's own sheet. */
const shownMarks = 3;
/** A card's picture: a little taller than wide, as a phone's browser draws its tabs. */
const pictureShape = 1;
/** A card's head height: favicon, title, menu and close target. */
const cardHeadHeight = 34;
/** A card's edge: wide enough for its colour to say it is shown, an agent works there or waits. */
const cardEdge = 2;

/**
 * One task or connected agent in a tab, as its mark: it opens that task's conversation or that
 * agent's view, and says which and how it is.
 */
const AgentMarkButton = memo(function AgentMarkButton(props: {
  readonly agent: StandingAgent;
  readonly onOpen: (owner: WorkOwner) => void;
}): ReactNode {
  const { agent, onOpen } = props;
  return (
    <Pressable
      accessibilityHint={agent.kind === "task" ? "Opens its task" : "Opens this agent"}
      accessibilityLabel={`${agent.title}, ${standingWords(agent.standing)}`}
      accessibilityRole="button"
      onPress={() => onOpen(agent.owner)}
      style={({ pressed }) => [styles.markButton, pressed && styles.pressed]}
    >
      <AgentMarks agents={[agent]} />
    </Pressable>
  );
});

const styles = StyleSheet.create({
  backPill: {
    alignItems: "center",
    backgroundColor: color.emberWash,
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
  body: {
    aspectRatio: pictureShape,
    backgroundColor: color.surfaceCode,
    overflow: "hidden",
  },
  // Cards share a row's width equally, whatever their words.
  card: { flex: 1, minWidth: 0 },
  // What the tab waits on the person for, over the picture's foot: the amber dot and its words.
  asking: {
    alignItems: "center",
    backgroundColor: color.scrimBadge,
    borderColor: color.lineStrong,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    flexShrink: 1,
    gap: space[4],
    marginStart: space[4],
    paddingHorizontal: space[6],
    paddingVertical: space[2],
  },
  askingDot: { backgroundColor: color.amber, borderRadius: radius.full, height: 6, width: 6 },
  askingText: { color: color.amber, flexShrink: 1, fontSize: 11, lineHeight: 14 },
  cardActing: { borderColor: color.green },
  cardFrame: {
    backgroundColor: color.surface,
    borderColor: color.lineStrong,
    borderRadius: radius.lg,
    borderWidth: cardEdge,
    overflow: "hidden",
  },
  cardHead: {
    alignItems: "center",
    backgroundColor: color.surfaceElevated,
    borderBottomColor: color.line,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: space[4],
    height: cardHeadHeight,
    paddingLeft: space[8],
  },
  cardLine: { paddingHorizontal: space[8], paddingVertical: space[4] },
  cardSelected: { borderColor: color.ember },
  cardTitle: { fontWeight: "600" },
  cardWaiting: { borderColor: color.amber },
  cards: { flexDirection: "row", gap: cardGap, paddingBottom: cardGap },
  chipText: { color: color.textSoft, fontSize: 11, lineHeight: 14 },
  chrome: { bottom: 0, left: 0, position: "absolute", right: 0 },
  closeButton: {
    alignItems: "center",
    borderRadius: radius.full,
    height: 34,
    justifyContent: "center",
    width: 30,
  },
  closePressed: { backgroundColor: color.surfacePressed },
  collage: {
    flexDirection: "column",
    gap: space[6],
    padding: space[8],
  },
  collageRow: {
    flex: 1,
    flexDirection: "row",
    gap: space[6],
    minHeight: 0,
  },
  content: { paddingHorizontal: gridEdge, paddingTop: space[8] },
  deviceChip: {
    backgroundColor: color.scrimBadge,
    borderColor: color.lineStrong,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: "70%",
    paddingHorizontal: space[6],
    paddingVertical: space[2],
    position: "absolute",
    right: space[6],
    top: space[6],
  },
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
    gap: space[8],
    justifyContent: "center",
    padding: space[8],
  },
  fallbackTile: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderColor: color.line,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    height: 46,
    justifyContent: "center",
    width: 46,
  },
  fallbackWords: { textAlign: "center" },
  fill: { flex: 1 },
  flex: { flex: 1, minWidth: 0 },
  groupDot: { borderRadius: 5, height: 10, width: 10 },
  head: {
    gap: space[8],
    paddingBottom: space[8],
    paddingHorizontal: gridEdge,
    paddingTop: space[8],
  },
  headPress: {
    alignItems: "center",
    alignSelf: "stretch",
    flex: 1,
    flexDirection: "row",
    gap: space[6],
    minWidth: 0,
  },
  // Side by side with no overlap, so each mark is its own target.
  markButton: {
    alignItems: "center",
    borderRadius: radius.sm,
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget - space[12],
  },
  marks: { alignItems: "center", flexDirection: "row" },
  menu: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: touchTarget,
    minWidth: touchTarget,
  },
  menuCompact: { alignItems: "center", height: 34, justifyContent: "center", width: 28 },
  menuLine: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[10],
    minHeight: touchTarget,
    paddingHorizontal: space[14],
  },
  menuLinePressed: { backgroundColor: color.surfacePressed },
  mini: {
    alignItems: "center",
    backgroundColor: color.surfaceElevated,
    borderColor: color.line,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    flex: 1,
    gap: space[4],
    justifyContent: "center",
    minHeight: 0,
    minWidth: 0,
    overflow: "hidden",
    paddingHorizontal: space[4],
  },
  miniSpacer: { flex: 1, minHeight: 0, minWidth: 0 },
  miniTitle: { fontSize: 10, lineHeight: 13, maxWidth: "100%" },
  notice: {
    backgroundColor: color.surfaceRaised,
    borderColor: color.lineStrong,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: space[8],
    padding: space[12],
  },
  noticeActions: { flexDirection: "row", gap: space[8] },
  // What stands over a picture's foot: the agents in the tab, and that it waits on the person.
  onPicture: {
    alignItems: "center",
    bottom: 0,
    flexDirection: "row",
    justifyContent: "space-between",
    left: 0,
    paddingRight: space[6],
    position: "absolute",
    right: 0,
  },
  pill: {
    alignItems: "center",
    backgroundColor: color.surface,
    borderColor: color.line,
    borderRadius: radius.full,
    borderWidth: 1,
    flexDirection: "row",
    gap: space[4],
    height: 30,
    paddingHorizontal: space[12],
  },
  pillCount: { opacity: 0.7 },
  pillDot: { borderRadius: 3, height: 6, width: 6 },
  pillOn: { backgroundColor: color.ember, borderColor: "transparent" },
  pillText: { color: color.textSoft, fontWeight: "500" },
  pillTextOn: { color: color.inkOnEmber, fontWeight: "600" },
  pills: { gap: space[6] },
  popover: { left: space[12], marginBottom: space[8], width: 230 },
  popoverGlass: { overflow: "hidden", paddingVertical: space[4] },
  pressed: { opacity: 0.72 },
  // Each piece of the bar is the composer's glass: 48 points inside its hairline rim.
  round: {
    borderColor: color.lineStrong,
    borderWidth: bottomBarRim,
    height: bottomBarHeight,
    width: bottomBarHeight,
  },
  roundPress: { alignItems: "center", flex: 1, justifyContent: "center" },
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
});
