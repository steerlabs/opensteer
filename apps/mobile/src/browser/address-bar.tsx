import type { HostClient } from "@opensteer/client/host";
import { memo, useCallback, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, TextInput, View, useWindowDimensions } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  FadeIn,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { bottomBarHeight } from "../shell/bottom-bar-metrics.js";
import {
  color,
  controlFontScaleLimit,
  headerFontScaleLimit,
  radius,
  space,
  touchTarget,
} from "../theme.js";
import { HostLine } from "../ui/address-text.js";
import { FaviconImage } from "../ui/favicon-image.js";
import { AppText, StatusDot } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { ActivityLine } from "./activity-line.js";
import { useTabProgress } from "./local-tabs.js";
import { PlaceAgentPill } from "./place-agent-pill.js";
import { leadPlaceStanding, useRankedPlaceAgents } from "./place-agents.js";
import { MiniLayer, ShrinkFade, ShrinkLabel, ToolbarCapsule } from "./toolbar.js";
import type { PhoneBrowserManager } from "../phone-browser/manager.js";
import { selectTabProgress, usePhoneTabSelector } from "../phone-browser/presentation.js";

/** Leaf subscriber for loading progress so fractional ticks never re-render the browser tree. */
const LoadingProgressLine = memo(function LoadingProgressLine(props: {
  readonly hostClient: HostClient;
  readonly localManager: PhoneBrowserManager | null;
  readonly tabId: string;
  readonly progress?: number | null;
}): ReactNode {
  const localProgress = usePhoneTabSelector(props.localManager, props.tabId, selectTabProgress);
  const listedProgress = useTabProgress(
    props.hostClient,
    props.localManager === null ? props.tabId : null,
  );
  const progress =
    props.localManager !== null ? localProgress : (props.progress ?? listedProgress ?? null);
  return <ActivityLine tone="loading" progress={progress} />;
});

/** How far the address is dragged before letting go moves to the next tab. */
const switchDistance = 56;

/**
 * The page itself, in the bar: where the page is wide, the way back through its
 * history, then its address on one clean line (site + favicon), and on the
 * trailing edge the inline Ask / Agent pill (`PlaceAgentPill`). Tapping the
 * site edits the address; tapping the pill opens "In this tab" or starts a new
 * task; dragging the capsule sideways moves to the next or previous tab, as
 * Safari's does. A line along its bottom edge says what is happening in the
 * page: the page loading, or an agent acting in it. The device a page runs on,
 * where that is not this phone, is in the page's More.
 */
export const AddressCapsule = memo(function AddressCapsule(props: {
  readonly acting: boolean;
  /** Given where the page's history has room beside the address; otherwise it is in the page's menu. */
  readonly back: {
    readonly enabled: boolean;
    readonly onPress: () => void;
    readonly onLongPress?: (() => void) | undefined;
  } | null;
  /** Arrived here from another tab, so the address fades in as the page does. */
  readonly arriving?: boolean;
  readonly favicon: string | null;
  /** Given where Forward has room beside Back; otherwise it is in the page's menu. */
  readonly forward: {
    readonly enabled: boolean;
    readonly onPress: () => void;
    readonly onLongPress?: (() => void) | undefined;
  } | null;
  /** Hides the trailing Ask / Agent pill when a conversation is already open beside this page. */
  readonly hideAgentPill?: boolean;
  readonly loading: boolean;
  readonly localManager?: PhoneBrowserManager | null;
  readonly progress?: number | null;
  readonly onEdit: () => void;
  /** Given while there is a tab that way to move to. */
  readonly onSwitch: ((direction: -1 | 1) => void) | null;
  /** The tab, whose Ask / Agent pill sits at the capsule's trailing edge. */
  readonly place: { readonly hostClient: HostClient; readonly tabId: string };
  readonly secure: boolean;
  readonly site: string | null;
  /** Wide bars show the lead task's title inside the agent pill; compact phones stay concise. */
  readonly wide?: boolean;
}): ReactNode {
  const latest = useRef(props.onSwitch);
  latest.current = props.onSwitch;
  const switchTab = useCallback((direction: -1 | 1) => latest.current?.(direction), []);
  const canSwitch = props.onSwitch !== null;
  const drag = useSharedValue(0);
  const swipe = usePanGesture({
    activeOffsetX: [-12, 12],
    enabled: canSwitch,
    failOffsetY: [-10, 10],
    onDeactivate: (event) => {
      "worklet";
      if (Math.abs(event.translationX) > switchDistance)
        scheduleOnRN(switchTab, event.translationX < 0 ? 1 : -1);
      drag.value = withSpring(0, { damping: 22, stiffness: 260 });
    },
    onUpdate: (event) => {
      "worklet";
      // Resisted, so the address follows the finger but never leaves the bar.
      drag.value = event.translationX * 0.55;
    },
  });
  const moved = useAnimatedStyle(() => ({ transform: [{ translateX: drag.value }] }));
  const reduceMotion = useReducedMotion();
  const [visibleHostWidth, setVisibleHostWidth] = useState<number | null>(null);
  const ranked = useRankedPlaceAgents(props.place.hostClient, props.place.tabId);
  const standing = leadPlaceStanding(ranked);
  const placeholder = "Search or enter address";
  const address = props.site === null ? "Address" : `Address, ${props.site}`;
  const glyph =
    props.favicon !== null ? (
      <FaviconImage favicon={props.favicon} style={styles.favicon} />
    ) : props.secure ? (
      <Symbol name="lock" size={12} tint={color.muted} weight="semibold" />
    ) : null;
  const miniLabelNode =
    props.site === null ? (
      <AppText
        maxFontSizeMultiplier={headerFontScaleLimit}
        numberOfLines={1}
        role="captionMedium"
        style={styles.siteText}
        tone="muted"
      >
        {placeholder}
      </AppText>
    ) : (
      <HostLine
        host={props.site}
        maxFontSizeMultiplier={headerFontScaleLimit}
        oneLine
        role="captionMedium"
        style={styles.siteText}
      />
    );
  const miniDot =
    standing === null ? null : (
      <StatusDot size={6} tone={standing === "needs-you" ? "amber" : "green"} />
    );
  const miniLine = props.loading ? (
    <ActivityLine inset={space[8]} tone="loading" />
  ) : props.acting || standing === "acting" ? (
    <ActivityLine inset={space[8]} tone="acting" />
  ) : null;
  return (
    <GestureDetector gesture={swipe}>
      <View style={styles.slot}>
        <ToolbarCapsule>
          {props.back === null ? null : (
            <ShrinkFade>
              <PageHistoryButton
                enabled={props.back.enabled}
                label="Previous page"
                onPress={props.back.onPress}
                onLongPress={props.back.onLongPress}
                symbol="arrow.left"
              />
            </ShrinkFade>
          )}
          {props.forward === null ? null : (
            <ShrinkFade>
              <PageHistoryButton
                enabled={props.forward.enabled}
                label="Next page"
                onPress={props.forward.onPress}
                onLongPress={props.forward.onLongPress}
                symbol="arrow.right"
              />
            </ShrinkFade>
          )}
          <Pressable
            accessibilityHint={
              canSwitch
                ? "Edits the address. Swipe sideways for the next tab."
                : "Edits the address"
            }
            accessibilityLabel={address}
            accessibilityRole="button"
            onPress={props.onEdit}
            style={({ pressed }) => [
              styles.address,
              props.back === null && styles.addressLeading,
              pressed && styles.pressed,
            ]}
          >
            <Animated.View
              {...(props.arriving === true && !reduceMotion ? { entering: arrive } : {})}
              style={[styles.site, moved]}
            >
              {glyph === null ? null : <ShrinkFade>{glyph}</ShrinkFade>}
              <ShrinkLabel
                style={styles.siteText}
                visibleWidth={props.site === null ? null : visibleHostWidth}
              >
                {props.site === null ? (
                  <AppText
                    maxFontSizeMultiplier={headerFontScaleLimit}
                    numberOfLines={1}
                    role="secondaryMedium"
                    style={styles.siteText}
                    tone="muted"
                  >
                    {placeholder}
                  </AppText>
                ) : (
                  // One line, as a browser's bar: the host plain, giving up its start and
                  // keeping the end that says whose it is. The whole address is in the field
                  // it opens.
                  <HostLine
                    host={props.site}
                    maxFontSizeMultiplier={headerFontScaleLimit}
                    oneLine
                    onVisibleWidth={setVisibleHostWidth}
                    role="secondaryMedium"
                    style={styles.siteText}
                  />
                )}
              </ShrinkLabel>
            </Animated.View>
          </Pressable>
          <ShrinkFade style={props.wide === true ? styles.agentFadeWide : undefined}>
            <PlaceAgentPill
              hidden={props.hideAgentPill}
              hostClient={props.place.hostClient}
              ranked={ranked}
              tabId={props.place.tabId}
              wide={props.wide}
            />
          </ShrinkFade>
          {props.loading ? (
            <ShrinkFade pointerEvents="none" style={StyleSheet.absoluteFill}>
              <LoadingProgressLine
                hostClient={props.place.hostClient}
                localManager={props.localManager ?? null}
                progress={props.progress ?? null}
                tabId={props.place.tabId}
              />
            </ShrinkFade>
          ) : props.acting ? (
            <ShrinkFade pointerEvents="none" style={StyleSheet.absoluteFill}>
              <ActivityLine tone="acting" />
            </ShrinkFade>
          ) : null}
          <MiniLayer dot={miniDot} label={miniLabelNode} line={miniLine} probe={miniLabelNode} />
        </ToolbarCapsule>
      </View>
    </GestureDetector>
  );
});

const arrive = FadeIn.duration(180);

function PageHistoryButton(props: {
  readonly enabled: boolean;
  readonly label: string;
  readonly onPress: () => void;
  readonly onLongPress?: (() => void) | undefined;
  readonly symbol: "arrow.left" | "arrow.right";
}): ReactNode {
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      accessibilityState={{ disabled: !props.enabled }}
      disabled={!props.enabled}
      hitSlop={{ left: space[8] }}
      onLongPress={props.onLongPress}
      accessibilityHint={props.onLongPress ? "Hold to show tab history" : undefined}
      onPress={props.onPress}
      style={({ pressed }) => [styles.history, pressed && styles.pressed]}
    >
      <Symbol
        name={props.symbol}
        size={16}
        tint={props.enabled ? color.text : color.mutedDim}
        weight="semibold"
      />
    </Pressable>
  );
}

/** A tab this browser already has open, offered before going anywhere new. */
export interface OpenTabSuggestion {
  readonly favicon: string | null;
  readonly id: string;
  readonly site: string | null;
  readonly title: string;
}

/**
 * The address input capsule plus Cancel button, usable both inside a top band row
 * (where suggestions overlay full-width below the band) and composed inside `AddressEditor`.
 */
export function AddressField(props: {
  readonly draft: string;
  readonly editable: boolean;
  /** Inside a top band row, the field keeps horizontal gutter padding with zero vertical padding. */
  readonly inTopRow?: boolean;
  readonly onCancel: () => void;
  readonly onChange: (text: string) => void;
  readonly onGo: () => void;
}): ReactNode {
  return (
    <View
      style={[styles.editRow, props.inTopRow === true ? styles.editRowTop : null]}
      testID="address-field"
    >
      <ToolbarCapsule style={styles.grow}>
        <View style={styles.searchGlyph}>
          <Symbol name="magnifyingglass" size={15} tint={color.muted} weight="medium" />
        </View>
        <TextInput
          accessibilityHint="Enter an address or search the web"
          accessibilityLabel="Website address"
          autoCapitalize="none"
          autoCorrect={false}
          autoFocus
          clearButtonMode="while-editing"
          editable={props.editable}
          enterKeyHint="go"
          keyboardAppearance="dark"
          keyboardType="web-search"
          maxFontSizeMultiplier={controlFontScaleLimit}
          onChangeText={props.onChange}
          onSubmitEditing={props.onGo}
          placeholder="Search or enter address"
          placeholderTextColor={color.muted}
          returnKeyType="go"
          selectTextOnFocus
          selectionColor={color.ember}
          style={styles.input}
          value={props.draft}
        />
      </ToolbarCapsule>
      <Pressable
        accessibilityHint="Keeps the current page address"
        accessibilityLabel="Cancel"
        accessibilityRole="button"
        hitSlop={space[6]}
        onPress={props.onCancel}
        style={styles.cancel}
      >
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="secondaryMedium" tone="ember">
          Cancel
        </AppText>
      </Pressable>
    </View>
  );
}

/** Open-tab suggestions filtered by the current address draft. */
export function OpenTabSuggestions(props: {
  readonly draft: string;
  readonly onSwitch: (tabId: string) => void;
  readonly tabs: readonly OpenTabSuggestion[];
}): ReactNode {
  const { fontScale } = useWindowDimensions();
  const query = props.draft.trim().toLowerCase();
  const matches = (
    query === ""
      ? props.tabs
      : props.tabs.filter(
          ({ site, title }) =>
            title.toLowerCase().includes(query) || (site?.toLowerCase().includes(query) ?? false),
        )
  ).slice(0, fontScale > 1.3 ? 2 : 4);
  if (matches.length === 0) return null;
  return (
    <View accessibilityLabel="Tabs in this browser" style={styles.suggestions}>
      {matches.map((tab) => (
        <Pressable
          accessibilityHint="Switches to this tab"
          accessibilityLabel={[tab.title, tab.site].filter(Boolean).join(", ")}
          accessibilityRole="button"
          key={tab.id}
          onPress={() => props.onSwitch(tab.id)}
          style={({ pressed }) => [styles.suggestion, pressed && styles.suggestionPressed]}
        >
          {tab.favicon === null ? (
            <View style={styles.suggestionIcon}>
              <Symbol name="globe" size={15} tint={color.textSoft} />
            </View>
          ) : (
            <FaviconImage favicon={tab.favicon} style={styles.suggestionIcon} />
          )}
          <View style={styles.suggestionWords}>
            <AppText numberOfLines={1} role="secondaryMedium">
              {tab.title}
            </AppText>
            {tab.site === null ? (
              <AppText numberOfLines={1} role="caption" tone="muted">
                Switch to tab
              </AppText>
            ) : (
              <HostLine before="Switch to tab · " host={tab.site} role="caption" tone="muted" />
            )}
          </View>
          <Symbol name="square.on.square" size={15} tint={color.muted} />
        </Pressable>
      ))}
    </View>
  );
}

/**
 * Editing the address, as Safari does: the field takes the bar's place above
 * the keyboard, and what is already open in this browser is offered over it,
 * so a page the agent has open is switched to rather than opened twice.
 */
export function AddressEditor(props: {
  readonly draft: string;
  readonly editable: boolean;
  readonly onCancel: () => void;
  readonly onChange: (text: string) => void;
  readonly onGo: () => void;
  readonly onSwitch: (tabId: string) => void;
  readonly tabs: readonly OpenTabSuggestion[];
  /** The field is over the page, so what is open is offered under it. */
  readonly under?: boolean;
}): ReactNode {
  const suggestions = (
    <OpenTabSuggestions draft={props.draft} onSwitch={props.onSwitch} tabs={props.tabs} />
  );
  const field = (
    <AddressField
      draft={props.draft}
      editable={props.editable}
      onCancel={props.onCancel}
      onChange={props.onChange}
      onGo={props.onGo}
    />
  );
  return (
    <View style={[styles.editor, props.under === true ? null : styles.editorBottom]}>
      {props.under === true ? field : suggestions}
      {props.under === true ? suggestions : field}
    </View>
  );
}

const styles = StyleSheet.create({
  address: {
    alignItems: "flex-start",
    alignSelf: "stretch",
    flex: 1,
    justifyContent: "center",
    minWidth: 0,
    paddingEnd: space[6],
    paddingStart: space[4],
  },
  addressLeading: { paddingStart: space[12] },
  agentFadeWide: { flexShrink: 1, minWidth: 0 },
  cancel: { justifyContent: "center", minHeight: touchTarget, paddingHorizontal: space[4] },
  editRow: { alignItems: "center", flexDirection: "row", gap: space[8] },
  editRowTop: { minHeight: touchTarget, paddingHorizontal: space[12] },
  editor: {
    gap: space[8],
    paddingBottom: space[4],
    paddingHorizontal: space[12],
    paddingTop: space[8],
  },
  editorBottom: {
    minHeight: bottomBarHeight + space[6],
    paddingBottom: 0,
    paddingTop: space[6],
  },
  favicon: { borderRadius: 3, height: 15, width: 15 },
  grow: { flex: 1, minWidth: 0 },
  history: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget - space[12],
  },
  input: {
    alignSelf: "stretch",
    color: color.text,
    flex: 1,
    fontSize: 16,
    minWidth: 0,
    paddingEnd: space[12],
  },
  pressed: { opacity: 0.6 },
  searchGlyph: { paddingEnd: space[8], paddingStart: space[14] },
  site: { alignItems: "center", flexDirection: "row", gap: space[6], maxWidth: "100%" },
  siteText: { flexShrink: 1 },
  slot: { flex: 1, minWidth: 0 },
  suggestion: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[12],
    minHeight: 56,
    paddingHorizontal: space[14],
  },
  suggestionIcon: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.sm,
    height: 30,
    justifyContent: "center",
    width: 30,
  },
  suggestionPressed: { backgroundColor: color.surfacePressed },
  suggestionWords: { flex: 1, minWidth: 0 },
  suggestions: {
    backgroundColor: color.surfaceElevated,
    borderColor: color.line,
    borderRadius: radius.xxl,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    paddingVertical: space[4],
  },
});
