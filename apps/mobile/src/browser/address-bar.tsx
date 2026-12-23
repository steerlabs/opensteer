import type { HostClient } from "@opensteer/client/host";
import { memo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import Animated, { FadeIn, useReducedMotion } from "react-native-reanimated";
import { useAddressSwipe, type TabSwipe } from "./tab-swipe.js";
import { headerFontScaleLimit, space } from "../theme.js";
import { HostLine } from "../ui/address-text.js";
import { AppText, StatusDot } from "../ui/primitives.js";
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
 * The page itself, in the bar: its address on one clean line, and on the
 * trailing edge the inline Ask / Agent pill (`PlaceAgentPill`) and the page's
 * More, inside the capsule as Safari's menu is. Tapping the site edits the
 * address; tapping the pill opens "In this tab" or starts a new task; dragging
 * the capsule sideways moves to the next or previous tab, as Safari's does. A
 * line along its bottom edge says what is happening in the page: the page
 * loading, or an agent acting in it. The device a page runs on, where that is
 * not this phone, is in the page's More.
 */
export const AddressCapsule = memo(function AddressCapsule(props: {
  readonly acting: boolean;
  /** Arrived here from another tab, so the address fades in as the page does. */
  readonly arriving?: boolean;
  /** How much of the Ask / Agent pill the bar has room for (`pageBarRoom`). */
  readonly pill: "mark" | "none" | "words";
  readonly loading: boolean;
  readonly localManager?: PhoneBrowserManager | null;
  /** The page's More. */
  readonly menu: ReactNode;
  readonly progress?: number | null;
  readonly onEdit: () => void;
  readonly swipe: TabSwipe;
  /** The tab, whose Ask / Agent pill sits at the capsule's trailing edge. */
  readonly place: { readonly hostClient: HostClient; readonly tabId: string };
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
            style={({ pressed }) => [styles.address, pressed && styles.pressed]}
          >
            <Animated.View
              {...(props.arriving === true && !reduceMotion ? { entering: arrive } : {})}
              style={[styles.site, moved]}
            >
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
              hidden={props.pill === "none"}
              mark={props.pill === "mark"}
              hostClient={props.place.hostClient}
              ranked={ranked}
              tabId={props.place.tabId}
              wide={props.wide}
            />
          </ShrinkFade>
          <ShrinkFade>{props.menu}</ShrinkFade>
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

const styles = StyleSheet.create({
  address: {
    alignItems: "flex-start",
    alignSelf: "stretch",
    flex: 1,
    justifyContent: "center",
    minWidth: 0,
    overflow: "hidden",
    paddingEnd: space[2],
    paddingStart: space[12],
  },
  agentFadeWide: { flexShrink: 1, minWidth: 0 },
  pressed: { opacity: 0.6 },
  site: { alignItems: "center", flexDirection: "row", width: "100%" },
  addressLabel: { flexGrow: 1, flexShrink: 1, minWidth: 0 },
  siteText: { flexShrink: 1 },
  // As tall as the bar, which does not centre what a gesture wraps: the capsule is centred here.
  slot: { alignSelf: "stretch", flex: 1, justifyContent: "center", minWidth: 0 },
});
