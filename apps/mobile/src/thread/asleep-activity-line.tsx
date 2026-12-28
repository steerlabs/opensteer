import { asleepToolFailure } from "@opensteer/client/computers";
import type { ToolEntry } from "@opensteer/client/host";
import { useContext, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { space } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { TranscriptComputersContext } from "./computer-use-line.js";
import { traceIndent } from "./trace-styles.js";

type Entry = { readonly kind: string };

/** Every call among these steps the Home refused because its Device is asleep, in order. */
export function asleepToolsOf(entries: readonly Entry[]): ToolEntry[] {
  return entries.filter(
    (entry): entry is ToolEntry =>
      entry.kind === "tool" && asleepToolFailure(entry as ToolEntry, []) !== null,
  );
}

/** Under a failed step, name the Device the Home couldn't reach. */
export function AsleepActivityLine(props: { readonly tool: ToolEntry }): ReactNode {
  const computers = useContext(TranscriptComputersContext);
  const failure = asleepToolFailure(props.tool, computers?.machines ?? []);
  if (failure === null) return null;
  return (
    <View style={styles.line}>
      <AppText role="secondary" tone="muted">
        {failure.line}
      </AppText>
    </View>
  );
}

// Under the step's words, past its glyph, as a second line of its row.
const styles = StyleSheet.create({ line: { paddingLeft: traceIndent, paddingTop: space[4] } });
