import type { BrowserTabHistory } from "@opensteer/core";
import { Pressable, StyleSheet, View } from "react-native";
import { color, space } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { Sheet } from "../ui/sheet.js";
import { Symbol } from "../ui/symbol.js";

export type HistoryDirection = "back" | "forward" | "all";

export function HistorySheet(props: {
  readonly history: BrowserTabHistory;
  readonly direction: HistoryDirection;
  readonly onClose: () => void;
  readonly onJump: (index: number) => void;
}) {
  const { history, direction } = props;
  const entries =
    direction === "all"
      ? history.entries
      : direction === "back"
        ? history.entries.filter((entry) => entry.index < history.index).reverse()
        : history.entries.filter((entry) => entry.index > history.index);
  return (
    <Sheet open title="Tab history" onClose={props.onClose}>
      {entries.map((entry) => {
        const current = entry.index === history.index;
        const title = entry.title.trim() || entry.url;
        return (
          <Pressable
            accessibilityLabel={title}
            accessibilityRole="button"
            accessibilityState={{ selected: current, disabled: current }}
            disabled={current}
            key={entry.index}
            onPress={() => props.onJump(entry.index)}
            style={({ pressed }) => [styles.row, pressed && styles.pressed]}
          >
            <View style={styles.words}>
              <AppText role="bodyMedium" numberOfLines={1}>
                {title}
              </AppText>
              {title !== entry.url ? (
                <AppText role="caption" tone="muted" numberOfLines={1}>
                  {entry.url}
                </AppText>
              ) : null}
            </View>
            {current ? <Symbol name="checkmark" size={18} tint={color.blue} /> : null}
          </Pressable>
        );
      })}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: space[12],
    paddingHorizontal: space[16],
    gap: space[12],
  },
  pressed: { backgroundColor: color.surfaceRaised },
  words: { flex: 1, gap: space[4] },
});
