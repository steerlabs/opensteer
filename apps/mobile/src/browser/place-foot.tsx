import type { HostClient, PlaceAgent } from "@opensteer/client/host";
import type { VoiceSnapshot } from "@opensteer/client/voice";
import type { WorkOwner } from "@opensteer/core";
import { memo, useCallback, useEffect, useState, type ReactNode } from "react";
import { StyleSheet, useWindowDimensions, View, type LayoutChangeEvent } from "react-native";
import Animated, { useSharedValue, withTiming, type SharedValue } from "react-native-reanimated";
import { useStandsAtFoot } from "../tabs/pins.js";
import { color, controlFontScaleLimit, space, type as textType, touchTarget } from "../theme.js";
import { AnswerPill } from "../thread/answer-pill.js";
import { GlassSurface } from "../ui/glass.js";
import { appear, duration, exit } from "../ui/motion.js";
import { AppText } from "../ui/primitives.js";
import { useStackedLayout } from "../ui/stacked-layout.js";
import { VoiceDock } from "../voice/controls.js";
import { useVoiceValue } from "../voice/use-voice-value.js";
import { AgentMarks } from "./agent-marks.js";
import { useNeedsYouAgent } from "./place-agents.js";
import { usePlaceAnswer } from "./place-bar.js";

/**
 * A task or connected agent in this tab waits on the person: its mark, that it asks, and Answer,
 * which goes where it is answered (a task's conversation, an agent's own view). It stands at the foot of the place, next to its
 * bar, only while there is a question; the row is no taller than Answer unless its words wrap.
 */
export const NeedsYouBanner = memo(function NeedsYouBanner(props: {
  readonly agent: PlaceAgent;
  readonly onAnswer: (owner: WorkOwner) => void;
}): ReactNode {
  const { agent, onAnswer } = props;
  const stacked = useStackedLayout();
  const words = `${agent.title} is asking`;
  return (
    <View style={stacked ? styles.rowStacked : styles.row} testID="place-banner">
      <View
        accessibilityLabel={words}
        accessibilityLiveRegion="polite"
        accessible
        style={[styles.said, stacked && styles.saidStacked]}
      >
        <AgentMarks agents={[agent]} size={16} />
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          role="secondaryMedium"
          style={styles.words}
        >
          {words}
        </AppText>
      </View>
      <View style={styles.controls}>
        <AnswerPill
          accessibilityHint={
            agent.kind === "task"
              ? "Goes to the task, where you answer it"
              : "Goes to the agent, where you answer it"
          }
          label="Answer"
          onPress={() => onAnswer(agent.owner)}
          tone="primary"
        />
      </View>
    </View>
  );
});

/**
 * The banner's whole height: Answer's touch target, or, at large text, its words and the pill
 * that grow with them, both capped at the controls' text scale. It is known before the banner
 * is drawn, so the place can make room for it first.
 */
export function bannerHeight(fontScale: number): number {
  const line = Math.ceil(
    textType.secondaryMedium.lineHeight * Math.min(fontScale, controlFontScaleLimit),
  );
  return Math.max(touchTarget, line + 2 * space[6]);
}

/**
 * Room for the banner at the foot of a place, eased in and out on the UI thread: the picture
 * shrinks into `reserve` as the banner fades up into it, so the banner never stands over the
 * picture and nothing jumps. `hidden` while the place's keyboard or address editor has the
 * foot, which keeps the room. Only a question in this tab draws it: an agent starting or
 * stopping redraws nothing here.
 */
export function usePlaceBanner(
  hostClient: HostClient,
  tabId: string | null,
  hidden: boolean,
): {
  /** The banner's height while it is shown, for what sizes against the resting place. */
  readonly height: number;
  readonly reserve: SharedValue<number>;
  /** The banner, to stand at the foot of the place's stage. */
  readonly row: ReactNode;
} {
  const agent = useNeedsYouAgent(hostClient, tabId);
  const onAnswer = usePlaceAnswer();
  const waiting = onAnswer === null ? null : agent;
  const { fontScale } = useWindowDimensions();
  // The banner's words wrap rather than being cut, so it can be taller than one line: the room
  // is what it measured, never less than one line's.
  const [measured, setMeasured] = useState(0);
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => setMeasured(event.nativeEvent.layout.height),
    [],
  );
  const view = useStandsAtFoot(tabId);
  const least = bannerHeight(fontScale);
  // The room stays while the foot is taken, so the picture keeps its size under the keyboard.
  const height = waiting !== null ? Math.max(least, measured) : 0;
  const reserve = useSharedValue(height);
  useEffect(() => {
    reserve.value = withTiming(height, { duration: duration.enter });
  }, [height, reserve]);
  return {
    height,
    reserve,
    row:
      waiting !== null && onAnswer !== null && !hidden ? (
        <Animated.View
          entering={appear}
          exiting={exit}
          onLayout={onLayout}
          ref={view}
          style={[styles.slot, { minHeight: least }]}
        >
          <NeedsYouBanner agent={waiting} onAnswer={onAnswer} />
        </Animated.View>
      ) : null,
  };
}

/**
 * The banner over a page whose bar floats over it, on this phone or streamed: on the bar's own
 * glass, so its words stay legible over whatever the page shows there.
 */
export function FloatingPlaceBanner(props: {
  readonly hostClient: HostClient;
  readonly tabId: string;
}): ReactNode {
  const agent = useNeedsYouAgent(props.hostClient, props.tabId);
  const onAnswer = usePlaceAnswer();
  const { fontScale } = useWindowDimensions();
  if (agent === null || onAnswer === null) return null;
  return (
    <Animated.View entering={appear} exiting={exit} style={styles.floating}>
      <GlassSurface
        shape="capsule"
        style={[styles.glass, { minHeight: bannerHeight(fontScale) }]}
        tint={color.floatTint}
      >
        {/* The banner takes the capsule's own width, so its words wrap to the room it has. */}
        <View style={styles.fill}>
          <NeedsYouBanner agent={agent} onAnswer={onAnswer} />
        </View>
      </GlassSurface>
    </Animated.View>
  );
}

const selectShowing = ({ notice, phase }: VoiceSnapshot) => phase !== "idle" || notice !== null;

/**
 * A call's bar, docked over the place's own bar rather than floating over the
 * page: a page cannot leave room for what it does not know is there, and the
 * banner stands where the floating bar would rest.
 */
export function PlaceVoiceDock(): ReactNode {
  const showing = useVoiceValue(selectShowing);
  return (
    <View style={showing ? styles.voice : null}>
      <VoiceDock />
    </View>
  );
}

/**
 * The least room the words keep beside Answer. Narrower than this, as on a small phone or at a
 * large text size, Answer goes under the words instead, so whose question it is is never cut.
 */
const wordsBesideAnswer = 176;

const styles = StyleSheet.create({
  // At the row's end, on its own line once the words need that room.
  controls: { alignItems: "center", flexDirection: "row", marginLeft: "auto" },
  fill: { flex: 1, minWidth: 0 },
  floating: { paddingHorizontal: space[12] },
  glass: { flexDirection: "row" },
  // The bar's own inset, so Answer stands over the bar's last control. It grows with its words:
  // the room it takes is measured, never assumed to be one line.
  row: {
    alignItems: "center",
    columnGap: space[8],
    flexDirection: "row",
    flexGrow: 1,
    flexWrap: "wrap",
    paddingHorizontal: space[12],
    paddingVertical: space[2],
    rowGap: space[2],
  },
  // At an accessibility text size the banner stacks: the words the full width, Answer under them.
  rowStacked: {
    alignItems: "stretch",
    gap: space[2],
    paddingHorizontal: space[12],
    paddingVertical: space[2],
  },
  said: {
    alignItems: "center",
    flexBasis: wordsBesideAnswer,
    flexDirection: "row",
    flexGrow: 1,
    flexShrink: 1,
    gap: space[8],
    minHeight: touchTarget,
    minWidth: 0,
  },
  saidStacked: { flexBasis: "auto" },
  slot: { bottom: 0, end: 0, position: "absolute", start: 0 },
  voice: { paddingHorizontal: space[12], paddingTop: space[8] },
  words: { color: color.amber, flexShrink: 1 },
});
