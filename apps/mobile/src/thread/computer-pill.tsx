import type { ExecutionComputer } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import { computerSymbols } from "../screens/settings-model.js";
import {
  color,
  controlFontScaleLimit,
  material,
  pillHeight,
  radius,
  space,
  touchTarget,
  type,
} from "../theme.js";
import { Symbol } from "../ui/symbol.js";
import { NativeMenu } from "./composer-menu.js";

/**
 * Chooses which computer starts a new task, using the system menu pattern
 * beside `ComposerPills`. Hidden when only one computer can run tasks.
 */
export function ComputerPill(props: {
  readonly computers: readonly ExecutionComputer[];
  readonly disabledReason?: string | null;
  readonly onPresent?: () => void;
  readonly onSelect: (environmentId: string) => void;
  readonly selectedEnvironmentId: string | null;
}): ReactNode {
  if (props.computers.length <= 1) return null;
  const selected =
    props.computers.find((computer) => computer.environmentId === props.selectedEnvironmentId) ??
    props.computers[0];
  if (!selected) return null;
  const unavailable = !selected.online || !selected.canExecuteTasks || selected.agentsStopped;
  return (
    <NativeMenu
      accessibilityHint="Choose which computer runs this task"
      accessibilityLabel={
        unavailable
          ? `Computer: ${selected.name} (${selected.detail})`
          : `Computer: ${selected.name}`
      }
      disabledReason={props.disabledReason ?? null}
      {...(props.onPresent === undefined ? {} : { onPresent: props.onPresent })}
      options={props.computers.map((computer) => {
        const checked = computer.environmentId === selected.environmentId;
        const label = `${computer.name} · ${computer.detail}`;
        return {
          disabled: (!computer.canExecuteTasks || computer.agentsStopped) && !checked,
          icon: computerSymbols[computer.glyph],
          id: computer.environmentId,
          label,
          onPress: () => {
            if (!checked) props.onSelect(computer.environmentId);
          },
          selected: checked,
        };
      })}
      style={styles.touch}
      title="Computer"
    >
      <View style={styles.pill}>
        <Symbol
          name={computerSymbols[selected.glyph]}
          size={13}
          tint={unavailable ? color.red : color.muted}
        />
        <Text
          ellipsizeMode="tail"
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          style={[styles.name, unavailable && styles.blocked]}
        >
          {selected.name}
        </Text>
        <Symbol
          name={unavailable ? "exclamationmark.circle" : "chevron.down"}
          size={12}
          tint={unavailable ? color.red : color.muted}
        />
      </View>
    </NativeMenu>
  );
}

/**
 * Quiet read-only computer name on an existing task: a task stays on the
 * computer it started on, so there is no control to change it.
 */
export function ComputerBadge(props: {
  readonly computer: Pick<
    ExecutionComputer,
    "agentsStopped" | "detail" | "glyph" | "name" | "online"
  >;
}): ReactNode {
  const unavailable = !props.computer.online || props.computer.agentsStopped;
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
  name: { ...type.caption, color: color.textSoft, flexShrink: 1, fontWeight: "600" },
  pill: {
    ...material.control,
    alignItems: "center",
    borderRadius: radius.full,
    flexDirection: "row",
    gap: space[6],
    maxWidth: "100%",
    minHeight: pillHeight,
    paddingHorizontal: space[10] - (1 - StyleSheet.hairlineWidth),
  },
  touch: {
    alignSelf: "flex-start",
    flexShrink: 1,
    justifyContent: "center",
    maxWidth: "48%",
    minHeight: touchTarget,
    minWidth: 0,
  },
});
