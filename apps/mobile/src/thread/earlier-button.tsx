import { earlierPage, type EarlierPage, type EarlierPageState } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import {
  color,
  controlFontScaleLimit,
  material,
  pillHeight,
  radius,
  space,
  touchTarget,
} from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";

/** The transcript has no date heading. The two rules mark the edge of the loaded messages. */
export function EarlierMessages(props: {
  readonly state: EarlierPageState;
  readonly onPress: () => void;
}): ReactNode {
  const page = earlierPage("Earlier messages", props.state);
  return (
    <View style={styles.history}>
      <View style={styles.divider}>
        <View style={styles.rule} />
        <EarlierButton page={page} onPress={props.onPress} testID="thread-earlier" />
        <View style={styles.rule} />
      </View>
      {page.issue ? (
        <View accessibilityRole="alert" accessible>
          <AppText role="caption" style={styles.issue} tone="soft">
            {page.issue}
          </AppText>
        </View>
      ) : null}
    </View>
  );
}

/** A compact capsule with a full native touch target, shared with the agent's date heading. */
export function EarlierButton(props: {
  readonly page: EarlierPage;
  readonly onPress: () => void;
  readonly testID: string;
}): ReactNode {
  const { page, onPress, testID } = props;
  const { disabled: busy, idleLabel, label, issue, accessibilityLabel } = page;
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ busy, disabled: busy }}
      disabled={busy}
      onPress={onPress}
      style={styles.button}
      testID={testID}
    >
      {({ pressed }) => (
        <View style={[styles.pill, pressed && material.selected]}>
          <View style={[styles.row, (busy || issue !== null) && styles.hidden]}>
            <Symbol name="arrow.up" size={13} tint={color.textSoft} weight="medium" />
            <AppText
              maxFontSizeMultiplier={controlFontScaleLimit}
              role="caption"
              style={styles.label}
              tone="soft"
            >
              {idleLabel}
            </AppText>
          </View>
          {busy || issue !== null ? (
            <View style={[styles.row, StyleSheet.absoluteFill]}>
              {busy ? (
                <ActivityIndicator color={color.muted} size="small" />
              ) : (
                <Symbol name="arrow.clockwise" size={13} tint={color.textSoft} weight="medium" />
              )}
              <AppText
                role="caption"
                style={styles.label}
                tone={busy ? "muted" : "soft"}
                maxFontSizeMultiplier={controlFontScaleLimit}
              >
                {label}
              </AppText>
            </View>
          ) : null}
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  history: { gap: space[4], marginBottom: space[8] },
  divider: { alignItems: "center", flexDirection: "row", gap: space[12] },
  rule: { backgroundColor: color.lineStrong, flex: 1, height: StyleSheet.hairlineWidth },
  issue: { textAlign: "center" },
  button: {
    alignSelf: "flex-end",
    flexShrink: 1,
    justifyContent: "center",
    minHeight: touchTarget,
  },
  pill: {
    ...material.plate,
    alignItems: "center",
    borderRadius: radius.full,
    justifyContent: "center",
    minHeight: pillHeight,
    paddingHorizontal: space[12],
    paddingVertical: space[4],
  },
  row: { alignItems: "center", flexDirection: "row", gap: space[6], justifyContent: "center" },
  label: { fontWeight: "500", textAlign: "center", flexShrink: 1 },
  hidden: { opacity: 0 },
});
