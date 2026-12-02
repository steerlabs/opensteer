import { StyleSheet } from "react-native";
import { color, material, radius, space } from "../theme.js";

/**
 * A step that failed: its glyph in the failure red, pulled most of
 * the way back toward the ground. The line keeps its words; the tint is the whole mark.
 */
export const failedInk = "rgba(231, 126, 118, 0.6)";

/** Keeps visually compact 28pt trace rows comfortably tappable (~40pt vertical target). */
export const stepHitSlop = { bottom: 6, top: 6 } as const;

/**
 * The trace's one row shape, shared by a step and a subagent so the two read
 * as the same kind of thing: an icon slot, the words, the time and a chevron.
 */
export const trace = StyleSheet.create({
  /** What a step's label trails with: what it acted on, in the trace's dimmer ink. */
  detail: { fontSize: 14, lineHeight: 19 },
  figures: { fontVariant: ["tabular-nums"] },
  /** A glyph's slot, square to the row's line so every glyph stands in one column. */
  icon: { alignItems: "center", width: 24 },
  /** A step's words: a work-log measure, a size under the reply's prose. */
  label: { fontSize: 14, lineHeight: 19 },
  /** A row's own rows hang off a hairline under its glyph. */
  lines: {
    borderLeftColor: color.lineStrong,
    borderLeftWidth: StyleSheet.hairlineWidth,
    marginLeft: 14,
    paddingLeft: space[8],
  },
  pressed: { ...material.quiet },
  /**
   * The row's last slot, a fixed width whether or not it holds a chevron, so every
   * row's words end at the same edge and the chevrons stand in one column.
   */
  trail: { alignItems: "center", justifyContent: "center", width: 16 },
  /** A row inside the column, its glyph slot set in by a sliver so a press reads as a pill. */
  step: {
    alignItems: "center",
    borderRadius: radius.xs,
    flexDirection: "row",
    gap: space[6],
    minHeight: 28,
    paddingHorizontal: space[2],
    paddingVertical: 3,
  },
  stepText: { flex: 1, gap: 1 },
});
