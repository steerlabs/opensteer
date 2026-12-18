import { Button, Host, Menu, RNHostView, Section, Text, Toggle } from "@expo/ui/swift-ui";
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
        {menuItems(props)}
      </Menu>
    </Host>
  );
}

function menuItems({ options, onSelect, title }: MenuViewProps): ReactNode {
  if (!options.some(Array.isArray)) {
    const items = (options as NativeMenuSection).map((option) => menuItem(option, onSelect));
    return title === undefined ? items : <Section title={title}>{items}</Section>;
  }
  // SwiftUI drops the outer heading when one section wraps other sections.
  return (options as readonly NativeMenuSection[])
    .filter((section) => section.length > 0)
    .map((section, index) => (
      <Section key={index} {...(index === 0 && title !== undefined ? { title } : {})}>
        {section.map((option) => menuItem(option, onSelect))}
      </Section>
    ));
}

function menuItem(
  option: NativeMenuOption,
  onSelect: (option: NativeMenuOption) => void,
): ReactNode {
  const shared = {
    // A label of two texts is a title and the subtitle under it.
    ...(option.detail === undefined
      ? { label: option.label }
      : {
          children: [
            <Text key="label">{option.label}</Text>,
            <Text key="detail">{option.detail}</Text>,
          ],
        }),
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
