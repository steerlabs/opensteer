import { resolveDesktopAppBranding } from "@opensteer/protocol/desktop";
import {
  desktopUpdateMessage,
  runDesktopUpdate,
  setDesktopUpdateChannel,
  useDesktopUpdateActivity,
} from "../../../desktop/update-store.js";
import { useDesktopUpdatesBridge } from "../../app-update.js";
import { SettingsRow } from "../primitives.js";

export function DesktopUpdatesRow() {
  const updates = useDesktopUpdatesBridge();
  const activity = useDesktopUpdateActivity(updates);
  const update = activity.state;
  if (!updates || !update) return null;

  const remoteReserved = update.reservedBy === "remote";
  const channelDisabled =
    remoteReserved || activity.pending !== null || update.status === "downloading";
  const actionDisabled =
    channelDisabled || update.status === "checking" || update.status === "unavailable";

  const changeChannel = (channel: "stable" | "beta") => {
    if (channelDisabled) return;
    void setDesktopUpdateChannel(channel, updates).catch(() => undefined);
  };

  const runAction = (mode: "check" | "stage" | "install") => {
    if (actionDisabled) return;
    void runDesktopUpdate(mode, updates).catch(() => undefined);
  };

  const primary =
    update.status === "available" || (update.status === "error" && update.failed === "download")
      ? { label: "Download update", mode: "stage" as const, primary: true }
      : update.status === "downloaded"
        ? { label: "Restart to update", mode: "install" as const, primary: true }
        : { label: "Check for updates", mode: "check" as const, primary: false };

  return (
    <>
      <SettingsRow
        title={`${resolveDesktopAppBranding(update.currentVersion).displayName} ${update.currentVersion}`}
        detail={activity.error ?? desktopUpdateMessage(update)}
        action={
          <button
            type="button"
            className={primary.primary ? "btn btn--primary" : "btn"}
            disabled={actionDisabled}
            onClick={() => runAction(primary.mode)}
          >
            {primary.label}
          </button>
        }
      />
      <SettingsRow
        title="Get Beta updates"
        detail={
          update.channel === "stable" && update.status === "ahead"
            ? `You'll move to Stable when a Stable version newer than ${update.currentVersion} comes out`
            : null
        }
        action={
          <input
            type="checkbox"
            className="switch"
            role="switch"
            aria-label="Get Beta updates"
            checked={update.channel === "beta"}
            disabled={channelDisabled}
            onChange={(event) => changeChannel(event.currentTarget.checked ? "beta" : "stable")}
          />
        }
      />
    </>
  );
}
