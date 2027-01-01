import type { ReactNode, Ref } from "react";
import { StyleSheet, TextInput, type TextInputInstance } from "react-native";
import { bottomBarHeight, bottomBarRim } from "../shell/bottom-bar-metrics.js";
import { color, controlFontScaleLimit, space } from "../theme.js";
import { GlassSurface } from "../ui/glass.js";
import { ClearSearch } from "../ui/search-field.js";

/**
 * Search's one field, a glass capsule. Its keyboard has a space bar for words and `.` for
 * addresses, and Return never drops it, so a refused Return leaves the person typing.
 */
export function OmniboxField(props: {
  readonly accessibilityHint: string;
  readonly accessibilityLabel: string;
  readonly onChangeText: (text: string) => void;
  readonly onFocus: () => void;
  readonly onSubmitEditing: (text: string) => void;
  readonly placeholder: string;
  readonly ref: Ref<TextInputInstance>;
  readonly value: string;
}): ReactNode {
  return (
    <GlassSurface interactive shape="capsule" style={styles.capsule} tint={color.fieldTint}>
      <TextInput
        accessibilityHint={props.accessibilityHint}
        accessibilityLabel={props.accessibilityLabel}
        autoCapitalize="none"
        autoCorrect={false}
        autoFocus
        clearButtonMode="never"
        enterKeyHint="go"
        keyboardAppearance="dark"
        keyboardType="web-search"
        maxFontSizeMultiplier={controlFontScaleLimit}
        onChangeText={props.onChangeText}
        onFocus={props.onFocus}
        onSubmitEditing={(event) => props.onSubmitEditing(event.nativeEvent.text)}
        placeholder={props.placeholder}
        placeholderTextColor={color.muted}
        ref={props.ref}
        returnKeyType="go"
        selectionColor={color.ember}
        spellCheck={false}
        style={styles.input}
        submitBehavior="submit"
        testID="search-field"
        value={props.value}
      />
      {props.value === "" ? null : <ClearSearch onClear={() => props.onChangeText("")} />}
    </GlassSurface>
  );
}

const styles = StyleSheet.create({
  capsule: {
    alignItems: "center",
    borderColor: color.lineStrong,
    borderWidth: bottomBarRim,
    flex: 1,
    flexDirection: "row",
    height: bottomBarHeight,
    minWidth: 0,
    paddingEnd: space[14],
  },
  input: {
    alignSelf: "stretch",
    color: color.text,
    flex: 1,
    fontSize: 17,
    minWidth: 0,
    paddingEnd: space[8],
    paddingStart: space[14],
    paddingVertical: 0,
  },
});
