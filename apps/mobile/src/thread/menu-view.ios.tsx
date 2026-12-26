import { Button, Host, Image, Menu, RNHostView, Section, Text, Toggle } from "@expo/ui/swift-ui";
import { disabled, frame, menuOrder, resizable } from "@expo/ui/swift-ui/modifiers";
import { memo, type ReactNode } from "react";
import { ContextMenu, menuImages } from "../../modules/context-menu/index.js";
import type { ProfileMark } from "../ui/profile-disc.js";
import { radius } from "../theme.js";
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
  // Long-press rows must stay in the same layout tree as the transcript.
  // SwiftUI sizes a context menu trigger to the full text of a compact row,
  // pushing its duration and navigation affordance offscreen on a phone.
  if (props.longPress) {
    const actions = props.options.flat().filter((option) => !option.disabled);
    return (
      <ContextMenu
        style={props.style}
        previewRadius={radius.xs}
        actions={actions.map(({ id, icon, label }) => ({
          id,
          group: 0,
          systemImage: icon ?? "",
          title: label,
        }))}
        onAction={({ nativeEvent }) => {
          const option = actions.find(({ id }) => id === nativeEvent.id);
          if (option) props.onSelect(option);
        }}
      >
        {props.children}
      </ContextMenu>
    );
  }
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
        {...(props.inOrder === true ? { modifiers: [menuOrder("fixed")] } : {})}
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

const MenuMark = memo(function MenuMark({ initial, tint }: ProfileMark) {
  const uri = menuImages?.profileMark?.(initial, tint);
  return uri ? (
    <Image uiImage={uri} modifiers={[resizable(), frame({ width: 22, height: 22 })]} />
  ) : null;
});

function menuItem(
  option: NativeMenuOption,
  onSelect: (option: NativeMenuOption) => void,
): ReactNode {
  const { detail, icon, mark } = option;
  const shared = {
    // A label of two texts is a title and the subtitle under it, and carries its own icon.
    ...(detail === undefined && mark === undefined
      ? { label: option.label, ...(icon === undefined ? {} : { systemImage: icon }) }
      : {
          children: [
            ...(mark ? [<MenuMark key="mark" initial={mark.initial} tint={mark.tint} />] : []),
            ...(icon === undefined ? [] : [<Image key="icon" systemName={icon} />]),
            <Text key="label">{option.label}</Text>,
            ...(detail === undefined ? [] : [<Text key="detail">{detail}</Text>]),
          ],
        }),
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
