import type { ReactNode, Ref } from "react";
import {
  Platform,
  TextInput,
  type LayoutChangeEvent,
  type StyleProp,
  type TextInputInstance,
  type TextStyle,
} from "react-native";
import { ActivityLine } from "../browser/activity-line.js";
import { color, controlFontScaleLimit } from "../theme.js";
import { ClearSearch } from "../ui/search-field.js";

/**
 * Shared omnibox text input for Tabs and New tab: `web-search` keyboard (keeps both the space bar
 * for search words and `.` / Go for URLs), `submitBehavior="submit"` so an empty or ignored Return
 * never drops the keyboard, and uniform accessibility and Dynamic Type settings.
 */
export function OmniboxField(props: {
  readonly accessibilityHint?: string;
  readonly autoFocus?: boolean;
  readonly accessibilityLabel: string;
  readonly editable?: boolean;
  readonly loading?: boolean;
  readonly onBlur?: () => void;
  readonly onChangeText: (text: string) => void;
  readonly onFocus?: () => void;
  readonly onLayout?: (event: LayoutChangeEvent) => void;
  readonly onSubmitEditing: () => void;
  readonly placeholder: string;
  readonly ref?: Ref<TextInputInstance>;
  readonly selectTextOnFocus?: boolean;
  readonly style?: StyleProp<TextStyle>;
  readonly testID?: string;
  readonly value: string;
}): ReactNode {
  return (
    <>
      <TextInput
        accessibilityHint={props.accessibilityHint}
        accessibilityLabel={props.accessibilityLabel}
        accessibilityState={props.loading ? { busy: true } : undefined}
        autoFocus={props.autoFocus === true}
        autoCapitalize="none"
        autoCorrect={false}
        clearButtonMode="while-editing"
        editable={props.editable}
        enterKeyHint="go"
        keyboardAppearance="dark"
        keyboardType="web-search"
        maxFontSizeMultiplier={controlFontScaleLimit}
        onBlur={props.onBlur}
        onChangeText={props.onChangeText}
        onFocus={props.onFocus}
        onLayout={props.onLayout}
        onSubmitEditing={props.onSubmitEditing}
        placeholder={props.placeholder}
        placeholderTextColor={color.textSoft}
        ref={props.ref}
        returnKeyType="go"
        selectTextOnFocus={props.selectTextOnFocus}
        selectionColor={color.ember}
        spellCheck={false}
        style={props.style}
        submitBehavior="submit"
        testID={props.testID}
        value={props.value}
      />
      {Platform.OS === "ios" || props.value === "" || props.editable === false ? null : (
        <ClearSearch onClear={() => props.onChangeText("")} />
      )}
      {props.loading ? <ActivityLine tone="loading" /> : null}
    </>
  );
}
