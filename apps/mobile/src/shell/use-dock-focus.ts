import { useEffect, useState, type RefObject } from "react";
import { Keyboard, Platform } from "react-native";

/**
 * A focused field owns the bottom row even with a hardware keyboard.
 * Android Back can hide the software keyboard without blurring its field.
 * Release that field too so the switch can return and the next tap can reopen it.
 */
export function useDockFocus(active: boolean, editor?: RefObject<{ blur(): void } | null>) {
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!active || !focused || Platform.OS !== "android") return;
    const hide = Keyboard.addListener("keyboardDidHide", () => {
      // Keyboard.dismiss reaches React Native inputs. The native composer owns its own focus.
      if (editor) editor.current?.blur();
      else Keyboard.dismiss();
    });
    return () => hide.remove();
  }, [active, editor, focused]);
  return {
    focused,
    onBlur: () => setFocused(false),
    onFocus: () => setFocused(true),
    reset: () => setFocused(false),
  };
}
