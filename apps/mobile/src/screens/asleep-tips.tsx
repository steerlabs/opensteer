import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { ReactNode } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { color, space } from "../theme.js";
import { useFitSheetHeight } from "../ui/fit-sheet.js";
import { useContentInsets } from "../ui/pane.js";
import { AppText } from "../ui/primitives.js";
import { useGutter } from "../ui/screen.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { Symbol } from "../ui/symbol.js";
import { asleepTips, cantWakeLabel } from "../computers/asleep-words.js";

export type AsleepTipsScreenProps = StaticScreenProps<{ readonly name: string | null }>;

/**
 * "Can't wake it?" under a computer that's asleep: a short sheet of what to try, as tall as what
 * it says. It only explains; Try again stays on the screen beneath it.
 */
export function AsleepTipsScreen(props: AsleepTipsScreenProps): ReactNode {
  const navigation = useNavigation();
  const insets = useContentInsets();
  const gutter = useGutter();
  const tallest = useFitSheetHeight();
  return (
    <View style={[styles.sheet, { maxHeight: tallest, paddingBottom: insets.bottom + space[24] }]}>
      <SheetBar onClose={() => navigation.goBack()} title={cantWakeLabel} />
      <ScrollView
        contentContainerStyle={[
          styles.tips,
          { paddingLeft: gutter + insets.left, paddingRight: gutter + insets.right },
        ]}
        style={styles.scroll}
      >
        {asleepTips(props.route.params.name).map((tip) => (
          <View key={tip.symbol} style={styles.tip}>
            <View style={styles.mark}>
              <Symbol name={tip.symbol} size={20} tint={color.textSoft} />
            </View>
            <AppText role="body" style={styles.text} tone="soft">
              {tip.text}
            </AppText>
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  mark: { alignItems: "center", paddingTop: space[2], width: 28 },
  scroll: { flexGrow: 0, flexShrink: 1 },
  sheet: { backgroundColor: color.surfaceElevated },
  text: { flex: 1 },
  tip: { alignItems: "flex-start", flexDirection: "row", gap: space[12] },
  tips: { gap: space[16], paddingTop: space[16] },
});
