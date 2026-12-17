/**
 * The focused text field React Native's own focus tracking never hears of.
 *
 * React Native lowers the keyboard for a tap outside a field (`keyboardShouldPersistTaps`,
 * `keyboardDismissMode`, `Keyboard.dismiss`) only for the `TextInput` its `TextInputState`
 * tracks. The composer is a native editor of our own, so those never reach it; a tap away from
 * it asks here instead (`FieldTapAway`).
 */
export interface NativeField {
  /** Whether a touch on this target is a touch on the field itself. */
  readonly owns: (target: unknown) => boolean;
  /** Lets go of focus and lowers the keyboard, unless focus has already moved elsewhere. */
  readonly release: () => void;
}

let focused: NativeField | null = null;

export function nativeFieldFocused(field: NativeField): void {
  focused = field;
}

/** Focus moving between two fields may report the new focus first; only the holder clears it. */
export function nativeFieldBlurred(field: NativeField): void {
  if (focused === field) focused = null;
}

export function focusedNativeField(): NativeField | null {
  return focused;
}
