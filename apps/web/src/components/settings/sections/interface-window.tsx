import { useEffect, useState } from "react";
import type { DeploymentId } from "@opensteer/core";
import { uiSafeModeCookieName, type UiBuild } from "@opensteer/protocol";
import type { DesktopStandardUiReason } from "@opensteer/protocol/desktop";
import { desktopBridge } from "../../../desktop/desktop-bridge.js";
import { useShell } from "../../app-shell.js";

export function inSafeMode(): boolean {
  return (
    desktopBridge() === null &&
    document.cookie
      .split(/; */u)
      .includes(`${uiSafeModeCookieName(window.location.protocol === "https:")}=1`)
  );
}

function leaveSafeModeUrl(): string {
  const url = new URL(window.location.href);
  url.searchParams.set("safe-mode", "0");
  return url.href;
}

export function standardDesktopWindow(): boolean {
  return desktopBridge() !== null && window.location.hostname === "opensteer";
}

const reasons = {
  "stock-page": "You opened a built-in page. Custom is still selected for desktop and web.",
  unsaved:
    "This Mac is using Standard. Opensteer hasn’t confirmed the change for desktop and web. Try again in Interface settings when connected.",
  blocked: "Finish setup or sign in before switching.",
  failed:
    "Custom couldn’t start. Try again here, review another version or use Standard on desktop and web.",
};

/** The document tells us what is running. Desktop can explain why it stayed on Standard. */
export function useWindowRecovery(active: UiBuild | null | undefined) {
  const { desktopDeployment } = useShell();
  const desktop = desktopBridge();
  const deploymentId = desktopDeployment?.id;
  const buildId = active?.compatible && standardDesktopWindow() ? active.buildId : null;
  const [status, setStatus] = useState<{
    deploymentId: DeploymentId;
    buildId: string;
    reason: DesktopStandardUiReason;
  } | null>(null);
  useEffect(() => {
    if (!deploymentId || !buildId || !desktop?.standardUiReason) return;
    let current = true;
    void desktop
      .standardUiReason({ deploymentId, buildId })
      .then((reason) => {
        if (current) setStatus({ deploymentId, buildId, reason });
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [deploymentId, buildId, desktop]);

  if (inSafeMode())
    return {
      title: "This browser is using Standard",
      detail: active?.compatible
        ? "Leave safe mode to use your custom interface in this browser."
        : "Safe mode is on for this browser session.",
      action: (
        <a className="btn btn--small" href={leaveSafeModeUrl()}>
          Leave safe mode
        </a>
      ),
    };
  if (!active || !buildId) return null;
  const reason =
    status && status.deploymentId === deploymentId && status.buildId === buildId
      ? status.reason
      : null;
  return {
    title: "This window is using Standard",
    detail: reason
      ? reasons[reason]
      : desktop?.openHomeUi
        ? "Custom is selected for desktop and web. You can switch this window without changing other devices."
        : "Custom is selected for desktop and web. Turn off View → Standard for this session to use it here.",
    action:
      desktop?.openHomeUi && reason !== "blocked" ? (
        <UseCustomHere key={buildId} build={active} retry={reason === "failed"} />
      ) : null,
  };
}

export type WindowIssue = { message: string; retry?: boolean };

/** This operation only changes the window. Retrying must never activate a build twice. */
export async function openCustomHere(
  deploymentId: DeploymentId | undefined,
  build: UiBuild,
): Promise<WindowIssue | null> {
  const desktop = desktopBridge();
  if (!desktop) {
    if (inSafeMode()) window.location.replace(leaveSafeModeUrl());
    return null;
  }
  if (!desktop.openHomeUi) {
    return standardDesktopWindow()
      ? { message: "Turn off View → Standard for this session to open Custom here." }
      : null;
  }
  if (!deploymentId) return { message: "Reconnect to Opensteer and try again.", retry: true };
  const result = await desktop
    .openHomeUi({ deploymentId, buildId: build.buildId })
    .catch(() => "unavailable" as const);
  switch (result) {
    case "opened":
      return null;
    case "changed":
      return { message: "The selection changed. Check Interface settings before switching." };
    case "blocked":
      return { message: reasons.blocked, retry: true };
    case "failed":
      return { message: reasons.failed, retry: true };
    case "unavailable":
      return {
        message: "This window couldn’t load Custom. Check your connection and try again.",
        retry: true,
      };
  }
}

function UseCustomHere({ build, retry }: { build: UiBuild; retry: boolean }) {
  const { desktopDeployment } = useShell();
  const [opening, setOpening] = useState(false);
  const [issue, setIssue] = useState<WindowIssue | null>(null);
  async function open() {
    setOpening(true);
    const problem = await openCustomHere(desktopDeployment?.id, build);
    setIssue(problem);
    setOpening(false);
  }
  return (
    <>
      {issue ? <span role="alert">{issue.message}</span> : null}
      {!issue || issue.retry ? (
        <button
          type="button"
          className="btn btn--small btn--primary"
          disabled={opening}
          onClick={() => void open()}
        >
          {opening ? "Opening…" : issue || retry ? "Try again here" : "Back to Custom"}
        </button>
      ) : null}
    </>
  );
}
