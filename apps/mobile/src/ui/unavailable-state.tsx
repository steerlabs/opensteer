import type { ReactNode } from "react";
import { missingWorkAfterRestore } from "@opensteer/client/computers";
import { presentClientIssue } from "@opensteer/client/feedback";
import { StyleSheet, View } from "react-native";
import { color, space } from "../theme.js";
import { AppText } from "./primitives.js";
import { Symbol } from "./symbol.js";

/**
 * What a destination says when what a link named is gone or not the reader's
 * to see: a fact about it, never the connection, which the route gate says.
 * One wording everywhere. It draws no way out of its own: every screen it stands
 * in has one already (a sheet's Close, a page's Back, a flow's Close), and a
 * second beside it would be two ways out.
 */
export function UnavailableState({
  restoredFrom,
}: {
  readonly restoredFrom?: string | undefined;
}): ReactNode {
  const copy = presentClientIssue({ code: "access-lost" });
  return (
    <View accessibilityRole="alert" style={styles.state}>
      <Symbol name="questionmark.circle" size={32} tint={color.muted} />
      <AppText role="title" style={styles.centered}>
        {copy.title}
      </AppText>
      <AppText role="secondary" style={styles.centered} tone="muted">
        {missingWorkAfterRestore(restoredFrom) ?? copy.detail}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  centered: { textAlign: "center" },
  state: {
    alignItems: "center",
    flex: 1,
    gap: space[8],
    justifyContent: "center",
    padding: space[24],
  },
});
