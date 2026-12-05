import {
  pageSiteLabel,
  runPageOpened,
  type HostClient,
  type TabDestination,
} from "@opensteer/client/host";
import { useRunPageView, useRunPlaceView } from "@opensteer/client/react";
import { memo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { ActingDot, agentWorkingLabel } from "../browser/acting-dot.js";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { GlassSurface } from "../ui/glass.js";
import { enter, exit } from "../ui/motion.js";
import { useContentInsets } from "../ui/pane.js";
import { AppText } from "../ui/primitives.js";
import { useReadingColumn } from "../ui/screen.js";
import { Symbol } from "../ui/symbol.js";
import { FoldedPage } from "./folded-page.js";

/**
 * Measured dock status row riding at the top of `ComposerDockLayout`'s `dock` stack:
 * holds `RunningNowCapsule` (if any) and the folded live page capsule side-by-side on
 * one horizontal line. Because it lives inside the measured dock stack, the transcript's
 * bottom clearance automatically accounts for it so it can never overlap transcript rows.
 */
export const DockStatusRow = memo(function DockStatusRow(props: {
  readonly companion: boolean;
  readonly hostClient: HostClient;
  readonly onOpenPlace: (destination: TabDestination) => void;
  readonly runningCapsule: ReactNode;
  readonly showFoldedPage: boolean;
  readonly threadId: string;
}): ReactNode {
  const [page, updatePage] = useRunPageView(props.hostClient, props.threadId);
  const foldedRunId =
    props.showFoldedPage && !props.companion && page.shown === "folded" ? page.runId : null;

  if (foldedRunId === null) {
    return props.runningCapsule;
  }

  return (
    <View pointerEvents="box-none" style={styles.statusRow} testID="floating-working-control">
      {props.runningCapsule}
      <Animated.View entering={enter} exiting={exit} style={styles.foldedWrap}>
        <FoldedPageChip
          hostClient={props.hostClient}
          onOpen={props.onOpenPlace}
          onUnfold={() =>
            updatePage((value) => ({
              ...value,
              memory: runPageOpened(foldedRunId, value.memory),
            }))
          }
          room={page.room}
          runId={foldedRunId}
          threadId={props.threadId}
        />
      </Animated.View>
    </View>
  );
});

/**
 * The jump to the newest words ("Scroll to end"): one Liquid Glass
 * circle with a chevron, centred over the composer and riding inside `OverDock` (moving
 * with the keyboard on the UI thread). It shows only once the reader has scrolled up into
 * history (`!atTail`). It never grows into a pill of words: new messages or live Mac
 * activity below put an accent dot on its shoulder, and its read-out says which.
 */
export const FloatingJumpControl = memo(function FloatingJumpControl(props: {
  readonly atTail: boolean;
  readonly clearance: number;
  readonly jumpToMac: string | null;
  readonly onJumpToLatest: () => void;
  readonly pendingMessages: number;
}): ReactNode {
  const insets = useContentInsets();
  const column = useReadingColumn();
  if (props.atTail) return null;

  const waiting = props.jumpToMac !== null || props.pendingMessages > 0;
  const label =
    props.jumpToMac ??
    (props.pendingMessages > 0
      ? props.pendingMessages === 1
        ? "Jump to a new message"
        : `Jump to ${props.pendingMessages} new messages`
      : "Jump to latest");

  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.anchor,
        {
          bottom: props.clearance + space[8],
          paddingLeft: space[12] + insets.left,
          paddingRight: space[12] + insets.right,
        },
      ]}
      testID="floating-jump-control"
    >
      <View pointerEvents="box-none" style={[column, styles.jumpRow]}>
        <Animated.View entering={enter} exiting={exit}>
          <GlassSurface
            interactive
            shape="capsule"
            style={styles.jumpCircle}
            tint={color.floatTint}
          >
            <Pressable
              accessibilityHint={
                props.jumpToMac === null ? undefined : "Jumps to the newest activity"
              }
              accessibilityLabel={label}
              accessibilityRole="button"
              hitSlop={jumpSlop}
              onPress={props.onJumpToLatest}
              style={({ pressed }) => [styles.jumpCircleButton, pressed && styles.pressed]}
            >
              <Symbol name="chevron.down" size={14} tint={color.textSoft} weight="medium" />
            </Pressable>
          </GlassSurface>
          {waiting ? <View pointerEvents="none" style={styles.jumpBadge} /> : null}
        </Animated.View>
      </View>
    </View>
  );
});

function FoldedPageChip(props: {
  readonly hostClient: HostClient;
  readonly onOpen: (destination: TabDestination) => void;
  readonly onUnfold: () => void;
  readonly room: boolean;
  readonly runId: string;
  readonly threadId: string;
}): ReactNode {
  const { acting, place } = useRunPlaceView(props.hostClient, props.runId, props.threadId);
  const [words, setWords] = useState<string | null>(null);
  if (place === null) return null;
  const siteLabel = place.site ? pageSiteLabel(place.site) : null;
  const caption = siteLabel || place.title;

  return (
    <GlassSurface interactive shape="capsule" style={styles.pageCapsule} tint={color.floatTint}>
      <View style={styles.pageInner}>
        <FoldedPage
          hostClient={props.hostClient}
          onOpen={props.onOpen}
          onUnfold={props.onUnfold}
          onWords={setWords}
          room={props.room}
          runId={props.runId}
          threadId={props.threadId}
        />
        <Pressable
          accessibilityHint={
            props.room ? "Shows the page above the conversation" : "Opens the page"
          }
          accessibilityLabel={`${caption}${acting ? `, ${agentWorkingLabel}` : ""}${words ? `, ${words}` : ""}`}
          accessibilityRole="button"
          disabled={!props.room && place.destination === null}
          hitSlop={{ bottom: 6, top: 6 }}
          onPress={() => {
            if (props.room) props.onUnfold();
            else if (place.destination) props.onOpen(place.destination);
          }}
          style={({ pressed }) => [styles.pageMeta, pressed && styles.pressed]}
        >
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={styles.pageTitle}
            tone="soft"
          >
            {words ?? caption}
          </AppText>
          {acting ? <ActingDot grouped /> : null}
        </Pressable>
      </View>
    </GlassSurface>
  );
}

/** The circle is drawn under a finger's size; its target reaches the touch minimum. */
const jumpSize = 36;
const jumpSlop = (touchTarget - jumpSize) / 2;

const styles = StyleSheet.create({
  anchor: {
    alignItems: "center",
    left: 0,
    position: "absolute",
    right: 0,
  },
  foldedWrap: { flexShrink: 1, minWidth: 0 },
  /** Something waits below: an accent dot on the circle's shoulder, ringed off the glass. */
  jumpBadge: {
    backgroundColor: color.ember,
    borderColor: color.background,
    borderRadius: radius.full,
    borderWidth: 2,
    height: 10,
    position: "absolute",
    right: 0,
    top: 0,
    width: 10,
  },
  jumpCircle: {
    borderColor: color.lineStrong,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
  },
  jumpCircleButton: {
    alignItems: "center",
    height: jumpSize,
    justifyContent: "center",
    width: jumpSize,
  },
  jumpRow: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "center",
  },
  pageCapsule: {
    borderColor: color.lineStrong,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 200,
  },
  pageInner: {
    alignItems: "center",
    flexDirection: "row",
    height: 34,
    paddingLeft: space[4],
    paddingRight: space[10],
  },
  pageMeta: {
    alignItems: "center",
    flexDirection: "row",
    flexShrink: 1,
    gap: space[6],
    minHeight: 30,
    minWidth: 0,
    paddingLeft: space[4],
  },
  pageTitle: { flexShrink: 1, fontWeight: "500" },
  pressed: { opacity: 0.7 },
  statusRow: {
    alignItems: "center",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space[8],
    justifyContent: "flex-start",
  },
});
