import type { ExecutionComputer } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import { computerSymbols } from "../screens/settings-model.js";
import { color, controlFontScaleLimit, pillHeight, space, type } from "../theme.js";
import { Symbol } from "../ui/symbol.js";

/**
 * Quiet read-only computer name on an existing task: a task stays on the
 * computer it started on, so there is no control to change it.
 */
export function ComputerBadge(props: {
  readonly computer: Pick<
    ExecutionComputer,
    "agentsStopped" | "detail" | "glyph" | "name" | "online"
  >;
  readonly pending?: boolean | undefined;
}): ReactNode {
  const unavailable =
    (!props.computer.online && props.pending !== true) || props.computer.agentsStopped;
  return (
    <View
      accessibilityLabel={
        unavailable
          ? `Runs on ${props.computer.name} (${props.computer.detail})`
          : `Runs on ${props.computer.name}`
      }
      accessible
      style={styles.badge}
    >
      <Symbol
        name={computerSymbols[props.computer.glyph]}
        size={12}
        tint={unavailable ? color.red : color.muted}
      />
      <Text
        ellipsizeMode="tail"
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        style={[styles.badgeName, unavailable && styles.blocked]}
      >
        {props.computer.name}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    alignItems: "center",
    flexDirection: "row",
    flexShrink: 1,
    gap: space[4],
    minHeight: pillHeight,
    paddingHorizontal: space[6],
  },
  badgeName: { ...type.caption, color: color.muted, flexShrink: 1 },
  blocked: { color: color.red },
});
