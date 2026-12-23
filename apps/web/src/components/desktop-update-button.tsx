import { useEffect, useId, useState, type CSSProperties } from "react";
import { updateEverythingPlan, type UpdateEverythingRow } from "@opensteer/client/settings";
import type { DesktopUpdateState, DesktopUpdatesBridge } from "@opensteer/protocol/desktop";
import {
  notAppliedUpdate,
  preparingUpdateDetail,
  preparingUpdateLabel,
} from "../desktop/app-update-model.js";
import { desktopBridge } from "../desktop/desktop-bridge.js";
import { selectedDeploymentFrom } from "../desktop/desktop-deployment-selection.js";
import {
  runDesktopUpdate,
  subscribeUpdateDownloaded,
  useDesktopUpdateActivity,
} from "../desktop/update-store.js";
import { useDesktopUpdatesBridge } from "./app-update.js";
import { useOptionalShell } from "./app-shell.js";
import { Dialog } from "./dialog.js";
import { Icon, type IconName } from "./icon.js";
import { usePopUps } from "./pop-up.js";

/** What the place row offers for an update, or null while there is nothing to do. */
export function desktopUpdateButton(state: DesktopUpdateState): {
  readonly label: string;
  readonly action: "stage" | "install" | null;
  readonly tone: "quiet" | "ready" | "danger";
  readonly icon: "download" | "arrow-up" | "alert-circle";
  readonly progress: number | null;
} | null {
  if (state.reservedBy === "remote") {
    return {
      label: "Updating…",
      action: null,
      tone: "quiet",
      icon: "download",
      progress: state.status === "downloading" ? (state.downloadPercent ?? 0) : null,
    };
  }
  const version = state.availableVersion ? ` ${state.availableVersion}` : "";
  const missed = notAppliedUpdate(state);
  if (missed) {
    return {
      label: `Update ${missed} didn't install. Click to retry.`,
      action: "stage",
      tone: "danger",
      icon: "alert-circle",
      progress: null,
    };
  }
  switch (state.status) {
    case "available":
      if (state.follows) return null;
      return {
        label: `Download update${version}`,
        action: "stage",
        tone: "quiet",
        icon: "download",
        progress: null,
      };
    case "downloading": {
      const percent = state.downloadPercent ?? 0;
      return {
        label: `Downloading update… ${percent}%`,
        action: null,
        tone: "quiet",
        icon: "download",
        progress: percent,
      };
    }
    case "downloaded":
      if (state.preparing) {
        return {
          label: `${preparingUpdateLabel} ${preparingUpdateDetail}`,
          action: null,
          tone: "quiet",
          icon: "arrow-up",
          progress: null,
        };
      }
      return {
        label: `Restart to update${version}`,
        action: "install",
        tone: "ready",
        icon: "arrow-up",
        progress: null,
      };
    case "error":
      return state.failed === "download"
        ? {
            label: "Update failed. Try again",
            action: "stage",
            tone: "danger",
            icon: "alert-circle",
            progress: null,
          }
        : null;
    default:
      return null;
  }
}

/** Mounted for the app's life, so a sidebar hidden mid-download still confirms it. */
export function DesktopUpdateFeedback({
  bridge,
}: {
  readonly bridge?: DesktopUpdatesBridge | null | undefined;
} = {}) {
  const popUps = usePopUps();
  const resolved = bridge !== undefined ? bridge : (desktopBridge()?.updates ?? null);
  // Followers install in the background. Only a manual update needs a restart prompt.
  const follows = Boolean(useDesktopUpdateActivity(resolved).state?.follows);
  useEffect(
    () =>
      resolved && !follows
        ? subscribeUpdateDownloaded(
            () => popUps.done("Update downloaded. Restart to install it."),
            resolved,
          )
        : undefined,
    [resolved, follows, popUps],
  );
  return null;
}

const deviceIcons: Record<UpdateEverythingRow["kind"], IconName> = {
  home: "desktop",
  computer: "laptop",
  phone: "phone",
  "agent-phone": "phone",
  server: "server",
  unknown: "desktop",
};

export function UpdatePlanRows({ rows }: { readonly rows: readonly UpdateEverythingRow[] }) {
  if (!rows.length) return null;
  return (
    <ul className="devices-list">
      {rows.map((row) => (
        <li key={row.id} className="card__row devices-row">
          <span aria-hidden className="devices-row__glyph">
            <Icon name={deviceIcons[row.kind]} />
          </span>
          <span className="card__row-body">
            <span className="card__row-title">
              <span className="devices-row__name">{row.name}</span>
            </span>
            <span className="card__row-detail card__row-detail--wrap">{row.outcome}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Only restarting the main computer changes what the others will install. */
export function RestartToUpdateDialog({
  version,
  onCancel,
  onConfirm,
}: {
  readonly version: string | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const titleId = useId();
  const shell = useOptionalShell();
  const deployment =
    shell && selectedDeploymentFrom(shell.deploymentAccess, shell.desktopDeployment);
  const others =
    shell && deployment?.onThisComputer
      ? updateEverythingPlan({
          machines: shell.snapshot.machines,
          mainComputerName: deployment.name,
          targetVersion: version,
          intent: "update",
        }).rows.filter((row) => row.kind !== "home")
      : [];
  return (
    <Dialog
      footer={
        <>
          <button autoFocus className="btn btn--ghost" onClick={onCancel} type="button">
            Cancel
          </button>
          <button className="btn btn--primary" onClick={onConfirm} type="button">
            Restart
          </button>
        </>
      }
      labelledBy={titleId}
      narrow={others.length === 0}
      onClose={onCancel}
      title={
        version
          ? `Install update ${version} and restart Opensteer?`
          : "Install the update and restart Opensteer?"
      }
    >
      <p>Running tasks will pause and continue after the restart.</p>
      <UpdatePlanRows rows={others} />
    </Dialog>
  );
}

/** Runs an update action, asking first when it would restart the app. */
export function useDesktopUpdateCommand(bridge: DesktopUpdatesBridge | null) {
  const [confirming, setConfirming] = useState<string | null | false>(false);
  const run = (mode: "check" | "stage" | "install", version: string | null) => {
    if (!bridge) return;
    if (mode === "install") setConfirming(version);
    else void runDesktopUpdate(mode, bridge).catch(() => undefined);
  };
  const dialog =
    confirming === false || !bridge ? null : (
      <RestartToUpdateDialog
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          void runDesktopUpdate("install", bridge).catch(() => undefined);
        }}
        version={confirming}
      />
    );
  return { dialog, run };
}

/**
 * A small mark inside the place row: an update is housekeeping, so it waits
 * there in the row's own ink and only the ready restart takes the ember. Its
 * name shows beside it on hover and focus instead of taking a row of its own.
 */
export function DesktopUpdateButton() {
  const bridge = useDesktopUpdatesBridge();
  const activity = useDesktopUpdateActivity(bridge);
  const command = useDesktopUpdateCommand(bridge);
  const update = activity.state;
  const button = update && bridge ? desktopUpdateButton(update) : null;
  if (!button || !bridge || !update) return command.dialog;
  const busy = button.action === null || activity.pending !== null;
  const { action, progress } = button;
  return (
    <>
      <button
        aria-busy={busy || undefined}
        aria-disabled={busy || undefined}
        aria-label={button.label}
        className={`sidebar__update sidebar__update--${button.tone}`}
        onClick={() => {
          if (!busy && action) command.run(action, update.availableVersion);
        }}
        type="button"
      >
        {progress === null ? (
          <Icon name={button.icon} />
        ) : (
          <svg
            aria-hidden
            className="sidebar__update-ring"
            style={{ "--progress": progress } as CSSProperties}
            viewBox="0 0 16 16"
          >
            <circle cx="8" cy="8" pathLength="100" r="6" />
            <circle cx="8" cy="8" pathLength="100" r="6" />
          </svg>
        )}
        <span aria-hidden className="sidebar__update-tip">
          {button.label}
        </span>
      </button>
      {command.dialog}
    </>
  );
}
