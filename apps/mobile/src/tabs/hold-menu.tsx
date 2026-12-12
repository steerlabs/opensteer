import { MenuView, type MenuAction, type MenuComponentRef } from "@expo/ui/community/menu";
import type { ReactNode, Ref } from "react";
import type { NativeMenuIcon } from "../thread/composer-menu.js";

/**
 * One choice of a card's held menu, or a named set of them the menu opens onto (`choices`), such
 * as the groups a tab can move to.
 */
export interface HoldMenuItem {
  readonly destructive?: boolean;
  readonly icon?: NativeMenuIcon;
  readonly id: string;
  readonly label: string;
  readonly onPress?: () => void;
  /** Drawn with a checkmark: the choice in force. */
  readonly selected?: boolean;
  readonly choices?: readonly HoldMenuItem[];
}

/**
 * Every choice a menu holds, in one list, for whatever cannot open the menu itself, such as a
 * screen reader's actions: a choice inside a named set says which set it is in.
 */
export function holdMenuChoices(
  items: readonly HoldMenuItem[],
  within?: string,
): readonly HoldMenuItem[] {
  return items.flatMap((item) =>
    item.choices === undefined
      ? [within === undefined ? item : { ...item, label: `${within}: ${item.label}` }]
      : holdMenuChoices(item.choices, item.label),
  );
}

/** Runs the choice `id` names, wherever in the menu it is. */
export function runHoldMenuChoice(items: readonly HoldMenuItem[], id: string): void {
  holdMenuChoices(items)
    .find((item) => item.id === id)
    ?.onPress?.();
}

/**
 * What holding a card offers, in the platform's own menu, as a phone's browser offers a held
 * tab's: the card carries no menu button, so nothing stands on it but the page. iOS lifts the
 * card into its context menu from the hold itself; Android's menu opens from the card's own
 * hold, through `menuRef`.
 *
 * On iOS the trigger is hosted by SwiftUI and takes its content's own size, so what is held
 * must say its width and height itself.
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
