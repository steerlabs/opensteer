import type { FillTone, PlanLimit } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { color, radius, space } from "../theme.js";
import { AppText } from "./primitives.js";

export const fillColor: Readonly<Record<FillTone, string>> = {
  low: color.amber,
  ok: color.emberDim,
  out: color.red,
};

/** Every limit of an account's plan: how full, and until when. */
export function PlanLimits({ limits }: { readonly limits: readonly PlanLimit[] }): ReactNode {
  return (
    <View style={styles.limits}>
      {limits.map(({ label, percent, resets, tone }, index) => {
        const words = [`${percent}% used`, resets ? `resets ${resets}` : null]
          .filter(Boolean)
          .join(" · ");
        return (
          <View accessibilityLabel={`${label}: ${words}`} accessible key={`${label}:${index}`}>
            <View style={styles.words}>
              <AppText role="caption" tone="soft">
                {label}
              </AppText>
              <AppText role="caption" tone="muted">
                {words}
              </AppText>
            </View>
            <View style={styles.track}>
              <View
                style={[styles.fill, { backgroundColor: fillColor[tone], width: `${percent}%` }]}
              />
            </View>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { borderRadius: radius.full, height: "100%" },
  limits: { gap: space[8], paddingTop: space[6] },
  track: {
    backgroundColor: color.lineStrong,
    borderRadius: radius.full,
    height: 4,
    marginTop: space[4],
    overflow: "hidden",
  },
  words: { flexDirection: "row", gap: space[8], justifyContent: "space-between" },
});
