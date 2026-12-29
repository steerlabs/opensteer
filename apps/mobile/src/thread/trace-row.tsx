import type { ActivityIcon, ActivityStepHead } from "@opensteer/client/host";
import { createContext, useContext, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { color } from "../theme.js";
import { activitySymbol } from "../ui/activity-symbol.js";
import { HostLine } from "../ui/address-text.js";
import { AppText } from "../ui/primitives.js";
import { Shimmer } from "../ui/shimmer.js";
import { AgentGround } from "./agent-ground.js";
import { Symbol } from "../ui/symbol.js";
import { trace, traceHitSlop, traceRow } from "./trace-styles.js";

/**
 * Set inside a list of packed rows (an opened group), where a row reaches its
 * touch target through its own padding, since a reach past it would land on
 * its neighbour's.
 */
export const TracePacked = createContext(false);

/**
 * The one row every line of a trace is drawn with:
 * `[glyph] [label] [detail …] [failed | stopped] [duration] [chevron]`.
 *
 * The words are one line that gives up its end first, so a long label never
 * pushes what trails it off the screen. The whole row is the button.
 */
export function TraceRow(props: {
  /** The glyph's slot: an activity glyph (`TraceGlyph`), or a page's or helper's mark. */
  readonly mark: ReactNode;
  readonly label: string;
  readonly detail?: string;
  readonly detailKind?: ActivityStepHead["detailKind"];
  /** A page's site, beside the label in place of a detail: drawn as a host, never as raw words. */
  readonly host?: string;
  /** What failed, said beside the words: "failed" on a step, "2 failed" on a group's sentence. */
  readonly failed?: string | null;
  /** The step was stopped before it finished: a muted "stopped" beside the words, not a failure. */
  readonly stopped?: boolean;
  readonly duration?: string | null;
  readonly now?: boolean;
  /** Work under way now: the words shimmer. */
  readonly live?: boolean;
  /** The words lift a step: the row is open, or it is what is happening now. */
  readonly lifted?: boolean;
  /** Words with nothing to open, such as a Request's receipt, may take a second line. */
  readonly lines?: 1 | 2;
  readonly highlighted?: boolean;
  /** Given, the row is a button. */
  readonly onPress?: () => void;
  /** A row that opens in place says whether it is open; one that opens a screen says nothing. */
  readonly expanded?: boolean;
  /** Where the chevron points; null keeps its slot empty. */
  readonly chevron?: "down" | "right" | null;
  readonly accessibilityHint?: string;
  readonly accessibilityLabel?: string;
  /**
   * False inside a button that reads for it, as the live group's lines do, so
   * a screen reader says that button once rather than each line in it.
   */
  readonly accessible?: boolean;
}): ReactNode {
  const packed = useContext(TracePacked);
  const ground = useContext(AgentGround);
  const lifted = props.lifted === true || props.expanded === true;
  const detail = props.detail ?? "";
  const host = props.host ?? "";
  // Shimmering words are drawn in full ink, which the shimmer's veil brings down to the trace's own.
  const shining = props.live === true ? { color: color.text } : null;
  const text = (
    <AppText
      ellipsizeMode="tail"
      numberOfLines={props.lines ?? 1}
      role="secondary"
      style={[
        trace.label,
        lifted && trace.labelLifted,
        host !== "" && trace.labelBesideHost,
        shining,
      ]}
    >
      {props.label}
      {detail === "" ? null : (
        <AppText
          inline
          style={[trace.detail, props.detailKind === "code" ? trace.code : null, shining]}
        >{` ${detail}`}</AppText>
      )}
    </AppText>
  );
  const words =
    host === "" ? (
      text
    ) : (
      <View style={trace.withHost}>
        {text}
        <HostLine host={host} oneLine role="secondary" style={trace.host} tone="muted" />
      </View>
    );
  const content = (
    <>
      <View style={trace.slot}>{props.mark}</View>
      <View style={trace.words}>
        {props.live === undefined ? (
          words
        ) : (
          <Shimmer active={props.live} ground={ground}>
            {words}
          </Shimmer>
        )}
      </View>
      {props.failed == null ? null : (
        <AppText role="caption" style={[trace.aside, trace.failed]}>
          {props.failed}
        </AppText>
      )}
      {props.failed == null && props.stopped === true ? (
        <AppText role="caption" style={trace.aside}>
          stopped
        </AppText>
      ) : null}
      {props.duration == null ? null : (
        <AppText
          role="caption"
          style={[trace.aside, trace.figures, props.now && { color: color.green }]}
        >
          {props.duration}
        </AppText>
      )}
      <TraceTrail chevron={props.chevron ?? null} />
    </>
  );
  const style = [
    trace.row,
    packed && trace.packed,
    props.highlighted === true && trace.highlighted,
  ];
  const label = props.accessibilityLabel ?? readOut(props);
  if (props.onPress === undefined)
    return props.accessible === false ? (
      <View accessible={false} importantForAccessibility="no-hide-descendants" style={style}>
        {content}
      </View>
    ) : (
      <View accessibilityLabel={label} accessible style={style}>
        {content}
      </View>
    );
  return (
    <Pressable
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={label}
      accessibilityRole="button"
      {...(props.expanded === undefined
        ? {}
        : { accessibilityState: { expanded: props.expanded } })}
      {...(packed ? {} : { hitSlop: traceHitSlop })}
      onPress={props.onPress}
      style={({ pressed }) => [...style, pressed && trace.pressed]}
    >
      {content}
    </Pressable>
  );
}

/** What a screen reader says for a row: its words, what failed or stopped, and how long it took. */
function readOut(props: {
  readonly label: string;
  readonly detail?: string;
  readonly host?: string;
  readonly duration?: string | null;
  readonly failed?: string | null;
  readonly stopped?: boolean;
  readonly now?: boolean;
  readonly live?: boolean;
}): string {
  return [
    [props.label, props.detail ?? "", props.host ?? ""].filter((part) => part !== "").join(" "),
    props.failed ?? (props.stopped === true ? "stopped" : null),
    props.duration ?? null,
    props.live && !props.now ? "in progress" : null,
  ]
    .filter((part): part is string => part !== null && part !== "")
    .join(", ");
}

/**
 * An activity glyph in a row's slot: the trace's dim ink, amber where the step
 * failed. A group's glyph stays dim; its sentence says how many failed.
 */
export function TraceGlyph(props: { readonly icon: ActivityIcon; readonly failed?: boolean }) {
  return (
    <Symbol
      name={activitySymbol[props.icon]}
      size={traceRow.glyph}
      tint={props.failed === true ? color.amber : color.mutedDim}
      weight="medium"
    />
  );
}

/**
 * A row's end: its chevron, or the same width of nothing, so the words of
 * every row end at one edge and the chevrons stand in one column.
 */
export function TraceTrail(props: { readonly chevron: "down" | "right" | null }): ReactNode {
  return (
    <View style={trace.trail}>
      {props.chevron === null ? null : (
        <Symbol
          name={props.chevron === "down" ? "chevron.down" : "chevron.right"}
          size={11}
          tint={color.mutedDim}
        />
      )}
    </View>
  );
}

/**
 * A step's row, from its head: what kind of step, what it did, what to, how
 * long it took, and whether it failed. Opening it (`onPress`) shows its detail.
 */
export function StepHead(props: {
  readonly head: ActivityStepHead;
  /** The glyph's slot, where the step's own glyph would not say it: a page's mark, a status. */
  readonly mark?: ReactNode;
  readonly highlighted?: boolean;
  readonly live?: boolean;
  /**
   * The line stands for many steps, as a group's sentence does: its glyph stays
   * its own and its words say how many failed.
   */
  readonly group?: boolean;
  readonly onPress?: () => void;
  readonly expanded?: boolean;
  readonly accessibilityHint?: string;
}): ReactNode {
  const { head } = props;
  const group = props.group === true;
  const failed = !group && head.errors > 0;
  // A step stopped part way says so, unless its own words already do.
  const stopped = !group && head.tone === "stopped" && !/\bstopped\b/iu.test(head.label);
  return (
    <TraceRow
      accessibilityHint={
        props.accessibilityHint ??
        (props.expanded === undefined
          ? "Shows this step's detail"
          : props.expanded
            ? "Hides these steps"
            : "Shows these steps")
      }
      chevron={props.onPress === undefined ? null : props.expanded === true ? "down" : "right"}
      detail={props.expanded === true ? "" : head.detail}
      detailKind={head.detailKind}
      duration={head.duration}
      failed={group ? groupFailed(head.errors) : failed ? "failed" : null}
      highlighted={props.highlighted === true}
      label={head.label}
      // A step with nothing to open has nowhere else to say all of itself.
      lines={props.onPress === undefined ? 2 : 1}
      mark={props.mark ?? <TraceGlyph failed={failed} icon={head.icon} />}
      stopped={stopped}
      {...(props.live === undefined ? {} : { live: props.live })}
      {...(props.expanded === undefined ? {} : { expanded: props.expanded })}
      {...(props.onPress === undefined ? {} : { onPress: props.onPress })}
    />
  );
}

/** What a group's sentence says of the steps in it that failed: "1 failed", "2 failed". */
export function groupFailed(errors: number): string | null {
  return errors > 0 ? `${errors} failed` : null;
}
