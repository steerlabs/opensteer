import {
  startPagePlaceCount,
  startPagePlaceNotice,
  type StartPageItem,
  type StartPageNoticeSign,
  type StartPagePlace,
  type StartPagePlaceNotice,
} from "@opensteer/client/host";
import { computerNotReadyStatus } from "@opensteer/client/integrations";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useRef, type ReactNode } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type LayoutRectangle,
  type ScrollViewInstance,
  useWindowDimensions,
} from "react-native";
import Animated from "react-native-reanimated";
import {
  color,
  controlFontScaleLimit,
  material,
  radius,
  space,
  stackedFontScale,
  touchTarget,
} from "../theme.js";
import { appear } from "../ui/motion.js";
import { AppText } from "../ui/primitives.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import { ShelfHeading, TileGrid, libraryInset, type TileMetrics } from "./new-tab-library.js";
import { computerSymbols } from "./settings-model.js";

/**
 * New tab's places — the person's own apps, each computer, their phones — as one line of chips
 * over what the chosen place holds. A tap shows that place's apps at once, from what New tab
 * already has, and New tab opens on it next time. The line scrolls sideways out to the screen's
 * edges, keeping the chosen chip in view; each chip names its place, and one that can't show its
 * apps now wears a dot (hollow while it is away, amber while it waits on its owner), its notice
 * under the line once it is chosen.
 */
export function NewTabPlaces(props: {
  readonly chosen: StartPagePlace;
  /** How far the page's content stands in from the screen's sides: the line scrolls out to them. */
  readonly edge: number;
  readonly metrics: TileMetrics;
  readonly onAllApps: () => void;
  readonly onChoose: (key: string) => void;
  /** A computer's own page: its apps are added there, and the steps are when it needs its owner. */
  readonly onComputer: (machineId: string) => void;
  readonly places: readonly StartPagePlace[];
  /** One tile; `detail` is its quiet second line, and `detailed` keeps that line in its row. */
  readonly renderItem: (item: StartPageItem, detail: string | null, detailed: boolean) => ReactNode;
  /** Stands at the end of the heading's line. */
  readonly trailing?: ReactNode;
}): ReactNode {
  const { chosen, onChoose } = props;
  const choose = useCallback(
    (key: string) => {
      if (key === chosen.key) return;
      void Haptics.selectionAsync();
      onChoose(key);
    },
    [chosen.key, onChoose],
  );
  return (
    <View testID="new-tab-places">
      <ShelfHeading trailing={props.trailing}>Apps and devices</ShelfHeading>
      <PlaceLine chosen={chosen.key} edge={props.edge} onChoose={choose} places={props.places} />
      <Animated.View entering={appear} key={chosen.key} testID="new-tab-place-panel">
        <PlacePanel {...props} place={chosen} />
      </Animated.View>
    </View>
  );
}

function PlaceLine(props: {
  readonly chosen: string;
  readonly edge: number;
  readonly onChoose: (key: string) => void;
  readonly places: readonly StartPagePlace[];
}): ReactNode {
  const scroller = useRef<ScrollViewInstance>(null);
  const width = useRef(0);
  const offset = useRef(0);
  const chips = useRef(new Map<string, LayoutRectangle>());
  const inset = props.edge + libraryInset;
  // The chosen chip wholly in view, with the line's own inset beside it.
  const reveal = useCallback(
    (key: string, animated: boolean) => {
      const chip = chips.current.get(key);
      if (!chip || width.current === 0) return;
      const start = chip.x - inset;
      const end = chip.x + chip.width + inset - width.current;
      const x = start < offset.current ? start : end > offset.current ? end : null;
      if (x !== null) scroller.current?.scrollTo({ animated, x: Math.max(0, x) });
    },
    [inset],
  );
  const { chosen } = props;
  useEffect(() => reveal(chosen, true), [chosen, reveal]);
  return (
    <ScrollView
      accessibilityRole="tablist"
      contentContainerStyle={[styles.line, { paddingHorizontal: inset }]}
      horizontal
      // A place chosen while the keyboard is up is chosen at once, as on the page around it: each
      // scroll view answers for the taps it holds.
      keyboardShouldPersistTaps="handled"
      onLayout={(event: LayoutChangeEvent) => {
        width.current = event.nativeEvent.layout.width;
        reveal(chosen, false);
      }}
      onScroll={(event) => {
        offset.current = event.nativeEvent.contentOffset.x;
      }}
      ref={scroller}
      scrollEventThrottle={32}
      showsHorizontalScrollIndicator={false}
      style={{ marginHorizontal: -props.edge }}
      testID="new-tab-place-line"
    >
      {props.places.map((place) => (
        <PlaceChip
          chosen={place.key === chosen}
          key={place.key}
          onChoose={props.onChoose}
          onLayout={(layout) => {
            chips.current.set(place.key, layout);
            if (place.key === chosen) reveal(place.key, false);
          }}
          place={place}
        />
      ))}
    </ScrollView>
  );
}

function PlaceChip(props: {
  readonly chosen: boolean;
  readonly onChoose: (key: string) => void;
  readonly onLayout: (layout: LayoutRectangle) => void;
  readonly place: StartPagePlace;
}): ReactNode {
  const { chosen, place } = props;
  const status = place.readiness === null ? null : computerNotReadyStatus(place.readiness);
  const ink = chosen ? color.text : status === null ? color.textSoft : color.muted;
  return (
    <Pressable
      accessibilityLabel={`${place.name}, ${status === null ? startPagePlaceCount(place) : status.label}`}
      accessibilityRole="tab"
      accessibilityState={{ selected: chosen }}
      hitSlop={{ bottom: space[4], top: space[4] }}
      onLayout={(event) => props.onLayout(event.nativeEvent.layout)}
      onPress={() => props.onChoose(place.key)}
      style={({ pressed }) => [
        styles.chip,
        chosen ? styles.chipChosen : pressed && styles.chipPressed,
      ]}
      testID={`new-tab-place:${place.key}`}
    >
      <Symbol name={placeSymbol(place)} size={15} tint={chosen ? color.ember : color.muted} />
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        role="caption"
        style={[styles.chipName, { color: ink }]}
      >
        {place.name}
      </AppText>
      {status === null ? null : <StatusDot tone={status.tone} />}
    </Pressable>
  );
}

/**
 * What the chosen place holds, under how many, with the one way on from it: All apps for the
 * person's own, Add app for a computer. Its chip just above names it. A computer that can't show
 * its apps shows its notice instead, and the apps it last lent stay drawn, dimmed, so the person
 * still sees what is there.
 */
function PlacePanel(props: {
  readonly metrics: TileMetrics;
  readonly onAllApps: () => void;
  readonly onComputer: (machineId: string) => void;
  readonly place: StartPagePlace;
  readonly renderItem: (item: StartPageItem, detail: string | null, detailed: boolean) => ReactNode;
}): ReactNode {
  const { place } = props;
  const machineId = place.machineId;
  const notice = startPagePlaceNotice(place);
  const action =
    place.kind === "own-apps"
      ? {
          glyph: "square.grid.2x2" as const,
          hint: "Shows every one of your apps",
          label: "All apps",
          run: props.onAllApps,
        }
      : machineId !== null && notice === null
        ? {
            glyph: "plus" as const,
            hint: `Opens ${place.name}, where its apps are added`,
            label: "Add app",
            labelFor: `Add an app on ${place.name}`,
            run: () => props.onComputer(machineId),
          }
        : null;
  // A phone that can't be shown says why on its own tile, and its row keeps a line for that.
  const detail = (item: StartPageItem) =>
    item.kind === "phone" && item.result.notReady !== undefined
      ? computerNotReadyStatus(item.result.notReady).label
      : null;
  const detailed = place.items.some((item) => detail(item) !== null);
  return (
    <>
      {notice === null ? (
        <View style={styles.head}>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={styles.count}
            tone="muted"
          >
            {startPagePlaceCount(place)}
          </AppText>
          {action === null ? null : (
            <Pressable
              accessibilityHint={action.hint}
              accessibilityLabel={"labelFor" in action ? action.labelFor : action.label}
              accessibilityRole="button"
              hitSlop={space[8]}
              onPress={action.run}
              style={({ pressed }) => [styles.action, pressed && styles.actionPressed]}
              testID="new-tab-place-action"
            >
              <Symbol name={action.glyph} size={12} tint={color.muted} weight="semibold" />
              <AppText
                maxFontSizeMultiplier={controlFontScaleLimit}
                numberOfLines={1}
                role="caption"
                tone="muted"
              >
                {action.label}
              </AppText>
            </Pressable>
          )}
        </View>
      ) : (
        <PlaceNotice
          notice={notice}
          onOpen={
            notice.tone === "attention" && machineId !== null
              ? () => props.onComputer(machineId)
              : null
          }
          place={place}
        />
      )}
      {place.items.length > 0 ? (
        <TileGrid metrics={props.metrics}>
          {place.items.map((item) => props.renderItem(item, detail(item), detailed))}
        </TileGrid>
      ) : null}
    </>
  );
}

/**
 * Why the chosen computer can't show its apps, over the apps it last lent: what kind of trouble,
 * its state in a word or two, and what to do or what it means for its apps. One that waits on its
 * owner is amber and is itself the way to the computer's page, where the steps are, as a row in
 * Settings is; one that is only away is quiet and does nothing when pressed. From an accessibility
 * text size its sign and chevron stand on a line of their own, its words the full width under them.
 */
function PlaceNotice(props: {
  readonly notice: StartPagePlaceNotice;
  readonly onOpen: (() => void) | null;
  readonly place: StartPagePlace;
}): ReactNode {
  const { notice, onOpen } = props;
  const { fontScale } = useWindowDimensions();
  const stacked = fontScale >= stackedFontScale;
  const asking = notice.tone === "attention";
  const sign = <NoticeSign sign={notice.sign} tone={notice.tone} />;
  const chevron =
    onOpen === null ? null : (
      <Symbol name="chevron.right" size={13} tint={color.amber} weight="semibold" />
    );
  const words = (
    <View style={styles.noticeWords} testID="new-tab-notice-words">
      <AppText role="secondaryMedium">{notice.title}</AppText>
      <AppText role="caption" tone={asking ? "soft" : "muted"}>
        {notice.detail}
      </AppText>
    </View>
  );
  const body = (
    <>
      {stacked ? (
        <View style={styles.noticeMarks}>
          {sign}
          {chevron}
        </View>
      ) : (
        sign
      )}
      {words}
      {stacked ? null : chevron}
    </>
  );
  const label = `${notice.title}. ${notice.detail}`;
  return (
    <View style={styles.noticeRoom}>
      {onOpen === null ? (
        <View
          accessibilityLabel={label}
          accessible
          style={[
            styles.notice,
            asking ? styles.noticeAsking : styles.noticeAway,
            stacked && styles.noticeStacked,
          ]}
          testID="new-tab-place-notice"
        >
          {body}
        </View>
      ) : (
        <Pressable
          accessibilityHint={`Opens ${props.place.name} in Settings`}
          accessibilityLabel={label}
          accessibilityRole="button"
          onPress={onOpen}
          style={({ pressed }) => [
            styles.notice,
            styles.noticeAsking,
            stacked && styles.noticeStacked,
            pressed && styles.noticeAskingPressed,
          ]}
          testID="new-tab-place-notice"
        >
          {body}
        </Pressable>
      )}
    </View>
  );
}

/** The notice's glyph on its own small plate: what kind of trouble, or a wheel while it is under way. */
function NoticeSign(props: {
  readonly sign: StartPageNoticeSign;
  readonly tone: "away" | "attention";
}): ReactNode {
  const asking = props.tone === "attention";
  return (
    <View
      style={[styles.sign, asking ? styles.signAsking : styles.signAway]}
      testID="new-tab-notice-sign"
    >
      {props.sign === "waiting" ? (
        <ActivityIndicator color={color.muted} size="small" />
      ) : (
        <Symbol
          name={noticeSymbols[props.sign]}
          size={15}
          tint={asking ? color.amber : color.muted}
          weight="medium"
        />
      )}
    </View>
  );
}

const noticeSymbols: Record<Exclude<StartPageNoticeSign, "waiting">, SFSymbolName> = {
  asleep: "moon",
  locked: "lock",
  offline: "icloud.slash",
  paused: "pause",
  permission: "hand.raised",
  problem: "exclamationmark.circle",
  setup: "gearshape",
  update: "arrow.down.circle",
};

/** Hollow while a computer is away, amber while it waits on its owner. */
function StatusDot(props: { readonly tone: "away" | "attention" }): ReactNode {
  return <View style={props.tone === "attention" ? styles.asking : styles.away} />;
}

function placeSymbol(place: StartPagePlace): SFSymbolName {
  return place.glyph === "own-apps" ? "square.grid.2x2" : computerSymbols[place.glyph];
}

const dot = 7;
const signSide = 32;

const styles = StyleSheet.create({
  action: {
    alignItems: "center",
    borderRadius: radius.full,
    flexDirection: "row",
    flexShrink: 0,
    gap: space[4],
    marginRight: -space[8],
    paddingHorizontal: space[8],
    paddingVertical: space[4],
  },
  actionPressed: { backgroundColor: color.surfacePressed },
  asking: { backgroundColor: color.amber, borderRadius: dot / 2, height: dot, width: dot },
  away: {
    borderColor: color.muted,
    borderRadius: dot / 2,
    borderWidth: 1.5,
    height: dot,
    width: dot,
  },
  chip: {
    ...material.quiet,
    alignItems: "center",
    borderRadius: radius.full,
    flexDirection: "row",
    gap: space[6],
    minHeight: 36,
    paddingHorizontal: space[12],
  },
  chipChosen: {
    backgroundColor: color.surfacePressed,
    borderColor: color.emberLine,
    borderWidth: 1,
    paddingHorizontal: space[12] - 1,
  },
  chipName: { fontWeight: "500" },
  chipPressed: { backgroundColor: color.surfacePressed },
  count: { flexShrink: 1 },
  // How many the chosen place holds on the shared edge, its way on at the far end, a finger tall.
  head: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[8],
    justifyContent: "space-between",
    minHeight: touchTarget,
    paddingHorizontal: libraryInset,
  },
  line: { alignItems: "center", gap: space[8], minHeight: touchTarget },
  // A card on the screen's gutters, as every card is: its sign inside its rim on the chips' edge
  // and the tiles' icons, its words the reading column's width once they stand under it.
  notice: {
    alignItems: "center",
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget + space[16],
    paddingHorizontal: libraryInset - StyleSheet.hairlineWidth,
    paddingVertical: space[12],
  },
  noticeAsking: { backgroundColor: color.amberWash, borderColor: color.amberLine },
  noticeAskingPressed: { backgroundColor: color.amberFill },
  noticeAway: { ...material.quiet, borderColor: color.line },
  noticeMarks: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
  },
  noticeRoom: { paddingBottom: space[8], paddingTop: space[12] },
  noticeStacked: { alignItems: "stretch", flexDirection: "column" },
  noticeWords: { flex: 1, gap: space[2], minWidth: 0 },
  sign: {
    alignItems: "center",
    borderRadius: radius.sm,
    height: signSide,
    justifyContent: "center",
    width: signSide,
  },
  signAsking: { backgroundColor: color.amberFill },
  signAway: { ...material.quiet },
});
