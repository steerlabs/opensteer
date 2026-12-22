import type { HostClient } from "@opensteer/client/host";
import { memo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import Animated, { FadeIn, useReducedMotion } from "react-native-reanimated";
import { useAddressSwipe, type TabSwipe } from "./tab-swipe.js";
import { color, headerFontScaleLimit, space, touchTarget } from "../theme.js";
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
  readonly swipe: TabSwipe;
  /** The tab, whose Ask / Agent pill sits at the capsule's trailing edge. */
  readonly place: { readonly hostClient: HostClient; readonly tabId: string };
  readonly secure: boolean;
  readonly site: string | null;
  /** Wide bars show the lead task's title inside the agent pill; compact phones stay concise. */
  readonly wide?: boolean;
}): ReactNode {
  const { gesture: swipe, moved, enabled: canSwitch } = useAddressSwipe(props.swipe);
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
            accessibilityActions={
              canSwitch
                ? [
                    ...(props.swipe.previous
                      ? [{ name: "previousTab", label: "Previous tab" }]
                      : []),
                    ...(props.swipe.next ? [{ name: "nextTab", label: "Next tab" }] : []),
                  ]
                : undefined
            }
            onAccessibilityAction={({ nativeEvent }) => {
              const id =
                nativeEvent.actionName === "previousTab"
                  ? props.swipe.previous
                  : nativeEvent.actionName === "nextTab"
                    ? props.swipe.next
                    : undefined;
              if (id) props.swipe.finish(id);
            }}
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
                style={styles.addressLabel}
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
                    style={styles.addressLabel}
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

const styles = StyleSheet.create({
  address: {
    alignItems: "flex-start",
    alignSelf: "stretch",
    flex: 1,
    justifyContent: "center",
    minWidth: 0,
    overflow: "hidden",
    paddingEnd: space[6],
    paddingStart: space[4],
  },
  addressLeading: { paddingStart: space[12] },
  agentFadeWide: { flexShrink: 1, minWidth: 0 },
  favicon: { borderRadius: 3, height: 15, width: 15 },
  history: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget - space[12],
  },
  pressed: { opacity: 0.6 },
  site: { alignItems: "center", flexDirection: "row", gap: space[6], width: "100%" },
  addressLabel: { flexGrow: 1, flexShrink: 1, minWidth: 0 },
  siteText: { flexShrink: 1 },
  slot: { flex: 1, minWidth: 0 },
});
