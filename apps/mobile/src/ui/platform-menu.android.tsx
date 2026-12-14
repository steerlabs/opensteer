/**
 * Android's menu: Material 3's dropdown mounted only while open, over a plain React Native
 * trigger (`android-anchored-menu.android.tsx`), in place of `@expo/ui`'s, which hosts every
 * trigger in a Compose view of its own.
 */
export { AndroidAnchoredMenu as MenuView } from "./android-anchored-menu.android.js";
export type { MenuAction, MenuComponentRef } from "@expo/ui/community/menu";
