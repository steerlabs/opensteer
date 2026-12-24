import type { ReactNode, Ref } from "react";
import type { AnchoredMenuAction } from "./menu-popup.android.js";
import { MenuView, type MenuComponentRef } from "./platform-menu.android.js";
import { runHoldMenuChoice, type HoldMenuItem } from "./hold-menu-choices.js";

export { holdMenuChoices, runHoldMenuChoice, type HoldMenuItem } from "./hold-menu-choices.js";

/**
 * The trigger stays a React Native view and opens the Material menu via menuRef.
 * Mounting Compose only for the open menu avoids a Compose host on every row or
 * card, which can leave the tab grid blank when switching filters.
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
  /** iOS's, where what is held lifts out of the screen. */
  readonly previewRadius?: number;
  /** What the menu is about, said over its choices. */
  readonly title: string;
}): ReactNode {
  const disabled = props.disabled === true;
  return (
    <MenuView
      actions={props.items.map((item) => action(item, disabled))}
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

function action(item: HoldMenuItem, disabled: boolean): AnchoredMenuAction {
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
