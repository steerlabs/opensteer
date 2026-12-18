import { MenuView, type MenuAction, type MenuComponentRef } from "@expo/ui/community/menu";
import type { ReactNode, Ref } from "react";
import { runHoldMenuChoice, type HoldMenuItem } from "./hold-menu-choices.js";

export { holdMenuChoices, runHoldMenuChoice, type HoldMenuItem } from "./hold-menu-choices.js";

/**
 * The iOS context menu handles the long press and lifts its trigger into a preview.
 * SwiftUI sizes the trigger to its content, so the child supplies its own dimensions.
 */
export function HoldMenu(props: {
  readonly children: ReactNode;
  /**
   * The menu offers nothing now: its choices are drawn dimmed and none runs. The menu itself
   * stays, so what is held is never rebuilt as this changes.
   */
  readonly disabled?: boolean;
  readonly items: readonly HoldMenuItem[];
  readonly menuRef: Ref<MenuComponentRef>;
  /** What the menu is about, said over its choices where the platform has a place for it. */
  readonly title: string;
}): ReactNode {
  const disabled = props.disabled === true;
  return (
    <MenuView
      actions={props.items.map((item) => action(item, disabled))}
      colorScheme="dark"
      onPressAction={({ nativeEvent }) => {
        if (!disabled) runHoldMenuChoice(props.items, nativeEvent.event);
      }}
      ref={props.menuRef}
      shouldOpenOnLongPress
      title={props.title}
    >
      {props.children}
    </MenuView>
  );
}

function action(item: HoldMenuItem, disabled: boolean): MenuAction {
  const attributes = {
    ...(item.destructive === true ? { destructive: true } : {}),
    ...(disabled ? { disabled: true } : {}),
  };
  return {
    id: item.id,
    title: item.label,
    ...(item.icon === undefined ? {} : { image: item.icon }),
    ...(Object.keys(attributes).length === 0 ? {} : { attributes }),
    ...(item.selected === undefined ? {} : { state: item.selected ? "on" : "off" }),
    ...(item.choices === undefined
      ? {}
      : { subactions: item.choices.map((choice) => action(choice, disabled)) }),
  };
}
