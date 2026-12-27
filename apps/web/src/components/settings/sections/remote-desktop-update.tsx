import { useMemo } from "react";
import { useRemoteDesktopUpdate } from "@opensteer/client/react";
import {
  desktopUpdateRestartWarning,
  OriginDesktopUpdates,
  updateEverythingPlan,
  type DesktopUpdateAction,
  type DesktopUpdateResult,
  type DesktopUpdates,
} from "@opensteer/client/settings";
import { desktopBridge } from "../../../desktop/desktop-bridge.js";
import { BridgeDesktopUpdates } from "../../../desktop/deployment-updates.js";
import { usePageVisible } from "../../../ui-utils.js";
import { useShell } from "../../app-shell.js";
import { UpdatePlanRows } from "../../desktop-update-button.js";
import { Dialog } from "../../dialog.js";
import { SettingsGroup, SettingsRow, type SettingsView } from "../primitives.js";
import { useHomeComputer } from "../../devices/use-home-computer.js";
import { Notice } from "../../notice.js";

function ResultNotice({ result }: { readonly result: DesktopUpdateResult | null }) {
  if (result === null) return null;
  return (
    <Notice
      icon={result.tone === "attention" ? "alert-circle" : "check"}
      live
      tone={result.tone === "attention" ? "caution" : "plain"}
    >
      {result.text}
    </Notice>
  );
}

export function RemoteDesktopUpdateSection({ view }: { readonly view: SettingsView }) {
  const { hostClient, snapshot } = useShell();
  const home = useHomeComputer();
  const mainComputerName = home.name ?? view.name;
  const visible = usePageVisible();
  const deployment = view.deployment;
  const updates = useMemo<DesktopUpdates | null>(() => {
    if (deployment?.onThisComputer) return null;
    if (hostClient.desktopUpdates) return hostClient.desktopUpdates;
    const bridge = desktopBridge();
    if (bridge === null) return new OriginDesktopUpdates(window.location.origin);
    return deployment && bridge.deploymentUpdates
      ? new BridgeDesktopUpdates(bridge.deploymentUpdates, deployment.id)
      : null;
  }, [deployment?.id, deployment?.onThisComputer, hostClient]);
  const {
    run,
    view: model,
    confirming,
    setConfirming,
  } = useRemoteDesktopUpdate(updates, mainComputerName, visible && updates !== null, async () => {
    const bridge = desktopBridge();
    if (bridge) {
      if ((await bridge.getDeploymentAccessSnapshot()).account.status !== "signed-in")
        await bridge.signIn();
    } else window.location.reload();
  });
  if (updates === null || model.hidden) return null;
  const plan = confirming?.confirm.plan;
  const rows = plan
    ? updateEverythingPlan({
        machines: snapshot.machines,
        mainComputerName,
        targetVersion: plan.targetVersion,
        intent: "update",
      }).rows
    : [];
  const button = (action: DesktopUpdateAction) => (
    <button
      className="btn"
      type="button"
      onClick={() => (action.kind === "request" ? setConfirming(action) : run(action))}
    >
      {action.label}
    </button>
  );
  return (
    <>
      <SettingsGroup heading={model.title} headingId="settings-remote-update">
        <SettingsRow
          action={model.action ? button(model.action) : null}
          detail={model.statusLine ? <span role="status">{model.statusLine}</span> : null}
          title={model.headline}
        />
        {model.versionLine ? (
          <SettingsRow
            action={model.channelAction ? button(model.channelAction) : null}
            detail={model.channel}
            title={model.versionLine}
          />
        ) : null}
      </SettingsGroup>
      <ResultNotice result={model.result} />
      {confirming ? (
        <Dialog
          footer={
            <>
              <button
                autoFocus
                className="btn btn--ghost"
                onClick={() => setConfirming(null)}
                type="button"
              >
                Cancel
              </button>
              <button
                className="btn btn--primary"
                onClick={() => {
                  setConfirming(null);
                  run(confirming);
                }}
                type="button"
              >
                {confirming.confirm.confirmLabel}
              </button>
            </>
          }
          labelledBy="remote-update-confirm"
          onClose={() => setConfirming(null)}
          title={confirming.confirm.title}
        >
          {plan && rows[0]?.kind === "home" ? (
            <>
              <p>{plan.description}</p>
              <p>{desktopUpdateRestartWarning}</p>
            </>
          ) : (
            <p>{confirming.confirm.body}</p>
          )}
          <UpdatePlanRows rows={rows} />
        </Dialog>
      ) : null}
    </>
  );
}
