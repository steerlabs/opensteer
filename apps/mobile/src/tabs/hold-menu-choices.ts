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
