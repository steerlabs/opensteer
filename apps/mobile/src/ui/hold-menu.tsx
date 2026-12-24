import type { MenuComponentRef } from "@expo/ui/community/menu";
import { useCallback, useMemo, type ReactNode, type Ref } from "react";
import type { NativeSyntheticEvent } from "react-native";
import { ContextMenu, type ContextMenuAction } from "../../modules/context-menu/index.js";
import { radius } from "../theme.js";
import { runHoldMenuChoice, type HoldMenuItem } from "./hold-menu-choices.js";

export { holdMenuChoices, runHoldMenuChoice, type HoldMenuItem } from "./hold-menu-choices.js";

/**
 * iOS's own menu for what is held, which the system lifts and draws on the main thread.
 *
 * It is UIKit's interaction on a plain view, as a conversation's bubbles have, and not a SwiftUI
 * menu: a list has one of these for every card, and a SwiftUI host for each costs the main thread
 * some ten times as much to build, all of it as the list is switched to. Android's opens its menu
 * only when held, for the same reason (`hold-menu.android.tsx`).
 */
export function HoldMenu(props: {
  readonly children: ReactNode;
  /**
   * The menu offers nothing now: its choices are drawn dimmed and none runs. The menu itself
   * stays, so what is held is never rebuilt as this changes.
   */
  readonly disabled?: boolean;
  readonly items: readonly HoldMenuItem[];
  /** Android's, which a press opens itself; here the system owns the hold. */
  readonly menuRef: Ref<MenuComponentRef>;
  /** The corner of what is held, which it keeps as it lifts. */
  readonly previewRadius?: number;
  /** What the menu is about, said over its choices where the platform has a place for it. */
  readonly title: string;
}): ReactNode {
  const { items } = props;
  const disabled = props.disabled === true;
  const actions = useMemo(() => items.map((item) => action(item, disabled)), [disabled, items]);
  const onAction = useCallback(
    (event: NativeSyntheticEvent<{ readonly id: string }>) => {
      if (!disabled) runHoldMenuChoice(items, event.nativeEvent.id);
    },
    [disabled, items],
  );
  return (
    <ContextMenu
      actions={actions}
      menuTitle={props.title}
      onAction={onAction}
      previewRadius={props.previewRadius ?? radius.md}
    >
      {props.children}
    </ContextMenu>
  );
}

function action(item: HoldMenuItem, disabled: boolean): ContextMenuAction {
  return {
    group: 0,
    id: item.id,
    systemImage: item.icon ?? "",
    title: item.label,
    ...(item.destructive === true ? { destructive: true } : {}),
    ...(disabled ? { disabled: true } : {}),
    ...(item.selected === true ? { selected: true } : {}),
    ...(item.choices === undefined
      ? {}
      : { choices: item.choices.map((choice) => action(choice, disabled)) }),
  };
}
