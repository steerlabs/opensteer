import {
  agentClockTime,
  phoneSentence,
  type HostClient,
  type WorkTraceStep,
  type WorkTraceStretch,
} from "@opensteer/client/host";
import { useOperationCalls } from "@opensteer/client/react";
import { useState, type ReactNode } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { color, space } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { TraceGlyph, TraceRow } from "./trace-row.js";
import { traceIndent } from "./trace-styles.js";

interface HistorySource {
  readonly client: HostClient;
  readonly connectionId: string;
}

export function TraceStretchView({
  stretch,
  onToggle,
  ...source
}: HistorySource & {
  readonly onToggle: () => void;
  readonly stretch: WorkTraceStretch;
}): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <View testID={`work-stretch:${stretch.key}`}>
      <TraceRow
        mark={<TraceGlyph icon={stretch.place.icon} />}
        label={phoneSentence(stretch.place.parts, { quoteNames: false })}
        detail={stretch.reason ? phoneSentence(stretch.reason) : ""}
        failed={stretch.alert ? stretch.status : null}
        duration={stretch.now ?? (stretch.alert ? null : (stretch.status ?? stretch.time))}
        now={!!stretch.now}
        live={stretch.live}
        chevron={open ? "down" : "right"}
        expanded={open}
        onPress={() => {
          onToggle();
          setOpen(!open);
        }}
      />
      {open && stretch.steps.map((step) => <Step key={step.id} {...source} step={step} />)}
    </View>
  );
}

function Step({
  step,
  client,
  connectionId,
}: HistorySource & { readonly step: WorkTraceStep }): ReactNode {
  const calls = useOperationCalls(client, connectionId, step.callsId);
  return (
    <View style={styles.step} testID={`work-step:${step.id}`}>
      <AppText role="caption" tone="soft">
        {agentClockTime(step.startedAt)} {phoneSentence(step.headlineParts, { quoteNames: false })}
      </AppText>
      {step.reason && (
        <AppText role="caption" tone="muted">
          {phoneSentence(step.reason)}
        </AppText>
      )}
      {step.detailParts && (
        <AppText role="caption" tone="muted">
          {phoneSentence(step.detailParts, { quoteNames: false })}
        </AppText>
      )}
      {calls && (
        <ScrollView nestedScrollEnabled style={styles.code} testID="work-calls">
          <AppText selectable role="caption" style={styles.calls}>
            {calls}
          </AppText>
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  step: { marginStart: traceIndent, marginBottom: space[8], gap: space[4] },
  code: { maxHeight: 240, backgroundColor: color.surfaceCode },
  calls: { fontFamily: "Menlo", padding: space[8] },
});
