import { createContext, useContext, useSyncExternalStore } from "react";

const alwaysVisible = () => true;
const idle = () => () => {};

/** A stable platform signal so a window being covered doesn't redraw every task row. */
export const ScreenVisibility = createContext<{
  subscribe: (listener: () => void) => () => void;
  visible: () => boolean;
}>({ subscribe: idle, visible: alwaysVisible });

export function useScreenVisible(active: boolean) {
  const screen = useContext(ScreenVisibility);
  return useSyncExternalStore(
    active ? screen.subscribe : idle,
    active ? screen.visible : alwaysVisible,
    alwaysVisible,
  );
}
