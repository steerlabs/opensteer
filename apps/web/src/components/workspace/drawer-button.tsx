import { Icon } from "../icon.js";
import { useWorkspace } from "./workspace-context.js";

/** Below 1200px: the sidebar's way in. */
export function DrawerButton() {
  const { openDrawer } = useWorkspace();
  return (
    <button
      aria-controls="app-sidebar"
      aria-label="Open sidebar"
      className="drawer-btn"
      onClick={openDrawer}
      type="button"
    >
      <Icon name="panel" />
    </button>
  );
}
