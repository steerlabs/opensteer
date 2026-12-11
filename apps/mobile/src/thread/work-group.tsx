import { traceHolds, type StretchRow, type WorkGroup } from "@opensteer/client/host";
import { memo, useContext, useEffect, type ReactNode } from "react";
import { Pressable, StyleSheet, View, useWindowDimensions } from "react-native";
import Animated from "react-native-reanimated";
import { radius } from "../theme.js";
import { BoundedScroll } from "../ui/edge-fade.js";
import { appear, exit } from "../ui/motion.js";
import { AgentGround } from "./agent-ground.js";
import { AsleepActivityLine, asleepToolsOf } from "./asleep-activity-line.js";
import { useRemembered } from "./subagent-rows.js";
import { TracePlace, TranscriptSurfacesContext } from "./surface-chips.js";
import { groupFailed, TraceGlyph, TracePacked, TraceRow } from "./trace-row.js";
import { trace, traceHitSlop } from "./trace-styles.js";

/** An opened group's list stops at this height, or half the screen on a short one. */
const listCap = 288;

/**
 * A stretch of work as one line: the sentence that says what it did, which
 * opens to list its rows, flat, in a bounded list that follows new rows while
 * the reader is at its end.
 *
 * The stretch under way in a live turn draws, closed, as what it is doing now:
 * that head shimmering, with the line of its latest thought above it, while
 * the Host is in reach; out of reach it is its sentence like any group.
 * Tapping either line opens the group like any other.
 *
 * Whether it is open is held by the pane, by the group's key, so a group the
 * list unmounts and draws again is as the reader left it.
 */
export const WorkGroupRow = memo(function WorkGroupRow(props: {
  readonly group: WorkGroup;
  /** Whether what is under way still moves: the Host is in reach. */
  readonly live: boolean;
  /** An entry to show: the group holding it opens. */
  readonly reveal: string | null;
  readonly renderRow: (row: StretchRow) => ReactNode;
}): ReactNode {
  const { group } = props;
  const holds = props.reveal !== null && traceHolds(group, props.reveal);
  const [open, setOpen] = useRemembered(`trace:${group.key}`, holds);
  useEffect(() => {
    if (holds) setOpen(true);
  }, [holds, setOpen]);
  const height = useWindowDimensions().height;
  const ground = useContext(AgentGround);
  // Pages' marks need the tabs to draw from; without them the stretch's glyph stands.
  const surfaces = useContext(TranscriptSurfacesContext);
  const failed = groupFailed(group.errors);
  // Each step the Home refused because its Device sleeps says so whether or not the group is
  // open: closed, under its line; open, under its own row.
  const sleeping = open
    ? null
    : asleepToolsOf(group.rows.map((row) => row.entry)).map((tool) => (
        <AsleepActivityLine key={tool.id} tool={tool} />
      ));

  if (!open && group.live !== null && props.live) {
    const { head, thought } = group.live;
    // One button for both lines, so the thought opens the group as the head does.
    return (
      <View>
        <Pressable
          accessibilityHint="Shows the steps under way"
          accessibilityLabel={[thought, [head.label, head.detail].filter(Boolean).join(" ")]
            .filter(Boolean)
            .concat("in progress")
            .join(", ")}
          accessibilityRole="button"
          accessibilityState={{ expanded: false }}
          {...(thought === null ? { hitSlop: traceHitSlop } : {})}
          onPress={() => setOpen(true)}
          style={({ pressed }) => [styles.live, pressed && trace.pressed]}
        >
          {/* The button reads for both lines, so neither is its own element. */}
          {thought === null ? null : (
            <TraceRow accessible={false} label={thought} mark={<TraceGlyph icon="asterisk" />} />
          )}
          <TraceRow
            accessible={false}
            chevron="right"
            detail={head.detail}
            detailKind={head.detailKind}
            label={head.label}
            lifted
            live
            mark={<TraceGlyph icon={head.icon} />}
          />
        </Pressable>
        {sleeping}
      </View>
    );
  }
  return (
    <View>
      <TraceRow
        accessibilityHint={open ? "Hides these steps" : "Shows these steps"}
        chevron={open ? "down" : "right"}
        expanded={open}
        failed={failed}
        label={group.summary}
        // A group says what failed in its words; its glyph stays the stretch's own.
        mark={
          group.places.length > 0 && surfaces !== null ? (
            <PlaceMarks places={group.places} />
          ) : (
            <TraceGlyph icon={group.icon} />
          )
        }
        onPress={() => setOpen(!open)}
      />
      {sleeping}
      {open ? (
        <Animated.View entering={appear} exiting={exit}>
          <BoundedScroll
            fadeTint={ground}
            followLive={props.live && group.live !== null}
            maxHeight={Math.min(listCap, height / 2)}
          >
            <TracePacked value>
              {group.rows.map((row) => (
                <View key={row.key}>{props.renderRow(row)}</View>
              ))}
            </TracePacked>
          </BoundedScroll>
        </Animated.View>
      ) : null}
    </View>
  );
});

/**
 * Up to three pages' marks in the glyph's slot, overlapping, each cut out of
 * the ground so the one under it still reads.
 */
function PlaceMarks(props: { readonly places: WorkGroup["places"] }): ReactNode {
  const ground = useContext(AgentGround);
  return (
    <View style={styles.places}>
      {props.places.map((entry, index) => (
        <View
          key={entry.id}
          style={[styles.placeMark, { backgroundColor: ground }, index > 0 && styles.placeAfter]}
        >
          <TracePlace entry={entry} markOnly />
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  /** The live lines' one button, pressed as one pill around both. */
  live: { borderRadius: radius.xs },
  /** Three 14-point marks reach a few points past the slot, into the gap beside it. */
  places: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "center",
    marginHorizontal: -5,
  },
  placeMark: { borderRadius: 4, padding: 1 },
  placeAfter: { marginLeft: -9 },
});
