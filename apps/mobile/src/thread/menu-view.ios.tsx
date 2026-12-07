import { Button, Host, Menu, RNHostView, Section, Toggle } from "@expo/ui/swift-ui";
import { disabled } from "@expo/ui/swift-ui/modifiers";
import type { ReactNode } from "react";
import type { NativeMenuOption, NativeMenuSection } from "./composer-menu.js";
import type { MenuViewProps } from "./menu-view.js";

/**
 * iOS's menu: a SwiftUI `Menu` whose label is the React Native trigger.
 *
 * A SwiftUI host takes no part in React Native's flex layout: each axis is
 * either measured from what it holds or handed to it by layout. A trigger that
 * hugs its content (a glyph, a pill) is measured on both axes, so no style can
 * squeeze it, and it sits centred in any larger box the style asks for. A
 * `fill` trigger takes its width from layout, as a row's remaining width or a
 * column's full width, and its height from the trigger, so its words wrap or
 * shorten inside that width instead of pushing past it.
 */
export function MenuView(props: MenuViewProps): ReactNode {
  const size = props.fill ? { vertical: true } : true;
  const items = menuItems(props.options, props.onSelect);
  return (
    <Host
      alignment="center"
      colorScheme="dark"
      ignoreSafeArea="all"
      matchContents={size}
      style={props.style}
    >
      <Menu
        label={
          <RNHostView matchContents={size}>
            <>{props.children}</>
          </RNHostView>
        }
      >
        {props.title === undefined ? items : <Section title={props.title}>{items}</Section>}
      </Menu>
    </Host>
  );
}

function menuItems(
  options: readonly NativeMenuOption[] | readonly NativeMenuSection[],
  onSelect: (option: NativeMenuOption) => void,
): ReactNode {
  const entries = options as readonly (NativeMenuOption | NativeMenuSection)[];
  if (!entries.some(Array.isArray))
    return (entries as readonly NativeMenuOption[]).map((option) => menuItem(option, onSelect));
  return (entries as readonly NativeMenuSection[])
    .filter((section) => section.length > 0)
    .map((section, index) => (
      <Section key={index}>{section.map((option) => menuItem(option, onSelect))}</Section>
    ));
}

function menuItem(option: NativeMenuOption, onSelect: (option: NativeMenuOption) => void) {
  const shared = {
    label: option.label,
    ...(option.icon === undefined ? {} : { systemImage: option.icon }),
    ...(option.disabled === true ? { modifiers: [disabled(true)] } : {}),
  };
  // A choice in force is a toggle, which the menu draws with its checkmark.
  return option.selected === undefined ? (
    <Button
      key={option.id}
      {...shared}
      onPress={() => onSelect(option)}
      {...(option.destructive === true ? { role: "destructive" as const } : {})}
    />
  ) : (
    <Toggle
      key={option.id}
      {...shared}
      isOn={option.selected}
      onIsOnChange={() => onSelect(option)}
    />
  );
}
