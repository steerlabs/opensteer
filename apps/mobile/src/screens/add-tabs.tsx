import { pickablePlaces, placeItemKey } from "@opensteer/client/composer-shelf";
import type { HostClient, PlaceItem } from "@opensteer/client/host";
import { useListedPlaces, useTabsSyncing } from "@opensteer/client/react";
import type { BrowserPageContentPart } from "@opensteer/core";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import {
  FlatList,
  Pressable,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
} from "react-native";
import Animated from "react-native-reanimated";
import { maxDraftPlaces } from "../client/thread-drafts.js";
import { color, radius, space } from "../theme.js";
import { tabDetail, tabTitle } from "../tabs/tab-entries.js";
import { PreviewVisit, tabCard, TabFace, TabName } from "../tabs/tab-face.js";
import {
  captionHeight,
  cardGap,
  cardSize,
  gridColumns,
  gridEdge,
  type CardSize,
} from "../tabs/tab-grid.js";
import { useTabListSpans } from "../tabs/use-tabs.js";
import { useDraftPlaces } from "../thread/shelf/use-composer-shelf.js";
import { useConnectionReady } from "../ui/connection-live.js";
import { useMobileClient } from "../ui/mobile-client-context.js";
import { useContentInsets } from "../ui/pane.js";
import { usePressScale } from "../ui/press-scale.js";
import { AppText } from "../ui/primitives.js";
import { SearchField } from "../ui/search-field.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { useSheetChrome } from "../ui/sheet-chrome-context.js";
import { Symbol } from "../ui/symbol.js";
import { useAttachedHost } from "./deployment-gate.js";
import { DeploymentSheetGate } from "./sheet-gate.js";

export type AddTabsParams = {
  readonly deploymentId: string;
  /** The draft the chosen tabs go on: a task's id, or a new task's own key. */
  readonly draftKey: string;
  /** The page in front of the person, which their message includes unless they took it off. */
  readonly offered: BrowserPageContentPart | null;
};

const title = "Add tabs";

/**
 * Tabs, from a message's `+`: every page, app and phone it can carry, as the cards of the Tabs
 * grid, the ones used last first. A tap chooses a card and another lets it go; what the message
 * already has starts chosen. Add writes the choice to the draft, which the composer under this
 * sheet draws; closing it changes nothing.
 */
export function AddTabsScreen(props: StaticScreenProps<AddTabsParams>): ReactNode {
  const { deploymentId } = props.route.params;
  const hostClient = useAttachedHost(deploymentId);
  const userId = hostClient?.getSnapshot().user?.id ?? null;
  if (hostClient === null || userId === null)
    return <DeploymentSheetGate deploymentId={deploymentId} title={title} />;
  return <AddTabs {...props.route.params} hostClient={hostClient} userId={userId} />;
}

function AddTabs(
  props: AddTabsParams & { readonly hostClient: HostClient; readonly userId: string },
): ReactNode {
  const { hostClient } = props;
  const navigation = useNavigation();
  const { drafts } = useMobileClient();
  const places = useDraftPlaces({ ...props, drafts });
  const { includes } = places;
  const listed = useListedPlaces(hostClient);
  const syncing = useTabsSyncing(hostClient);
  const ready = useConnectionReady(hostClient.connection);
  const [query, setQuery] = useState("");
  // Each tap as a change to what the message has, so a tab closed meanwhile is not a choice.
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(new Set());
  const [full, setFull] = useState(false);

  // A tab at work is used again and again: it keeps the place it had as the sheet opened.
  const usedAt = useRef(new Map<string, number>());
  const newest = useMemo(() => {
    const name = (place: PlaceItem) => placeItemKey(place) ?? place.key;
    for (const place of listed)
      if (!usedAt.current.has(name(place)))
        usedAt.current.set(name(place), Date.parse(place.tab.updatedAt) || 0);
    const at = (place: PlaceItem) => usedAt.current.get(name(place)) ?? 0;
    return [...listed].sort((left, right) => at(right) - at(left));
  }, [listed]);
  const shown = useMemo(() => pickablePlaces(newest, query), [newest, query]);

  const byKey = useMemo(
    () => new Map(listed.map((place) => [placeItemKey(place), place] as const)),
    [listed],
  );
  const changes = [...flipped].flatMap((key) => byKey.get(key) ?? []);
  const adding = changes.filter((place) => !includes(place));
  const removing = changes.filter(includes);
  // The page in front is on the message without being one of the draft's own.
  const own = (place: PlaceItem) => places.auto?.tabId !== placeItemKey(place);
  const room = maxDraftPlaces - places.chosen - adding.length + removing.filter(own).length;
  const latest = useRef({ flipped, includes, room });
  latest.current = { flipped, includes, room };
  const toggle = useCallback((place: PlaceItem) => {
    const key = placeItemKey(place);
    if (key === null) return;
    const now = latest.current;
    const chosen = now.includes(place) !== now.flipped.has(key);
    const refused = !chosen && now.room <= 0;
    setFull(refused);
    if (refused) return;
    const next = new Set(now.flipped);
    if (!next.delete(key)) next.add(key);
    // A second tap can come before this one is drawn.
    latest.current = { ...now, flipped: next, room: now.room + (chosen ? 1 : -1) };
    setFlipped(next);
    void Haptics.selectionAsync();
  }, []);

  const close = () => navigation.goBack();
  const add = () => {
    for (const place of removing) places.remove(placeItemKey(place)!);
    if (adding.length > 0) places.add(adding);
    close();
  };

  const chrome = useSheetChrome();
  const insets = useContentInsets();
  const [width, setWidth] = useState(0);
  const measure = useCallback((event: LayoutChangeEvent) => {
    setWidth(Math.round(event.nativeEvent.layout.width));
  }, []);
  const usable = Math.max(0, width - insets.left - insets.right);
  const columns = gridColumns(usable);
  const size = useMemo(() => cardSize(usable, columns), [columns, usable]);
  const rows = useMemo(() => {
    const lines: (readonly PlaceItem[])[] = [];
    for (let at = 0; at < shown.length; at += columns) lines.push(shown.slice(at, at + columns));
    return lines;
  }, [columns, shown]);
  // Only cards on screen, and a row either side, ask for a picture.
  const [seen, setSeen] = useState({ first: 0, last: 3 });
  const onViewable = useRef(
    ({ viewableItems }: { viewableItems: readonly { index?: number | null | undefined }[] }) => {
      const first = viewableItems[0]?.index;
      const last = viewableItems.at(-1)?.index;
      if (first == null || last == null) return;
      setSeen((now) => (now.first === first && now.last === last ? now : { first, last }));
    },
  ).current;
  const spans = useTabListSpans(hostClient);
  const renderRow = ({ index, item }: ListRenderItemInfo<readonly PlaceItem[]>) => (
    <View style={styles.row}>
      {item.map((place) => (
        <TabChoice
          chosen={includes(place) !== flipped.has(placeItemKey(place) ?? "")}
          hostClient={hostClient}
          inView={index >= seen.first - 1 && index <= seen.last + 1}
          key={place.key}
          onToggle={toggle}
          place={place}
          showComputer={spans.showComputer}
          showProfile={spans.showProfile}
          size={size}
        />
      ))}
    </View>
  );
  const sides = { paddingLeft: insets.left + gridEdge, paddingRight: insets.right + gridEdge };
  return (
    // One layer, never flattened. iOS stretches a list it finds directly in a sheet over the whole
    // sheet, which is right where the list holds the bar itself (`SheetScroll`); this one stands
    // under a field that stays, and would cover it.
    <View collapsable={false} onLayout={measure} style={styles.sheet}>
      <SheetBar
        action={{
          disabled: changes.length === 0,
          label:
            adding.length > 0
              ? `Add ${adding.length}`
              : removing.length > 0
                ? `Remove ${removing.length}`
                : "Add",
          onPress: add,
        }}
        onClose={close}
        title={title}
      />
      <View style={[sides, styles.head, { paddingTop: (chrome?.top ?? 0) + space[4] }]}>
        <SearchField
          label="Search tabs"
          onChange={setQuery}
          placeholder="Search tabs"
          value={query}
        />
        {full ? (
          <View accessibilityLiveRegion="polite">
            <AppText role="caption" tone="muted">
              {`A message holds at most ${maxDraftPlaces} tabs.`}
            </AppText>
          </View>
        ) : null}
      </View>
      {width === 0 ? null : (
        <PreviewVisit value={1}>
          <FlatList
            automaticallyAdjustKeyboardInsets
            contentContainerStyle={[
              sides,
              styles.grid,
              { paddingBottom: insets.bottom + space[24] },
            ]}
            data={rows}
            extraData={flipped}
            getItemLayout={(_, index) => ({
              index,
              length: size.row,
              offset: gridTop + size.row * index,
            })}
            initialNumToRender={6}
            // A row is its place in the grid: a search moves cards, not rows.
            key={columns}
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            keyExtractor={(row) => row[0]!.key}
            ListEmptyComponent={
              <AppText role="secondary" style={styles.empty} tone="muted">
                {query.trim() !== ""
                  ? `No open tab matches “${query.trim()}”.`
                  : syncing && ready
                    ? "Finding tabs…"
                    : "No tabs are open."}
              </AppText>
            }
            onViewableItemsChanged={onViewable}
            renderItem={renderRow}
            testID="add-tabs-grid"
            windowSize={5}
          />
        </PreviewVisit>
      )}
    </View>
  );
}

/** One tab to choose: its card as the Tabs grid draws it, ringed and checked while it is chosen. */
const TabChoice = memo(function TabChoice(props: {
  readonly chosen: boolean;
  readonly hostClient: HostClient;
  readonly inView: boolean;
  readonly onToggle: (place: PlaceItem) => void;
  readonly place: PlaceItem;
  readonly showComputer: boolean;
  readonly showProfile: boolean;
  readonly size: CardSize;
}): ReactNode {
  const { chosen, place, size } = props;
  const press = usePressScale();
  const frame = { height: size.picture, width: size.width };
  return (
    <Pressable
      accessibilityLabel={[tabTitle(place.tab), ...tabDetail(place.tab, props)].join(", ")}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: chosen }}
      onPress={() => props.onToggle(place)}
      onPressIn={press.onPressIn}
      onPressOut={press.onPressOut}
      style={{ width: size.width }}
    >
      <Animated.View style={[frame, press.style]}>
        <View style={[tabCard.picture, frame]}>
          <TabFace
            acting={false}
            dimmed={false}
            hostClient={props.hostClient}
            inView={props.inView}
            place={place}
          />
        </View>
        <View pointerEvents="none" style={tabCard.edge} />
        {chosen ? (
          <>
            <View pointerEvents="none" style={tabCard.ring} />
            <View pointerEvents="none" style={styles.check}>
              <Symbol name="checkmark" size={12} tint={color.inkOnEmber} weight="bold" />
            </View>
          </>
        ) : null}
      </Animated.View>
      <View style={styles.caption}>
        <TabName hostClient={props.hostClient} place={place} />
      </View>
    </Pressable>
  );
});

const gridTop = space[8];
const checkSize = 24;

const styles = StyleSheet.create({
  caption: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[6],
    height: captionHeight,
    justifyContent: "center",
    paddingHorizontal: space[4],
  },
  check: {
    alignItems: "center",
    backgroundColor: color.ember,
    borderRadius: radius.full,
    end: space[8],
    height: checkSize,
    justifyContent: "center",
    position: "absolute",
    top: space[8],
    width: checkSize,
  },
  empty: { paddingTop: space[24], textAlign: "center" },
  grid: { paddingTop: gridTop },
  head: { gap: space[8], paddingBottom: space[4] },
  row: { flexDirection: "row", gap: cardGap, paddingBottom: cardGap },
  sheet: { backgroundColor: color.surfaceElevated, flex: 1 },
});
