import type { HostClient } from "@opensteer/client/host";
import { memo, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import Animated, { FadeIn, useReducedMotion } from "react-native-reanimated";
import { useAddressSwipe, type TabSwipe } from "./tab-swipe.js";
import { headerFontScaleLimit, space } from "../theme.js";
import { HostLine } from "../ui/address-text.js";
import { AppText } from "../ui/primitives.js";
import { ActivityLine } from "./activity-line.js";
import { useTabProgress } from "./local-tabs.js";
import { StandingMark, usePageTone } from "./page-tone.js";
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
 * The page itself, in the bar, as Safari's address field is: its menu leading, its site centred,
 * and Reload trailing, or Stop while it loads. Tapping the site edits the address; dragging the
 * capsule sideways moves to the next or previous tab. A line along its bottom edge says what is
 * happening in the page: the page loading, or an agent acting in it. The device a page runs on,
 * where that is not this phone, is in the page's menu.
 */
export const AddressCapsule = memo(function AddressCapsule(props: {
  readonly acting: boolean;
  /** Arrived here from another tab, so the address fades in as the page does. */
  readonly arriving?: boolean;
  readonly loading: boolean;
  readonly localManager?: PhoneBrowserManager | null;
  readonly menu: ReactNode;
  readonly onEdit: () => void;
  readonly place: { readonly hostClient: HostClient; readonly tabId: string };
  readonly progress?: number | null;
  /** Reload, or Stop. */
  readonly reload: ReactNode;
  readonly site: string | null;
  /** The agent leading the tab, for the dot the shrunk capsule keeps beside its site. */
  readonly standing: "acting" | null;
  readonly swipe: TabSwipe;
}): ReactNode {
  const { gesture: swipe, moved, enabled: canSwitch } = useAddressSwipe(props.swipe);
  const reduceMotion = useReducedMotion();
  const tone = usePageTone();
  const { site, standing } = props;
  const address = site === null ? "Address" : `Address, ${site}`;
  const words = (role: "captionMedium" | "secondaryMedium") =>
    site === null ? (
      <AppText
        maxFontSizeMultiplier={headerFontScaleLimit}
        numberOfLines={1}
        role={role}
        style={[styles.siteText, { color: tone.muted }]}
      >
        Search or enter address
      </AppText>
    ) : (
      // One line, as a browser's bar: the host plain, giving up its start and keeping the end that
      // says whose it is. The whole address is in the field it opens.
      <HostLine
        centred
        color={tone.mark}
        host={site}
        maxFontSizeMultiplier={headerFontScaleLimit}
        oneLine
        role={role}
        style={styles.siteText}
      />
    );
  const mini = words("captionMedium");
  const miniLine = props.loading ? (
    <ActivityLine inset={space[8]} tone="loading" />
  ) : props.acting || standing === "acting" ? (
    <ActivityLine inset={space[8]} tone="acting" />
  ) : null;
  return (
    <GestureDetector gesture={swipe}>
      <View style={styles.slot}>
        <ToolbarCapsule>
          <ShrinkFade>{props.menu}</ShrinkFade>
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
            <View style={styles.window}>
              <Animated.View
                {...(props.arriving === true && !reduceMotion ? { entering: arrive } : {})}
                style={[styles.site, moved]}
              >
                <ShrinkLabel style={styles.label}>{words("secondaryMedium")}</ShrinkLabel>
              </Animated.View>
            </View>
          </Pressable>
          <ShrinkFade>{props.reload}</ShrinkFade>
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
          <MiniLayer
            dot={standing === null ? null : <StandingMark standing={standing} />}
            label={mini}
            line={miniLine}
            probe={mini}
          />
        </ToolbarCapsule>
      </View>
    </GestureDetector>
  );
});

const arrive = FadeIn.duration(180);

const styles = StyleSheet.create({
  address: { alignSelf: "stretch", flex: 1, justifyContent: "center", minWidth: 0 },
  label: { alignItems: "center", minWidth: 0, width: "100%" },
  pressed: { opacity: 0.6 },
  site: { width: "100%" },
  siteText: { maxWidth: "100%" },
  // As tall as the bar, which does not centre what a gesture wraps: the capsule is centred here.
  slot: { alignSelf: "stretch", flex: 1, justifyContent: "center", minWidth: 0 },
  // A swiped address goes out of sight between the menu and Reload, never over them. Up and down it
  // is free, as the bar shrinks.
  window: { marginVertical: -space[24], overflow: "hidden", paddingVertical: space[24] },
});
