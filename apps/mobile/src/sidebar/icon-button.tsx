import type { ReactNode } from "react";
import { Pressable, StyleSheet } from "react-native";
import { color, material, radius, touchTarget } from "../theme.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";

/** A glyph-only control in the sidebar's head or a section's head, at a full touch target. */
export function IconButton(props: {
  readonly disabled?: boolean;
  /** For a control that folds something: whether it is open now. */
  readonly expanded?: boolean;
  readonly icon: SFSymbolName;
  readonly label: string;
  readonly onPress: () => void;
  /** Sized to a section label rather than to the sidebar's own head. */
  readonly small?: boolean;
}): ReactNode {
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      accessibilityState={{
        disabled: props.disabled === true,
        ...(props.expanded === undefined ? {} : { expanded: props.expanded }),
      }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [styles.iconButton, pressed && styles.pressed]}
    >
      <Symbol
        name={props.icon}
        size={props.small === true ? 15 : 18}
        tint={props.disabled === true ? color.mutedDim : color.muted}
        weight="medium"
      />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  iconButton: {
    cursor: "pointer",
    alignItems: "center",
    borderRadius: radius.full,
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  pressed: { ...material.quiet },
});
