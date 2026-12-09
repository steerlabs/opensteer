import { Outlet } from "react-router";

/**
 * A top-level page beside the sidebar (Devices, Account) that speaks in Settings' quiet rows:
 * Settings' type and measure, without its navigation. Its pages bring their own topbar, so the
 * narrow-window menu button opens the sidebar, as on Automations and Apps.
 */
export function PageArea() {
  return (
    <div className="settings-layout settings-layout--page">
      <div className="settings-layout__main">
        <Outlet />
      </div>
    </div>
  );
}
