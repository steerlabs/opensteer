import {
  MenuView as SystemMenu,
  type MenuAction,
  type MenuComponentRef,
} from "@expo/ui/community/menu";
import type { ReactNode, Ref } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import type { NativeMenuOption, NativeMenuSection } from "./composer-menu.js";

export interface MenuViewProps {
  readonly children: ReactNode;
  /** See `NativeMenu`'s `fill`. */
  readonly fill: boolean;
  /** Android's handle for opening the menu without a touch; iOS has none. */
  readonly menuRef: Ref<MenuComponentRef>;
  readonly onClose?: () => void;
  readonly onSelect: (option: NativeMenuOption) => void;
  readonly options: readonly NativeMenuOption[] | readonly NativeMenuSection[];
  readonly style?: StyleProp<ViewStyle>;
  readonly title?: string;
}

/**
 * Android's menu: a Compose dropdown anchored to a React Native trigger. The
 * trigger lays out as any React Native view does, so `fill` asks nothing more
 * of it than the style already says.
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
): MenuAction[] {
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

function menuAction(option: NativeMenuOption): MenuAction {
  const attributes = {
    ...(option.destructive === true ? { destructive: true } : {}),
    ...(option.disabled === true ? { disabled: true } : {}),
  };
  return {
    id: option.id,
    title: option.label,
    ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
    ...(option.icon === undefined ? {} : { image: option.icon }),
    ...(option.selected === undefined ? {} : { state: option.selected ? "on" : "off" }),
  };
}
