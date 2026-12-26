import { StyleSheet } from "react-native";
import { radius, space } from "../theme.js";

/**
 * The drawer's large rows, on one set of lines: the places it goes to (New task, Tabs) and whoever
 * a chat is with. The mark starts where the tasks' titles do.
 */
export const placeHeight = { compact: 48, regular: 56 } as const;

export const placeStyles = StyleSheet.create({
  row: {
    alignItems: "center",
    borderRadius: radius.md,
    cursor: "pointer",
    flexDirection: "row",
    gap: space[14],
    paddingEnd: space[12],
    paddingStart: space[24],
    paddingVertical: space[6],
  },
  label: { flexShrink: 1, minWidth: 0 },
  labelCompact: { fontSize: 20, lineHeight: 25 },
  mark: { alignItems: "flex-start", width: 28 },
  trail: { alignItems: "center", flexDirection: "row", gap: space[8] },
});
