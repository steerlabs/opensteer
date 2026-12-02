import type { ActivityTone, WorkRow, WorkTraceGroup } from "@opensteer/client/host";
import { useEffect, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { color, radius, space } from "../theme.js";
import { activitySymbol } from "../ui/activity-symbol.js";
import { BoundedScroll } from "../ui/edge-fade.js";
import { appear, exit } from "../ui/motion.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { TracePlace } from "./surface-chips.js";
import { failedInk, stepHitSlop, trace as traceStyle } from "./trace-styles.js";
import { TraceTrail } from "./trace-trail.js";

/**
 * Collapsible mobile work-group row folding consecutive interleaved reasoning,
 * tool steps, and page stops into one compact 28pt disclosure with a bounded
 * 248pt nested scroll viewport and native edge fades.
 */
export function WorkGroupRow(props: {
  readonly group: WorkTraceGroup;
  readonly latestPlaceId: string | null;
  readonly live: boolean;
  readonly reveal?: string | null;
  readonly renderRow: (row: WorkRow) => ReactNode;
}): ReactNode {
  const { group, live, reveal } = props;
  const revealsInner =
    reveal != null &&
    group.rows.some((row) =>
      row.kind === "steps"
        ? row.entries.some((entry) => entry.id === reveal)
        : row.entry.id === reveal,
    );
  const [open, setOpen] = useState(revealsInner);
  useEffect(() => {
    if (revealsInner) setOpen(true);
  }, [revealsInner]);

  const moving = live && group.live;
  const label = moving ? group.liveLabel : group.settledLabel;
  const tone: ActivityTone = !live && group.tone === "running" ? "done" : group.tone;
  const failed = group.errors > 0 && !moving;

  return (
    <View style={styles.root}>
      {moving && group.liveThought !== null && !open ? (
        <Pressable
          accessibilityHint="Expands steps in this work group"
          accessibilityRole="button"
          hitSlop={stepHitSlop}
          onPress={() => setOpen(true)}
          style={({ pressed }) => [styles.thoughtPreview, pressed && traceStyle.pressed]}
        >
          <View style={traceStyle.icon}>
            <Symbol name="lightbulb" size={13} tint={color.muted} weight="medium" />
          </View>
          <AppText numberOfLines={1} role="caption" style={styles.thoughtText} tone="muted">
            {group.liveThought}
          </AppText>
        </Pressable>
      ) : null}
      <Pressable
        {...(failed
          ? {
              accessibilityLabel: [label, group.duration, `${group.errors} failed`]
                .filter((part): part is string => part !== null && part !== "")
                .join(", "),
            }
          : {})}
        accessibilityHint={open ? "Hides these steps" : "Shows these steps"}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        hitSlop={stepHitSlop}
        onPress={() => setOpen((current) => !current)}
        style={({ pressed }) => [traceStyle.step, pressed && traceStyle.pressed]}
      >
        {group.places.length > 0 ? (
          <View style={styles.places}>
            {group.places.map((entry) => (
              <TracePlace
                entry={entry}
                key={entry.id}
                latest={entry.id === props.latestPlaceId}
                markOnly
              />
            ))}
          </View>
        ) : (
          <View style={traceStyle.icon}>
            <Symbol
              name={activitySymbol[group.icon]}
              size={14}
              tint={failed ? failedInk : groupToneColor(tone)}
              weight="medium"
            />
          </View>
        )}
        <View style={traceStyle.stepText}>
          {/* One line in the trace's one ink, its time inside it; a failure is the
              glyph's tint alone (`failedInk`), as on a single step. */}
          <AppText
            numberOfLines={1}
            role="secondary"
            style={traceStyle.label}
            tone={moving ? "soft" : "muted"}
          >
            {label}
            {group.duration === null ? null : (
              <AppText
                role="secondary"
                style={[traceStyle.detail, traceStyle.figures]}
                tone="muted"
              >
                {` · ${group.duration}`}
              </AppText>
            )}
          </AppText>
        </View>
        <TraceTrail chevron={open ? "down" : "right"} />
      </Pressable>
      {open ? (
        <Animated.View entering={appear} exiting={exit} style={styles.listFrame}>
          <BoundedScroll
            contentContainerStyle={styles.listContent}
            followLive={moving}
            maxHeight={248}
          >
            {group.rows.map((row) => (
              <View key={row.key}>{props.renderRow(row)}</View>
            ))}
          </BoundedScroll>
        </Animated.View>
      ) : null}
    </View>
  );
}

function groupToneColor(tone: ActivityTone): string {
  switch (tone) {
    case "running":
      return color.ember;
    case "error":
      return failedInk;
    case "decided":
      return color.green;
    case "done":
    case "stopped":
      return color.muted;
  }
}

const styles = StyleSheet.create({
  listContent: { gap: 1, paddingVertical: 2 },
  listFrame: {
    borderLeftColor: color.lineStrong,
    borderLeftWidth: StyleSheet.hairlineWidth,
    marginBottom: space[4],
    marginLeft: 14,
    paddingLeft: space[10],
  },
  places: { alignItems: "center", flexDirection: "row", gap: 3 },
  root: { gap: 1 },
  thoughtPreview: {
    alignItems: "center",
    borderRadius: radius.xs,
    flexDirection: "row",
    gap: space[6],
    minHeight: 24,
    paddingHorizontal: space[2],
    paddingVertical: 2,
  },
  thoughtText: { flex: 1 },
});
