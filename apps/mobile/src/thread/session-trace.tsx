import {
  joinSentenceParts,
  phoneSentence,
  workWords,
  type ActivityStepHead,
  type SessionTrace,
  type SessionTraceStep,
  type SessionTraceStretch,
} from "@opensteer/client/host";
import { useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { color, space } from "../theme.js";
import { appear, exit } from "../ui/motion.js";
import { AppText, StatusDot } from "../ui/primitives.js";
import { trace as traceStyle } from "./trace-styles.js";
import { StepHead } from "./transcript.js";

/**
 * A connected agent's session drawn as a task's own trace is: one line for the whole of its
 * work that opens and folds it, then each place it worked as a line of its own with the steps it
 * took there under it, in the same rows a task's steps are drawn with (`StepHead`). A stretch it
 * has finished folds to its place line, saying how many steps it took there; the stretch it is in
 * stays open. A step that failed says why on the line under it, in the work's own words kept
 * apart from Opensteer's. A step that asks has the person's answer under it (`after`).
 */
export function SessionTraceView(props: {
  readonly trace: SessionTrace;
  /** What stands under a step: the Request it opened, where it opened one. */
  readonly after?: (step: SessionTraceStep) => ReactNode;
}): ReactNode {
  const { trace } = props;
  const [open, setOpen] = useState(true);
  const summary = trace.summary;
  if (summary === null)
    return (
      <AppText role="caption" tone="muted">
        {workWords("work.activityEmpty")}
      </AppText>
    );
  // While it works its time still runs: the bar under the trace keeps that clock, and the line
  // here says only that it is working, where and how much.
  const labelParts = summary.live
    ? joinSentenceParts([[workWords("trace.working")], summary.placesParts, [summary.stepsLabel]])
    : summary.labelParts;
  const head: ActivityStepHead = {
    label: phoneSentence(labelParts, { quoteNames: false }),
    detail: "",
    detailKind: "prose",
    duration: null,
    errors: summary.live ? 0 : summary.errors,
    icon: summary.icon,
    tone: summary.tone,
  };
  const lastKey = trace.stretches.at(-1)?.key;
  return (
    <View style={styles.trace} testID="session-trace">
      <StepHead
        expanded={open}
        head={head}
        highlighted={false}
        onPress={() => setOpen((current) => !current)}
        {...(summary.live
          ? {
              places: (
                <View style={traceStyle.icon}>
                  <StatusDot live tone={trace.current?.state === "asking" ? "amber" : "muted"} />
                </View>
              ),
            }
          : {})}
      />
      {open ? (
        <Animated.View entering={appear} exiting={exit} style={traceStyle.lines}>
          {trace.stretches.map((stretch) => (
            <Stretch
              after={props.after}
              key={stretch.key}
              latest={stretch.key === lastKey}
              stretch={stretch}
            />
          ))}
        </Animated.View>
      ) : null}
    </View>
  );
}

const settled = (step: SessionTraceStep) => step.state !== "active" && step.state !== "asking";

function Stretch(props: {
  readonly after: ((step: SessionTraceStep) => ReactNode) | undefined;
  readonly latest: boolean;
  readonly stretch: SessionTraceStretch;
}): ReactNode {
  const { stretch } = props;
  const finished = !props.latest && stretch.steps.every(settled);
  const [open, setOpen] = useState(!finished);
  const count = stretch.steps.reduce((sum, step) => sum + step.count, 0);
  const errors = stretch.steps.reduce((sum, step) => sum + step.head.errors, 0);
  const place: ActivityStepHead = {
    label: phoneSentence(stretch.place.parts, { quoteNames: false }),
    detail: count === 1 ? workWords("trace.step") : workWords("trace.steps", { count }),
    detailKind: "prose",
    duration: null,
    errors,
    icon: stretch.place.icon,
    tone: stretch.steps.every(settled) ? "done" : "running",
  };
  return (
    <View testID={`session-stretch:${stretch.key}`}>
      {/* A finished stretch opens and folds; the one under way is always open. */}
      {finished ? (
        <StepHead
          expanded={open}
          head={place}
          highlighted={false}
          onPress={() => setOpen((current) => !current)}
        />
      ) : (
        <StepHead head={{ ...place, detail: "" }} highlighted={false} />
      )}
      {open
        ? stretch.steps.map((step) => (
            <Animated.View entering={appear} exiting={exit} key={step.id}>
              <Step step={step} />
              {props.after?.(step)}
            </Animated.View>
          ))
        : null}
    </View>
  );
}

/** Why a step did not go as asked, on the line under it: null for one that did. */
function reasonOf(step: SessionTraceStep): string | null {
  if (step.state === "unknown" && step.explanation !== null) return step.explanation;
  if (step.state !== "failed" && step.state !== "refused" && step.state !== "unknown") return null;
  return step.detailParts ? phoneSentence(step.detailParts, { quoteNames: false }) : null;
}

function Step(props: { readonly step: SessionTraceStep }): ReactNode {
  const { step } = props;
  const reason = reasonOf(step);
  const times = step.count > 1 ? workWords("op.times", { count: step.count }) : "";
  // A step whose reason has a line of its own keeps only its count beside its headline.
  const head: ActivityStepHead = reason === null ? step.head : { ...step.head, detail: times };
  return (
    <View testID={`session-step:${step.id}`}>
      <StepHead
        compact
        head={head}
        highlighted={false}
        {...(step.state === "asking" ? { tint: color.amber } : {})}
      />
      {reason === null ? null : (
        <AppText role="caption" style={styles.reason} tone="muted">
          {reason}
        </AppText>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  // Under the step's words, past its mark's slot and the row's gap, as a second line of the row.
  reason: { marginBottom: space[2], marginStart: space[2] + 24 + space[6] },
  trace: { gap: 1 },
});
