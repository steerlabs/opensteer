import type { ComponentType } from "react";
import {
  AccessibilityInfo,
  findNodeHandle,
  Platform,
  type HostInstance,
  type StyleProp,
  type ViewStyle,
} from "react-native";

interface ReaderFocusModule {
  /** Android only: iOS moves VoiceOver through React Native. */
  readonly moveTo?: (tag: number) => Promise<void>;
}

const module = ((): (ReaderFocusModule & { readonly View: ComponentType<ViewProps> }) | null => {
  // Tests without Metro have no native views, and may mock no `Platform`.
  if (typeof (globalThis as { readonly __DEV__?: unknown }).__DEV__ !== "boolean") return null;
  if (Platform.OS !== "ios" && Platform.OS !== "android") return null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const expo = require("expo") as {
    requireNativeView<P>(name: string): ComponentType<P>;
    requireOptionalNativeModule<T>(name: string): T | null;
  };
  const native = expo.requireOptionalNativeModule<ReaderFocusModule>("OpensteerReaderFocus");
  if (native === null) return null;
  return {
    View: expo.requireNativeView("OpensteerReaderFocus"),
    ...(Platform.OS === "android" ? { moveTo: (tag) => native.moveTo!(tag) } : {}),
  };
})();

interface ViewProps {
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * Keeps a screen reader inside the view it stands in, for as long as it is mounted: everything
 * else in the window, native bars included, is out of its reach and comes back when this goes.
 *
 * React Native can hide a view it draws, and iOS a modal view's siblings, but a screen's native
 * header is neither. Null where the installed app does not carry it.
 */
export const NativeReaderFocus: ComponentType<ViewProps> | null = module?.View ?? null;

/** Puts a screen reader on `view`, once what is on its way to the screen has been drawn. */
export function moveReaderTo(view: HostInstance | null): void {
  if (view === null) return;
  if (module?.moveTo === undefined) {
    AccessibilityInfo.sendAccessibilityEvent(view, "focus");
    return;
  }
  const tag = findNodeHandle(view);
  if (typeof tag === "number") void module.moveTo(tag).catch(() => undefined);
}
