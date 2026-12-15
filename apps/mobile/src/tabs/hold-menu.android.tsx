import type { ReactNode, Ref } from "react";
import type { AnchoredMenuAction } from "../ui/menu-popup.android.js";
import { MenuView, type MenuComponentRef } from "../ui/platform-menu.android.js";
import { runHoldMenuChoice, type HoldMenuItem } from "./hold-menu-choices.js";

export { holdMenuChoices, runHoldMenuChoice, type HoldMenuItem } from "./hold-menu-choices.js";

/**
 * What holding a card offers, in Material's own menu, as a phone's browser offers a held tab's:
 * the card carries no menu button, so nothing stands on it but the page. The menu opens from the
 * card's own hold, through `menuRef`.
 *
 * The card stays a plain React Native view. Its menu is mounted only while open, so a grid of
 * cards hosts no Compose view per card — the cost that drew a scrolled Tabs grid black when it
 * switched between this task's tabs and all of them — and a choice's icon is drawn as its
 * Material Symbol, a named set of choices as a submenu.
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
