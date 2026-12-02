import type { ReactNode } from "react";
import { View } from "react-native";
import { color } from "../theme.js";
import { Symbol } from "../ui/symbol.js";
import { trace } from "./trace-styles.js";

/**
 * A trace row's end: its chevron, or the same width of nothing, so the rows' words end
 * at one edge and the chevrons line up down the trace.
 */
export function TraceTrail(props: { readonly chevron: "down" | "right" | null }): ReactNode {
  return (
    <View style={trace.trail}>
      {props.chevron === null ? null : (
        <Symbol
          name={props.chevron === "down" ? "chevron.down" : "chevron.right"}
          size={11}
          tint={color.muted}
        />
      )}
    </View>
  );
}
