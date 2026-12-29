import { StyleSheet } from "react-native";
import { color, material, radius, space, touchTarget } from "../theme.js";
import { monoFontFamily } from "../ui/primitives.js";

/**
 * The trace's one row shape, in points: every line of an agent's work — a
 * step, a thought, a group's sentence, the live row, the Thinking line, a
 * page, a background task, a Request's receipt — and the turn's status line
 * stand on it, so the trace reads as one block in one hand.
 *
 * `[glyph in its slot] [label] [detail …] [failed] [duration] [chevron]`
 *
 * The words keep the phone's trace measure (14 on a 19-point line, a step
 * under the reply's 16-point prose) on every row alike; the web's is 13 under
 * 14-point prose.
 */
export const traceRow = {
  /** A row's least height, standing on its own. */
  height: 28,
  /**
   * A row's height in an opened group, where rows pack with no gap and each is
   * its own reach: a full touch target, since a reach past it would overlap
   * its neighbour's.
   */
  packed: touchTarget,
  /** The glyph's column, so every glyph stands in one line down the trace. */
  slot: 20,
  /** SF Symbols draw optically larger than stroke icons: 14 here reads as the web's 16. */
  glyph: 14,
  gap: space[6],
  /** A row's own inset, so a press reads as a pill around it. */
  inset: space[2],
} as const;

/** Where what a row opens starts: under its label, past its glyph's slot. */
export const traceIndent = traceRow.inset + traceRow.slot + traceRow.gap;

/**
 * A row standing on its own reaches a full touch target through the air above
 * and below it. Rows of an opened group pack at `traceRow.packed` instead, a
 * full touch target each, where a reach past a row would land on its neighbour.
 */
export const traceHitSlop = {
  bottom: (touchTarget - traceRow.height) / 2,
  top: (touchTarget - traceRow.height) / 2,
} as const;

export const trace = StyleSheet.create({
  row: {
    alignItems: "center",
    borderRadius: radius.xs,
    flexDirection: "row",
    gap: traceRow.gap,
    minHeight: traceRow.height,
    paddingHorizontal: traceRow.inset,
    paddingVertical: 2,
  },
  /** A row in an opened group: its padding is its reach, the words still centred on one line. */
  packed: { minHeight: traceRow.packed, paddingVertical: (traceRow.packed - 19) / 2 },
  slot: { alignItems: "center", justifyContent: "center", width: traceRow.slot },
  /** The words take what the trailing items leave, and give up their end first. */
  words: { flex: 1, minWidth: 0 },
  /** A row's label: regular weight in the trace's muted ink, never bold. */
  label: { color: color.muted, fontSize: 14, fontWeight: "400", lineHeight: 19 },
  /** A row the reader opened, or work under way now, lifts a step. */
  labelLifted: { color: color.textSoft },
  /** A label with a page's site beside it: the label gives up its end before the site does. */
  withHost: { alignItems: "baseline", flexDirection: "row", gap: 4, minWidth: 0 },
  labelBesideHost: { flexShrink: 1 },
  /** The site beside a page's title. */
  host: { flexShrink: 1, maxWidth: "50%", minWidth: 0 },
  /** What the label acted on, a step dimmer. */
  detail: { color: color.mutedDim },
  /** A command or a path, in the code face a size down. */
  code: { fontFamily: monoFontFamily, fontSize: 12.5 },
  /** A duration or a clock, in figures that do not jump as they tick. */
  figures: { fontVariant: ["tabular-nums"] },
  /** The quiet words a row ends with: its duration, and how many of its steps failed. */
  aside: { color: color.mutedDim, flexShrink: 0, fontSize: 13, lineHeight: 18 },
  failed: { color: color.amber, maxWidth: "55%" },
  /** The row's last slot, the same width with or without its chevron, so the chevrons line up. */
  trail: { alignItems: "center", justifyContent: "center", width: 16 },
  pressed: { ...material.quiet },
  highlighted: { backgroundColor: color.emberWash },

  /* A helper's card: the same row, two lines, its title a step up. */
  cardTitle: { color: color.textSoft, fontSize: 14, fontWeight: "500", lineHeight: 19 },
  cardLine: { color: color.muted, fontSize: 13, lineHeight: 18 },
  cardClock: { color: color.mutedDim, fontSize: 13, fontVariant: ["tabular-nums"], lineHeight: 18 },
  /** A card's mark sits level with its title rather than between its two lines. */
  cardMark: { alignSelf: "flex-start", paddingTop: 2 },
  /** What a row holds, hung under its label. */
  nested: { paddingLeft: traceIndent },
});
