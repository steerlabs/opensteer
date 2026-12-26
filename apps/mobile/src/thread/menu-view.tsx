import { MenuView as SystemMenu, type MenuComponentRef } from "../ui/platform-menu.js";
import type { ReactNode, Ref } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import type { AnchoredMenuAction } from "../ui/menu-popup.android.js";
import type { NativeMenuOption, NativeMenuSection } from "./composer-menu.js";

export interface MenuViewProps {
  readonly children: ReactNode;
  /** See `NativeMenu`'s `fill`. */
  readonly fill: boolean;
  /** See `NativeMenu`'s `inOrder`. Android's menu always reads as listed. */
  readonly inOrder?: boolean;
  /** Keep the row tappable and lift it into the menu only on a hold. */
  readonly longPress?: boolean;
  /** Android's handle for opening the menu without a touch; iOS has none. */
  readonly menuRef: Ref<MenuComponentRef>;
  readonly onClose?: () => void;
  readonly onSelect: (option: NativeMenuOption) => void;
  readonly options: readonly NativeMenuOption[] | readonly NativeMenuSection[];
  readonly style?: StyleProp<ViewStyle>;
  readonly title?: string;
}

/**
 * Android's menu: Material's dropdown, mounted only while open, anchored to a
 * React Native trigger (`ui/platform-menu`). The trigger lays out as any React
 * Native view does, so `fill` asks nothing more of it than the style already
 * says. A section is drawn between rules, a choice's icon as its Material
 * Symbol, and its detail as the line under its title.
 */
export function MenuView(props: MenuViewProps): ReactNode {
  return (
    <SystemMenu
      actions={menuActions(props.options)}
      colorScheme="dark"
      {...(props.onClose === undefined ? {} : { onCloseMenu: props.onClose })}
      onPressAction={({ nativeEvent }) => {
        const option = menuOptions(props.options).find(({ id }) => id === nativeEvent.event);
        if (option) props.onSelect(option);
      }}
      ref={props.menuRef}
      shouldOpenOnLongPress={props.longPress === true}
      style={props.style}
      {...(props.title === undefined ? {} : { title: props.title })}
    >
      {props.children}
    </SystemMenu>
  );
}

function menuOptions(
  options: readonly NativeMenuOption[] | readonly NativeMenuSection[],
): readonly NativeMenuOption[] {
  return (options as readonly (NativeMenuOption | NativeMenuSection)[]).flat();
}

function menuActions(
  options: readonly NativeMenuOption[] | readonly NativeMenuSection[],
): AnchoredMenuAction[] {
  if (!options.some(isSection)) return (options as readonly NativeMenuOption[]).map(menuAction);
  return (options as readonly NativeMenuSection[])
    .filter((section) => section.length > 0)
    .map((section, index) => ({
      displayInline: true,
      id: `section-${index}`,
      subactions: section.map(menuAction),
      title: "",
    }));
}

function isSection(entry: NativeMenuOption | NativeMenuSection): entry is NativeMenuSection {
  return Array.isArray(entry);
}

function menuAction(option: NativeMenuOption): AnchoredMenuAction {
  const attributes = {
    ...(option.destructive === true ? { destructive: true } : {}),
    ...(option.disabled === true ? { disabled: true } : {}),
  };
  return {
    id: option.id,
    title: option.label,
    ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
    ...(option.detail === undefined ? {} : { subtitle: option.detail }),
    ...(option.mark === undefined ? {} : { mark: option.mark }),
    ...(option.icon === undefined ? {} : { image: option.icon }),
    ...(option.selected === undefined ? {} : { state: option.selected ? "on" : "off" }),
  };
}
