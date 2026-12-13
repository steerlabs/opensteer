import type { ReactNode, Ref } from "react";
import {
  TextInput,
  type LayoutChangeEvent,
  type StyleProp,
  type TextInputInstance,
  type TextStyle,
} from "react-native";
import { color, controlFontScaleLimit } from "../theme.js";

/**
 * Shared omnibox text input for Tabs and New tab: `web-search` keyboard (keeps both the space bar
 * for search words and `.` / Go for URLs), `submitBehavior="submit"` so an empty or ignored Return
 * never drops the keyboard, and uniform accessibility and Dynamic Type settings.
 */
export function OmniboxField(props: {
  readonly accessibilityHint?: string;
  readonly accessibilityLabel: string;
  readonly onBlur?: () => void;
  readonly onChangeText: (text: string) => void;
  readonly onFocus?: () => void;
  readonly onLayout?: (event: LayoutChangeEvent) => void;
  readonly onSubmitEditing: () => void;
  readonly placeholder: string;
  readonly ref?: Ref<TextInputInstance>;
  readonly style?: StyleProp<TextStyle>;
  readonly testID?: string;
  readonly value: string;
}): ReactNode {
  return (
    <TextInput
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={props.accessibilityLabel}
      autoCapitalize="none"
      autoCorrect={false}
      clearButtonMode="while-editing"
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
      placeholderTextColor={color.muted}
      ref={props.ref}
      returnKeyType="go"
      selectionColor={color.ember}
      spellCheck={false}
      style={props.style}
      submitBehavior="submit"
      testID={props.testID}
      value={props.value}
    />
  );
}
