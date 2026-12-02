import type { ReactNode } from "react";
import { Pressable, StyleSheet, TextInput, View } from "react-native";
import {
  color,
  controlFontScaleLimit,
  material,
  radius,
  space,
  touchTarget,
  type,
} from "../theme.js";
import { Symbol } from "./symbol.js";

/**
 * A sheet's search field: a field with the magnifying glass at its start and a clear
 * control at its end once something is typed. It reads as a field at rest — never as a line of
 * grey text that might be a heading — and it narrows as it is typed into, with no Search key
 * to press.
 */
export function SearchField(props: {
  readonly accessibilityHint?: string;
  readonly label: string;
  readonly onChange: (query: string) => void;
  readonly placeholder: string;
  readonly value: string;
}): ReactNode {
  return (
    <View style={styles.well}>
      <Symbol name="magnifyingglass" size={15} tint={color.muted} weight="medium" />
      <TextInput
        accessibilityHint={props.accessibilityHint}
        accessibilityLabel={props.label}
        autoCapitalize="none"
        autoCorrect={false}
        cursorColor={color.ember}
        keyboardAppearance="dark"
        maxFontSizeMultiplier={controlFontScaleLimit}
        onChangeText={props.onChange}
        placeholder={props.placeholder}
        placeholderTextColor={color.muted}
        returnKeyType="search"
        selectionColor={color.ember}
        style={styles.input}
        value={props.value}
      />
      {props.value === "" ? null : (
        <Pressable
          accessibilityLabel="Clear search"
          accessibilityRole="button"
          hitSlop={space[8]}
          onPress={() => props.onChange("")}
          style={styles.clear}
        >
          <Symbol name="xmark" size={10} tint={color.surfaceElevated} weight="bold" />
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  clear: {
    alignItems: "center",
    backgroundColor: color.muted,
    borderRadius: radius.full,
    height: 18,
    justifyContent: "center",
    width: 18,
  },
  // No line height: iOS lifts a text field's glyphs inside a fixed one.
  input: {
    color: color.text,
    flex: 1,
    fontSize: type.body.fontSize,
    minWidth: 0,
    paddingVertical: space[8],
  },
  well: {
    ...material.well,
    alignItems: "center",
    borderRadius: radius.md,
    flexDirection: "row",
    gap: space[8],
    minHeight: touchTarget,
    paddingHorizontal: space[12],
  },
});
