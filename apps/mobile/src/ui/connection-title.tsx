import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { color, headerFontScaleLimit, space } from "../theme.js";
import { barGap, barItemWidth, useBarTitleWidth } from "./bar-title.js";
import { openConnectionDetails, useShellSessions } from "./connection-shell.js";
import { useBarConnectionStatus } from "./connection-status.js";
import { useLiquidGlass } from "./glass.js";
import { AppText } from "./primitives.js";
import { useConnectionInBar } from "./shell-gate.js";
import { Symbol } from "./symbol.js";
import { useTalkRoom } from "./talk-room.js";

/**
 * A bar's title while its connection is still trying on its own, and nothing
 * otherwise: a spinner (or no network) and the words in
 * the muted ink, where the bar's own title would stand. It opens the
 * connection's details, where Retry is.
 */
export function ConnectionTitle(): ReactNode {
  // The open computer's, as the pill reads it: a bar drawn once keeps up with the session.
  const connection = useShellSessions()[0]?.connection ?? null;
  const status = useBarConnectionStatus(connection);
  useConnectionInBar(connection);
  // Search stands after it (`searchHeaderOptions`): a wider title is drawn under the Menu.
  const width = useBarTitleWidth(useTalkRoom() + barGap + barItemWidth);
  // On Liquid Glass a bar's title leads beside the Menu, as a thread's does.
  const glass = useLiquidGlass();
  if (status === null) return null;
  const words = (
    <Pressable
      accessibilityHint="Opens connection details."
      accessibilityLabel={status.label}
      accessibilityRole="button"
      hitSlop={space[8]}
      onPress={openConnectionDetails}
      style={({ pressed }) => [styles.title, { maxWidth: width }, pressed && styles.pressed]}
    >
      {status.offline ? (
        <Symbol name="wifi.slash" size={15} tint={color.muted} />
      ) : (
        <ActivityIndicator color={color.muted} size="small" />
      )}
      <AppText
        maxFontSizeMultiplier={headerFontScaleLimit}
        numberOfLines={1}
        role="title"
        style={styles.titleText}
        tone="muted"
      >
        {status.label}
      </AppText>
    </Pressable>
  );
  return glass ? <View style={[styles.leading, { width }]}>{words}</View> : words;
}

const styles = StyleSheet.create({
  leading: { alignItems: "flex-start", flexDirection: "row" },
  pressed: { opacity: 0.6 },
  title: { alignItems: "center", flexDirection: "row", flexShrink: 1, gap: space[8] },
  titleText: { flexShrink: 1 },
});
