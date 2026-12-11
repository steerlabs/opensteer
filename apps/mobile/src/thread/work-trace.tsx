import {
  phoneSentence,
  workWords,
  type ActivityStepHead,
  type WorkTraceStep,
  type WorkTraceStretch,
} from "@opensteer/client/host";
import { useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { color, space } from "../theme.js";
import { appear, exit } from "../ui/motion.js";
import { AppText } from "../ui/primitives.js";
import { activitySymbol } from "../ui/activity-symbol.js";
import { Symbol } from "../ui/symbol.js";
import { StepHead } from "./trace-row.js";
import { traceIndent, traceRow } from "./trace-styles.js";

const settled = (step: WorkTraceStep) => step.state !== "active" && step.state !== "asking";

/**
 * One place a connected agent worked, with the steps it took there, in the rows a task's steps
 * are drawn with (`StepHead`): as its view draws each stretch of a day among the commands it sent.
 * A stretch it has finished folds to its place line, saying how many steps it took there; the one
 * it is in (`latest`) stays open. A step that failed says why on the line under it, in the work's
 * own words kept apart from Opensteer's.
 */
export function TraceStretchView(props: {
  readonly latest: boolean;
  readonly stretch: WorkTraceStretch;
}): ReactNode {
  return (
    <View style={styles.stretch}>
      <Stretch latest={props.latest} stretch={props.stretch} />
    </View>
  );
}

function Stretch(props: {
  readonly latest: boolean;
  readonly stretch: WorkTraceStretch;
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
    <View testID={`work-stretch:${stretch.key}`}>
      {/* A finished stretch opens and folds; the one under way is always open. */}
      {finished ? (
        <StepHead
          expanded={open}
          group
          head={place}
          onPress={() => setOpen((current) => !current)}
        />
      ) : (
        <StepHead group head={{ ...place, detail: "" }} />
      )}
      {open
        ? stretch.steps.map((step) => (
            <Animated.View entering={appear} exiting={exit} key={step.id}>
              <Step step={step} />
            </Animated.View>
          ))
        : null}
    </View>
  );
}

/** Why a step did not go as asked, on the line under it: null for one that did. */
function reasonOf(step: WorkTraceStep): string | null {
  if (step.state === "unknown" && step.explanation !== null) return step.explanation;
  if (step.state !== "failed" && step.state !== "refused" && step.state !== "unknown") return null;
  return step.detailParts ? phoneSentence(step.detailParts, { quoteNames: false }) : null;
}

function Step(props: { readonly step: WorkTraceStep }): ReactNode {
  const { step } = props;
  const reason = reasonOf(step);
  const times = step.count > 1 ? workWords("op.times", { count: step.count }) : "";
  // A step whose reason has a line of its own keeps only its count beside its headline.
  const head: ActivityStepHead = reason === null ? step.head : { ...step.head, detail: times };
  return (
    <View testID={`work-step:${step.id}`}>
      <StepHead
        head={head}
        {...(step.state === "asking"
          ? {
              mark: (
                <Symbol name={activitySymbol[head.icon]} size={traceRow.glyph} tint={color.amber} />
              ),
            }
          : {})}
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
  reason: { marginBottom: space[2], marginStart: traceIndent },
  stretch: { gap: 1 },
});
