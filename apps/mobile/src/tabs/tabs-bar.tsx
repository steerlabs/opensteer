import type { HostClient, StartPageResult } from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import {
  memo,
  use,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  BackHandler,
  FlatList,
  I18nManager,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type TextInputInstance,
} from "react-native";
import Animated, {
  Easing,
  Extrapolation,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { BrowseWith } from "../omnibox/browse-with.js";
import { OmniboxField } from "../omnibox/omnibox-field.js";
import {
  omniboxAccessibilityHint,
  omniboxAccessibilityLabel,
} from "../omnibox/omnibox-placeholder.js";
import { MatchRow } from "../omnibox/omnibox-rows.js";
import { useOmnibox } from "../omnibox/use-omnibox.js";
import { bottomBarHeight, bottomBarRim, useBottomBar } from "../shell/bottom-bar.js";
import { bottomBarGlyph } from "../shell/bottom-bar-glyph.js";
import { TabDockRoomContext, useTabDockYield } from "../shell/tab-dock-room.js";
import { useDockFocus } from "../shell/use-dock-focus.js";
import { color, controlFontScaleLimit, radius, space, touchTarget, type } from "../theme.js";
import { ActionLine } from "../ui/action-line.js";
import { GlassSurface } from "../ui/glass.js";
import { dockOffset, useKeyboardLift } from "../ui/keyboard-lift.js";
import { appear, duration, enter, exit } from "../ui/motion.js";
import { physicalPadding } from "../ui/physical-edges.js";
import { AppText } from "../ui/primitives.js";
import { ClearSearch } from "../ui/search-field.js";
import { Symbol } from "../ui/symbol.js";
import { estimatedCancelWidth, estimatedDoneWidth, tabsBarFit } from "./tabs-bar-fit.js";

/** Tabs shows up to 12 ranked matches in its bottom-anchored results sheet. */
const tabsResultLimit = 12;

/** Matches `TabDockLayer`'s own curve so the field edge and dock move as one transition. */
const barEasing = Easing.out(Easing.cubic);

export interface TabsBarOverlayState {
  /** Field is focused or holds a query (cancels a pending Move, dismisses toasts, yields the dock). */
  readonly engaged: boolean;
  /** Results list and scrim are over the grid (hides grid from screen readers and hides above-bar banners). */
  readonly typing: boolean;
}

export interface TabsBarProps {
  /** Docked banners above the resting bar (MoveBar, NameField, reopen error). */
  readonly aboveBar?: ReactNode;
  /** Measured height of the TabList pane, for bounding the results sheet below the head. */
  readonly containerHeight: number;
  readonly deploymentId: string;
  /** Measured height of the TabList head (title / group bar / scope bar). */
  readonly headHeight: number;
  readonly hostClient: HostClient;
  /** Measures the resting bar chrome so the grid's bottom padding stays constant while typing. */
  readonly onChromeLayout: (event: LayoutChangeEvent) => void;
  readonly onDone: (() => void) | null;
  readonly onNewGuestTab: (() => void) | null;
  readonly onNewTab: (() => void) | null;
  readonly onOpen: (tabId: TabId) => void;
  readonly onOverlay: (state: TabsBarOverlayState) => void;
  readonly onReopenLast: () => void;
  /** Task-scoped tab IDs ranked ahead of ties while "This task" is on. */
  readonly preferredPlaceKeys: ReadonlySet<string> | null;
  /** True when mounted inside `BrowserTabsScreen`'s form sheet. */
  readonly sheet?: boolean;
  readonly shown: boolean;
  readonly tabDock: boolean;
  readonly topInset: number;
}

/**
 * The bottom bar of Tabs, owning the unified omnibox, its scrim and inverted results list,
 * `Browse with`, `+` (with its long-press menu) and the trailing slot (`Cancel`, `Done`, or
 * the tab dock's room). Memoized and self-contained so typing never re-renders the tab grid.
 */
export const TabsBar = memo(function TabsBar(props: TabsBarProps): ReactNode {
  const {
    deploymentId,
    hostClient,
    onDone,
    onNewGuestTab,
    onNewTab,
    onOpen,
    onOverlay,
    onReopenLast,
    preferredPlaceKeys,
    shown,
    tabDock,
  } = props;
  const actionId = useId();
  const actionKey = `tabs-omnibox:${actionId}`;
  const isFocused = useIsFocused();
  const navigation = useNavigation();
  const rtl = I18nManager?.isRTL === true;
  const window = useWindowDimensions();
  const bottomBar = useBottomBar();
  const dockRoom = use(TabDockRoomContext);
  const inputRef = useRef<TextInputInstance>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const [query, setQuery] = useState("");
  const [plusMenu, setPlusMenu] = useState(false);
  const [fieldWidth, setFieldWidth] = useState<number | null>(null);
  const [cancelMeasured, setCancelMeasured] = useState<number | null>(null);
  const [doneMeasured, setDoneMeasured] = useState<number | null>(null);
  const [aboveRowHeight, setAboveRowHeight] = useState(0);

  const search = useDockFocus(shown, inputRef);
  const engaged = search.focused || query !== "";
  const typing = query.trim() !== "";
  const dockActive = tabDock && shown;
  useTabDockYield(dockActive && engaged);

  const cancelWidth = cancelMeasured ?? estimatedCancelWidth(window.fontScale);
  const doneWidth = doneMeasured ?? estimatedDoneWidth(window.fontScale);
  const cancelRoom = cancelWidth + bottomBar.gap;
  const doneRoom = onDone !== null ? doneWidth + bottomBar.gap : 0;
  const dockReserve = tabDock && dockRoom !== null ? dockRoom.reserve : 0;
  const restReserve = onDone !== null ? doneRoom : dockReserve;

  const shownRef = useRef(shown);
  const focusedRef = useRef(isFocused);
  useEffect(() => {
    shownRef.current = shown;
    focusedRef.current = isFocused;
  }, [isFocused, shown]);

  const isCurrent = useCallback(
    () =>
      mounted.current &&
      shownRef.current &&
      (navigation.isFocused?.() ?? focusedRef.current) &&
      hostClient.getSnapshot().deploymentId === deploymentId,
    [deploymentId, hostClient, navigation],
  );
  const resetInstant = useCallback(() => {
    setQuery("");
    setPlusMenu(false);
    search.reset();
    inputRef.current?.blur();
    Keyboard.dismiss();
  }, [search]);
  const handleShow = useCallback(
    (tabId: TabId) => {
      onOpen(tabId);
      resetInstant();
    },
    [onOpen, resetInstant],
  );

  const omnibox = useOmnibox({
    viewport: { width: Math.round(window.width), height: Math.round(window.height) },
    actionKey,
    active: engaged,
    deploymentId,
    hostClient,
    isCurrent,
    lead: "open-tab",
    limit: tabsResultLimit,
    onShow: handleShow,
    preferredPlaceKeys,
    query,
  });

  const cancel = useCallback(() => {
    omnibox.dismiss();
    resetInstant();
  }, [omnibox, resetInstant]);

  // Invalidate any in-flight open the moment navigation blurs, before passive effects commit.
  useEffect(() => navigation.addListener?.("blur", cancel), [cancel, navigation]);

  // Leaving Tabs (which Home keeps mounted) or losing screen focus resets the omnibox and any menu
  // cleanly and invalidates any in-flight open.
  const wasActiveSurface = useRef(shown && isFocused);
  useEffect(() => {
    const activeSurface = shown && isFocused;
    if (wasActiveSurface.current && !activeSurface) {
      if (engaged || plusMenu) {
        omnibox.dismiss();
        resetInstant();
      } else {
        omnibox.dismiss();
      }
    }
    wasActiveSurface.current = activeSurface;
  }, [engaged, isFocused, omnibox, plusMenu, resetInstant, shown]);

  // Report overlay transitions to TabList only when engaged or typing actually flips.
  const lastOverlay = useRef<TabsBarOverlayState>({ engaged: false, typing: false });
  useEffect(() => {
    if (lastOverlay.current.engaged === engaged && lastOverlay.current.typing === typing) return;
    lastOverlay.current = { engaged, typing };
    onOverlay({ engaged, typing });
  }, [engaged, onOverlay, typing]);

  // Android Back gives the `+` popover first refusal (even at rest), then cancels an engaged
  // omnibox once results are up, and unsubscribes immediately after so the next Back navigates.
  useEffect(() => {
    if (!shown || !isFocused || (!plusMenu && !engaged)) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (plusMenu) {
        setPlusMenu(false);
        return true;
      }
      cancel();
      return true;
    });
    return () => sub.remove();
  }, [cancel, engaged, isFocused, plusMenu, shown]);

  // Announce result counts to screen readers after typing pauses briefly.
  useEffect(() => {
    if (!typing) return;
    const count = omnibox.results.length;
    const timer = setTimeout(() => {
      AccessibilityInfo.announceForAccessibility?.(
        count === 0 ? "No results" : count === 1 ? "1 result" : `${count} results`,
      );
    }, 600);
    return () => clearTimeout(timer);
  }, [omnibox.results.length, typing]);

  // Keyboard lift on UI thread: FlatList never re-lays out when the keyboard rises or falls.
  const followKeyboard = !(props.sheet === true && Platform.OS === "android");
  const settle = Math.max(0, bottomBar.bottom - space[8]);
  const lift = useKeyboardLift({ follow: followKeyboard, settle });

  // One shared value drives the field edge, Cancel/Done crossfade, and narrow-phone `+` collapse.
  const engage = useSharedValue(engaged ? 1 : 0);
  useEffect(() => {
    engage.value = withTiming(engaged ? 1 : 0, { duration: duration.enter, easing: barEasing });
  }, [engage, engaged]);

  const fit = useMemo(
    () =>
      tabsBarFit({
        browsing: omnibox.browsing,
        cancelRoom,
        fieldWidth,
        fontScale: window.fontScale,
        gap: bottomBar.gap,
        plusWidth: bottomBarHeight,
        restReserve,
        rowWidth: bottomBar.width,
      }),
    [
      bottomBar.gap,
      bottomBar.width,
      cancelRoom,
      fieldWidth,
      omnibox.browsing,
      restReserve,
      window.fontScale,
    ],
  );

  const away = useSharedValue(0);
  const reserved = dockRoom?.reserved ?? away;
  const collapsePlus = fit.collapsePlus;
  const hasDone = onDone !== null;

  const plusStyle = useAnimatedStyle(() => {
    const collapse = collapsePlus ? engage.value : 0;
    return {
      marginEnd: bottomBar.gap * (1 - collapse),
      opacity: interpolate(collapse, [0, 0.6], [1, 0], Extrapolation.CLAMP),
      width: bottomBarHeight * (1 - collapse),
    };
  });

  const fieldSlotStyle = useAnimatedStyle(() => {
    const endRoom = hasDone
      ? doneRoom * (1 - engage.value) + cancelRoom * engage.value
      : dockReserve * reserved.value + cancelRoom * engage.value;
    return { marginEnd: endRoom };
  });

  const cancelStyle = useAnimatedStyle(() => ({
    opacity: interpolate(engage.value, [0.35, 1], [0, 1], Extrapolation.CLAMP),
    transform: [{ translateX: (1 - engage.value) * (rtl ? -space[8] : space[8]) }],
  }));

  const doneStyle = useAnimatedStyle(() => ({
    opacity: interpolate(engage.value, [0, 0.5], [1, 0], Extrapolation.CLAMP),
  }));

  const barRowHeight = space[8] + bottomBarHeight + bottomBar.bottom;
  const hasAboveRow = typing && (omnibox.line !== null || omnibox.showBrowseWith);
  const estimatedAboveRow =
    (omnibox.showBrowseWith ? touchTarget + space[4] : 0) +
    (omnibox.line !== null ? touchTarget + space[4] : 0);
  const effectiveAboveRow = hasAboveRow
    ? aboveRowHeight > 0
      ? aboveRowHeight
      : estimatedAboveRow
    : 0;
  const resultsBottom = barRowHeight + effectiveAboveRow + space[8];
  const paneHeight = props.containerHeight > 0 ? props.containerHeight : window.height;
  const topClearance = Math.max(props.topInset, props.headHeight) + space[8];

  const resultsMaxHeightStyle = useAnimatedStyle(() => {
    const dy = dockOffset(lift.follow, lift.height.value, lift.progress.value, lift.settle);
    const available = paneHeight - topClearance - resultsBottom + dy;
    return { maxHeight: Math.max(touchTarget + space[8], available) };
  });

  const plusMenuMaxHeightStyle = useAnimatedStyle(() => {
    const dy = dockOffset(lift.follow, lift.height.value, lift.progress.value, lift.settle);
    const available = paneHeight - topClearance - barRowHeight - effectiveAboveRow - space[16] + dy;
    return { maxHeight: Math.max(touchTarget + space[8], available) };
  });

  const measureField = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.width);
    setFieldWidth((current) => (current === next ? current : next));
  }, []);
  const measureCancel = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.width);
    if (next > 0) setCancelMeasured((current) => (current === next ? current : next));
  }, []);
  const measureDone = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.width);
    if (next > 0) setDoneMeasured((current) => (current === next ? current : next));
  }, []);
  const measureAboveRow = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height);
    setAboveRowHeight((current) => (current === next ? current : next));
  }, []);
  const { onChromeLayout } = props;
  const handleChromeLayout = useCallback(
    (event: LayoutChangeEvent) => {
      if (!typing) onChromeLayout(event);
    },
    [onChromeLayout, typing],
  );

  const handleFocus = useCallback(() => {
    setPlusMenu(false);
    search.onFocus();
  }, [search]);
  const handleBlur = useCallback(() => {
    search.onBlur();
  }, [search]);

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

  const renderResult = useCallback(
    ({ item, index }: { readonly item: StartPageResult; readonly index: number }) => (
      <MatchRow
        default={index === 0}
        hostClient={hostClient}
        onChoose={omnibox.choose}
        opening={omnibox.openingKey === item.key}
        profileId={omnibox.profileId}
        result={item}
        separated={index < omnibox.results.length - 1}
      />
    ),
    [hostClient, omnibox.choose, omnibox.openingKey, omnibox.profileId, omnibox.results.length],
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

  const emptyWords = omnibox.browsing
    ? "Nothing matches."
    : `No tabs or apps match “${query.trim()}”.`;

  return (
    <Animated.View pointerEvents="box-none" style={[styles.chrome, lift.style]}>
      {typing ? (
        <Animated.View entering={appear} exiting={exit} style={styles.scrimWrap}>
          <Pressable
            accessibilityLabel="Close search results"
            accessibilityRole="button"
            onPress={cancel}
            style={styles.scrim}
            testID="tabs-omnibox-scrim"
          />
        </Animated.View>
      ) : null}

      {/* Keep the native parent even without results. Otherwise Fabric flattens this view
          until it becomes modal, detaching the focused input on the first character. */}
      <View accessibilityViewIsModal={typing} collapsable={false} pointerEvents="box-none">
        {typing ? (
          <Animated.View
            entering={enter}
            exiting={exit}
            pointerEvents="box-none"
            style={[styles.resultsAnchor, { bottom: resultsBottom }]}
          >
            <View pointerEvents="box-none" style={[bottomBar.column, barPad]}>
              <Animated.View
                style={[styles.resultsCard, resultsMaxHeightStyle]}
                testID="tabs-omnibox-results"
              >
                {omnibox.results.length === 0 ? (
                  <View style={styles.emptyResults}>
                    <AppText role="secondary" tone="muted">
                      {emptyWords}
                    </AppText>
                  </View>
                ) : (
                  <FlatList
                    data={omnibox.results}
                    inverted
                    keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
                    keyboardShouldPersistTaps="handled"
                    keyExtractor={resultKey}
                    renderItem={renderResult}
                    showsVerticalScrollIndicator={false}
                  />
                )}
              </Animated.View>
            </View>
          </Animated.View>
        ) : null}

        {hasAboveRow ? (
          <Animated.View
            entering={enter}
            exiting={exit}
            onLayout={measureAboveRow}
            pointerEvents="box-none"
            style={[styles.aboveRow, bottomBar.column, barPad]}
          >
            {omnibox.line === null ? null : (
              <ActionLine line={omnibox.line} onDismiss={omnibox.dismiss} />
            )}
            {omnibox.showBrowseWith && omnibox.selected !== null ? (
              <BrowseWith
                onPick={omnibox.pick}
                profiles={omnibox.profiles}
                selected={omnibox.selected}
                testID="tabs-browse-with"
              />
            ) : null}
          </Animated.View>
        ) : null}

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

        <View onLayout={handleChromeLayout} pointerEvents="box-none">
          {typing ? null : props.aboveBar}
          <View
            pointerEvents="box-none"
            style={[styles.bar, bottomBar.column, barPad, { paddingBottom: bottomBar.bottom }]}
            testID="tabs-bar"
          >
            <Animated.View
              accessibilityElementsHidden={collapsePlus && engaged}
              importantForAccessibility={collapsePlus && engaged ? "no-hide-descendants" : "auto"}
              pointerEvents={collapsePlus && engaged ? "none" : "auto"}
              style={[styles.plusWrap, plusStyle]}
              testID="tabs-plus-slot"
            >
              <GlassSurface interactive shape="capsule" style={styles.round}>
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
                    inputRef.current?.blur();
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
            </Animated.View>

            <Animated.View
              onLayout={measureField}
              style={[styles.searchSlot, fieldSlotStyle]}
              testID="tabs-search-slot"
            >
              <GlassSurface shape="capsule" style={styles.search}>
                {omnibox.openingKey !== null ? (
                  <ActivityIndicator color={color.muted} size="small" />
                ) : (
                  <Symbol name="magnifyingglass" size={15} tint={color.muted} />
                )}
                <OmniboxField
                  accessibilityHint={omniboxAccessibilityHint}
                  accessibilityLabel={omniboxAccessibilityLabel(omnibox.browsing)}
                  onBlur={handleBlur}
                  onChangeText={setQuery}
                  onFocus={handleFocus}
                  onSubmitEditing={omnibox.submit}
                  placeholder={fit.placeholder}
                  ref={inputRef}
                  style={styles.searchInput}
                  testID="tabs-omnibox-field"
                  value={query}
                />
                {Platform.OS === "ios" || query === "" ? null : (
                  <ClearSearch onClear={() => setQuery("")} />
                )}
              </GlassSurface>
            </Animated.View>

            {onDone === null ? null : (
              <Animated.View
                accessibilityElementsHidden={engaged}
                importantForAccessibility={engaged ? "no-hide-descendants" : "auto"}
                onLayout={measureDone}
                pointerEvents={engaged ? "none" : "auto"}
                style={[styles.trailingAction, { end: trailingEnd }, doneStyle]}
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
              </Animated.View>
            )}

            <Animated.View
              accessibilityElementsHidden={!engaged}
              importantForAccessibility={engaged ? "auto" : "no-hide-descendants"}
              onLayout={measureCancel}
              pointerEvents={engaged ? "auto" : "none"}
              style={[styles.trailingAction, { end: trailingEnd }, cancelStyle]}
              testID="tabs-cancel-slot"
            >
              <GlassSurface interactive shape="capsule" style={styles.cancelGlass}>
                <Pressable
                  accessibilityHint="Clears the search and closes results"
                  accessibilityLabel="Cancel"
                  accessibilityRole="button"
                  onPress={cancel}
                  style={({ pressed }) => [styles.cancelPress, pressed && styles.pressed]}
                >
                  <AppText
                    maxFontSizeMultiplier={controlFontScaleLimit}
                    numberOfLines={1}
                    role="secondaryMedium"
                  >
                    Cancel
                  </AppText>
                </Pressable>
              </GlassSurface>
            </Animated.View>
          </View>
        </View>
      </View>
    </Animated.View>
  );
});

const resultKey = (item: StartPageResult) => item.key;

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
        <GlassSurface style={styles.popoverGlass}>
          <ScrollView bounces={false} showsVerticalScrollIndicator={false}>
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
  aboveRow: { gap: space[4], paddingBottom: space[4] },
  backdrop: { bottom: -2000, left: 0, position: "absolute", right: 0, top: -2000 },
  bar: {
    alignItems: "center",
    flexDirection: "row",
    paddingTop: space[8],
  },
  cancelGlass: {
    borderColor: color.lineStrong,
    borderWidth: bottomBarRim,
    height: bottomBarHeight,
  },
  cancelPress: {
    alignItems: "center",
    flex: 1,
    justifyContent: "center",
    paddingHorizontal: space[16],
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
  emptyResults: { alignItems: "center", paddingHorizontal: space[16], paddingVertical: space[20] },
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
  plusWrap: { height: bottomBarHeight, overflow: "hidden" },
  popover: { alignSelf: "flex-start", marginBottom: space[8] },
  popoverGlass: { overflow: "hidden", paddingVertical: space[4] },
  pressed: { opacity: 0.72 },
  resultsAnchor: { alignItems: "center", left: 0, position: "absolute", right: 0 },
  resultsCard: {
    backgroundColor: color.surface,
    borderColor: color.line,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  round: {
    borderColor: color.lineStrong,
    borderWidth: bottomBarRim,
    height: bottomBarHeight,
    width: bottomBarHeight,
  },
  roundPress: { alignItems: "center", flex: 1, justifyContent: "center" },
  scrim: { backgroundColor: color.scrimOverlay, flex: 1 },
  scrimWrap: { bottom: -2000, left: 0, position: "absolute", right: 0, top: -2000 },
  search: {
    alignItems: "center",
    borderColor: color.lineStrong,
    borderWidth: bottomBarRim,
    flexDirection: "row",
    gap: space[6],
    height: bottomBarHeight,
    paddingHorizontal: space[14],
  },
  searchInput: { ...type.secondary, color: color.text, flex: 1, minWidth: 0, paddingVertical: 0 },
  searchSlot: { flex: 1, minWidth: 0 },
  trailingAction: { position: "absolute", top: space[8] },
});
