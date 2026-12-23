import { memo, use, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  BackHandler,
  I18nManager,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from "react-native";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { omniboxAccessibilityLabel } from "../omnibox/omnibox-placeholder.js";
import { bottomBarHeight, bottomBarRim, useBottomBar } from "../shell/bottom-bar.js";
import { bottomBarGlyph } from "../shell/bottom-bar-glyph.js";
import { TabDockRoomContext } from "../shell/tab-dock-room.js";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { GlassSurface } from "../ui/glass.js";
import { dockOffset, useKeyboardLift } from "../ui/keyboard-lift.js";
import { enter, exit } from "../ui/motion.js";
import { physicalPadding } from "../ui/physical-edges.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { estimatedDoneWidth, tabsBarFit } from "./tabs-bar-fit.js";

export interface TabsBarProps {
  /** Docked banners above the resting bar (MoveBar, NameField, reopen error). */
  readonly aboveBar?: ReactNode;
  /** Whether a browser can open here: the field names websites only then. */
  readonly browsing: boolean;
  /** Measured height of the TabList pane, for bounding the `+` menu below the head. */
  readonly containerHeight: number;
  /** Measured height of the TabList head (title / group bar / scope bar). */
  readonly headHeight: number;
  /** Measures the bar's chrome, the grid's foot. */
  readonly onChromeLayout: (event: LayoutChangeEvent) => void;
  readonly onDone: (() => void) | null;
  readonly onNewGuestTab: (() => void) | null;
  readonly onNewTab: (() => void) | null;
  readonly onReopenLast: () => void;
  readonly onSearch: () => void;
  /** True when mounted inside `BrowserTabsScreen`'s form sheet. */
  readonly sheet?: boolean;
  readonly shown: boolean;
  readonly tabDock: boolean;
  readonly topInset: number;
}

/**
 * The bottom bar of Tabs: `+` (with its long-press menu), the field that opens search, and the
 * trailing slot (`Done`, or the tab dock's room). Typing happens in search, over the grid.
 */
export const TabsBar = memo(function TabsBar(props: TabsBarProps): ReactNode {
  const { onDone, onNewGuestTab, onNewTab, onReopenLast, shown, tabDock } = props;
  const rtl = I18nManager?.isRTL === true;
  const window = useWindowDimensions();
  const bottomBar = useBottomBar();
  const dockRoom = use(TabDockRoomContext);
  const [plusMenu, setPlusMenu] = useState(false);
  const [fieldWidth, setFieldWidth] = useState<number | null>(null);
  const [doneMeasured, setDoneMeasured] = useState<number | null>(null);

  const doneWidth = doneMeasured ?? estimatedDoneWidth(window.fontScale);
  const doneRoom = onDone !== null ? doneWidth + bottomBar.gap : 0;
  const dockReserve = tabDock && dockRoom !== null ? dockRoom.reserve : 0;
  const restReserve = onDone !== null ? doneRoom : dockReserve;

  // Leaving Tabs, which Home keeps mounted, puts the `+` menu away; Android's Back does first.
  useEffect(() => {
    if (!shown) setPlusMenu(false);
  }, [shown]);
  useEffect(() => {
    if (!shown || !plusMenu) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setPlusMenu(false);
      return true;
    });
    return () => sub.remove();
  }, [plusMenu, shown]);

  // What stands over the bar and is typed into (a group's name) rides over the keyboard with it.
  const followKeyboard = !(props.sheet === true && Platform.OS === "android");
  const settle = Math.max(0, bottomBar.bottom - space[8]);
  const lift = useKeyboardLift({ follow: followKeyboard, settle });

  const fit = useMemo(
    () =>
      tabsBarFit({
        browsing: props.browsing,
        fieldWidth,
        fontScale: window.fontScale,
        gap: bottomBar.gap,
        plusWidth: bottomBarHeight,
        restReserve,
        rowWidth: bottomBar.width,
      }),
    [bottomBar.gap, bottomBar.width, fieldWidth, props.browsing, restReserve, window.fontScale],
  );

  const away = useSharedValue(0);
  const reserved = dockRoom?.reserved ?? away;
  const hasDone = onDone !== null;
  const fieldSlotStyle = useAnimatedStyle(() => ({
    marginEnd: hasDone ? doneRoom : dockReserve * reserved.value,
  }));

  const barRowHeight = space[8] + bottomBarHeight + bottomBar.bottom;
  const paneHeight = props.containerHeight > 0 ? props.containerHeight : window.height;
  const topClearance = Math.max(props.topInset, props.headHeight) + space[8];

  const plusMenuMaxHeightStyle = useAnimatedStyle(() => {
    const dy = dockOffset(lift.follow, lift.height.value, lift.progress.value, lift.settle);
    const available = paneHeight - topClearance - barRowHeight - space[16] + dy;
    return { maxHeight: Math.max(touchTarget + space[8], available) };
  });

  const measureField = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.width);
    setFieldWidth((current) => (current === next ? current : next));
  }, []);
  const measureDone = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.width);
    if (next > 0) setDoneMeasured((current) => (current === next ? current : next));
  }, []);
  const handleReopen = useCallback(() => {
    setPlusMenu(false);
    onReopenLast();
  }, [onReopenLast]);
  const handleGuest = useMemo(
    () =>
      onNewGuestTab === null
        ? null
        : () => {
            setPlusMenu(false);
            onNewGuestTab();
          },
    [onNewGuestTab],
  );

  const barPad = useMemo(
    () => physicalPadding(bottomBar.left, bottomBar.right, rtl),
    [bottomBar.left, bottomBar.right, rtl],
  );
  const trailingEnd = rtl ? bottomBar.left : bottomBar.right;
  const plusMenuStart = Math.max(
    space[12],
    bottomBar.margin + (rtl ? bottomBar.right : bottomBar.left),
  );

  return (
    <Animated.View pointerEvents="box-none" style={[styles.chrome, lift.style]}>
      {plusMenu ? (
        <PlusMenu
          maxHeightStyle={plusMenuMaxHeightStyle}
          maxWidth={Math.max(180, Math.min(280, bottomBar.width))}
          onClose={() => setPlusMenu(false)}
          onGuest={handleGuest}
          onReopen={handleReopen}
          start={plusMenuStart}
        />
      ) : null}

      <View onLayout={props.onChromeLayout} pointerEvents="box-none">
        {props.aboveBar}
        <View
          pointerEvents="box-none"
          style={[styles.bar, bottomBar.column, barPad, { paddingBottom: bottomBar.bottom }]}
          testID="tabs-bar"
        >
          <GlassSurface
            interactive
            shape="capsule"
            style={[styles.round, { marginEnd: bottomBar.gap }]}
            tint={color.floatTint}
          >
            <Pressable
              accessibilityActions={[
                { label: "Reopen closed tab", name: "reopen" },
                ...(handleGuest === null ? [] : [{ label: "New Guest tab", name: "guest" }]),
              ]}
              accessibilityHint="Opens a new tab. Hold for a closed tab or a Guest tab."
              accessibilityLabel="New tab"
              accessibilityRole="button"
              accessibilityState={{ disabled: onNewTab === null }}
              onAccessibilityAction={(event) => {
                if (event.nativeEvent.actionName === "reopen") handleReopen();
                else if (event.nativeEvent.actionName === "guest") handleGuest?.();
              }}
              onLongPress={() => {
                // A group's name may be being typed over the bar.
                Keyboard.dismiss();
                setPlusMenu(true);
              }}
              onPress={() => onNewTab?.()}
              style={({ pressed }) => [styles.roundPress, pressed && styles.pressed]}
              testID="tabs-new-tab"
            >
              <Symbol
                name="plus"
                size={bottomBarGlyph.size}
                tint={onNewTab === null ? color.muted : color.text}
                weight={bottomBarGlyph.weight}
              />
            </Pressable>
          </GlassSurface>

          <Animated.View
            onLayout={measureField}
            style={[styles.searchSlot, fieldSlotStyle]}
            testID="tabs-search-slot"
          >
            <GlassSurface interactive shape="capsule" style={styles.search} tint={color.floatTint}>
              <Pressable
                accessibilityLabel={omniboxAccessibilityLabel(props.browsing)}
                accessibilityRole="search"
                onPress={props.onSearch}
                style={({ pressed }) => [styles.searchPress, pressed && styles.pressed]}
                testID="tabs-search"
              >
                <Symbol name="magnifyingglass" size={15} tint={color.muted} />
                <AppText
                  maxFontSizeMultiplier={controlFontScaleLimit}
                  numberOfLines={1}
                  role="secondary"
                  style={styles.searchWords}
                  tone="soft"
                >
                  {fit.placeholder}
                </AppText>
              </Pressable>
            </GlassSurface>
          </Animated.View>

          {onDone === null ? null : (
            <View
              onLayout={measureDone}
              style={[styles.trailingAction, { end: trailingEnd }]}
              testID="tabs-done-slot"
            >
              <Pressable
                accessibilityLabel="Done"
                accessibilityRole="button"
                onPress={onDone}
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
            </View>
          )}
        </View>
      </View>
    </Animated.View>
  );
});

/** What holding `+` offers: the last closed tab back, or a blank Guest tab. */
function PlusMenu(props: {
  readonly maxHeightStyle: ReturnType<typeof useAnimatedStyle>;
  readonly maxWidth: number;
  readonly onClose: () => void;
  readonly onGuest: (() => void) | null;
  readonly onReopen: () => void;
  readonly start: number;
}): ReactNode {
  return (
    <>
      <Pressable
        accessibilityLabel="Close menu"
        accessibilityRole="button"
        onPress={props.onClose}
        style={styles.backdrop}
      />
      <Animated.View
        entering={enter}
        exiting={exit}
        style={[
          styles.popover,
          {
            marginStart: props.start,
            maxWidth: props.maxWidth,
            minWidth: Math.min(220, props.maxWidth),
          },
          props.maxHeightStyle,
        ]}
        testID="tabs-plus-menu"
      >
        <GlassSurface style={styles.popoverGlass} tint={color.floatTint}>
          <ScrollView
            bounces={false}
            showsVerticalScrollIndicator={false}
            style={styles.menuScroll}
          >
            <MenuLine icon="clock" label="Reopen closed tab" onPress={props.onReopen} />
            {props.onGuest === null ? null : (
              <MenuLine icon="person.crop.circle" label="New Guest tab" onPress={props.onGuest} />
            )}
          </ScrollView>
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
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        role="secondary"
        style={styles.menuLineText}
      >
        {props.label}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  backdrop: { bottom: -2000, left: 0, position: "absolute", right: 0, top: -2000 },
  bar: {
    alignItems: "center",
    flexDirection: "row",
    paddingTop: space[8],
  },
  chrome: { bottom: 0, left: 0, position: "absolute", right: 0 },
  done: {
    alignItems: "center",
    backgroundColor: color.ember,
    borderRadius: radius.full,
    height: bottomBarHeight,
    justifyContent: "center",
    paddingHorizontal: space[16],
  },
  doneText: { color: color.inkOnEmber, fontWeight: "600" },
  menuLine: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[10],
    minHeight: touchTarget,
    paddingHorizontal: space[14],
    paddingVertical: space[6],
  },
  menuLinePressed: { backgroundColor: color.surfacePressed },
  menuLineText: { flexShrink: 1 },
  // Scroll only when the actions outgrow the space above the button.
  menuScroll: { flexGrow: 0 },
  popover: { alignSelf: "flex-start", marginBottom: space[8] },
  popoverGlass: { flexShrink: 1, overflow: "hidden", paddingVertical: space[4] },
  pressed: { opacity: 0.72 },
  round: {
    borderColor: color.lineStrong,
    borderWidth: bottomBarRim,
    height: bottomBarHeight,
    width: bottomBarHeight,
  },
  roundPress: { alignItems: "center", flex: 1, justifyContent: "center" },
  search: {
    borderColor: color.lineStrong,
    borderWidth: bottomBarRim,
    height: bottomBarHeight,
  },
  searchPress: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    gap: space[6],
    paddingHorizontal: space[14],
  },
  searchSlot: { flex: 1, minWidth: 0 },
  searchWords: { flexShrink: 1 },
  trailingAction: { position: "absolute", top: space[8] },
});
