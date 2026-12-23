import { conversationMeterName, type ConversationMeter } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import {
  controlFontScaleLimit,
  material,
  pillHeight,
  radius,
  space,
  touchTarget,
} from "../theme.js";
import { fillColor } from "../ui/plan-limits.js";
import { AppText } from "../ui/primitives.js";
import { NativeMenu, type NativeMenuOption } from "./composer-menu.js";

/**
 * How full the conversation is, beside the AI it runs on, or the plan limit that is near. It opens
 * onto the numbers, every limit of the plan, and the way to make room.
 */
export function ContextMeter({
  meter,
  onCompact,
  onPresent,
  onSettle,
}: {
  readonly meter: ConversationMeter;
  /** Asks the engine to summarize the conversation. */
  readonly onCompact: () => void;
  readonly onPresent: () => void;
  readonly onSettle: () => void;
}): ReactNode {
  const { compacts, context, limits, near } = meter;
  const tone = near?.tone ?? context?.tone ?? "ok";
  const fact = (id: string, label: string, detail: string | null): NativeMenuOption => ({
    ...(detail === null ? {} : { detail }),
    disabled: true,
    id,
    label,
    onPress: () => {},
  });
  return (
    <NativeMenu
      accessibilityLabel={conversationMeterName(meter)}
      onPresent={onPresent}
      onSettle={onSettle}
      options={[
        context
          ? [
              fact("context", context.words, "In this conversation"),
              ...(compacts
                ? [{ id: "compact", label: "Compact conversation", onPress: onCompact }]
                : []),
            ]
          : [],
        limits.map(({ label, percent, resets }, index) =>
          fact(`limit:${index}`, `${label} · ${percent}% used`, resets && `Resets ${resets}`),
        ),
      ]}
    >
      <View style={styles.touch}>
        <View style={styles.pill}>
          <View style={[styles.dot, { backgroundColor: fillColor[tone] }]} />
          <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="soft">
            {near
              ? `${near.label} ${near.percent}%`
              : context?.percent === null
                ? context.words
                : `${context?.percent ?? 0}%`}
          </AppText>
        </View>
      </View>
    </NativeMenu>
  );
}

const styles = StyleSheet.create({
  dot: { borderRadius: radius.full, height: 6, width: 6 },
  pill: {
    ...material.control,
    alignItems: "center",
    borderRadius: radius.full,
    flexDirection: "row",
    gap: space[6],
    minHeight: pillHeight,
    paddingHorizontal: space[10],
  },
  touch: { justifyContent: "center", minHeight: touchTarget },
});
