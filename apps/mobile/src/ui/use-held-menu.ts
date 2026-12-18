import type { MenuComponentRef } from "@expo/ui/community/menu";
import { useMemo, useRef, type RefObject } from "react";
import { Platform, type AccessibilityActionEvent } from "react-native";
import { holdMenuChoices, runHoldMenuChoice, type HoldMenuItem } from "./hold-menu-choices.js";

/**
 * Share the same choices between a long press and screen reader actions.
 * Android opens the menu from the trigger's onLongPress. On iOS the native
 * context menu owns the gesture. Disable both paths while a move is pending.
 */
export function useHeldMenu(
  items: readonly HoldMenuItem[],
  off: boolean,
): {
  readonly actions: readonly { readonly label: string; readonly name: string }[];
  readonly hold: (() => void) | undefined;
  readonly menuRef: RefObject<MenuComponentRef | null>;
  readonly onAction: (event: AccessibilityActionEvent) => void;
} {
  const menuRef = useRef<MenuComponentRef | null>(null);
  const actions = useMemo(
    () => (off ? [] : holdMenuChoices(items).map(({ id, label }) => ({ label, name: id }))),
    [items, off],
  );
  return {
    actions,
    hold: !off && Platform.OS === "android" ? () => menuRef.current?.show() : undefined,
    menuRef,
    onAction: (event) => {
      if (!off) runHoldMenuChoice(items, event.nativeEvent.actionName);
    },
  };
}
