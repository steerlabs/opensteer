import { requireOptionalNativeModule, requireNativeView } from "expo";
import type { ComponentType, ReactNode } from "react";
import type { NativeSyntheticEvent, StyleProp, ViewStyle } from "react-native";

export interface ContextMenuAction {
  /** A submenu's own actions, which it opens onto; one with none is an action itself. */
  readonly choices?: readonly ContextMenuAction[];
  readonly destructive?: boolean;
  /** Drawn dimmed, and does nothing. */
  readonly disabled?: boolean;
  readonly group: number;
  readonly id: string;
  /** Drawn with a checkmark: the choice in force. */
  readonly selected?: boolean;
  /** An SF Symbol's name; empty for none. */
  readonly systemImage: string;
  readonly title: string;
}

interface ContextMenuProps {
  readonly actions: readonly ContextMenuAction[];
  readonly children: ReactNode;
  /** What the menu is about, over its actions. */
  readonly menuTitle?: string | undefined;
  readonly onAction: (event: NativeSyntheticEvent<{ readonly id: string }>) => void;
  readonly previewRadius: number;
  /** The bottom corner on the reading side's end, where it differs from the rest. */
  readonly previewBottomEndRadius?: number | undefined;
  readonly style?: StyleProp<ViewStyle>;
}

// A binary from before menu images still presents the same choices by name.
export const menuImages = requireOptionalNativeModule<{
  profileMark?: (initial: string, tint: string) => string | null;
}>("OpensteerContextMenu");

export const ContextMenu: ComponentType<ContextMenuProps> =
  requireNativeView<ContextMenuProps>("OpensteerContextMenu");
