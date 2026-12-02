import type { HostClient } from "@opensteer/client/host";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { controlFontScaleLimit, space, touchTarget, type as textType } from "../theme.js";
import { appear } from "../ui/motion.js";
import { AppText, StatusDot } from "../ui/primitives.js";
import {
  standingSentence,
  useRankedPlaceAgents,
  type PlaceStanding,
  type RankedPlaceAgents,
} from "./place-agents.js";

/**
 * How far text may grow in an identity capsule while it carries two lines: both lines, at
 * their own heights, still fit the capsule's touch target with a point to spare at each edge
 * for rounding, so the second line never makes the toolbar taller or cuts the first.
 */
export const capsuleLinesFontScaleLimit =
  (touchTarget - space[2]) / (textType.secondaryMedium.lineHeight + textType.caption.lineHeight);

/** How long the capsule says in full who has come to lead the tab, before it settles. */
const sayingMs = 2600;

/**
 * A tab's identity in its toolbar capsule, and under it the agent leading the tab: its task,
 * "+N" while others hold the tab too, and a dot that is the app's green while it acts here,
 * amber while it waits on the person, and muted while it only holds the tab. The tab's own
 * agents are ranked as the viewer speaks for them (`useRankedPlaceAgents`), however the tab was
 * opened; with none, the capsule is its first line alone, and its height never changes.
 *
 * When an agent comes to lead the tab acting or waiting, on arrival or later, the line says so
 * once in full ("Compare hotels is working here") and then settles. A screen reader hears the
 * same sentence as an announcement; with Reduce Motion the line is the settled one throughout.
 * The line is a picture of what Ask's own name says, so it is silent to a screen reader.
 *
 * `children` draws the capsule's own words no larger than the text size it is given, and is told
 * whether the agent's line is under them, so a capsule with a second line of its own gives that
 * one up rather than draw three.
 */
export function PlaceIdentity(props: {
  readonly children: (fontScaleLimit: number, lined: boolean) => ReactNode;
  readonly hostClient: HostClient;
  readonly style?: StyleProp<ViewStyle>;
  readonly tabId: string;
}): ReactNode {
  const ranked = useRankedPlaceAgents(props.hostClient, props.tabId);
  const said = useLeadSaid(ranked);
  const lined = ranked.agents.length > 0 || ranked.unnamedActing;
  const limit = lined ? capsuleLinesFontScaleLimit : controlFontScaleLimit;
  return (
    <View style={[styles.lines, props.style]}>
      {props.children(limit, lined)}
      {lined ? <LeadLine ranked={ranked} said={said} /> : null}
    </View>
  );
}

/**
 * The sentence the line says in full for a moment, once for each agent that comes to lead the
 * tab acting or waiting. A screen reader is told it whatever the motion setting.
 */
function useLeadSaid(ranked: RankedPlaceAgents): string | null {
  const reduceMotion = useReducedMotion();
  const lead = ranked.agents[0] ?? null;
  const sentence = lead === null ? null : standingSentence(lead);
  const key = sentence === null || lead === null ? null : `${lead.threadId}:${lead.standing}`;
  const latest = useRef({ reduceMotion, sentence });
  latest.current = { reduceMotion, sentence };
  const [said, setSaid] = useState<{ readonly key: string; readonly sentence: string } | null>(
    null,
  );
  useEffect(() => {
    const words = latest.current.sentence;
    if (key === null || words === null) return;
    void AccessibilityInfo.announceForAccessibility(words);
    if (latest.current.reduceMotion) return;
    setSaid({ key, sentence: words });
    const timer = setTimeout(
      () => setSaid((current) => (current?.key === key ? null : current)),
      sayingMs,
    );
    return () => clearTimeout(timer);
  }, [key]);
  return said !== null && said.key === key ? said.sentence : null;
}

const dotTone: Readonly<Record<PlaceStanding, "green" | "amber" | "muted">> = {
  acting: "green",
  holding: "muted",
  "needs-you": "amber",
};

/** The lead agent in one line: its dot, its task, and how many others hold the tab. */
function LeadLine(props: {
  readonly ranked: RankedPlaceAgents;
  readonly said: string | null;
}): ReactNode {
  const { agents, unnamedActing } = props.ranked;
  const lead = agents[0] ?? null;
  const others = agents.length - 1;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.line}
      testID="place-agent-line"
    >
      {props.said !== null ? (
        <Animated.View entering={appear} key="said" style={styles.lineRow}>
          <AppText
            maxFontSizeMultiplier={capsuleLinesFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={styles.words}
            tone="soft"
          >
            {props.said}
          </AppText>
        </Animated.View>
      ) : (
        <Animated.View entering={appear} key="settled" style={styles.lineRow}>
          <StatusDot size={6} tone={lead === null ? "green" : dotTone[lead.standing]} />
          <AppText
            maxFontSizeMultiplier={capsuleLinesFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={styles.words}
            tone="muted"
          >
            {lead === null ? (unnamedActing ? "Agent working" : "") : lead.title}
          </AppText>
          {others > 0 ? (
            <AppText
              maxFontSizeMultiplier={capsuleLinesFontScaleLimit}
              role="caption"
              style={styles.others}
              tone="muted"
            >
              {`+${others}`}
            </AppText>
          ) : null}
        </Animated.View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  line: { maxWidth: "100%" },
  lineRow: { alignItems: "center", flexDirection: "row", gap: space[4], maxWidth: "100%" },
  lines: { justifyContent: "center", maxWidth: "100%", minWidth: 0 },
  // How many others hold the tab is never given up to the task's name.
  others: { flexShrink: 0 },
  words: { flexShrink: 1 },
});
