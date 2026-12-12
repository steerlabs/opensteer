import {
  phoneSentence,
  workStepReason,
  type WorkTraceRun,
  type WorkTraceStep,
  type WorkTraceStretch,
} from "@opensteer/client/host";
import { useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { color, space } from "../theme.js";
import { activitySymbol } from "../ui/activity-symbol.js";
import { AppText } from "../ui/primitives.js";
import { useStackedLayout } from "../ui/stacked-layout.js";
import { Symbol } from "../ui/symbol.js";
import { trace as traceStyle, traceIndent, traceRow } from "./trace-styles.js";
import { TraceGlyph, TracePacked, TraceRow } from "./trace-row.js";

/** One place, with a time range and the same action summaries as the desktop thread. */
export function TraceStretchView(props: {
  readonly onToggle: () => void;
  readonly stretch: WorkTraceStretch;
}): ReactNode {
  const { stretch, onToggle } = props;
  const stacked = useStackedLayout();
  const place = phoneSentence(stretch.place.parts, { quoteNames: false });
  return (
    <View testID={`work-stretch:${stretch.key}`}>
      <View accessible style={styles.place}>
        <View style={[traceStyle.slot, stacked && styles.stackedIcon]}>
          <Symbol
            name={activitySymbol[stretch.place.icon]}
            size={stacked ? 21 : 16}
            tint={color.textSoft}
          />
        </View>
        <View style={[styles.heading, stacked && styles.stacked]}>
          <AppText role="secondaryMedium" style={styles.name} tone="soft">
            {phoneSentence(stretch.place.parts.slice(0, 1))}
            {stretch.place.parts.length > 1 ? (
              <AppText role="caption" tone="muted">
                {phoneSentence(stretch.place.parts.slice(1), { quoteNames: false })}
              </AppText>
            ) : null}
          </AppText>
          <AppText role="caption" style={traceStyle.figures} tone="muted">
            {stretch.time}
          </AppText>
        </View>
      </View>
      <View style={styles.steps}>
        {stretch.runs.map((run) => (
          <StepRun key={run.key} onToggle={onToggle} place={place} run={run} />
        ))}
      </View>
    </View>
  );
}

function StepRun(props: {
  readonly onToggle: () => void;
  readonly place: string;
  readonly run: WorkTraceRun;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const { summary, steps } = props.run;
  return (
    <>
      {summary ? (
        <TracePacked.Provider value>
          <TraceRow
            mark={
              summary.completed ? (
                <TraceGlyph icon="list" />
              ) : (
                <TraceGlyph icon="alert-circle" failed />
              )
            }
            label={summary.completed ?? summary.failed!}
            failed={summary.completed ? summary.failed : null}
            lines={2}
            chevron={open ? "down" : "right"}
            expanded={open}
            accessibilityHint={open ? "Hides individual actions" : "Shows individual actions"}
            accessibilityLabel={[props.place, summary.completed, summary.failed]
              .filter(Boolean)
              .join(", ")}
            onPress={() => {
              props.onToggle();
              setOpen(!open);
            }}
          />
        </TracePacked.Provider>
      ) : null}
      {!summary || open ? steps.map((step) => <Step key={step.id} step={step} />) : null}
    </>
  );
}

function Step(props: { readonly step: WorkTraceStep }): ReactNode {
  const { step } = props;
  const reason = workStepReason(step);
  return (
    <View testID={`work-step:${step.id}`}>
      <TraceRow
        mark={
          <Symbol
            name={
              step.state === "failed"
                ? "exclamationmark.circle"
                : step.state === "done"
                  ? "checkmark"
                  : activitySymbol[step.head.icon]
            }
            size={traceRow.glyph}
            tint={step.state === "asking" || step.state === "failed" ? color.amber : color.mutedDim}
          />
        }
        label={step.head.label}
        detail={step.head.detail}
        {...(step.state === "active" ? { live: true } : {})}
        lines={2}
      />
      {reason === null ? null : (
        <AppText role="caption" style={styles.reason} tone="muted">
          {phoneSentence(reason, { quoteNames: false })}
        </AppText>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  heading: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: space[8],
    rowGap: space[2],
    justifyContent: "space-between",
  },
  name: { flexShrink: 1 },
  place: { alignItems: "center", flexDirection: "row", gap: space[6], minHeight: 30 },
  reason: { marginBottom: space[6], marginStart: traceIndent },
  stacked: { alignItems: "flex-start", flexDirection: "column" },
  stackedIcon: { alignSelf: "flex-start", marginTop: space[10] },
  steps: {
    borderStartColor: color.lineStrong,
    borderStartWidth: StyleSheet.hairlineWidth,
    marginStart: space[12],
    paddingStart: space[6],
  },
});
