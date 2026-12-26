import type { MenuComponentRef } from "@expo/ui/community/menu";
import { useRef, type ReactNode, type Ref } from "react";
import {
  Alert,
  Platform,
  Pressable,
  View,
  type AccessibilityState,
  type HostInstance,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import type { ProfileMark } from "../ui/profile-disc.js";
import { MenuView } from "./menu-view.js";

/**
 * A short list of choices, drawn by the operating system, hung off a control
 * this app drew.
 *
 * `MenuView` takes a React Native view as its trigger: on iOS it presents a
 * SwiftUI `Menu` and on Android a Compose `DropdownMenu`, so both platforms get
 * the system's own menu while the trigger stays a single React Native
 * component. On iOS the trigger is hosted inside SwiftUI and does not flex: it
 * hugs its content unless it is told to `fill` (`menu-view.ios.tsx`).
 *
 * A disabled menu is not a dead control. The reason it cannot be used is worth
 * more at the moment of the tap than as a sentence living permanently under the
 * field, so the trigger stays tappable and answers with the reason.
 */

/** SF Symbol names this app's menus draw. Android's menus are words alone. */
export type NativeMenuIcon =
  | "arrow.clockwise"
  | "arrow.down"
  | "arrow.down.right.and.arrow.up.left"
  | "arrow.up"
  | "arrow.up.arrow.down"
  | "arrow.up.right"
  | "arrow.up.left.and.arrow.down.right"
  | "arrow.uturn.backward"
  | "bubble.left"
  | "bubble.left.and.bubble.right"
  | "camera"
  | "checkmark"
  | "chevron.backward"
  | "chevron.forward"
  | "clock"
  | "clock.arrow.circlepath"
  | "desktopcomputer"
  | "doc.on.doc"
  | "exclamationmark.bubble"
  | "gearshape"
  | "globe"
  | "laptopcomputer"
  | "lightbulb"
  | "link"
  | "lock"
  | "macmini"
  | "magnifyingglass"
  | "paperclip"
  | "pencil"
  | "person"
  | "person.badge.key"
  | "photo"
  | "pin"
  | "pin.slash"
  | "plus.square.on.square"
  | "power"
  | "safari"
  | "server.rack"
  | "smartphone"
  | "square.and.arrow.up"
  | "square.and.pencil"
  | "square.grid.2x2"
  | "square.on.square"
  | "stop"
  | "stop.circle"
  | "stop.fill"
  | "trash"
  | "waveform"
  | "xmark"
  | "xmark.circle";

export interface NativeMenuOption {
  readonly destructive?: boolean;
  /** A second line under the label, such as all of what the label names in short. */
  readonly detail?: string;
  /** Drawn dimmed and unselectable: the choice exists but cannot be made. */
  readonly disabled?: boolean;
  readonly icon?: NativeMenuIcon;
  readonly mark?: ProfileMark;
  readonly id: string;
  readonly label: string;
  readonly onPress: () => void;
  /** Drawn with a checkmark: this is the choice currently in force. */
  readonly selected?: boolean;
}

/** Choices drawn as one group, set apart from the groups around it. */
export type NativeMenuSection = readonly NativeMenuOption[];

export function NativeMenu(props: {
  readonly accessibilityHint?: string;
  readonly accessibilityLabel: string;
  /** What the trigger is besides a way into the menu, such as the chosen tab of a switch. */
  readonly accessibilityRole?: "button" | "tab";
  readonly accessibilityState?: AccessibilityState;
  readonly children: ReactNode;
  /** Stated when the control is tapped while it cannot be used. */
  readonly disabledReason?: string | null;
  /**
   * The trigger takes the width its place in the layout gives it (a row's
   * remaining width, a column's full width) rather than its content's, so its
   * words shorten inside it. Without it the trigger is exactly as wide as what
   * it holds, and no style can squeeze it.
   */
  readonly fill?: boolean;
  /**
   * Reads top to bottom as listed, wherever the menu opens. Without it iOS turns a menu that opens
   * upwards around, so its first choice stays nearest the finger.
   */
  readonly inOrder?: boolean;
  /** The menu is about to take over: hold the row this trigger stands in. */
  readonly onPresent?: () => void;
  /** The menu is gone, by a choice or by a dismissal. */
  readonly onSettle?: () => void;
  /** The choices, or groups of them where the menu draws a separator between groups. */
  readonly options: readonly NativeMenuOption[] | readonly NativeMenuSection[];
  readonly style?: StyleProp<ViewStyle>;
  readonly title?: string;
  /** The view a screen reader returns to once something the menu opened closes. */
  readonly triggerRef?: Ref<HostInstance>;
  readonly triggerStyle?: StyleProp<ViewStyle>;
}): ReactNode {
  const menu = useRef<MenuComponentRef>(null);
  const reason = props.disabledReason ?? null;

  if (reason !== null) {
    return (
      <Pressable
        accessibilityHint={props.accessibilityHint}
        accessibilityLabel={props.accessibilityLabel}
        accessibilityRole="button"
        accessibilityState={{ disabled: true }}
        onPress={() => Alert.alert(props.accessibilityLabel, reason)}
        style={props.style}
      >
        {props.children}
      </Pressable>
    );
  }

  return (
    <MenuView
      fill={props.fill === true}
      inOrder={props.inOrder === true}
      // Android's menu is a controlled Compose dropdown, and this is the only
      // handle that opens it without a touch.
      menuRef={menu}
      {...(props.onSettle === undefined ? {} : { onClose: props.onSettle })}
      onSelect={(option) => {
        props.onSettle?.();
        option.onPress();
      }}
      options={props.options}
      style={props.style}
      {...(props.title === undefined ? {} : { title: props.title })}
    >
      {/* A plain view, not a Pressable: the tap belongs to the native menu, and
          a second responder competing for it is a tap that sometimes does
          nothing. `onTouchStart` observes the touch without claiming it, which
          is the whole of what the bar needs — the field is about to lose focus
          to the menu, and the row holding this trigger has to stay put while
          the menu is anchored to it. */}
      <View
        accessible
        // Android anchors its dropdown to a trigger that declares itself
        // inaccessible and leaves the node to this view, so TalkBack's
        // activation has to open the menu here. iOS hosts this view *as* the
        // SwiftUI menu's own label: that trigger answers VoiceOver itself, and
        // the installed implementation makes `show()` a no-op, so naming an
        // action here would advertise an activation that never happens.
        {...(Platform.OS === "android"
          ? {
              accessibilityActions: [{ name: "activate", label: props.accessibilityLabel }],
              onAccessibilityAction: () => {
                // No touch reaches the trigger this way, so the bar is told to
                // hold its row here instead of from `onTouchStart`.
                props.onPresent?.();
                menu.current?.show();
              },
            }
          : {})}
        accessibilityHint={props.accessibilityHint}
        accessibilityLabel={props.accessibilityLabel}
        accessibilityRole={props.accessibilityRole ?? "button"}
        {...(props.accessibilityState === undefined
          ? {}
          : { accessibilityState: props.accessibilityState })}
        onTouchStart={props.onPresent}
        ref={props.triggerRef}
        style={props.triggerStyle}
      >
        {props.children}
      </View>
    </MenuView>
  );
}
