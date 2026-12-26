import {
  resolveDesktopAppBranding,
  type DesktopUpdateMode,
  type DesktopUpdateState,
} from "@opensteer/protocol/desktop";
import { notAppliedUpdate } from "../../../desktop/app-update-model.js";
import {
  desktopUpdateMessage,
  setDesktopUpdateChannel,
  useDesktopUpdateActivity,
} from "../../../desktop/update-store.js";
import { useDesktopUpdatesBridge } from "../../app-update.js";
import { useDesktopUpdateCommand } from "../../desktop-update-button.js";
import { SettingsRow } from "../primitives.js";

function localUpdateAction(
  update: DesktopUpdateState,
  error: string | null,
): { label: string; mode: DesktopUpdateMode } | null {
  if (update.status === "downloaded")
    return { label: update.follows ? "Restart now" : "Restart to update", mode: "install" };
  const downloadFailed = update.status === "error" && update.failed === "download";
  if (update.follows) {
    if (!update.follows.reachable) return { label: "Try again", mode: "check" };
    if (downloadFailed || notAppliedUpdate(update)) return { label: "Try again", mode: "stage" };
    if (update.status === "error" || error) return { label: "Try again", mode: "check" };
    return null;
  }
  if (update.status === "available" || downloadFailed)
    return { label: "Download update", mode: "stage" };
  return { label: "Check for updates", mode: "check" };
}

export function DesktopUpdatesRow({
  mainComputer = false,
  withCloud = false,
}: {
  readonly mainComputer?: boolean;
  readonly withCloud?: boolean;
}) {
  const updates = useDesktopUpdatesBridge();
  const activity = useDesktopUpdateActivity(updates);
  const command = useDesktopUpdateCommand(updates);
  const update = activity.state;
  if (!updates || !update) return command.dialog;

  const follows = update.follows;
  const remoteReserved = update.reservedBy === "remote";
  const channelDisabled =
    remoteReserved || activity.pending !== null || update.status === "downloading";
  const actionDisabled =
    channelDisabled ||
    update.preparing === true ||
    update.status === "checking" ||
    update.status === "unavailable";

  const changeChannel = (channel: "stable" | "beta") => {
    if (follows || channelDisabled) return;
    void setDesktopUpdateChannel(channel, updates).catch(() => undefined);
  };

  const action = localUpdateAction(update, activity.error);
  const appName = follows
    ? "Opensteer"
    : resolveDesktopAppBranding(update.currentVersion).displayName;
  const channelDetail = [
    mainComputer ? "This choice applies to all your computers." : null,
    update.channel === "stable" && update.status === "ahead"
      ? `You'll move to Stable when a Stable version newer than ${update.currentVersion} comes out`
      : null,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <>
      <SettingsRow
        title={
          withCloud ? `This app · ${update.currentVersion}` : `${appName} ${update.currentVersion}`
        }
        detail={activity.error ?? desktopUpdateMessage(update)}
        action={
          action ? (
            <button
              type="button"
              className={action.mode === "check" ? "btn" : "btn btn--primary"}
              disabled={actionDisabled}
              onClick={() => command.run(action.mode, update.availableVersion)}
            >
              {action.label}
            </button>
          ) : null
        }
      />
      {command.dialog}
      {follows ? (
        <SettingsRow
          title="Beta updates"
          detail={`${update.channel === "beta" ? "On" : "Off"} · Set on ${follows.name} for all your computers.`}
        />
      ) : (
        <SettingsRow
          title="Get Beta updates"
          detail={channelDetail}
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
      )}
    </>
  );
}
