import { canStartTaskOnComputer, type ExecutionComputer } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { color, controlFontScaleLimit, space, touchTarget } from "../theme.js";
import { NativeMenu } from "../thread/composer-menu.js";
import { computerSymbols } from "../screens/settings-model.js";
import { Symbol } from "../ui/symbol.js";
import { computerOptions, type HomeComputerChoice } from "./computer-options.js";
import { useHomeStage } from "./home-stage.js";
import { AppText } from "../ui/primitives.js";

interface HomeComputerStatus {
  readonly label: string;
  readonly dot: string;
}

export function homeComputerStatus(
  computer: ExecutionComputer | null,
  connection: "saved" | "offline" | "ready",
): HomeComputerStatus | null {
  if (connection === "saved") return { label: "Saved on this phone", dot: color.amber };
  if (connection === "offline" || computer?.online === false)
    return { label: "Offline", dot: color.mutedDim };
  if (computer && !canStartTaskOnComputer(computer))
    return { label: computer.detail, dot: color.red };
  return null;
}

/** A single place to see and change the destination, including when it becomes unavailable. */
export function HomeContextLine(
  props: HomeComputerChoice & {
    readonly fallbackName: string | null;
    readonly status: HomeComputerStatus | null;
  },
): ReactNode {
  const { centered } = useHomeStage();
  const { selected, options } = props.computers;
  const name = selected?.name ?? (props.fallbackName?.trim() || "This computer");
  const { status } = props;
  if (selected && options.length > 1) {
    return (
      <NativeMenu
        accessibilityLabel={status ? `Run on ${name}, ${status.label}` : `Run on ${name}`}
        accessibilityHint="Choose which computer runs this task"
        disabledReason={props.disabledReason}
        fill
        options={computerOptions(props)}
        style={styles.menu}
      >
        <View style={[styles.picker, centered && styles.pickerCentered]} testID="task-computer">
          <Symbol name={computerSymbols[selected.glyph]} size={19} tint={color.textSoft} />
          <AppText
            role="body"
            tone="muted"
            style={styles.words}
            numberOfLines={1}
            maxFontSizeMultiplier={controlFontScaleLimit}
          >
            Run on{" "}
            <AppText inline style={styles.name}>
              {name}
            </AppText>
          </AppText>
          <Symbol name="chevron.down" size={12} tint={color.muted} />
        </View>
        {status ? (
          <AppText role="caption" tone="muted" style={centered ? styles.centerText : undefined}>
            {status.label}
          </AppText>
        ) : null}
      </NativeMenu>
    );
  }
  if (!status) return null;
  return (
    <View
      accessibilityLabel={`${name}, ${status.label.toLocaleLowerCase()}`}
      accessible
      style={[styles.line, centered && styles.centered]}
    >
      <View style={[styles.dot, { backgroundColor: status.dot }]} />
      <AppText role="caption" style={styles.words} tone="muted">
        <AppText inline style={styles.name}>
          {name}
        </AppText>
        {` · ${status.label}`}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  centered: { alignSelf: "center" },
  dot: { borderRadius: 4, height: 7, width: 7 },
  menu: { alignSelf: "stretch" },
  picker: { flexDirection: "row", alignItems: "center", gap: space[8], minHeight: touchTarget },
  pickerCentered: { justifyContent: "center" },
  centerText: { textAlign: "center" },
  line: { alignItems: "center", flexDirection: "row", gap: space[8], maxWidth: "100%" },
  name: { color: color.textSoft, fontWeight: "600" },
  words: { flexShrink: 1 },
});
