import { MenuView, type MenuAction } from "@expo/ui/community/menu";
import type { ReactNode } from "react";
import type { ContextMenuAction } from "../modules/context-menu/index.js";

/*
 * iOS's native context menu (`modules/context-menu`), for `vi.mock(path, () => import(...))`. It is
 * drawn by whatever the test already draws `@expo/ui`'s menu with, so each test opens and reads
 * every menu its own one way, and the app's own `HoldMenu` runs in between.
 */
export const contextMenus = {
  /** How many times any has been drawn: once for each card, until something redraws one. */
  drawn: 0,
};

export function ContextMenu(props: {
  readonly actions: readonly ContextMenuAction[];
  readonly children: ReactNode;
  readonly menuTitle?: string;
  readonly onAction: (event: { nativeEvent: { id: string } }) => void;
}): ReactNode {
  contextMenus.drawn += 1;
  return (
    <MenuView
      actions={props.actions.map(menuAction)}
      onPressAction={({ nativeEvent }) =>
        props.onAction({ nativeEvent: { id: nativeEvent.event } })
      }
      shouldOpenOnLongPress
      {...(props.menuTitle === undefined ? {} : { title: props.menuTitle })}
    >
      {props.children}
    </MenuView>
  );
}

function menuAction(action: ContextMenuAction): MenuAction {
  return {
    attributes: {
      destructive: action.destructive === true,
      disabled: action.disabled === true,
    },
    id: action.id,
    title: action.title,
    ...(action.choices === undefined ? {} : { subactions: action.choices.map(menuAction) }),
  };
}
