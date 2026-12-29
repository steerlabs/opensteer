import { memo, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { color, controlFontScaleLimit, radius, space, type } from "../theme.js";
import { AppText, StatusDot } from "../ui/primitives.js";
import { useStackedLayout } from "../ui/stacked-layout.js";
import { useWorkspaceRow } from "../voice/workspace-items.js";
import type { AgentRowModel } from "./agent-row-model.js";
import { ExternalAgentMark, externalAgentMarkRing } from "./external-agent-mark.js";

export { rosterAgentRow, signInAgentRow, type AgentRowModel } from "./agent-row-model.js";

/**
 * The row itself: pressable as a whole, its mark, words and trailing column aligned with every
 * other row's. At an accessibility text size the mark and the trailing column take the top line
 * and the words the full width under them, so no word is squeezed into a column narrower than
 * itself.
 */
export const AgentRow = memo(function AgentRow(props: {
  readonly row: AgentRowModel;
  readonly onPress: () => void;
  readonly testID?: string;
  readonly workspaceId?: string;
}): ReactNode {
  const { row } = props;
  const stacked = useStackedLayout();
  const workspaceRow = useWorkspaceRow(props.workspaceId);
  const quiet = [row.distinction, row.place].filter((part): part is string => part !== null);
  const mark = (
    <ExternalAgentMark
      initial={row.mark.initial}
      providerId={row.mark.providerId}
      size={markSize}
      working={row.working}
    />
  );
  const words = (
    <View style={stacked ? styles.wordsStacked : styles.words}>
      {/* The name, then quieter the word that tells it apart and where it works, as one text:
          a line too long for the row wraps under itself rather than cutting a word of it. */}
      <AppText role="bodyMedium">
        {row.name}
        {quiet.length === 0 ? null : (
          <AppText inline style={styles.quiet}>
            {` · ${quiet.join(" · ")}`}
          </AppText>
        )}
      </AppText>
      {row.line === null ? null : (
        // What it is at may be long: one line, but whole where the text is large.
        <AppText
          {...(row.working && !stacked ? { numberOfLines: 1 } : {})}
          role="secondary"
          style={row.line.tone === "amber" ? styles.amber : undefined}
          tone={row.line.tone === "amber" ? "default" : row.line.tone}
        >
          {row.line.text}
        </AppText>
      )}
    </View>
  );
  const trailing = (
    <View style={styles.trailing} testID="agent-row-trailing">
      {row.trailing === null ? null : row.trailing.kind === "dot" ? (
        <StatusDot live={row.trailing.tone === "green"} size={8} tone={row.trailing.tone} />
      ) : row.trailing.kind === "ring" ? (
        <StatusDot ring size={8} tone="muted" />
      ) : row.trailing.kind === "time" ? (
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.figures}
          tone="muted"
        >
          {row.trailing.text}
        </AppText>
      ) : (
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="secondaryMedium"
          tone="ember"
        >
          {row.trailing.text}
        </AppText>
      )}
    </View>
  );
  return (
    <Pressable
      accessibilityHint={row.accessibilityHint}
      accessibilityLabel={row.accessibilityLabel}
      accessibilityRole="button"
      onPress={props.onPress}
      ref={workspaceRow}
      style={({ pressed }) => [
        stacked ? styles.rowStacked : styles.row,
        { minHeight: row.line === null ? rowHeight.single : rowHeight.double },
        pressed && styles.pressed,
      ]}
      testID={props.testID ?? `agent-row:${row.key}`}
    >
      {stacked ? (
        <>
          <View style={styles.top}>
            {mark}
            {trailing}
          </View>
          {words}
        </>
      ) : (
        <>
          {mark}
          {words}
          {trailing}
        </>
      )}
    </Pressable>
  );
});

/** The mark's tile: large enough to be who the agent is at a glance in a list. */
const markSize = 36;
/** Where a row's words start from its own leading edge: for a separator that starts there. */
export const agentRowWordsInset = space[8] + markSize + externalAgentMarkRing + space[12];
/** A row with a second line, and one without. */
const rowHeight = { double: 60, single: 48 } as const;

const styles = StyleSheet.create({
  amber: { color: color.amber },
  figures: { fontVariant: ["tabular-nums"] },
  pressed: { backgroundColor: color.surfacePressed },
  quiet: { ...type.secondary, color: color.muted },
  row: {
    alignItems: "center",
    borderRadius: radius.md,
    flexDirection: "row",
    gap: space[12],
    paddingHorizontal: space[8],
    paddingVertical: space[8],
  },
  rowStacked: {
    borderRadius: radius.md,
    gap: space[6],
    paddingHorizontal: space[8],
    paddingVertical: space[8],
  },
  top: { alignItems: "center", flexDirection: "row", justifyContent: "space-between" },
  // The trailing column is one width on every row, so dots and times stand in one column and
  // the words beside them end at one edge.
  trailing: { alignItems: "flex-end", justifyContent: "center", minWidth: 32 },
  words: { flex: 1, gap: 2, minWidth: 0 },
  wordsStacked: { gap: 2 },
});
