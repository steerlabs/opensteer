import type { MenuAction } from "@expo/ui/community/menu";
import {
  Box,
  Column,
  DropdownMenu,
  DropdownMenuItem,
  HorizontalDivider,
  Host,
  RNHostView,
  Text,
} from "@expo/ui/jetpack-compose";
import {
  defaultMinSize,
  padding,
  selectable,
  size,
  width,
} from "@expo/ui/jetpack-compose/modifiers";
import { SymbolView, type AndroidSymbol } from "expo-symbols";
import type { ReactNode } from "react";
import { Pressable } from "react-native";
import { color } from "../theme.js";
import { opensteerMaterialColors } from "./material-colors.js";
import { ProfileDisc, type ProfileMark } from "./profile-disc.js";
import { androidMenuSymbol } from "./symbol-android.js";

/** A menu's choice as Android draws it: `MenuAction` with a second line under its title. */
export type AnchoredMenuAction = MenuAction & {
  /** A line under the title, such as what the choice does or where it leads. */
  readonly mark?: ProfileMark;
  readonly subtitle?: string;
  readonly subactions?: AnchoredMenuAction[];
};

export interface MenuFrame {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface MenuPopupProps {
  /** The choices at the level shown: the top level, or the submenu drilled into. */
  readonly actions: readonly AnchoredMenuAction[];
  /** The trigger's frame in the coordinates of the view this popup is drawn in. */
  readonly anchor: MenuFrame;
  /** Drawn in the app's window rather than as a popup window of its own (keyboard up). */
  readonly inline?: boolean;
  readonly menuWidth?: number;
  readonly onBack: () => void;
  readonly onClose: () => void;
  readonly onPress: (action: AnchoredMenuAction) => void;
  /** The submenu drilled into, drawn as a back row over its choices. */
  readonly parent: AnchoredMenuAction | null;
  readonly title?: string | undefined;
}

/** Material's own menu row: 48 dp, the touch target and the row's height in one. */
export const menuItemHeight = 48;
/** Material's menu: at least 112 dp, at most 280 dp, and our menus read best near the top. */
export const menuWidth = 280;
const iconSize = 24;

/**
 * Android's menu: Material 3's `DropdownMenu` in the app's dark ground, its choices with their
 * Material Symbol, a checkmark on the one in force, a red title on one that destroys, dimmed where
 * it cannot be made, and a chevron into a submenu that drills in place with a back row.
 */
export function MenuPopup(props: MenuPopupProps): ReactNode {
  const items = <MenuPopupItems {...props} />;
  if (props.inline === true) {
    return (
      <Host
        colorScheme="dark"
        colorOverrides={opensteerMaterialColors}
        ignoreSafeAreaKeyboardInsets
        matchContents
        style={{ width: props.menuWidth ?? menuWidth }}
      >
        <Column>{items}</Column>
      </Host>
    );
  }
  return (
    <Host
      colorScheme="dark"
      colorOverrides={opensteerMaterialColors}
      ignoreSafeAreaKeyboardInsets
      // Over the trigger, at its size: the popup window opens from this box and places itself
      // below it, or above it where the screen's edge leaves no room.
      style={{
        position: "absolute",
        left: props.anchor.x,
        top: props.anchor.y,
        width: props.anchor.width,
        height: props.anchor.height,
      }}
    >
      <DropdownMenu
        color={color.surfaceElevated}
        expanded
        onDismissRequest={props.onClose}
        // Clipped popups drop the status bar's offset, so an edge-to-edge menu near the bottom
        // would come loose from its trigger.
        properties={{ clippingEnabled: false }}
      >
        <DropdownMenu.Trigger>
          <Box modifiers={[size(props.anchor.width, props.anchor.height)]} />
        </DropdownMenu.Trigger>
        <DropdownMenu.Items>{items}</DropdownMenu.Items>
      </DropdownMenu>
    </Host>
  );
}

function MenuPopupItems(props: MenuPopupProps): ReactNode {
  const rowWidth = props.menuWidth ?? menuWidth;
  // A minimum, not a height: a long title wraps and its row grows with it.
  const itemModifiers = [width(rowWidth), defaultMinSize({ minHeight: menuItemHeight })];
  const rows: ReactNode[] = [];
  if (props.parent !== null) {
    rows.push(
      <DropdownMenuItem key="back" onClick={props.onBack} modifiers={itemModifiers}>
        <DropdownMenuItem.LeadingIcon>
          <MenuIcon icon="arrow_back" onPress={props.onBack} tint={color.textSoft} />
        </DropdownMenuItem.LeadingIcon>
        <DropdownMenuItem.Text>
          <Text color={color.text} style={{ typography: "titleSmall" }}>
            {props.parent.title}
          </Text>
        </DropdownMenuItem.Text>
      </DropdownMenuItem>,
      <HorizontalDivider key="back-divider" color={color.lineStrong} />,
    );
  } else if (props.title !== undefined && props.title !== "") {
    rows.push(
      <Text
        key="title"
        color={color.muted}
        style={{ typography: "labelMedium" }}
        modifiers={[width(rowWidth), padding(16, 8, 16, 8)]}
        maxLines={2}
        overflow="ellipsis"
      >
        {props.title}
      </Text>,
    );
  }
  let afterSection = false;
  props.actions.forEach((action, index) => {
    if (action.attributes?.hidden === true) return;
    const inline = action.displayInline === true && (action.subactions?.length ?? 0) > 0;
    if (inline) {
      // A section: its choices set apart by a rule from whatever came before.
      if (rows.length > 0)
        rows.push(<HorizontalDivider key={`rule-${index}`} color={color.line} />);
      for (const [subIndex, sub] of (action.subactions ?? []).entries()) {
        if (sub.attributes?.hidden === true) continue;
        rows.push(
          <MenuRow
            key={`${index}-${sub.id ?? subIndex}`}
            action={sub}
            modifiers={itemModifiers}
            onPress={props.onPress}
          />,
        );
      }
      afterSection = true;
      return;
    }
    if (afterSection) {
      rows.push(<HorizontalDivider key={`rule-${index}`} color={color.line} />);
      afterSection = false;
    }
    rows.push(
      <MenuRow
        key={action.id ?? `${index}-${action.title}`}
        action={action}
        modifiers={itemModifiers}
        onPress={props.onPress}
      />,
    );
  });
  return rows;
}

function MenuRow(props: {
  readonly action: AnchoredMenuAction;
  readonly modifiers: ReturnType<typeof width>[];
  readonly onPress: (action: AnchoredMenuAction) => void;
}): ReactNode {
  const { action } = props;
  const disabled = action.attributes?.disabled === true;
  const destructive = action.attributes?.destructive === true;
  const drills = (action.subactions?.length ?? 0) > 0;
  const press = () => props.onPress(action);
  const titleColor = disabled
    ? color.mutedDim
    : destructive
      ? color.red
      : typeof action.titleColor === "string"
        ? action.titleColor
        : color.text;
  const iconTint = disabled
    ? color.mutedDim
    : destructive
      ? color.red
      : typeof action.imageColor === "string"
        ? action.imageColor
        : color.textSoft;
  const leading =
    action.mark ?? (typeof action.image === "string" ? androidMenuSymbol(action.image) : undefined);
  // A choice that can be in force says whether it is, as its checkmark shows: TalkBack reads
  // "selected" on the one in force. A dimmed choice takes no click, so it carries none.
  const modifiers =
    action.state === undefined || disabled
      ? props.modifiers
      : [...props.modifiers, selectable(action.state === "on", press)];
  return (
    <DropdownMenuItem enabled={!disabled} modifiers={modifiers} onClick={press}>
      {leading === undefined ? null : (
        <DropdownMenuItem.LeadingIcon>
          <MenuIcon disabled={disabled} icon={leading} onPress={press} tint={iconTint} />
        </DropdownMenuItem.LeadingIcon>
      )}
      <DropdownMenuItem.Text>
        <Column>
          <Text
            color={titleColor}
            style={{ typography: "bodyLarge" }}
            {...(action.title.includes("…") ? { maxLines: 1, overflow: "ellipsis" as const } : {})}
          >
            {action.title}
          </Text>
          {action.subtitle === undefined || action.subtitle === "" ? null : (
            <Text color={color.muted} style={{ typography: "bodySmall" }}>
              {action.subtitle}
            </Text>
          )}
        </Column>
      </DropdownMenuItem.Text>
      {drills ? (
        <DropdownMenuItem.TrailingIcon>
          <MenuIcon disabled={disabled} icon="chevron_right" onPress={press} tint={color.muted} />
        </DropdownMenuItem.TrailingIcon>
      ) : action.state === "on" ? (
        <DropdownMenuItem.TrailingIcon>
          <MenuIcon disabled={disabled} icon="check" onPress={press} tint={color.ember} />
        </DropdownMenuItem.TrailingIcon>
      ) : null}
    </DropdownMenuItem>
  );
}

/**
 * A symbol or profile mark in a menu row. The React Native view hosting it takes the touch from the
 * Compose row beneath, so it runs the row's action itself; the row keeps the accessibility.
 */
function MenuIcon(props: {
  readonly disabled?: boolean;
  readonly icon: AndroidSymbol | ProfileMark;
  readonly onPress: () => void;
  readonly tint: string;
}): ReactNode {
  return (
    <RNHostView matchContents modifiers={[size(iconSize, iconSize)]}>
      <Pressable
        accessible={false}
        disabled={props.disabled === true}
        focusable={false}
        importantForAccessibility="no-hide-descendants"
        onPress={props.onPress}
        style={{ height: iconSize, width: iconSize }}
      >
        {typeof props.icon === "string" ? (
          <SymbolView name={{ android: props.icon }} size={iconSize} tintColor={props.tint} />
        ) : (
          <ProfileDisc mark={props.icon} size={iconSize} />
        )}
      </Pressable>
    </RNHostView>
  );
}
