import { traceHolds, type StretchRow, type WorkGroup } from "@opensteer/client/host";
import { memo, useContext, useEffect, useState, type ReactNode } from "react";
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

/** An opened group draws this many of its latest rows; earlier ones come this many at a time. */
const rowsPage = 40;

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
  // Opened, a long stretch draws its latest rows, and earlier ones a page at a time: every row
  // mounted at once would stall the screen. A row the reader was sent to is always drawn.
  const [pages, setPages] = useState(1);
  const sentTo =
    props.reveal === null ? -1 : group.rows.findIndex((row) => row.entry.id === props.reveal);
  const earlier = Math.max(
    0,
    Math.min(group.rows.length - rowsPage * pages, sentTo === -1 ? Infinity : sentTo),
  );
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

  // Under way, closed and in reach, the head is what the stretch is doing now.
  const now = !open && props.live ? group.live : null;
  const label = now
    ? [now.thought, [now.head.label, now.head.detail].filter(Boolean).join(" "), "in progress"]
        .filter(Boolean)
        .join(", ")
    : [group.summary, failed].filter(Boolean).join(", ");
  return (
    <View>
      {/* One button in every state, so opening the group or the work settling keeps a screen
          reader's place on it; what it draws changes, and reads for it, not as its own element. */}
      <Pressable
        accessibilityHint={
          now ? "Shows the steps under way" : open ? "Hides these steps" : "Shows these steps"
        }
        accessibilityLabel={label}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        {...(now?.thought == null ? { hitSlop: traceHitSlop } : {})}
        onPress={() => setOpen(!open)}
        style={({ pressed }) => [styles.head, pressed && trace.pressed]}
      >
        {now ? (
          <>
            {/* The thought opens the group as the head does. */}
            {now.thought === null ? null : (
              <TraceRow
                accessible={false}
                label={now.thought}
                mark={<TraceGlyph icon="asterisk" />}
              />
            )}
            <TraceRow
              accessible={false}
              chevron="right"
              detail={now.head.detail}
              detailKind={now.head.detailKind}
              label={now.head.label}
              lifted
              live
              mark={<TraceGlyph icon={now.head.icon} />}
            />
          </>
        ) : (
          <TraceRow
            accessible={false}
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
          />
        )}
      </Pressable>
      {sleeping}
      {open ? (
        <Animated.View entering={appear} exiting={exit}>
          <BoundedScroll
            fadeTint={ground}
            followLive={props.live && group.live !== null}
            maxHeight={Math.min(listCap, height / 2)}
          >
            <TracePacked value>
              {earlier > 0 ? (
                <TraceRow
                  accessibilityHint="Shows the steps before these"
                  label={
                    Math.min(earlier, rowsPage) === 1
                      ? "Show 1 earlier step"
                      : `Show ${Math.min(earlier, rowsPage)} earlier steps`
                  }
                  mark={<TraceGlyph icon="list" />}
                  onPress={() => setPages(pages + 1)}
                />
              ) : null}
              {group.rows.slice(earlier).map((row) => (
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
  /** The head's one button, pressed as one pill around its line or lines. */
  head: { borderRadius: radius.xs },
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
