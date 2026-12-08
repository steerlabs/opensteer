import { createContext, useContext, type ReactNode } from "react";
import { Icon } from "./icon.js";

interface SidebarChromeState {
  readonly onRestore: () => void;
  readonly restoreVisible: boolean;
}

const SidebarChromeContext = createContext<SidebarChromeState | null>(null);

export function SidebarChromeProvider({
  children,
  ...state
}: SidebarChromeState & { readonly children: ReactNode }) {
  return <SidebarChromeContext.Provider value={state}>{children}</SidebarChromeContext.Provider>;
}

/** The sidebar is put away on a wide window, so its way back stands in a titlebar. */
export function useSidebarPutAway(): boolean {
  return useContext(SidebarChromeContext)?.restoreVisible ?? false;
}

/**
 * The desktop restore control belongs to the titlebar whose drag region it
 * interrupts. Electron resolves drag and no-drag regions in document order,
 * independently of CSS stacking, so a floating control from an ancestor can
 * look correct while a later titlebar still captures its clicks. It carries no
 * count: what needs the reader is said once, on the conversation's toggle.
 */
export function SidebarRestoreButton() {
  const state = useContext(SidebarChromeContext);
  if (!state?.restoreVisible) return null;
  return (
    <button
      aria-controls="app-sidebar"
      aria-label="Show sidebar"
      className="drawer-btn sidebar__restore"
      onClick={state.onRestore}
      title="Show sidebar · ⌘\\"
      type="button"
    >
      <Icon name="panel" />
    </button>
  );
}
