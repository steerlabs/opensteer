/**
 * The platform's own menu, anchored to a React Native trigger. iOS presents SwiftUI's `Menu`
 * through `@expo/ui`; Android draws its own (`platform-menu.android.tsx`).
 */
export { MenuView } from "@expo/ui/community/menu";
export type { MenuAction, MenuComponentRef } from "@expo/ui/community/menu";
