import type { HostClient } from "@opensteer/client/host";
import { memo, useEffect, useRef, type ReactNode } from "react";
import { AccessibilityInfo, Pressable, StyleSheet } from "react-native";
import { color, headerFontScaleLimit, pillHeight, radius, space, touchTarget } from "../theme.js";
import { AppText, StatusDot } from "../ui/primitives.js";
import {
  standingSentence,
  standingWords,
  useRankedPlaceAgents,
  type PlaceStanding,
  type RankedPlaceAgents,
} from "./place-agents.js";
import { usePlaceAction } from "./place-bar.js";

const dotTone: Readonly<Record<PlaceStanding, "green" | "amber" | "muted">> = {
  acting: "green",
  holding: "muted",
  "needs-you": "amber",
};

const pillHitSlop = { bottom: space[6], left: space[4], right: space[6], top: space[6] } as const;

/**
 * The inline Ask / Agent pill on the trailing edge of a place's capsule.
 *
 * When no agent is in the tab it offers a single, clear "Ask" pill in warm
 * ember that starts a new task about the page directly. Once one or more
 * agents are in the tab, it becomes a status pill naming the lead agent (on
 * wide bars) or a concise label (on compact phones) with a green, amber, or
 * muted dot, opening the "In this tab" sheet.
 */
export const PlaceAgentPill = memo(function PlaceAgentPill(props: {
  readonly hidden?: boolean | undefined;
  /** Short of room, the agents are their dot alone; a screen reader still hears who is here. */
  readonly mark?: boolean | undefined;
  readonly hostClient: HostClient;
  /** Optional pre-read ranking so a parent capsule and this pill share one subscription. */
  readonly ranked?: RankedPlaceAgents | undefined;
  readonly tabId: string;
  /** Wide bars show the lead task's title; compact phone bars stay concise. */
  readonly wide?: boolean | undefined;
}): ReactNode {
  const action = usePlaceAction();
  const ownRanked = useRankedPlaceAgents(props.hostClient, props.ranked ? null : props.tabId);
  const ranked = props.ranked ?? ownRanked;
  const lead = ranked.agents[0] ?? null;
  const announced = useRef<string | null>(null);
  const announcement = lead === null ? null : standingSentence(lead);
  const announcementKey =
    lead === null || announcement === null ? null : `${lead.key}:${lead.standing}`;
  useEffect(() => {
    if (announcementKey === null || announcement === null) {
      announced.current = null;
      return;
    }
    if (announced.current === announcementKey) return;
    announced.current = announcementKey;
    void AccessibilityInfo.announceForAccessibility(announcement);
  }, [announcement, announcementKey]);

  if (props.hidden === true || action === null) return null;

  const hasAgents = ranked.agents.length > 0 || ranked.unnamedActing;
  if (!hasAgents) {
    return (
      <Pressable
        accessibilityHint="Starts a new task about this page"
        accessibilityLabel="Ask"
        accessibilityRole="button"
        hitSlop={pillHitSlop}
        onPress={action.onAsk}
        style={({ pressed }) => [styles.pill, styles.ask, pressed && styles.pressed]}
        testID="place-ask-pill"
      >
        <AppText
          maxFontSizeMultiplier={headerFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.askText}
        >
          Ask
        </AppText>
      </Pressable>
    );
  }

  const standing: PlaceStanding = lead?.standing ?? "acting";
  const others = Math.max(0, ranked.agents.length - 1);
  const wide = props.wide === true;
  const label =
    standing === "needs-you"
      ? "Asking"
      : wide && lead !== null
        ? lead.title
        : ranked.agents.length > 1
          ? `${ranked.agents.length} agents`
          : "Agent";
  const extra = wide && standing !== "needs-you" && others > 0 ? `+${others}` : null;
  const accessibleName =
    lead === null
      ? "Agent working here. In this tab"
      : `${lead.title}, ${standingWords(standing)}${others > 0 ? `, and ${others} more` : ""}. In this tab`;
  const pillTone =
    standing === "needs-you"
      ? styles.needs
      : standing === "acting"
        ? styles.acting
        : styles.holding;

  return (
    <Pressable
      accessibilityHint="Shows who is in this tab, or starts a new task about it"
      accessibilityLabel={accessibleName}
      accessibilityRole="button"
      hitSlop={pillHitSlop}
      onPress={action.onShowAgents}
      style={({ pressed }) => [
        styles.pill,
        pillTone,
        wide && styles.wide,
        props.mark === true && styles.mark,
        pressed && styles.pressed,
      ]}
      testID="place-agent-pill"
    >
      <StatusDot size={6} tone={dotTone[standing]} />
      {props.mark === true ? null : (
        <AppText
          maxFontSizeMultiplier={headerFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.agentText}
          tone={standing === "holding" ? "soft" : "default"}
        >
          {label}
        </AppText>
      )}
      {extra === null ? null : (
        <AppText
          maxFontSizeMultiplier={headerFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.others}
          tone="muted"
        >
          {extra}
        </AppText>
      )}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  acting: { backgroundColor: color.greenWash, borderColor: color.greenLine },
  agentText: { flexShrink: 1, fontWeight: "500" },
  ask: {
    backgroundColor: color.emberWash,
    borderColor: color.emberLine,
    paddingHorizontal: space[12],
  },
  askText: { color: color.ember, fontWeight: "500" },
  holding: { backgroundColor: color.surfaceRaised, borderColor: color.lineStrong },
  mark: { width: touchTarget },
  needs: { backgroundColor: color.amberWash, borderColor: color.amberLine },
  others: { flexShrink: 0 },
  pill: {
    alignItems: "center",
    borderRadius: radius.full,
    borderWidth: 1,
    flexDirection: "row",
    flexShrink: 0,
    gap: space[4],
    height: pillHeight,
    justifyContent: "center",
    minWidth: pillHeight,
    paddingHorizontal: space[8],
  },
  pressed: { opacity: 0.65 },
  wide: { flexShrink: 1, gap: space[6], maxWidth: 220, paddingHorizontal: space[10] },
});
