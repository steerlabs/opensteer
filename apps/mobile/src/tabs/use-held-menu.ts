import type { MenuComponentRef } from "@expo/ui/community/menu";
import { useMemo, useRef, type RefObject } from "react";
import { Platform, type AccessibilityActionEvent } from "react-native";
import { holdMenuChoices, runHoldMenuChoice, type HoldMenuItem } from "./hold-menu-choices.js";

/**
 * What a card or a pin needs for the menu holding it opens: the same choices as a screen reader's
 * actions on it, and `hold`, which each of its presses hands to its long press on Android, whose
 * menu opens from that handle. iOS lifts it into its context menu from the hold itself. While the
 * menu is `off` (a move is being placed, or its last change is still under way) it offers nothing.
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
